//! Отметки «прочитано до» (`/api/read-marks`): слияние по максимуму, лимиты и
//! изоляция аккаунтов.

mod common;

use common::{register_user, spawn_app, RegisteredUser, TestApp};
use serde_json::{json, Value};

async fn put(app: &TestApp, user: &RegisteredUser, marks: Value) -> (u16, Value) {
    let resp = app
        .http
        .put(app.url("/api/read-marks"))
        .header("Authorization", user.auth_header())
        .json(&json!({ "marks": marks }))
        .send()
        .await
        .unwrap();
    let status = resp.status().as_u16();
    (status, resp.json().await.unwrap_or(Value::Null))
}

async fn get(app: &TestApp, user: &RegisteredUser) -> Value {
    let resp = app
        .http
        .get(app.url("/api/read-marks"))
        .header("Authorization", user.auth_header())
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    resp.json().await.unwrap()
}

#[tokio::test]
async fn requires_authentication() {
    let app = spawn_app().await;
    let resp = app.http.get(app.url("/api/read-marks")).send().await.unwrap();
    assert_eq!(resp.status(), 401);
    let resp = app
        .http
        .put(app.url("/api/read-marks"))
        .json(&json!({ "marks": {} }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
}

#[tokio::test]
async fn marks_only_move_forward_and_merge_per_conversation() {
    let app = spawn_app().await;
    let alice = register_user(&app, "alice", "hunter22").await;

    assert_eq!(get(&app, &alice).await["marks"], json!({}));

    let (status, body) = put(&app, &alice, json!({ "dm:bob": 1000, "srv1:chan1": 500 })).await;
    assert_eq!(status, 200);
    assert_eq!(body["marks"], json!({ "dm:bob": 1000, "srv1:chan1": 500 }));

    // Устройство с устаревшей отметкой не откатывает «прочитано» назад: в ответе —
    // серверное значение, по которому клиент поднимет своё.
    let (status, body) = put(&app, &alice, json!({ "dm:bob": 400, "srv1:chan1": 900 })).await;
    assert_eq!(status, 200);
    assert_eq!(body["marks"], json!({ "dm:bob": 1000, "srv1:chan1": 900 }));

    assert_eq!(
        get(&app, &alice).await["marks"],
        json!({ "dm:bob": 1000, "srv1:chan1": 900 })
    );
}

#[tokio::test]
async fn accounts_are_isolated() {
    let app = spawn_app().await;
    let alice = register_user(&app, "alice", "hunter22").await;
    let bob = register_user(&app, "bob", "hunter22").await;

    put(&app, &alice, json!({ "dm:carol": 1000 })).await;
    assert_eq!(get(&app, &bob).await["marks"], json!({}));
}

#[tokio::test]
async fn rejects_nonsense() {
    let app = spawn_app().await;
    let alice = register_user(&app, "alice", "hunter22").await;

    let bad = [
        json!({ "": 1 }),                       // пустой ключ
        json!({ "k".repeat(161): 1 }),          // ключ длиннее 160
        json!({ "dm:bob": "5" }),               // не число
        json!({ "dm:bob": 0 }),                 // не положительное
        json!({ "dm:bob": -3 }),                // отрицательное
        json!({ "dm:bob": 1.5 }),               // не целое
    ];
    for marks in bad {
        let (status, _) = put(&app, &alice, marks.clone()).await;
        assert_eq!(status, 400, "должно отклоняться: {marks}");
    }

    let resp = app
        .http
        .put(app.url("/api/read-marks"))
        .header("Authorization", alice.auth_header())
        .json(&json!({ "marks": [1, 2] }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 400);

    assert_eq!(get(&app, &alice).await["marks"], json!({}));
}

#[tokio::test]
async fn future_marks_are_clamped() {
    let app = spawn_app().await;
    let alice = register_user(&app, "alice", "hunter22").await;

    // Метка из далёкого будущего не должна «заморозить» переписку: позже придёт
    // обычное время, и оно обязано перебить хотя бы потолок.
    let far = chrono::Utc::now().timestamp_millis() + 10 * 24 * 3600 * 1000;
    let (status, body) = put(&app, &alice, json!({ "dm:bob": far })).await;
    assert_eq!(status, 200);
    let stored = body["marks"]["dm:bob"].as_i64().unwrap();
    assert!(stored < far, "метка из будущего должна быть урезана");
}

#[tokio::test]
async fn put_size_is_capped() {
    let app = spawn_app().await;
    let alice = register_user(&app, "alice", "hunter22").await;

    let mut marks = serde_json::Map::new();
    for i in 0..501 {
        marks.insert(format!("dm:u{i}"), json!(10));
    }
    let (status, _) = put(&app, &alice, Value::Object(marks)).await;
    assert_eq!(status, 413);
    assert_eq!(get(&app, &alice).await["marks"], json!({}));
}
