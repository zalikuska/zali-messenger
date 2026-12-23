//! Реферальная программа — против настоящего сервера (см. tests/common/mod.rs).
//!
//! Стережётся: фонд переносится с баланса zalikus один раз и не меняет эмиссию;
//! баллы набираются только по дням и только за настоящую переписку; за каждого
//! приведённого платят ровно один раз и не больше, чем есть в фонде.

mod common;

use common::{register_user, spawn_app, spawn_app_with_data_dir, RegisteredUser, TestApp};
use reqwest::Method;
use serde_json::{json, Value};
use sqlx::SqlitePool;

const SUPPLY: i64 = 1_000_000;
const PASSWORD: &str = "correct horse battery staple";

async fn send(app: &TestApp, user: &RegisteredUser, method: Method, path: &str, body: Option<Value>) -> (u16, Value) {
    let mut request = app.http.request(method, app.url(path)).header("Authorization", user.auth_header());
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.unwrap();
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    (status, serde_json::from_str(&text).unwrap_or(Value::Null))
}

async fn overview(app: &TestApp, user: &RegisteredUser) -> Value {
    let (status, body) = send(app, user, Method::GET, "/api/referral", None).await;
    assert_eq!(status, 200, "{}", body);
    body
}

async fn claim(app: &TestApp, user: &RegisteredUser, code: &str) -> u16 {
    send(app, user, Method::POST, "/api/referral/claim", Some(json!({ "code": code }))).await.0
}

async fn balance(app: &TestApp, user: &RegisteredUser) -> i64 {
    send(app, user, Method::GET, "/api/coins/balance", None).await.1["balance"].as_i64().unwrap()
}

async fn assert_supply_conserved(app: &TestApp, viewer: &RegisteredUser) {
    let (_, body) = send(app, viewer, Method::GET, "/api/coins/distribution", None).await;
    let holders: i64 = body["holders"].as_array().unwrap().iter().map(|h| h["balance"].as_i64().unwrap()).sum();
    let total: i64 = holders
        + ["held", "treasuries", "addonTreasuries", "referralPool"]
            .iter()
            .map(|key| body[*key].as_i64().unwrap())
            .sum::<i64>();
    assert_eq!(total, SUPPLY, "supply leaked: {}", body);
}

async fn db(app: &TestApp) -> SqlitePool {
    SqlitePool::connect(&format!("sqlite://{}/zali_messenger.db", app.data_dir.display()))
        .await
        .expect("connect to test db")
}

/// `count` личных сообщений `from` → `to` в день `days_ago` дней назад.
async fn write(pool: &SqlitePool, from: &str, to: &str, days_ago: i64, count: i64) {
    for i in 0..count {
        sqlx::query(
            "INSERT INTO messages (id, sender, receiver, filename, timestamp, key_version)
             VALUES (?, ?, ?, 'x.zali', strftime('%Y-%m-%dT12:00:00+00:00', 'now', ?), 2)",
        )
        .bind(format!("{from}-{to}-{days_ago}-{i}"))
        .bind(from)
        .bind(to)
        .bind(format!("-{days_ago} days"))
        .execute(pool)
        .await
        .unwrap();
    }
}

/// Ровно порог: пять дней по полному дневному максимуму в ответившем собеседнике.
async fn qualify(pool: &SqlitePool, who: &str, friend: &str) {
    write(pool, friend, who, 1, 1).await;
    for day in 0..5 {
        write(pool, who, friend, day, 20).await;
    }
}

#[tokio::test]
async fn the_fund_leaves_zalikus_once_and_supply_is_conserved() {
    let app = spawn_app().await;
    let rich = register_user(&app, "zalikus", PASSWORD).await;
    assert_eq!(balance(&app, &rich).await, SUPPLY - 100_000);
    assert_eq!(overview(&app, &rich).await["poolLeft"], 100_000);
    assert_supply_conserved(&app, &rich).await;

    let again = spawn_app_with_data_dir(app.data_dir.clone()).await;
    assert_eq!(balance(&again, &rich).await, SUPPLY - 100_000);
    assert_eq!(overview(&again, &rich).await["poolLeft"], 100_000);
}

