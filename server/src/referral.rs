//! Реферальная программа: пригласившему — `REFERRAL_REWARD` ZC, когда приведённый
//! набрал `REFERRAL_THRESHOLD` баллов активности.
//!
//! Монеты не эмитируются: один раз `fund_referral_pool` переносит
//! `REFERRAL_FUND` с баланса `zalikus` в `referral_pool` — это ещё один держатель
//! эмиссии (рядом с казнами и удержанным), и `/api/coins/distribution` его отдаёт.
//!
//! Баллы считаются по метаданным сообщений (содержимое зашифровано): за день с
//! активностью `DAY_BONUS` плюс по баллу за сообщение, не больше
//! `DAILY_MESSAGE_CAP` в день, — поэтому порог нельзя накрутить за один присест.
//! Не считаются переписка с самим собой и с пригласившим, личка без единого
//! ответа собеседника и каналы серверов меньше чем на `MIN_SERVER_MEMBERS` человек.

use crate::{
    antifraud, moderation, run_immediate_tx, send_payload_to_user, trim_limited, AppState, CoinTxOutcome,
    VerifiedUser,
};
use axum::{
    extract::State,
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::{Deserialize, Serialize};
use sqlx::SqlitePool;
use std::sync::Arc;
use tracing::{error, info};

pub(crate) const REFERRAL_FUND: i64 = 100_000;
pub(crate) const REFERRAL_REWARD: i64 = 10_000;
pub(crate) const REFERRAL_THRESHOLD: i64 = 200;
const DAILY_MESSAGE_CAP: i64 = 20;
const DAY_BONUS: i64 = 20;
const MIN_SERVER_MEMBERS: i64 = 3;
/// Сколько дней после регистрации можно указать пригласившего.
const CLAIM_WINDOW_DAYS: i64 = 7;
const FUND_FLAG: &str = "referral_fund_100k";

pub(crate) async fn init_tables(pool: &SqlitePool) {
    let statements = [
        "CREATE TABLE IF NOT EXISTS referrals (
            referee TEXT PRIMARY KEY,
            referrer TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            points INTEGER NOT NULL DEFAULT 0,
            reward INTEGER NOT NULL DEFAULT 0,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            paid_at DATETIME
        )",
        "CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer)",
        "CREATE TABLE IF NOT EXISTS referral_pool (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            balance INTEGER NOT NULL CHECK (balance >= 0)
        )",
    ];
    for sql in statements {
        sqlx::query(sql).execute(pool).await.expect("Ошибка создания таблиц referral");
    }
}

/// Одноразовый перенос фонда с баланса `zalikus`. Маркер пишется только вместе с
/// удачным списанием: не хватило монет — попробуем на следующем запуске.
pub(crate) async fn fund_referral_pool(pool: &SqlitePool) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    let marker = sqlx::query("INSERT OR IGNORE INTO schema_flags (name) VALUES (?)")
        .bind(FUND_FLAG)
        .execute(&mut *tx)
        .await?;
    if marker.rows_affected() == 0 {
        return Ok(());
    }
    let debit = sqlx::query(
        "UPDATE coin_balances SET balance = balance - ? WHERE username = 'zalikus' AND balance >= ?",
    )
    .bind(REFERRAL_FUND)
    .bind(REFERRAL_FUND)
    .execute(&mut *tx)
    .await?;
    if debit.rows_affected() == 0 {
        error!("[REFERRAL] фонд не пополнен: на балансе zalikus меньше {} ZC", REFERRAL_FUND);
        return Ok(()); // drop tx → rollback вместе с маркером
    }
    sqlx::query(
        "INSERT INTO referral_pool (id, balance) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET balance = balance + excluded.balance",
    )
    .bind(REFERRAL_FUND)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    info!("[REFERRAL] фонд пополнен: {} ZC с баланса zalikus", REFERRAL_FUND);
    Ok(())
}

pub(crate) async fn pool_balance(pool: &SqlitePool) -> Result<i64, sqlx::Error> {
    Ok(sqlx::query_scalar("SELECT balance FROM referral_pool WHERE id = 1")
        .fetch_optional(pool)
        .await?
        .unwrap_or(0))
}

