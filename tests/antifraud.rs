//! Антифрод (server/src/antifraud.rs): сигналы → приостановка через модерацию.
//!
//! Все тестовые клиенты ходят с 127.0.0.1, поэтому адрес у всех общий: тесты
//! проверяют сильные стороны (устройство, рассылка, обход блокировки новым
//! аккаунтом) и то, что без приостановленного рядом ничего не срабатывает.

mod common;

use common::{fake_zali_bytes, spawn_app_with_admin_token, RegisteredUser, TestApp};
use serde_json::{json, Value};

const ADMIN: &str = "antifraud-admin-token";

fn raise_registration_budget() {
    // Лимит регистраций на адрес (по умолчанию 10) мешает завести 17 тестовых людей.
    std::env::set_var("RATE_LIMIT_MAX_ATTEMPTS", "1000");
}

async fn register_with(app: &TestApp, name: &str, install: Option<&str>) -> RegisteredUser {
    let mut request = app
        .http
        .post(app.url("/api/auth/register"))
        .json(&json!({ "username": name, "password": "hunter22" }));
    if let Some(id) = install {
        request = request.header("X-Zali-Install-ID", id);
    }
    let response = request.send().await.unwrap();
    assert_eq!(response.status(), 201, "register {name}");
    let body: Value = response.json().await.unwrap();
    RegisteredUser { username: name.to_string(), token: body["token"].as_str().unwrap().to_string() }
}

async fn dm(app: &TestApp, from: &RegisteredUser, to: &str) -> reqwest::Response {
    let form = reqwest::multipart::Form::new()
        .text("sender", from.username.clone())
        .text("receiver", to.to_string())
        .part(
            "file",
            reqwest::multipart::Part::bytes(fake_zali_bytes())
                .file_name("msg.zali")
                .mime_str("application/octet-stream")
                .unwrap(),
        );
    app.http
        .post(app.url("/api/upload"))
        .header("Authorization", from.auth_header())
        .multipart(form)
        .send()
        .await
        .unwrap()
}