#[tokio::test]
async fn claim_is_one_time_fresh_and_never_circular() {
    let app = spawn_app().await;
    let anna = register_user(&app, "Anna", PASSWORD).await;
    let boris = register_user(&app, "boris", PASSWORD).await;
    let old = register_user(&app, "oldtimer", PASSWORD).await;
    let pool = db(&app).await;
    sqlx::query("UPDATE users SET created_at = datetime('now', '-8 days') WHERE username = 'oldtimer'")
        .execute(&pool)
        .await
        .unwrap();

    assert_eq!(claim(&app, &boris, "boris").await, 400);
    assert_eq!(claim(&app, &boris, "nobody").await, 404);
    assert_eq!(claim(&app, &old, "anna").await, 409);
    assert_eq!(overview(&app, &old).await["canClaim"], false);
    assert_eq!(claim(&app, &boris, "@anna").await, 201);
    assert_eq!(claim(&app, &boris, "oldtimer").await, 409);
    assert_eq!(claim(&app, &anna, "boris").await, 409);
    assert_eq!(overview(&app, &boris).await["invitedBy"]["username"], "Anna");
    assert_eq!(overview(&app, &anna).await["invited"][0]["username"], "boris");
}

#[tokio::test]
async fn pays_once_after_real_activity_across_days() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let boris = register_user(&app, "boris", PASSWORD).await;
    register_user(&app, "carl", PASSWORD).await;
    register_user(&app, "mute", PASSWORD).await;
    assert_eq!(claim(&app, &boris, "anna").await, 201);
    let pool = db(&app).await;

    // Не считаются: переписка с пригласившим, с собой и в никуда без ответа.
    write(&pool, "anna", "boris", 1, 1).await;
    write(&pool, "boris", "anna", 0, 50).await;
    write(&pool, "boris", "boris", 0, 50).await;
    write(&pool, "boris", "mute", 0, 50).await;
    assert_eq!(overview(&app, &anna).await["invited"][0]["points"], 0);

    // Один день — потолок, сколько ни пиши.
    write(&pool, "carl", "boris", 1, 1).await;
    write(&pool, "boris", "carl", 4, 500).await;
    assert_eq!(overview(&app, &anna).await["invited"][0]["points"], 40);
    for day in 1..4 {
        write(&pool, "boris", "carl", day, 20).await;
    }
    let view = overview(&app, &anna).await;
    assert_eq!(view["invited"][0]["points"], 160);
    assert_eq!(view["invited"][0]["status"], "pending");
    assert_eq!(balance(&app, &anna).await, 0);

    write(&pool, "boris", "carl", 0, 20).await;
    let (a, b) = tokio::join!(overview(&app, &anna), overview(&app, &boris));
    let _ = (a, b);
    let view = overview(&app, &anna).await;
    assert_eq!(view["invited"][0]["status"], "paid");
    assert_eq!(view["earned"], 10_000);
    assert_eq!(view["poolLeft"], 90_000);
    assert_eq!(balance(&app, &anna).await, 10_000);
    assert_supply_conserved(&app, &anna).await;
}

#[tokio::test]
async fn an_empty_fund_pays_nobody_and_a_shared_device_is_not_a_new_person() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let first = register_user(&app, "first", PASSWORD).await;
    let second = register_user(&app, "second", PASSWORD).await;
    let twin = register_user(&app, "twin", PASSWORD).await;
    register_user(&app, "friend", PASSWORD).await;
    // В тестах у всех один адрес — это отдельный сценарий (накрутка по сети, ниже): здесь
    // проверяется только общее устройство.
    let pool = db(&app).await;
    sqlx::query("DELETE FROM antifraud_fingerprints WHERE kind = 'ip'").execute(&pool).await.unwrap();
    for user in [&first, &second, &twin] {
        assert_eq!(claim(&app, user, "anna").await, 201);
    }
    for name in ["anna", "twin"] {
        sqlx::query(
            "INSERT INTO antifraud_fingerprints (username, kind, fp, first_seen, last_seen)
             VALUES (?, 'device', 'same', 'x', 'x')",
        )
        .bind(name)
        .execute(&pool)
        .await
        .unwrap();
    }
    // Денег в фонде ровно на одного.
    sqlx::query("UPDATE referral_pool SET balance = 10000").execute(&pool).await.unwrap();
    for name in ["twin", "first", "second"] {
        qualify(&pool, name, "friend").await;
    }
    let view = overview(&app, &anna).await;
    let statuses: Vec<(String, String)> = view["invited"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| (e["username"].as_str().unwrap().into(), e["status"].as_str().unwrap().into()))
        .collect();
    assert_eq!(statuses.iter().filter(|(_, s)| s == "paid").count(), 1, "{statuses:?}");
    assert_eq!(statuses.iter().filter(|(_, s)| s == "pending").count(), 1, "{statuses:?}");
    assert!(statuses.contains(&("twin".into(), "blocked".into())), "{statuses:?}");
    assert_eq!(balance(&app, &anna).await, 10_000);
    assert_eq!(view["poolLeft"], 0);
}