async fn activity_points(pool: &SqlitePool, referee: &str, referrer: &str) -> Result<i64, sqlx::Error> {
    let days: Vec<i64> = sqlx::query_scalar(
        "SELECT COUNT(*) FROM messages m
         WHERE m.sender = ?1 AND (
             (m.server_id IS NULL
                AND lower(m.receiver) NOT IN (lower(?1), lower(?2))
                AND EXISTS (SELECT 1 FROM messages r
                            WHERE r.sender = m.receiver AND r.receiver = m.sender AND r.server_id IS NULL))
             OR
             (m.server_id IS NOT NULL
                AND (SELECT COUNT(*) FROM server_members sm WHERE sm.server_id = m.server_id) >= ?3)
         )
         GROUP BY date(m.timestamp)",
    )
    .bind(referee)
    .bind(referrer)
    .bind(MIN_SERVER_MEMBERS)
    .fetch_all(pool)
    .await?;
    Ok(days.into_iter().map(|count| count.min(DAILY_MESSAGE_CAP) + DAY_BONUS).sum())
}

enum PayOutcome {
    Paid,
    Skipped,
}

impl CoinTxOutcome for PayOutcome {
    fn commits(&self) -> bool {
        matches!(self, PayOutcome::Paid)
    }
}

/// Накрутка своими аккаунтами (`antifraud::check_referral_farm`): награда не платится, а
/// подставные — приостановлены, основной — предупреждён. `true`, если приглашение отклонено.
async fn block_if_farmed(state: &Arc<AppState>, referee: &str, referrer: &str) -> Result<bool, sqlx::Error> {
    let Some(fakes) = antifraud::check_referral_farm(state, referee, referrer).await? else {
        return Ok(false);
    };
    // Уже выплаченное не отбираем, ожидающее — закрываем у всех подставных сразу.
    for fake in &fakes {
        sqlx::query("UPDATE referrals SET status = 'blocked' WHERE lower(referee) = lower(?) AND status = 'pending'")
            .bind(fake)
            .execute(&state.db)
            .await?;
    }
    // Проверялся этот приглашённый, а наказаны могли быть его «братья»: сам он, если живой,
    // остаётся в игре и получает награду в обычном порядке.
    let itself = fakes.iter().any(|fake| fake.eq_ignore_ascii_case(referee));
    if itself {
        info!("[REFERRAL] {} → {}: не засчитано, накрутка своими аккаунтами", referee, referrer);
    }
    Ok(itself)
}

/// Пересчитывает баллы одного ожидающего приглашения и, если порог взят, платит.
async fn settle(state: &Arc<AppState>, referee: &str, referrer: &str) -> Result<(), sqlx::Error> {
    let points = activity_points(&state.db, referee, referrer).await?;
    // max(): вложения и сообщения могут удаляться, набранное не отбираем.
    let points: i64 = sqlx::query_scalar(
        "UPDATE referrals SET points = max(points, ?) WHERE referee = ? RETURNING points",
    )
    .bind(points)
    .bind(referee)
    .fetch_one(&state.db)
    .await?;
    if points < REFERRAL_THRESHOLD {
        return Ok(());
    }
    if block_if_farmed(state, referee, referrer).await? {
        return Ok(());
    }
    // Под мерой модерации — не платим сейчас, но и не отказываем навсегда.
    if moderation::has_active_restriction(state, referee) || moderation::has_active_restriction(state, referrer) {
        return Ok(());
    }

    let (tx_referee, tx_referrer) = (referee.to_string(), referrer.to_string());
    let outcome = run_immediate_tx(state.db.clone(), move |mut conn| async move {
        let result: Result<PayOutcome, sqlx::Error> = async {
            let marked = sqlx::query(
                "UPDATE referrals SET status = 'paid', reward = ?, paid_at = CURRENT_TIMESTAMP
                 WHERE referee = ? AND status = 'pending'",
            )
            .bind(REFERRAL_REWARD)
            .bind(&tx_referee)
            .execute(&mut *conn)
            .await?;
            if marked.rows_affected() != 1 {
                return Ok(PayOutcome::Skipped);
            }
            let debit = sqlx::query(
                "UPDATE referral_pool SET balance = balance - ? WHERE id = 1 AND balance >= ?",
            )
            .bind(REFERRAL_REWARD)
            .bind(REFERRAL_REWARD)
            .execute(&mut *conn)
            .await?;
            if debit.rows_affected() != 1 {
                return Ok(PayOutcome::Skipped);
            }
            sqlx::query(
                "INSERT INTO coin_balances (username, balance) VALUES (?, ?)
                 ON CONFLICT(username) DO UPDATE SET balance = balance + excluded.balance",
            )
            .bind(&tx_referrer)
            .bind(REFERRAL_REWARD)
            .execute(&mut *conn)
            .await?;
            Ok(PayOutcome::Paid)
        }
        .await;
        (conn, result)
    })
    .await?;

    if matches!(outcome, PayOutcome::Paid) {
        info!("[REFERRAL] выплата {} ZC: {} за {}", REFERRAL_REWARD, referrer, referee);
        let payload = serde_json::json!({
            "type": "coin_referral_paid",
            "referee": referee,
            "amount": REFERRAL_REWARD,
        })
        .to_string();
        send_payload_to_user(state, referrer, payload, "coin_referral_paid").await;
    }
    Ok(())
}