async fn standing(app: &TestApp, user: &RegisteredUser) -> Value {
    app.http
        .get(app.url("/api/moderation/standing"))
        .header("Authorization", user.auth_header())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

async fn overview(app: &TestApp) -> Value {
    app.http
        .get(app.url("/api/admin/antifraud"))
        .header("Authorization", format!("Bearer {ADMIN}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

fn signal_kinds(overview: &Value, user: &str) -> Vec<String> {
    overview["signals"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["username"] == user)
        .map(|s| s["kind"].as_str().unwrap().to_string())
        .collect()
}

/// Рассылка незнакомым: 25 разных людей, никто не ответил → приостановка (12 — сигнал, 25 — второй).
async fn spam_until_suspended(app: &TestApp, spammer: &RegisteredUser, prefix: &str) {
    for i in 0..26 {
        let name = format!("{prefix}{i}");
        register_with(app, &name, None).await;
        let response = dm(app, spammer, &name).await;
        if response.status() == 403 {
            // Порог взят раньше, чем разослали всем: дальше писать уже нельзя.
            break;
        }
        assert!(response.status().is_success(), "dm {name}: {}", response.status());
    }
}

#[tokio::test]
async fn mass_messaging_to_strangers_suspends_the_sender() {
    raise_registration_budget();
    let app = spawn_app_with_admin_token(ADMIN).await;
    let spammer = register_with(&app, "spammer", Some("ins_aaaaaaaaaaaaaaaaaaaa")).await;

    // До порога живой человек с кучей знакомых не страдает.
    for i in 0..10 {
        let name = format!("friend{i}");
        register_with(&app, &name, None).await;
        assert!(dm(&app, &spammer, &name).await.status().is_success());
    }
    assert_eq!(standing(&app, &spammer).await["level"], "ok");

    spam_until_suspended(&app, &spammer, "stranger").await;

    let s = standing(&app, &spammer).await;
    assert_eq!(s["level"], "suspended");
    assert_eq!(s["reviewPending"], false, "антифрод действует сразу, без ожидания проверки");
    assert_eq!(s["violations"][0]["title"], "Подозрительная активность");
    assert_eq!(s["violations"][0]["placeLabel"], "Автоматическая защита от мошенничества");
    assert_eq!(s["violations"][0]["antifraud"], true);
    assert_eq!(s["violations"][0]["tierTitle"], "Защитная приостановка");

    let blocked = dm(&app, &spammer, "friend0").await;
    assert_eq!(blocked.status(), 403);
    assert_eq!(blocked.text().await.unwrap(), "account_suspended");

    // Читать и обслуживать безопасность приостановленный по-прежнему может.
    let read = app
        .http
        .get(app.url("/api/moderation/standing"))
        .header("Authorization", spammer.auth_header())
        .send()
        .await
        .unwrap();
    assert!(read.status().is_success());

    let report = overview(&app).await;
    let kinds = signal_kinds(&report, "spammer");
    assert!(kinds.contains(&"stranger_fanout".to_string()) && kinds.contains(&"stranger_fanout_heavy".to_string()), "{kinds:?}");
    assert_eq!(report["holds"][0]["username"], "spammer");
}

#[tokio::test]
async fn people_who_answer_are_not_strangers() {
    raise_registration_budget();
    let app = spawn_app_with_admin_token(ADMIN).await;
    let talker = register_with(&app, "talker", None).await;
    let mut friends = Vec::new();
    for i in 0..16 {
        friends.push(register_with(&app, &format!("pal{i}"), None).await);
    }
    // Каждый друг сначала пишет сам — это переписка, а не рассылка.
    for friend in &friends {
        assert!(dm(&app, friend, "talker").await.status().is_success());
    }
    for friend in &friends {
        assert!(dm(&app, &talker, &friend.username).await.status().is_success());
    }
    assert_eq!(standing(&app, &talker).await["level"], "ok");
    assert!(signal_kinds(&overview(&app).await, "talker").is_empty());
}

#[tokio::test]
async fn new_account_on_the_device_of_a_suspended_one_is_suspended() {
    raise_registration_budget();
    let app = spawn_app_with_admin_token(ADMIN).await;
    let install = "ins_deviceofsuspended1234";
    let banned = register_with(&app, "banned", Some(install)).await;
    spam_until_suspended(&app, &banned, "target").await;
    assert_eq!(standing(&app, &banned).await["level"], "suspended");

    // Свежий аккаунт с той же установки приложения.
    let evader = register_with(&app, "evader", Some(install)).await;
    let s = standing(&app, &evader).await;
    assert_eq!(s["level"], "suspended");
    let report = overview(&app).await;
    assert!(signal_kinds(&report, "evader").contains(&"device_match".to_string()));
    // Срок обхода — трое суток, а не шесть часов, как за поведение.
    let hold = report["holds"].as_array().unwrap().iter().find(|h| h["username"] == "evader").unwrap().clone();
    let until = chrono::DateTime::parse_from_rfc3339(hold["expiresAt"].as_str().unwrap()).unwrap();
    assert!(until > chrono::Utc::now() + chrono::Duration::days(2));
    assert!(until < chrono::Utc::now() + chrono::Duration::days(4));
    assert_eq!(dm(&app, &evader, "banned").await.status(), 403);
}

#[tokio::test]
async fn address_alone_is_only_a_suspicion() {
    raise_registration_budget();
    let app = spawn_app_with_admin_token(ADMIN).await;
    let banned = register_with(&app, "banned2", None).await;
    spam_until_suspended(&app, &banned, "mark").await;

    // Другая установка, но тот же адрес (в тесте он у всех один), аккаунт свежий:
    // это 1 балл из 4 — аккаунт работает.
    let neighbour = register_with(&app, "neighbour2", Some("ins_otherinstallation9876")).await;
    assert_eq!(standing(&app, &neighbour).await["level"], "ok");
    assert!(signal_kinds(&overview(&app).await, "neighbour2").contains(&"ip_match".to_string()));
    assert!(dm(&app, &neighbour, "mark0").await.status().is_success());
}

#[tokio::test]
async fn two_weak_signals_add_up_to_a_suspension() {
    raise_registration_budget();
    let app = spawn_app_with_admin_token(ADMIN).await;
    let sender = register_with(&app, "blaster", None).await;
    let mut names = Vec::new();
    for i in 0..12 {
        let name = format!("addr{i}");
        register_with(&app, &name, None).await;
        names.push(name);
    }
    // 12 незнакомым — рассылка (2 балла), 60 сообщений подряд — всплеск (ещё 2).
    let mut suspended_at = None;
    for n in 0..60 {
        let response = dm(&app, &sender, &names[n % names.len()]).await;
        if response.status() == 403 {
            suspended_at = Some(n);
            break;
        }
        assert!(response.status().is_success());
        if n == 40 {
            assert_eq!(standing(&app, &sender).await["level"], "ok", "рассылки (2 балла) мало");
        }
    }
    let kinds = signal_kinds(&overview(&app).await, "blaster");
    assert!(kinds.contains(&"stranger_fanout".to_string()) && kinds.contains(&"msg_burst".to_string()), "{kinds:?}");
    assert!(suspended_at.is_some() || standing(&app, &sender).await["level"] == "suspended");
}

#[tokio::test]
async fn nobody_is_suspended_without_a_suspended_account_nearby() {
    raise_registration_budget();
    let app = spawn_app_with_admin_token(ADMIN).await;
    let install = "ins_sharedfamilypc123456";
    let mut users = Vec::new();
    for i in 0..5 {
        users.push(register_with(&app, &format!("family{i}"), Some(install)).await);
    }
    for user in &users {
        assert_eq!(standing(&app, user).await["level"], "ok");
    }
    let report = overview(&app).await;
    assert!(report["signals"].as_array().unwrap().is_empty());
    assert!(report["holds"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn operator_release_lifts_the_hold_and_does_not_bring_it_back() {
    raise_registration_budget();
    let app = spawn_app_with_admin_token(ADMIN).await;
    let install = "ins_releasedevice1234567";
    let banned = register_with(&app, "banned3", Some(install)).await;
    spam_until_suspended(&app, &banned, "prey").await;
    let evader = register_with(&app, "evader3", Some(install)).await;
    assert_eq!(standing(&app, &evader).await["level"], "suspended");

    let id = overview(&app).await["holds"]
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["username"] == "evader3")
        .unwrap()["violationId"]
        .as_str()
        .unwrap()
        .to_string();
    // Сначала возражение — оно доступно приостановленному.
    let appeal = app
        .http
        .post(app.url(&format!("/api/moderation/violations/{id}/appeal")))
        .header("Authorization", evader.auth_header())
        .json(&json!({ "text": "Это мой брат, мы делим компьютер, аккаунт мой." }))
        .send()
        .await
        .unwrap();
    assert!(appeal.status().is_success(), "appeal: {}", appeal.status());
    let revoke = app
        .http
        .post(app.url(&format!("/api/admin/moderation/violations/{id}/revoke")))
        .header("Authorization", format!("Bearer {ADMIN}"))
        .json(&json!({ "reason": "ложное срабатывание" }))
        .send()
        .await
        .unwrap();
    assert!(revoke.status().is_success());
    assert_eq!(standing(&app, &evader).await["level"], "ok");
    assert!(dm(&app, &evader, "banned3").await.status().is_success());

    // Тот же вход не возвращает приостановку: сигналы обхода после снятия не поднимаются.
    let login = app
        .http
        .post(app.url("/api/auth/login"))
        .header("X-Zali-Install-ID", install)
        .json(&json!({ "username": "evader3", "password": "hunter22" }))
        .send()
        .await
        .unwrap();
    assert!(login.status().is_success());
    assert_eq!(standing(&app, &evader).await["level"], "ok");
}

#[tokio::test]
async fn burst_alone_is_recorded_but_does_not_suspend() {
    raise_registration_budget();
    let app = spawn_app_with_admin_token(ADMIN).await;
    let fast = register_with(&app, "fastfingers", None).await;
    register_with(&app, "listener", None).await;
    for _ in 0..60 {
        assert!(dm(&app, &fast, "listener").await.status().is_success());
    }
    assert!(signal_kinds(&overview(&app).await, "fastfingers").contains(&"msg_burst".to_string()));
    assert_eq!(standing(&app, &fast).await["level"], "ok");
}

#[tokio::test]
async fn overview_is_operator_only_and_hides_nothing_from_the_database() {
    let app = spawn_app_with_admin_token(ADMIN).await;
    let denied = app.http.get(app.url("/api/admin/antifraud")).send().await.unwrap();
    assert_eq!(denied.status(), 403);
    let wrong = app
        .http
        .get(app.url("/api/admin/antifraud"))
        .header("Authorization", "Bearer nope")
        .send()
        .await
        .unwrap();
    assert_eq!(wrong.status(), 403);

    // Сырых адресов и id установки в таблице нет — только HMAC.
    let install = "ins_plainvaluemustnotbestored";
    register_with(&app, "private", Some(install)).await;
    // Свежие записи SQLite может держать ещё в журнале (-wal): смотрим оба файла.
    let mut bytes = std::fs::read(app.data_dir.join("zali_messenger.db")).unwrap();
    bytes.extend(std::fs::read(app.data_dir.join("zali_messenger.db-wal")).unwrap_or_default());
    assert!(String::from_utf8_lossy(&bytes).contains("private"), "проверка должна видеть свежие записи");
    let haystack = String::from_utf8_lossy(&bytes);
    assert!(!haystack.contains(install), "id установки не должен лежать в базе открытым");
    assert!(!haystack.contains("127.0.0.1"), "адрес не должен лежать в базе открытым");
}