async fn standing(app: &TestApp, user: &RegisteredUser) -> Value {
    send(app, user, Method::GET, "/api/moderation/standing", None).await.1
}

async fn fingerprint(pool: &SqlitePool, who: &str, kind: &str, fp: &str) {
    sqlx::query(
        "INSERT INTO antifraud_fingerprints (username, kind, fp, first_seen, last_seen) VALUES (?, ?, ?, 'x', 'x')",
    )
    .bind(who)
    .bind(kind)
    .bind(fp)
    .execute(pool)
    .await
    .unwrap();
}

/// Подставной блокируется без срока.
fn assert_farm_ban(view: &Value) {
    assert_eq!(view["level"], "suspended", "{view}");
    let card = &view["violations"][0];
    assert_eq!(card["referralFarm"], true, "{view}");
    assert_eq!(card["tier"], "serious", "{view}");
    assert_eq!(card["tierTitle"], "Блокировка аккаунта", "{view}");
    assert!(card["expiresAt"].is_null(), "блокировка подставного без срока: {view}");
}

/// Основной аккаунт получает обычное нарушение (60 дней), но не блокируется.
/// Основной аккаунт: обычное нарушение на 60 дней, идёт в шкалу (1 из 3), аккаунт не заблокирован.
fn assert_farm_violation(view: &Value) {
    assert_eq!(view["level"], "warnings", "основной не блокируется, но нарушение в шкале: {view}");
    let card = &view["violations"][0];
    assert_eq!(card["referralFarm"], true, "{view}");
    assert_eq!(card["tier"], "violation", "{view}");
    assert_eq!(card["tierTitle"], "Нарушение", "{view}");
    assert_eq!(card["ttlDays"], 60, "{view}");
    assert_eq!(card["active"], true, "{view}");
}

async fn forget_addresses(pool: &SqlitePool) {
    sqlx::query("DELETE FROM antifraud_fingerprints WHERE kind = 'ip'").execute(pool).await.unwrap();
}

#[tokio::test]
async fn own_account_on_the_same_device_is_banned_and_the_main_one_is_warned() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let twin = register_user(&app, "twin", PASSWORD).await;
    let pool = db(&app).await;
    forget_addresses(&pool).await;
    fingerprint(&pool, "anna", "device", "mine").await;
    fingerprint(&pool, "twin", "device", "mine").await;
    // Мера выдаётся сразу при указании пригласившего: порога баллов ждать не нужно.
    assert_eq!(claim(&app, &twin, "anna").await, 201);

    assert_farm_ban(&standing(&app, &twin).await);
    assert_farm_violation(&standing(&app, &anna).await);
    let view = overview(&app, &anna).await;
    assert_eq!(view["invited"][0]["status"], "blocked", "{view}");
    assert_eq!(balance(&app, &anna).await, 0);
}

#[tokio::test]
async fn alts_on_one_device_of_their_own_are_found_even_when_the_main_account_is_elsewhere() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let one = register_user(&app, "alt1", PASSWORD).await;
    let two = register_user(&app, "alt2", PASSWORD).await;
    let pool = db(&app).await;
    forget_addresses(&pool).await;
    fingerprint(&pool, "anna", "device", "annas-phone").await;
    fingerprint(&pool, "alt1", "device", "laptop").await;
    fingerprint(&pool, "alt2", "device", "laptop").await;
    assert_eq!(claim(&app, &one, "anna").await, 201);
    assert_eq!(standing(&app, &one).await["violations"].as_array().unwrap().len(), 0);
    assert_eq!(claim(&app, &two, "anna").await, 201);
    assert_farm_ban(&standing(&app, &two).await);
    assert_farm_ban(&standing(&app, &one).await);
    assert_farm_violation(&standing(&app, &anna).await);
}