/// Фоновый проход по всем ожидающим приглашениям. Пустой фонд — считать нечего.
pub(crate) async fn sweep(state: &Arc<AppState>) {
    match pool_balance(&state.db).await {
        Ok(left) if left >= REFERRAL_REWARD => {}
        _ => return,
    }
    let pending: Vec<(String, String)> = match sqlx::query_as(
        "SELECT referee, referrer FROM referrals WHERE status = 'pending' ORDER BY created_at",
    )
    .fetch_all(&state.db)
    .await
    {
        Ok(rows) => rows,
        Err(e) => {
            error!("[REFERRAL] чтение приглашений: {}", e);
            return;
        }
    };
    for (referee, referrer) in pending {
        if let Err(e) = settle(state, &referee, &referrer).await {
            error!("[REFERRAL] расчёт {}: {}", referee, e);
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReferralEntry {
    username: String,
    points: i64,
    /// `pending` | `paid` | `blocked`.
    status: String,
    reward: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReferralOverview {
    reward: i64,
    threshold: i64,
    daily_cap: i64,
    day_bonus: i64,
    pool_left: i64,
    can_claim: bool,
    invited_by: Option<ReferralEntry>,
    invited: Vec<ReferralEntry>,
    earned: i64,
}

async fn can_claim(pool: &SqlitePool, username: &str) -> Result<bool, sqlx::Error> {
    let fresh: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM users
         WHERE username = ? AND julianday('now') - julianday(created_at) <= ?
           AND NOT EXISTS (SELECT 1 FROM referrals WHERE referee = users.username)",
    )
    .bind(username)
    .bind(CLAIM_WINDOW_DAYS)
    .fetch_one(pool)
    .await?;
    Ok(fresh > 0 && pool_balance(pool).await? >= REFERRAL_REWARD)
}

async fn overview(state: &Arc<AppState>, username: &str) -> Result<ReferralOverview, sqlx::Error> {
    // Свои приглашения пересчитываются сразу, не дожидаясь фонового прохода.
    let mine: Vec<(String, String)> = sqlx::query_as(
        "SELECT referee, referrer FROM referrals
         WHERE status = 'pending' AND (referrer = ?1 OR referee = ?1)",
    )
    .bind(username)
    .fetch_all(&state.db)
    .await?;
    for (referee, referrer) in mine {
        settle(state, &referee, &referrer).await?;
    }

    let invited: Vec<ReferralEntry> = sqlx::query_as::<_, (String, i64, String, i64)>(
        "SELECT referee, points, status, reward FROM referrals WHERE referrer = ? ORDER BY created_at DESC",
    )
    .bind(username)
    .fetch_all(&state.db)
    .await?
    .into_iter()
    .map(|(username, points, status, reward)| ReferralEntry { username, points, status, reward })
    .collect();
    let invited_by = sqlx::query_as::<_, (String, i64, String, i64)>(
        "SELECT referrer, points, status, reward FROM referrals WHERE referee = ?",
    )
    .bind(username)
    .fetch_optional(&state.db)
    .await?
    .map(|(username, points, status, reward)| ReferralEntry { username, points, status, reward });

    Ok(ReferralOverview {
        reward: REFERRAL_REWARD,
        threshold: REFERRAL_THRESHOLD,
        daily_cap: DAILY_MESSAGE_CAP,
        day_bonus: DAY_BONUS,
        pool_left: pool_balance(&state.db).await?,
        can_claim: can_claim(&state.db, username).await?,
        earned: invited.iter().map(|entry| entry.reward).sum(),
        invited_by,
        invited,
    })
}

fn failed(context: &str, e: sqlx::Error) -> Response {
    error!("[REFERRAL] {}: {}", context, e);
    StatusCode::INTERNAL_SERVER_ERROR.into_response()
}

pub(crate) async fn get_referral(
    VerifiedUser(username): VerifiedUser,
    State(state): State<Arc<AppState>>,
) -> Response {
    match overview(&state, &username).await {
        Ok(view) => Json(view).into_response(),
        Err(e) => failed("обзор", e),
    }
}

#[derive(Debug, Deserialize)]
pub(crate) struct ReferralClaimRequest {
    code: String,
}

/// «Меня пригласил <ник>». Один раз на аккаунт и только пока он новый.
pub(crate) async fn claim_referral(
    VerifiedUser(username): VerifiedUser,
    State(state): State<Arc<AppState>>,
    Json(body): Json<ReferralClaimRequest>,
) -> Response {
    let code = trim_limited(body.code.trim().trim_start_matches('@'), 64);
    let referrer: Option<String> =
        match sqlx::query_scalar("SELECT username FROM users WHERE lower(username) = ?")
            .bind(code.to_lowercase())
            .fetch_optional(&state.db)
            .await
        {
            Ok(found) => found,
            Err(e) => return failed("поиск пригласившего", e),
        };
    let Some(referrer) = referrer else {
        return (StatusCode::NOT_FOUND, "Пользователь с таким ником не найден").into_response();
    };
    if referrer.eq_ignore_ascii_case(&username) {
        return (StatusCode::BAD_REQUEST, "Нельзя пригласить самого себя").into_response();
    }
    match can_claim(&state.db, &username).await {
        Ok(true) => {}
        Ok(false) => {
            return (
                StatusCode::CONFLICT,
                "Пригласившего можно указать один раз в первую неделю, пока в фонде есть монеты",
            )
                .into_response()
        }
        Err(e) => return failed("проверка права", e),
    }
    // Условие на встречное приглашение — в самой вставке: два встречных запроса
    // не должны пройти оба.
    let inserted = sqlx::query(
        "INSERT OR IGNORE INTO referrals (referee, referrer)
         SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM referrals WHERE referee = ?2 AND referrer = ?1)",
    )
    .bind(&username)
    .bind(&referrer)
    .execute(&state.db)
    .await;
    match inserted {
        Ok(done) if done.rows_affected() == 1 => {
            // Накрутка видна уже в момент указания пригласившего: приглашённый сидит с того же
            // устройства или адреса. Награды всё равно не будет, но мера нужна сразу.
            if let Err(e) = block_if_farmed(&state, &username, &referrer).await {
                error!("[REFERRAL] проверка накрутки {} → {}: {}", username, referrer, e);
            }
            match overview(&state, &username).await {
                Ok(view) => (StatusCode::CREATED, Json(view)).into_response(),
                Err(e) => failed("обзор", e),
            }
        }
        Ok(_) => (StatusCode::CONFLICT, "Этого человека пригласили вы — наоборот не получится").into_response(),
        Err(e) => failed("запись приглашения", e),
    }
}
