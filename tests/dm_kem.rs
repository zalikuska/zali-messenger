//! Выводимые ключи личных переписок: шифротексты ML-KEM на пару версий
//! (server/src/dm_kem.rs, docs/DM_DERIVED_KEYS.md).

mod common;

use base64::Engine as _;
use common::{spawn_app, TestApp};
use serde_json::{json, Value};

const SALT: &str = "AAECAwQFBgcICQoLDA0ODw";

fn auth_key(byte: u8) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([byte; 32])
}

fn ciphertext(byte: u8) -> String {
    base64::engine::general_purpose::STANDARD.encode([byte; 1088])
}

async fn register_derived(app: &TestApp, username: &str, byte: u8) -> String {
    let account = json!({
        "publicKey": { "version": 1, "ecdh": {"kty": "EC"}, "mlkem": "ek", "sig": {"kty": "EC"}, "prevSig": null },
        "bundle": "bundle-v1",
        "wrapVault": "wrap-vault",
        "expectedRevision": 0,
    });
    let resp = app.http.post(app.url("/api/auth/register"))
        .json(&json!({ "username": username, "password": auth_key(byte), "authScheme": "derived-v1",
                       "kdf": { "salt": SALT, "m": 65536, "t": 3, "p": 1 }, "account": account }))
        .send().await.unwrap();
    assert_eq!(resp.status(), 201);
    resp.json::<Value>().await.unwrap()["token"].as_str().unwrap().to_string()
}

async fn put(app: &TestApp, token: &str, body: Value) -> reqwest::StatusCode {
    app.http.put(app.url("/api/dm-kem")).bearer_auth(token).json(&body).send().await.unwrap().status()
}

async fn list(app: &TestApp, token: &str, sender: Option<&str>) -> Vec<Value> {
    let path = match sender {
        Some(s) => format!("/api/dm-kem?sender={s}"),
        None => "/api/dm-kem".to_string(),
    };
    let body: Value = app.http.get(app.url(&path)).bearer_auth(token).send().await.unwrap().json().await.unwrap();
    body["items"].as_array().cloned().unwrap_or_default()
}

#[tokio::test]
async fn dm_kem_is_idempotent_scoped_to_recipient_and_validated() {
    let app = spawn_app().await;
    let alice = register_derived(&app, "alice", 1).await;
    let bob = register_derived(&app, "bob", 2).await;
    let carol = register_derived(&app, "carol", 3).await;

    let row = json!({ "recipient": "Bob", "senderVersion": 1, "recipientVersion": 1, "ciphertext": ciphertext(7) });
    assert_eq!(put(&app, &alice, row.clone()).await, 200);
    // Другое устройство Алисы пишет те же байты — не ошибка.
    assert_eq!(put(&app, &alice, row.clone()).await, 200);
    // Другие байты на ту же пару версий — конфликт.
    let forged = json!({ "recipient": "bob", "senderVersion": 1, "recipientVersion": 1, "ciphertext": ciphertext(8) });
    assert_eq!(put(&app, &alice, forged).await, 409);
    // Несуществующая версия ключа и неверная длина — отказ.
    let bad_version = json!({ "recipient": "bob", "senderVersion": 2, "recipientVersion": 1, "ciphertext": ciphertext(7) });
    assert_eq!(put(&app, &alice, bad_version).await, 409);
    let short = json!({ "recipient": "bob", "senderVersion": 1, "recipientVersion": 1,
                        "ciphertext": base64::engine::general_purpose::STANDARD.encode([1u8; 100]) });
    assert_eq!(put(&app, &alice, short).await, 400);

    let for_bob = list(&app, &bob, Some("alice")).await;
    assert_eq!(for_bob.len(), 1);
    assert_eq!(for_bob[0]["sender"], "alice");
    assert_eq!(for_bob[0]["senderVersion"], 1);
    assert_eq!(for_bob[0]["recipientVersion"], 1);
    assert_eq!(for_bob[0]["ciphertext"], ciphertext(7));
    assert_eq!(list(&app, &bob, None).await.len(), 1);
    // Шифротекст видит только адресат.
    assert!(list(&app, &carol, Some("alice")).await.is_empty());
    assert!(list(&app, &alice, Some("alice")).await.is_empty());
}

#[tokio::test]
async fn capabilities_are_replaced_and_shown_in_account_keys() {
    let app = spawn_app().await;
    let alice = register_derived(&app, "alice", 1).await;
    let bob = register_derived(&app, "bob", 2).await;

    let caps = |token: String| {
        let app = &app;
        async move {
            let body: Value = app.http.get(app.url("/api/users/alice/account-keys")).bearer_auth(token)
                .send().await.unwrap().json().await.unwrap();
            body["capabilities"].as_array().cloned().unwrap_or_default()
        }
    };
    // Клиент 0.2b100–0.2b106: ключ аккаунта есть, флага нет.
    assert!(caps(bob.clone()).await.is_empty());

    let put_caps = |token: &str, body: Value| {
        let req = app.http.put(app.url("/api/account/capabilities")).bearer_auth(token).json(&body);
        async move { req.send().await.unwrap().status() }
    };
    assert_eq!(put_caps(&alice, json!({ "capabilities": ["dm-derived-v1", "dm-derived-v1"] })).await, 200);
    assert_eq!(caps(bob.clone()).await, vec![json!("dm-derived-v1")]);
    // Набор заменяется целиком.
    assert_eq!(put_caps(&alice, json!({ "capabilities": [] })).await, 200);
    assert!(caps(bob.clone()).await.is_empty());
    // Мусор не пишется.
    assert_eq!(put_caps(&alice, json!({ "capabilities": ["DM derived"] })).await, 400);
}

#[tokio::test]
async fn dm_kem_push_reaches_mixed_case_username() {
    use futures_util::StreamExt;
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;

    let app = spawn_app().await;
    let alice = register_derived(&app, "alice", 1).await;
    let bob = register_derived(&app, "BobCase", 2).await;

    let mut request = app.ws_url("/ws").into_client_request().unwrap();
    request.headers_mut().insert("Authorization", format!("Bearer {bob}").parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.expect("ws connect");

    let row = json!({ "recipient": "bobcase", "senderVersion": 1, "recipientVersion": 1, "ciphertext": ciphertext(9) });
    assert_eq!(put(&app, &alice, row).await, 200);

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    let mut got = false;
    while let Ok(Some(Ok(frame))) = tokio::time::timeout_at(deadline, ws.next()).await {
        if let Ok(text) = frame.into_text() {
            if let Ok(value) = serde_json::from_str::<Value>(&text) {
                if value["type"] == "dm_kem_available" {
                    assert_eq!(value["sender"], "alice");
                    got = true;
                    break;
                }
            }
        }
    }
    assert!(got, "dm_kem_available не дошёл до BobCase");
}