#[tokio::test]
async fn three_invitees_on_the_address_of_the_main_account_are_all_banned_fewer_are_not() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let first = register_user(&app, "first", PASSWORD).await;
    let second = register_user(&app, "second", PASSWORD).await;
    let third = register_user(&app, "third", PASSWORD).await;
    let pool = db(&app).await;
    forget_addresses(&pool).await;
    for who in ["anna", "first", "second", "third"] {
        fingerprint(&pool, who, "ip", "home").await;
    }
    // Один-два приглашённых с адреса пригласившего — семья или сосед, не накрутка.
    for user in [&first, &second] {
        assert_eq!(claim(&app, user, "anna").await, 201);
        assert_eq!(standing(&app, user).await["violations"].as_array().unwrap().len(), 0);
    }
    assert_eq!(standing(&app, &anna).await["violations"].as_array().unwrap().len(), 0);
    // Третий — уже схема: наказываются все трое, основной получает нарушение.
    assert_eq!(claim(&app, &third, "anna").await, 201);
    for user in [&first, &second, &third] {
        assert_farm_ban(&standing(&app, user).await);
    }
    assert_farm_violation(&standing(&app, &anna).await);
}

#[tokio::test]
async fn a_crowded_address_proves_nothing() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let mut invited = Vec::new();
    for i in 0..3 {
        invited.push(register_user(&app, &format!("guest{i}"), PASSWORD).await);
    }
    let pool = db(&app).await;
    forget_addresses(&pool).await;
    fingerprint(&pool, "anna", "ip", "campus").await;
    for i in 0..3 {
        fingerprint(&pool, &format!("guest{i}"), "ip", "campus").await;
    }
    // Ещё два десятка чужих людей на том же адресе: кампус или оператор, а не дом.
    for i in 0..20 {
        fingerprint(&pool, &format!("stranger{i}"), "ip", "campus").await;
    }
    for user in &invited {
        assert_eq!(claim(&app, user, "anna").await, 201);
        assert_eq!(standing(&app, user).await["violations"].as_array().unwrap().len(), 0);
    }
    assert_eq!(standing(&app, &anna).await["violations"].as_array().unwrap().len(), 0);
}

#[tokio::test]
async fn an_honest_invite_from_another_device_and_network_is_left_alone() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let bob = register_user(&app, "bob", PASSWORD).await;
    let pool = db(&app).await;
    forget_addresses(&pool).await;
    fingerprint(&pool, "anna", "device", "annas").await;
    fingerprint(&pool, "anna", "ip", "annas-home").await;
    fingerprint(&pool, "bob", "device", "bobs").await;
    fingerprint(&pool, "bob", "ip", "bobs-home").await;
    assert_eq!(claim(&app, &bob, "anna").await, 201);
    assert_eq!(standing(&app, &bob).await["violations"].as_array().unwrap().len(), 0);
    assert_eq!(standing(&app, &anna).await["violations"].as_array().unwrap().len(), 0);
    assert_eq!(overview(&app, &anna).await["invited"][0]["status"], "pending");
}

#[tokio::test]
async fn look_alike_names_and_a_batch_registration_alone_do_not_punish() {
    let app = spawn_app().await;
    let boss = register_user(&app, "boss", PASSWORD).await;
    let one = register_user(&app, "wolf1", PASSWORD).await;
    let two = register_user(&app, "wolf2", PASSWORD).await;
    let pool = db(&app).await;
    forget_addresses(&pool).await;
    assert_eq!(claim(&app, &one, "boss").await, 201);
    assert_eq!(claim(&app, &two, "boss").await, 201);
    // Имена (2) и пачка (1) — три балла из четырёх: подозрение, не приговор.
    for user in [&one, &two, &boss] {
        assert_eq!(standing(&app, user).await["violations"].as_array().unwrap().len(), 0);
    }
}

#[tokio::test]
async fn throwaways_that_only_talk_to_each_other_are_banned_and_the_main_one_is_warned() {
    let app = spawn_app().await;
    let boss = register_user(&app, "boss", PASSWORD).await;
    let one = register_user(&app, "wolf1", PASSWORD).await;
    let two = register_user(&app, "wolf2", PASSWORD).await;
    let pool = db(&app).await;
    forget_addresses(&pool).await;
    assert_eq!(claim(&app, &one, "boss").await, 201);
    assert_eq!(claim(&app, &two, "boss").await, 201);
    // Ровно порог, и вся переписка — между своими аккаунтами, по 20 в день пять дней подряд.
    qualify(&pool, "wolf1", "wolf2").await;
    let view = overview(&app, &boss).await;
    let status = |name: &str| {
        view["invited"].as_array().unwrap().iter().find(|e| e["username"] == name).unwrap()["status"].clone()
    };
    assert_eq!(status("wolf1"), "blocked", "{view}");
    assert_eq!(status("wolf2"), "blocked", "{view}");
    assert_eq!(balance(&app, &boss).await, 0);
    assert_farm_ban(&standing(&app, &one).await);
    assert_farm_ban(&standing(&app, &two).await);
    assert_farm_violation(&standing(&app, &boss).await);
}

