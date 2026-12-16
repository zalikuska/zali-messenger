//! События хаба с пакетом (`/api/hub/pack`, `/api/events/*`) — против настоящего
//! сервера.
//!
//! Стережётся: пакет загружает только оператор и только официально подписанный,
//! нетронутый и без лишних разрешений; объявить можно лишь загруженное; сеть
//! события живёт только пока оно идёт.

mod common;

use base64::Engine;
use common::{register_user, spawn_app_with_admin_token, RegisteredUser, TestApp};
use futures_util::StreamExt;
use openssl::{ec::EcKey, ecdsa::EcdsaSig, hash::{hash, MessageDigest}};
use reqwest::Method;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

const TOKEN: &str = "operator-token-for-event-tests";
const ID: &str = "org.zalikus.event.test";
const TEST_PEM: &str = "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIBCXHEzrDDQR50ht3jb5IIAYKNY9BB678l7vG5G4iL4IoAoGCCqGSM49\nAwEHoUQDQgAEamDET4L1/slDaWLJ5qCgPvEPiyrr4d/gSeGChWTHBIuRXl1nFc1K\nV/vruZwV98OSTH3I4rsBLe9RUnxtFkcUgw==\n-----END EC PRIVATE KEY-----\n"; // gitleaks:allow — тестовый ключ, не официальный
const TEST_PUBLIC: &str = "BGpgxE+C9f7JQ2liyeagoD7xD4sq6+Hf4EnhgoVkxwSLkV5dZxXNSlf767mcFffDkkx9yOK7AS3vUVJ8bRZHFIM=";

fn b64() -> base64::engine::general_purpose::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

async fn app() -> TestApp {
    std::env::set_var("ZALI_ADDON_OFFICIAL_PUBKEY", TEST_PUBLIC);
    spawn_app_with_admin_token(TOKEN).await
}

/// Контейнер ZALIEXTN (docs/ADDONS.md §1), как в tests/addon_store.rs.
fn container(entries: &[(&str, Vec<u8>)]) -> Vec<u8> {
    let mut out = b"ZALIEXTN".to_vec();
    out.push(1);
    out.push(ID.len() as u8);
    out.extend_from_slice(ID.as_bytes());
    out.push(5);
    out.extend_from_slice(b"addon");
    out.push(0);
    out.extend_from_slice(&(entries.len() as u32).to_le_bytes());
    for (name, data) in entries {
        out.extend_from_slice(&(name.len() as u16).to_le_bytes());
        out.extend_from_slice(name.as_bytes());
        out.extend_from_slice(&(data.len() as u64).to_le_bytes());
        out.extend_from_slice(&(data.len() as u64).to_le_bytes());
        out.extend_from_slice(data);
    }
    out
}

fn content_digest(entries: &[(&str, Vec<u8>)]) -> String {
    let mut sorted: Vec<&(&str, Vec<u8>)> = entries.iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(b.0));
    let mut hasher = Sha256::new();
    hasher.update(b"zali-addon-content:v1\n");
    for (name, data) in sorted {
        hasher.update((name.len() as u32).to_be_bytes());
        hasher.update(name.as_bytes());
        hasher.update((data.len() as u64).to_be_bytes());
        hasher.update(data);
    }
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

struct Pack {
    kind: &'static str,
    permissions: Value,
    tamper: bool,
    signed: bool,
}

impl Default for Pack {
    fn default() -> Self {
        Pack { kind: "official", permissions: json!(["event"]), tamper: false, signed: true }
    }
}

impl Pack {
    fn build(&self, body: &str) -> Vec<u8> {
        let manifest = json!({
            "zaliAddon": 1, "id": ID, "name": "Тестовое событие", "version": "1.0.0",
            "entry": "index.html", "permissions": self.permissions,
        });
        let mut entries = vec![
            ("manifest.json", manifest.to_string().into_bytes()),
            ("index.html", format!("<h1>{body}</h1>").into_bytes()),
        ];
        if !self.signed {
            return container(&entries);
        }
        let digest = content_digest(&entries);
        let kind = self.kind;
        let signed_at = 1_700_000_000_000i64;
        let message = format!("zali-addon-sig:v1\n{kind}\n{ID}\n1.0.0\nops\n{digest}\n{signed_at}");
        let key = EcKey::private_key_from_pem(TEST_PEM.as_bytes()).unwrap();
        let sig = EcdsaSig::sign(&hash(MessageDigest::sha256(), message.as_bytes()).unwrap(), &key).unwrap();
        let mut raw = sig.r().to_vec_padded(32).unwrap();
        raw.extend(sig.s().to_vec_padded(32).unwrap());
        let signature = json!({
            "zaliSignature": 1, "kind": kind, "alg": "ES256", "publicKey": TEST_PUBLIC,
            "id": ID, "version": "1.0.0", "owner": "ops", "digest": digest,
            "signedAt": signed_at, "signature": b64().encode(raw),
        });
        if self.tamper {
            entries[1].1 = b"<script>evil()</script>".to_vec();
        }
        entries.push(("zali-signature.json", signature.to_string().into_bytes()));
        container(&entries)
    }
}

