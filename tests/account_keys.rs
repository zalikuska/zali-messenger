//! Вход без пароля на сервере и ключ аккаунта (server/src/account_keys.rs,
//! docs/ACCOUNT_KEYS_PLAN.md): параметры до входа, переход, вход ключом, смена
//! пароля, связка с ревизией, версии открытого ключа, конверты аккаунту.

mod common;

use common::{register_user, spawn_app, TestApp};
use serde_json::{json, Value};

const SALT: &str = "AAECAwQFBgcICQoLDA0ODw"; // 16 байт base64url
const SALT2: &str = "EBESExQVFhcYGRobHB0eHw";

fn auth_key(byte: u8) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([byte; 32])
}

fn kdf(salt: &str) -> Value {
    json!({ "salt": salt, "m": 65536, "t": 3, "p": 1 })
}

fn public_key(version: i64) -> Value {
    json!({ "version": version, "ecdh": {"kty": "EC"}, "mlkem": "ek", "sig": {"kty": "EC"}, "prevSig": null })
}

fn account(version: i64, expected: i64) -> Value {
    json!({
        "publicKey": public_key(version),
        "bundle": format!("bundle-v{version}"),
        "wrapVault": "wrap-vault",
        "expectedRevision": expected,
    })
}

async fn params(app: &TestApp, username: &str) -> Value {
    app.http
        .get(app.url(&format!("/api/auth/params?username={username}")))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

async fn login(app: &TestApp, username: &str, password: &str, scheme: Option<&str>) -> reqwest::Response {
    let mut body = json!({ "username": username, "password": password });
    if let Some(scheme) = scheme {
        body["authScheme"] = json!(scheme);
    }
    app.http.post(app.url("/api/auth/login")).json(&body).send().await.unwrap()
}

async fn upgrade(app: &TestApp, token: &str, password: &str, key: &str, account: Value) -> reqwest::Response {
    app.http
        .post(app.url("/api/auth/upgrade"))
        .bearer_auth(token)
        .json(&json!({ "password": password, "authKey": key, "kdf": kdf(SALT), "account": account }))
        .send()
        .await
        .unwrap()
}

#[tokio::test]
async fn unknown_username_gets_plausible_stable_params() {
    let app = spawn_app().await;
    let a = params(&app, "nobody_here").await;
    let b = params(&app, "Nobody_Here").await;
    assert_eq!(a["scheme"], "derived-v1");
    assert_eq!(a["m"], 65536);
    assert_eq!(a["salt"], b["salt"], "соль фиктивного логина стабильна и без учёта регистра");
    assert_ne!(a["salt"], params(&app, "someone_else").await["salt"]);
}

#[tokio::test]
async fn upgrade_switches_login_to_auth_key_and_keeps_sessions() {
    let app = spawn_app().await;
    let user = register_user(&app, "alice", "hunter2222").await;
    assert_eq!(params(&app, "alice").await["scheme"], "password");

    // Неверный пароль — отказ и ничего не записано.
    assert_eq!(upgrade(&app, &user.token, "wrong-pass", &auth_key(1), account(1, 0)).await.status(), 403);
    // Связка без ключа — откат всего перехода.
    let bad = json!({ "bundle": "x", "wrapVault": "y", "expectedRevision": 0 });
    assert_eq!(upgrade(&app, &user.token, "hunter2222", &auth_key(1), bad).await.status(), 400);
    assert_eq!(params(&app, "alice").await["scheme"], "password");
    assert_eq!(login(&app, "alice", "hunter2222", None).await.status(), 200);

    let resp = upgrade(&app, &user.token, "hunter2222", &auth_key(1), account(1, 0)).await;
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["revision"], 1);
    assert_eq!(body["keyVersion"], 1);

    let p = params(&app, "alice").await;
    assert_eq!(p["scheme"], "derived-v1");
    assert_eq!(p["salt"], SALT);
    assert_eq!(p["t"], 3);

    // Прежний токен жив: переход не повышает token_version.
    let me = app.http.get(app.url("/api/auth/me")).bearer_auth(&user.token).send().await.unwrap();
    assert_eq!(me.status(), 200);

    // Старый клиент — 426, а не «неверный пароль»; пароль больше не подходит вовсе.
    assert_eq!(login(&app, "alice", "hunter2222", None).await.status(), 426);
    assert_eq!(login(&app, "alice", "hunter2222", Some("derived-v1")).await.status(), 401);
    assert_eq!(login(&app, "alice", &auth_key(2), Some("derived-v1")).await.status(), 401);
    assert_eq!(login(&app, "alice", &auth_key(1), Some("derived-v1")).await.status(), 200);

    // Повторный переход — конфликт.
    assert_eq!(upgrade(&app, &user.token, "hunter2222", &auth_key(1), account(1, 0)).await.status(), 409);
}