#[tokio::test]
async fn a_newcomer_who_really_chats_with_other_people_is_paid() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let bob = register_user(&app, "bob", PASSWORD).await;
    register_user(&app, "carol", PASSWORD).await;
    let pool = db(&app).await;
    forget_addresses(&pool).await;
    assert_eq!(claim(&app, &bob, "anna").await, 201);
    // Тот же объём и ритм, но собеседник — посторонний человек, а не свой аккаунт.
    qualify(&pool, "bob", "carol").await;
    let view = overview(&app, &anna).await;
    assert_eq!(view["invited"][0]["status"], "paid", "{view}");
    assert_eq!(standing(&app, &bob).await["violations"].as_array().unwrap().len(), 0);
    assert_eq!(standing(&app, &anna).await["violations"].as_array().unwrap().len(), 0);
}

/// Двусторонняя переписка `who` с двумя посторонними: признак живого человека.
async fn real_conversations(pool: &SqlitePool, who: &str, peers: [&str; 2]) {
    for peer in peers {
        write(pool, peer, who, 9, 1).await;
        write(pool, who, peer, 8, 3).await;
    }
}

#[tokio::test]
async fn a_real_person_invited_by_a_botmaster_is_never_banned() {
    let app = spawn_app().await;
    let boss = register_user(&app, "boss", PASSWORD).await;
    let one = register_user(&app, "wolf1", PASSWORD).await;
    let two = register_user(&app, "wolf2", PASSWORD).await;
    let human = register_user(&app, "masha", PASSWORD).await;
    register_user(&app, "carol", PASSWORD).await;
    register_user(&app, "dave", PASSWORD).await;
    let pool = db(&app).await;
    forget_addresses(&pool).await;
    // Живая Маша живёт в одной сети с ботоводом (сосед, общежитие) и пишет посторонним.
    for who in ["boss", "wolf1", "wolf2", "masha"] {
        fingerprint(&pool, who, "ip", "dorm").await;
    }
    real_conversations(&pool, "masha", ["carol", "dave"]).await;
    // Третьим приглашённым с адреса оказывается именно она — и именно её запрос запускает проверку.
    for user in [&one, &two, &human] {
        assert_eq!(claim(&app, user, "boss").await, 201);
    }
    assert_farm_ban(&standing(&app, &one).await);
    assert_farm_ban(&standing(&app, &two).await);
    assert_farm_violation(&standing(&app, &boss).await);
    // Маша не наказана и не лишена права на награду за приглашение.
    assert_eq!(standing(&app, &human).await["violations"].as_array().unwrap().len(), 0);
    assert_eq!(standing(&app, &human).await["level"], "ok");
    let view = overview(&app, &boss).await;
    let masha = view["invited"].as_array().unwrap().iter().find(|e| e["username"] == "masha").unwrap().clone();
    assert_eq!(masha["status"], "pending", "{view}");
}

#[tokio::test]
async fn a_real_person_with_a_look_alike_name_is_spared_by_the_behaviour_check() {
    let app = spawn_app().await;
    let boss = register_user(&app, "boss", PASSWORD).await;
    let one = register_user(&app, "wolf1", PASSWORD).await;
    let two = register_user(&app, "wolf2", PASSWORD).await;
    let human = register_user(&app, "wolf3", PASSWORD).await;
    register_user(&app, "carol", PASSWORD).await;
    register_user(&app, "dave", PASSWORD).await;
    let pool = db(&app).await;
    forget_addresses(&pool).await;
    for user in [&one, &two, &human] {
        assert_eq!(claim(&app, user, "boss").await, 201);
    }
    real_conversations(&pool, "wolf3", ["carol", "dave"]).await;
    // Два подставных гоняют переписку друг с другом, живой набрал порог в честных разговорах.
    qualify(&pool, "wolf1", "wolf2").await;
    qualify(&pool, "wolf3", "carol").await;
    let view = overview(&app, &boss).await;
    assert_farm_ban(&standing(&app, &one).await);
    assert_farm_ban(&standing(&app, &two).await);
    assert_farm_violation(&standing(&app, &boss).await);
    assert_eq!(standing(&app, &human).await["violations"].as_array().unwrap().len(), 0);
    let status = |name: &str| view["invited"].as_array().unwrap().iter().find(|e| e["username"] == name).unwrap()["status"].clone();
    assert_eq!(status("wolf3"), "paid", "{view}");
}