async fn upload(app: &TestApp, token: &str, bytes: Vec<u8>) -> (u16, String) {
    let response = app.http.post(app.url("/api/hub/pack")).bearer_auth(token).body(bytes).send().await.unwrap();
    (response.status().as_u16(), response.text().await.unwrap_or_default())
}

async fn publish(app: &TestApp, event: Value) -> u16 {
    app.http.put(app.url("/api/hub")).bearer_auth(TOKEN).json(&json!({ "event": event }))
        .send().await.unwrap().status().as_u16()
}

/// Загрузить пакет и объявить событие; возвращает описание пакета.
async fn launch(app: &TestApp, from: Option<&str>) -> Value {
    let (status, text) = upload(app, TOKEN, Pack::default().build("ok")).await;
    assert_eq!(status, 200, "{text}");
    let pack: Value = serde_json::from_str(&text).unwrap();
    let mut event = json!({ "title": "Салют", "until": "2099-01-01T00:00:00Z", "pack": pack });
    if let Some(from) = from {
        event["from"] = json!(from);
    }
    assert_eq!(publish(app, event).await, 204);
    pack
}

async fn call(app: &TestApp, user: &RegisteredUser, method: Method, path: &str, body: Option<Value>) -> (u16, Value) {
    let mut request = app.http.request(method, app.url(path)).header("Authorization", user.auth_header());
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.unwrap();
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

#[tokio::test]
async fn only_an_official_untampered_pack_with_harmless_permissions_is_accepted() {
    let app = app().await;
    assert_eq!(upload(&app, "wrong", Pack::default().build("x")).await.0, 403);
    let bad = [
        Pack { signed: false, ..Pack::default() },
        Pack { kind: "self", ..Pack::default() },
        Pack { tamper: true, ..Pack::default() },
        Pack { permissions: json!(["event", "process"]), ..Pack::default() },
        Pack { permissions: json!(["files"]), ..Pack::default() },
    ];
    for (index, pack) in bad.iter().enumerate() {
        let (status, text) = upload(&app, TOKEN, pack.build("x")).await;
        assert_eq!(status, 400, "случай {index}: {text}");
    }
    assert_eq!(upload(&app, TOKEN, vec![0; 12 * 1024 * 1024 + 1]).await.0, 413);

    // Объявить можно только то, что загружено, и ровно с теми же полями.
    let pack = launch(&app, None).await;
    for (field, value) in [("digest", json!("a".repeat(64))), ("version", json!("2.0.0")), ("size", json!(1))] {
        let mut wrong = pack.clone();
        wrong[field] = value;
        let event = json!({ "title": "x", "until": "2099-01-01T00:00:00Z", "pack": wrong });
        assert_eq!(publish(&app, event).await, 400, "{field}");
    }
}

#[tokio::test]
async fn the_pack_is_served_only_while_its_event_is_announced() {
    let app = app().await;
    let user = register_user(&app, "carol", "hunter2222").await;
    let pack = launch(&app, None).await;
    let path = format!("/api/hub/pack/{}", pack["digest"].as_str().unwrap());

    let (status, body) = call(&app, &user, Method::GET, &path, None).await;
    assert_eq!(status, 200);
    let bytes = b64().decode(body["fileBase64"].as_str().unwrap()).unwrap();
    assert_eq!(bytes.len() as u64, pack["size"].as_u64().unwrap());
    assert!(bytes.starts_with(b"ZALIEXTN"));

    assert_eq!(publish(&app, json!({ "title": "x", "until": "2001-01-01T00:00:00Z", "pack": pack })).await, 204);
    assert_eq!(call(&app, &user, Method::GET, &path, None).await.0, 404);
}

#[tokio::test]
async fn counters_messages_and_signals_reach_the_participants() {
    let app = app().await;
    let alice = register_user(&app, "alice", "hunter2222").await;
    let bob = register_user(&app, "bobby", "hunter2222").await;
    launch(&app, None).await;
    let route = |tail: &str| format!("/api/events/{ID}/{tail}");

    let mut request = app.ws_url("/ws").into_client_request().unwrap();
    request.headers_mut().insert("Authorization", bob.auth_header().parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.expect("ws");
    assert_eq!(call(&app, &bob, Method::POST, &route("join"), Some(json!({}))).await.0, 200);
    assert_eq!(call(&app, &alice, Method::POST, &route("join"), Some(json!({}))).await.1["online"], 2);

    let (status, body) = call(&app, &alice, Method::POST, &route("add"), Some(json!({ "key": "salvos", "n": 3 }))).await;
    assert_eq!(status, 200);
    assert_eq!(body["total"], 3);
    let (_, body) = call(&app, &bob, Method::POST, &route("add"), Some(json!({ "key": "salvos", "n": 2 }))).await;
    assert_eq!((body["total"].clone(), body["mine"].clone()), (json!(5), json!(2)));
    assert_eq!(call(&app, &alice, Method::POST, &route("send"), Some(json!({ "data": { "x": 1 } }))).await.0, 200);
    let signal = app.http.post(app.url(&route("signal"))).bearer_auth(TOKEN)
        .json(&json!({ "data": { "type": "finale" } })).send().await.unwrap();
    assert_eq!(signal.status().as_u16(), 200);

    let mut seen: Vec<Value> = Vec::new();
    while seen.len() < 3 {
        let frame = tokio::time::timeout(Duration::from_secs(5), socket.next()).await.expect("кадр").unwrap().unwrap();
        let Message::Text(text) = frame else { continue };
        let value: Value = serde_json::from_str(&text).unwrap();
        if value["type"].as_str().is_some_and(|t| t.starts_with("event_")) {
            seen.push(value);
        }
    }
    assert_eq!((seen[0]["type"].clone(), seen[0]["counters"]["salvos"].clone()), (json!("event_state"), json!(3)));
    assert_eq!((seen[1]["from"].clone(), seen[1]["data"]["x"].clone()), (json!("alice"), json!(1)));
    assert_eq!((seen[2]["from"].clone(), seen[2]["data"]["type"].clone()), (Value::Null, json!("finale")));

    let (_, state) = call(&app, &alice, Method::GET, &route("state?top=salvos"), None).await;
    assert_eq!(state["counters"]["salvos"], 5);
    assert_eq!(state["mine"]["salvos"], 3);
    assert_eq!(state["top"][0], json!({ "user": "alice", "value": 3 }));
}

#[tokio::test]
async fn limits_hold_and_nothing_works_outside_the_event() {
    let app = app().await;
    let user = register_user(&app, "carol", "hunter2222").await;
    let route = |tail: &str| format!("/api/events/{ID}/{tail}");
    let path = route("join");
    let join = || call(&app, &user, Method::POST, &path, Some(json!({})));
    assert_eq!(join().await.0, 404, "события ещё нет");
    launch(&app, Some("2098-01-01T00:00:00Z")).await;
    assert_eq!(join().await.0, 404, "ещё не началось");
    launch(&app, None).await;
    assert_eq!(join().await.0, 200);
    assert_eq!(call(&app, &user, Method::POST, "/api/events/org.zalikus.other/join", Some(json!({}))).await.0, 404);

    for bad in [json!({ "key": "Плохой ключ", "n": 1 }), json!({ "key": "a", "n": 0 }), json!({ "key": "a", "n": 1000 })] {
        assert_eq!(call(&app, &user, Method::POST, &route("add"), Some(bad.clone())).await.0, 400, "{bad}");
    }
    let big = json!({ "data": "x".repeat(3000) });
    assert_eq!(call(&app, &user, Method::POST, &route("send"), Some(big)).await.0, 413);
    let mut limited = false;
    for _ in 0..12 {
        limited |= call(&app, &user, Method::POST, &route("send"), Some(json!({ "data": 1 }))).await.0 == 429;
    }
    assert!(limited);
    let signal = app.http.post(app.url(&route("signal"))).header("Authorization", user.auth_header())
        .json(&json!({ "data": 1 })).send().await.unwrap();
    assert_eq!(signal.status().as_u16(), 403);

    assert_eq!(publish(&app, json!({ "title": "x", "until": "2001-01-01T00:00:00Z" })).await, 204);
    assert_eq!(join().await.0, 404, "событие кончилось");
}