#[tokio::test]
async fn derived_registration_bundle_revisions_and_key_versions() {
    let app = spawn_app().await;
    // Без ключа аккаунта derived-регистрация не проходит.
    let resp = app.http.post(app.url("/api/auth/register"))
        .json(&json!({ "username": "bob", "password": auth_key(7), "authScheme": "derived-v1", "kdf": kdf(SALT) }))
        .send().await.unwrap();
    assert_eq!(resp.status(), 400);
    // Слабые параметры сервер не принимает.
    let resp = app.http.post(app.url("/api/auth/register"))
        .json(&json!({ "username": "bob", "password": auth_key(7), "authScheme": "derived-v1",
                       "kdf": { "salt": SALT, "m": 1024, "t": 1, "p": 1 }, "account": account(1, 0) }))
        .send().await.unwrap();
    assert_eq!(resp.status(), 400);

    let resp = app.http.post(app.url("/api/auth/register"))
        .json(&json!({ "username": "bob", "password": auth_key(7), "authScheme": "derived-v1",
                       "kdf": kdf(SALT), "account": account(1, 0) }))
        .send().await.unwrap();
    assert_eq!(resp.status(), 201);
    let token = resp.json::<Value>().await.unwrap()["token"].as_str().unwrap().to_string();
    assert_eq!(params(&app, "bob").await["salt"], SALT);

    let bundle: Value = app.http.get(app.url("/api/account/key-bundle")).bearer_auth(&token)
        .send().await.unwrap().json().await.unwrap();
    assert_eq!(bundle["revision"], 1);
    assert_eq!(bundle["bundle"], "bundle-v1");

    // Ревизия: устаревшая — 409, вслепую — 409, верная — +1.
    let put = |body: Value| {
        let app = &app;
        let token = token.clone();
        async move { app.http.put(app.url("/api/account/key-bundle")).bearer_auth(token).json(&body).send().await.unwrap() }
    };
    assert_eq!(put(json!({ "wrapRecovery": "rec", "expectedRevision": 0 })).await.status(), 409);
    assert_eq!(put(json!({ "wrapRecovery": "rec" })).await.status(), 409);
    assert_eq!(put(json!({ "wrapRecovery": "rec", "expectedRevision": 1 })).await.status(), 200);
    // Новая версия ключа — только следующая и только со связкой.
    assert_eq!(put(account(3, 2)).await.status(), 400);
    assert_eq!(put(json!({ "publicKey": public_key(2), "expectedRevision": 2 })).await.status(), 400);
    let resp = put(account(2, 2)).await;
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.json::<Value>().await.unwrap()["keyVersion"], 2);

    let bundle: Value = app.http.get(app.url("/api/account/key-bundle")).bearer_auth(&token)
        .send().await.unwrap().json().await.unwrap();
    assert_eq!(bundle["wrapRecovery"], "rec", "ключ восстановления переживает ротацию");
    assert_eq!(bundle["keyVersion"], 2);

    let viewer = register_user(&app, "carol", "hunter2222").await;
    let keys: Value = app.http.get(app.url("/api/users/BOB/account-keys")).bearer_auth(&viewer.token)
        .send().await.unwrap().json().await.unwrap();
    assert_eq!(keys["owner"], "bob");
    assert_eq!(keys["keys"].as_array().unwrap().len(), 2);
    assert_eq!(keys["keys"][1]["publicKey"]["version"], 2);

    // Аккаунту со схемой `password` связку не положить.
    let resp = app.http.put(app.url("/api/account/key-bundle")).bearer_auth(&viewer.token)
        .json(&account(1, 0)).send().await.unwrap();
    assert_eq!(resp.status(), 409);
}

#[tokio::test]
async fn derived_password_change_requires_new_salt_and_rewrapped_bundle() {
    let app = spawn_app().await;
    let user = register_user(&app, "dave", "hunter2222").await;
    assert_eq!(upgrade(&app, &user.token, "hunter2222", &auth_key(1), account(1, 0)).await.status(), 200);

    let change = |body: Value| {
        let app = &app;
        let token = user.token.clone();
        async move { app.http.post(app.url("/api/auth/password")).bearer_auth(token).json(&body).send().await.unwrap() }
    };
    // Как старый клиент — 426.
    assert_eq!(change(json!({ "currentPassword": auth_key(1), "newPassword": auth_key(2) })).await.status(), 426);
    // Без перезавёрнутой связки — отказ.
    assert_eq!(change(json!({ "currentPassword": auth_key(1), "newPassword": auth_key(2), "kdf": kdf(SALT2),
                             "account": { "expectedRevision": 1 } })).await.status(), 400);
    let resp = change(json!({ "currentPassword": auth_key(1), "newPassword": auth_key(2), "kdf": kdf(SALT2),
                             "account": { "wrapVault": "wrap-2", "expectedRevision": 1 } })).await;
    assert_eq!(resp.status(), 200);
    assert_eq!(params(&app, "dave").await["salt"], SALT2);
    assert_eq!(login(&app, "dave", &auth_key(1), Some("derived-v1")).await.status(), 401);
    let resp = login(&app, "dave", &auth_key(2), Some("derived-v1")).await;
    assert_eq!(resp.status(), 200);
    let token = resp.json::<Value>().await.unwrap()["token"].as_str().unwrap().to_string();
    let bundle: Value = app.http.get(app.url("/api/account/key-bundle")).bearer_auth(&token)
        .send().await.unwrap().json().await.unwrap();
    assert_eq!(bundle["wrapVault"], "wrap-2");
    assert_eq!(bundle["revision"], 2);
}

