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
    assert_eq!(view["earned"], 5000);
    assert_eq!(view["poolLeft"], 95_000);
    assert_eq!(balance(&app, &anna).await, 5000);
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
    for user in [&first, &second, &twin] {
        assert_eq!(claim(&app, user, "anna").await, 201);
    }
    let pool = db(&app).await;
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
    sqlx::query("UPDATE referral_pool SET balance = 5000").execute(&pool).await.unwrap();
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
    assert_eq!(balance(&app, &anna).await, 5000);
    assert_eq!(view["poolLeft"], 0);
}
