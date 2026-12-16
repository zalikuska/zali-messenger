//! Плитки хаба — против настоящего сервера (см. tests/common/mod.rs).
//!
//! Стережётся: читают все (и без входа), пишет только оператор; в плитку нельзя
//! положить ни чужую ссылку, ни не-картинку; закончившееся событие не отдаётся.

mod common;

use common::{spawn_app_with_admin_token, TestApp};
use reqwest::Method;
use serde_json::{json, Value};

const TOKEN: &str = "operator-token-for-hub-tests";
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n-not-a-real-image-but-a-png-header";

async fn publish(app: &TestApp, token: Option<&str>, body: Value) -> (u16, String) {
    let mut request = app.http.request(Method::PUT, app.url("/api/hub")).json(&body);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.unwrap();
    (response.status().as_u16(), response.text().await.unwrap_or_default())
}

async fn upload(app: &TestApp, token: &str, bytes: &[u8]) -> (u16, Value) {
    let response = app
        .http
        .post(app.url("/api/hub/media"))
        .bearer_auth(token)
        .body(bytes.to_vec())
        .send()
        .await
        .unwrap();
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

async fn hub(app: &TestApp) -> Value {
    let response = app.http.get(app.url("/api/hub")).send().await.unwrap();
    assert_eq!(response.status().as_u16(), 200);
    response.json().await.unwrap()
}

#[tokio::test]
async fn anyone_reads_but_only_the_operator_publishes() {
    let app = spawn_app_with_admin_token(TOKEN).await;
    assert_eq!(hub(&app).await, json!({}));

    let event = json!({ "event": { "title": "Турнир", "until": "2099-01-01T00:00:00Z" } });
    assert_eq!(publish(&app, None, event.clone()).await.0, 403);
    assert_eq!(publish(&app, Some("wrong"), event.clone()).await.0, 403);
    assert_eq!(upload(&app, "wrong", PNG).await.0, 403);
    assert_eq!(hub(&app).await, json!({}));

    assert_eq!(publish(&app, Some(TOKEN), event).await.0, 204);
    assert_eq!(hub(&app).await["event"]["title"], "Турнир");

    assert_eq!(publish(&app, Some(TOKEN), json!({})).await.0, 204);
    assert_eq!(hub(&app).await, json!({}));
}

#[tokio::test]
async fn pictures_are_uploaded_first_and_served_back() {
    let app = spawn_app_with_admin_token(TOKEN).await;
    assert_eq!(upload(&app, TOKEN, b"<svg onload=alert(1)>").await.0, 400);
    let (status, body) = upload(&app, TOKEN, PNG).await;
    assert_eq!(status, 200);
    let file = body["file"].as_str().unwrap().to_string();
    assert!(file.ends_with(".png"), "{file}");

    let served = app.http.get(app.url(&format!("/hub-media/{file}"))).send().await.unwrap();
    assert_eq!(served.status().as_u16(), 200);
    assert_eq!(served.bytes().await.unwrap().as_ref(), PNG);

    let config = json!({
        "overrides": { "settings": { "title": "Профиль", "background": file } },
        "tiles": [{ "id": "news", "title": "Новости", "icon": file, "action": { "section": "support" } }],
    });
    let (status, text) = publish(&app, Some(TOKEN), config).await;
    assert_eq!(status, 204, "{text}");
    assert_eq!(hub(&app).await["tiles"][0]["id"], "news");
}

#[tokio::test]
async fn foreign_links_and_broken_config_are_refused() {
    let app = spawn_app_with_admin_token(TOKEN).await;
    let tile = |extra: Value| {
        let mut tile = json!({ "id": "t", "title": "Плитка" });
        tile.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        json!({ "tiles": [tile] })
    };
    let missing = format!("{}.png", "a".repeat(64));
    for bad in [
        tile(json!({ "background": "https://example.org/x.png" })),
        tile(json!({ "icon": "https://example.org/x.png" })),
        tile(json!({ "background": "../zali_messenger.db" })),
        tile(json!({ "background": missing })),
        tile(json!({ "url": "https://example.org" })),
        tile(json!({ "action": { "section": "https://example.org" } })),
        tile(json!({ "action": { "section": "bug", "addon": "x" } })),
        tile(json!({ "title": "" })),
        json!({ "overrides": { "nope": { "title": "x" } } }),
        json!({ "event": { "title": "Без конца" } }),
        json!({ "event": { "title": "x", "from": "2099-02-01T00:00:00Z", "until": "2099-01-01T00:00:00Z" } }),
        json!({ "tiles": [{ "id": "a", "title": "1" }, { "id": "a", "title": "2" }] }),
    ] {
        let (status, _) = publish(&app, Some(TOKEN), bad.clone()).await;
        assert_eq!(status, 400, "{bad}");
    }
    assert_eq!(hub(&app).await, json!({}));
}

#[tokio::test]
async fn finished_events_and_tiles_are_not_served() {
    let app = spawn_app_with_admin_token(TOKEN).await;
    let config = json!({
        "event": { "title": "Прошло", "until": "2001-01-01T00:00:00Z" },
        "tiles": [
            { "id": "old", "title": "Старое", "until": "2001-01-01T00:00:00Z" },
            { "id": "live", "title": "Живое", "until": "2099-01-01T00:00:00Z" },
        ],
    });
    assert_eq!(publish(&app, Some(TOKEN), config).await.0, 204);
    let served = hub(&app).await;
    assert!(served.get("event").is_none(), "{served}");
    assert_eq!(served["tiles"].as_array().unwrap().len(), 1);
    assert_eq!(served["tiles"][0]["id"], "live");
}
