//! Галочки пользователей и серверов (`/api/badges`, `/api/admin/badges`):
//! выдаёт только оператор, справочник публичный, два уровня, снятие, проверка субъекта.

mod common;

use common::{register_user, spawn_app_with_admin_token, RegisteredUser, TestApp};
use serde_json::{json, Value};

const TOKEN: &str = "badge-operator-token-0000000000000000";

async fn grant(app: &TestApp, token: Option<&str>, body: Value) -> (u16, Value) {
    let mut req = app.http.put(app.url("/api/admin/badges")).json(&body);
    if let Some(token) = token {
        req = req.header("Authorization", format!("Bearer {token}"));
    }
    let resp = req.send().await.unwrap();
    let status = resp.status().as_u16();
    (status, resp.json().await.unwrap_or(Value::Null))
}

async fn directory(app: &TestApp) -> Value {
    let resp = app.http.get(app.url("/api/badges")).send().await.unwrap();
    assert_eq!(resp.status(), 200, "справочник публичный — без токена");
    resp.json().await.unwrap()
}

async fn create_server(app: &TestApp, owner: &RegisteredUser, name: &str) -> String {
    let resp = app
        .http
        .post(app.url("/api/servers"))
        .header("Authorization", owner.auth_header())
        .json(&json!({ "name": name, "is_public": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    let body: Value = resp.json().await.unwrap();
    body["id"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn only_the_operator_can_grant_and_a_user_cannot_badge_themselves() {
    let app = spawn_app_with_admin_token(TOKEN).await;
    let alice = register_user(&app, "alice", "password-alice-1").await;

    let body = json!({ "kind": "user", "subject": "alice", "tier": "verified" });
    assert_eq!(grant(&app, None, body.clone()).await.0, 403, "без токена");
    assert_eq!(grant(&app, Some("wrong"), body.clone()).await.0, 403, "чужой токен");
    // Токен пользователя — не токен оператора.
    assert_eq!(grant(&app, Some(&alice.token), body).await.0, 403);
    assert_eq!(directory(&app).await["users"], json!({}));
}

#[tokio::test]
async fn two_tiers_for_users_and_servers_show_up_in_the_public_directory() {
    let app = spawn_app_with_admin_token(TOKEN).await;
    let alice = register_user(&app, "Alice", "password-alice-1").await;
    register_user(&app, "bob", "password-bob-1").await;
    let server_id = create_server(&app, &alice, "Zali Dev").await;

    assert_eq!(grant(&app, Some(TOKEN), json!({ "kind": "user", "subject": "ALICE", "tier": "developer" })).await.0, 200);
    assert_eq!(grant(&app, Some(TOKEN), json!({ "kind": "user", "subject": "bob", "tier": "verified" })).await.0, 200);
    let (status, dir) = grant(&app, Some(TOKEN), json!({ "kind": "server", "subject": server_id, "tier": "verified" })).await;
    assert_eq!(status, 200);
    // Ответ выдачи — уже обновлённый справочник.
    assert_eq!(dir["servers"][&server_id], "verified");

    let dir = directory(&app).await;
    // Ключ пользователя — нижний регистр, как бы ни написал оператор.
    assert_eq!(dir["users"]["alice"], "developer");
    assert_eq!(dir["users"]["bob"], "verified");
    assert_eq!(dir["servers"][&server_id], "verified");

    // Повторная выдача меняет уровень, а не плодит записи.
    grant(&app, Some(TOKEN), json!({ "kind": "user", "subject": "bob", "tier": "developer" })).await;
    assert_eq!(directory(&app).await["users"]["bob"], "developer");
}

#[tokio::test]
async fn null_tier_removes_the_badge() {
    let app = spawn_app_with_admin_token(TOKEN).await;
    register_user(&app, "carol", "password-carol-1").await;
    grant(&app, Some(TOKEN), json!({ "kind": "user", "subject": "carol", "tier": "verified" })).await;
    assert_eq!(directory(&app).await["users"]["carol"], "verified");

    assert_eq!(grant(&app, Some(TOKEN), json!({ "kind": "user", "subject": "carol", "tier": null })).await.0, 200);
    assert_eq!(directory(&app).await["users"], json!({}));
    // Снять то, чего нет, — не ошибка.
    assert_eq!(grant(&app, Some(TOKEN), json!({ "kind": "user", "subject": "carol" })).await.0, 200);
}

#[tokio::test]
async fn unknown_subject_kind_or_tier_is_refused() {
    let app = spawn_app_with_admin_token(TOKEN).await;
    register_user(&app, "dave", "password-dave-1").await;

    assert_eq!(grant(&app, Some(TOKEN), json!({ "kind": "user", "subject": "nobody", "tier": "verified" })).await.0, 404);
    assert_eq!(grant(&app, Some(TOKEN), json!({ "kind": "server", "subject": "no-such-server", "tier": "verified" })).await.0, 404);
    assert_eq!(grant(&app, Some(TOKEN), json!({ "kind": "channel", "subject": "dave", "tier": "verified" })).await.0, 400);
    assert_eq!(grant(&app, Some(TOKEN), json!({ "kind": "user", "subject": "dave", "tier": "gold" })).await.0, 400);
    assert_eq!(grant(&app, Some(TOKEN), json!({ "kind": "user", "subject": "  ", "tier": "verified" })).await.0, 400);
    assert_eq!(directory(&app).await["users"], json!({}));
}