#[tokio::test]
async fn account_envelopes_need_a_key_and_reach_only_new_clients() {
    let app = spawn_app().await;
    let erin = register_user(&app, "erin", "hunter2222").await;
    let frank = register_user(&app, "frank", "hunter2222").await;
    let envelope = |token: String, to: &'static str| {
        let app = &app;
        async move {
            app.http.post(app.url("/api/key-envelopes")).bearer_auth(token)
                .json(&json!({ "recipient": to, "scope": "dm:erin:frank", "recipientDeviceId": "account",
                               "senderDeviceId": "phone", "keyId": "k1", "encryptedKey": "x".repeat(64) }))
                .send().await.unwrap()
        }
    };
    assert_eq!(envelope(erin.token.clone(), "frank").await.status(), 404, "у frank нет ключа аккаунта");
    assert_eq!(upgrade(&app, &frank.token, "hunter2222", &auth_key(3), account(1, 0)).await.status(), 200);
    assert_eq!(envelope(erin.token.clone(), "frank").await.status(), 200);
    // Свой конверт с тем же key_id — отдельная строка, а не тихий отказ upsert'а.
    assert_eq!(envelope(frank.token.clone(), "frank").await.status(), 200);

    let fetch = |q: &'static str| {
        let app = &app;
        let token = frank.token.clone();
        async move {
            app.http.get(app.url(&format!("/api/key-envelopes?deviceId=laptop{q}"))).bearer_auth(token)
                .send().await.unwrap().json::<Value>().await.unwrap()
        }
    };
    assert_eq!(fetch("").await.as_array().unwrap().len(), 0, "старый клиент конвертов аккаунту не видит");
    let rows = fetch("&account=1").await;
    let rows = rows.as_array().unwrap();
    assert_eq!(rows.len(), 2);
    let senders: Vec<&str> = rows.iter().map(|r| r["senderDeviceId"].as_str().unwrap()).collect();
    assert!(senders.contains(&"account:erin") && senders.contains(&"account:frank"), "{senders:?}");
}

#[tokio::test]
async fn params_limit_is_per_address_not_per_login() {
    // Лимит по логину без авторизации позволял кому угодно не пустить человека во
    // вход: хватало исчерпать счётчик его логина. Теперь счётчик — у адреса.
    std::env::set_var("TRUSTED_PROXY_MODE", "1");
    let app = spawn_app().await;
    let ask = |ip: &'static str| {
        let req = app
            .http
            .get(app.url("/api/auth/params?username=victim"))
            .header("X-Real-IP", ip);
        async move { req.send().await.unwrap().status().as_u16() }
    };
    let mut limited = false;
    for _ in 0..130 {
        if ask("203.0.113.5").await == 429 {
            limited = true;
            break;
        }
    }
    assert!(limited, "один адрес упирается в лимит");
    assert_eq!(ask("203.0.113.6").await, 200, "с другого адреса тот же логин спрашивается");
}

#[tokio::test]
async fn concurrent_bundle_writes_conflict_instead_of_failing() {
    let app = spawn_app().await;
    let resp = app
        .http
        .post(app.url("/api/auth/register"))
        .json(&json!({
            "username": "carol", "password": auth_key(7), "authScheme": "derived-v1",
            "kdf": kdf(SALT), "account": account(1, 0),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    let token = resp.json::<Value>().await.unwrap()["token"].as_str().unwrap().to_string();
    let put = |wrap: &'static str| {
        let req = app
            .http
            .put(app.url("/api/account/key-bundle"))
            .bearer_auth(&token)
            .json(&json!({ "wrapVault": wrap, "expectedRevision": 1 }));
        async move { req.send().await.unwrap().status().as_u16() }
    };
    for round in 0..5 {
        let current: Value = app
            .http
            .get(app.url("/api/account/key-bundle"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let expected = current["revision"].as_i64().unwrap();
        let mk = |wrap: String| {
            let req = app
                .http
                .put(app.url("/api/account/key-bundle"))
                .bearer_auth(&token)
                .json(&json!({ "wrapVault": wrap, "expectedRevision": expected }));
            async move { req.send().await.unwrap().status().as_u16() }
        };
        let (a, b) = tokio::join!(mk(format!("a{round}")), mk(format!("b{round}")));
        let mut got = [a, b];
        got.sort();
        assert_eq!(got, [200, 409], "ровно одна запись проходит, вторая — конфликт (раунд {round})");
    }
    // Устаревшая ревизия — тоже 409.
    assert_eq!(put("stale").await, 409);
}
