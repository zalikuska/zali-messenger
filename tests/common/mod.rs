//! Shared harness for integration tests: spins a real `zali_server` instance
//! bound to an OS-assigned port, backed by an isolated per-test sqlite dir,
//! and drives it with a real HTTP client (and WS client, for realtime tests).
//! This exercises the exact same router/handlers production uses — no mocks.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static COUNTER: AtomicU64 = AtomicU64::new(0);

pub struct TestApp {
    pub addr: SocketAddr,
    pub http: reqwest::Client,
    /// This instance's throwaway data directory, so tests can plant files the
    /// server serves from disk (e.g. `releases/` for `/releases/:filename`).
    #[allow(dead_code)]
    pub data_dir: PathBuf,
    /// The key this instance encrypts hash-chain `.zali` exports with — taken
    /// from the very `Config` the server is running on, so a test opens the
    /// real artifact rather than one built from a re-derived guess.
    #[allow(dead_code)]
    pub hash_chain_key: String,
}

impl TestApp {
    pub fn url(&self, path: &str) -> String {
        format!("http://{}{}", self.addr, path)
    }

    #[allow(dead_code)]
    pub fn ws_url(&self, path: &str) -> String {
        format!("ws://{}{}", self.addr, path)
    }
}

/// Boots a fresh, fully migrated server on `127.0.0.1:0` with its own
/// throwaway data directory, and returns a client pointed at it. Each call
/// is fully isolated from every other — safe to run in parallel.
pub async fn spawn_app() -> TestApp {
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let data_dir: PathBuf =
        std::env::temp_dir().join(format!("zali-server-test-{}-{}", std::process::id(), n));
    spawn_app_with_data_dir(data_dir).await
}

/// Boots a server against a caller-chosen data directory instead of a fresh
/// throwaway one. Needed to test anything that runs at startup against
/// pre-existing rows (the scope-casing migration): boot once to get the real
/// schema, plant legacy rows, then boot again over the same directory.
#[allow(dead_code)]
pub async fn spawn_app_with_data_dir(data_dir: PathBuf) -> TestApp {
    spawn_app_with_config(data_dir, zali_server::Config::from_env()).await
}

/// Сервер с включённым гостевым режимом (анонимный запрос = `Zalikus`).
#[allow(dead_code)]
pub async fn spawn_app_with_guest_mode() -> TestApp {
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let data_dir: PathBuf =
        std::env::temp_dir().join(format!("zali-server-test-{}-{}", std::process::id(), n));
    spawn_app_with_config(data_dir, zali_server::Config::from_env().with_guest_mode(true)).await
}

/// Сервер с заданным RELEASE_ADMIN_TOKEN — для операторских эндпоинтов.
#[allow(dead_code)]
pub async fn spawn_app_with_admin_token(token: &str) -> TestApp {
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let data_dir: PathBuf =
        std::env::temp_dir().join(format!("zali-server-test-{}-{}", std::process::id(), n));
    spawn_app_with_config(data_dir, zali_server::Config::from_env().with_release_admin_token(token)).await
}

/// Сервер с классификатором жалоб: `base_url` — локальная заглушка Decisions API
/// (tests/moderation.rs), лимиты OpenRouter — как задаст тест.
#[allow(dead_code)]
pub async fn spawn_app_with_moderation(base_url: &str, per_minute: u32, per_day: u32, admin_token: &str) -> TestApp {
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let data_dir: PathBuf =
        std::env::temp_dir().join(format!("zali-server-test-{}-{}", std::process::id(), n));
    let config = zali_server::Config::from_env()
        .with_release_admin_token(admin_token)
        .with_moderation(base_url, "test-openrouter-key", per_minute, per_day);
    spawn_app_with_config(data_dir, config).await
}

/// Сервер, который пишет письма в `<data_dir>/mail-outbox` (`.json` рядом с
/// каждым письмом) — для тестов почты и сброса пароля. Явно, а не по умолчанию
/// debug-сборки: MAIL_TRANSPORT из окружения разработчика тест не меняет.
#[allow(dead_code)]
pub async fn spawn_app_with_mail_outbox() -> TestApp {
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let data_dir: PathBuf =
        std::env::temp_dir().join(format!("zali-server-test-{}-{}", std::process::id(), n));
    let mail = zali_server::MailSettings::file_outbox(data_dir.join("mail-outbox"));
    spawn_app_with_config(data_dir, zali_server::Config::from_env().with_mail(mail)).await
}

/// Сервер с выключенной почтой — как релиз без MAIL_TRANSPORT.
#[allow(dead_code)]
pub async fn spawn_app_without_mail() -> TestApp {
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let data_dir: PathBuf =
        std::env::temp_dir().join(format!("zali-server-test-{}-{}", std::process::id(), n));
    let mail = zali_server::MailSettings::disabled();
    spawn_app_with_config(data_dir, zali_server::Config::from_env().with_mail(mail)).await
}

/// Сервер с ключом SteamGridDB и «API» — локальная заглушка (обложки игр, game_art.rs).
#[allow(dead_code)]
pub async fn spawn_app_with_steamgriddb(base_url: &str, key: &str) -> TestApp {
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let data_dir: PathBuf =
        std::env::temp_dir().join(format!("zali-server-test-{}-{}", std::process::id(), n));
    spawn_app_with_config(data_dir, zali_server::Config::from_env().with_steamgriddb(base_url, key)).await
}

/// Сервер с подложкой карты из локальной заглушки (`upstream` — шаблон {z}/{x}/{y} или `None` — выключена).
#[allow(dead_code)]
pub async fn spawn_app_with_tiles(upstream: Option<String>, cache_bytes: u64) -> TestApp {
    spawn_app_with_tile_settings(zali_server::TileSettings { upstream, upstream_2x: None, vector: None, cache_bytes }).await
}

/// То же с полными настройками подложки (в том числе плотной `upstream_2x`).
#[allow(dead_code)]
pub async fn spawn_app_with_tile_settings(tiles: zali_server::TileSettings) -> TestApp {
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let data_dir: PathBuf =
        std::env::temp_dir().join(format!("zali-server-test-{}-{}", std::process::id(), n));
    spawn_app_with_config(data_dir, zali_server::Config::from_env().with_tiles(tiles)).await
}

async fn spawn_app_with_config(data_dir: PathBuf, config: zali_server::Config) -> TestApp {
    let hash_chain_key = config.hash_chain_key().to_string();
    let state = zali_server::build_app_state(data_dir.clone(), config).await;
    let app = zali_server::build_router(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind test listener");
    let addr = listener.local_addr().expect("listener local_addr");

    tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .expect("test server crashed");
    });

    TestApp {
        addr,
        http: reqwest::Client::builder()
            .build()
            .expect("build reqwest client"),
        data_dir,
        hash_chain_key,
    }
}

pub struct RegisteredUser {
    #[allow(dead_code)]
    pub username: String,
    pub token: String,
}

impl RegisteredUser {
    pub fn auth_header(&self) -> String {
        format!("Bearer {}", self.token)
    }
}

/// Registers a brand-new user through the real `/api/auth/register` endpoint
/// and returns their JWT. Panics on failure — callers that want to assert on
/// registration failure should call the endpoint directly instead.
pub async fn register_user(app: &TestApp, username: &str, password: &str) -> RegisteredUser {
    let resp = app
        .http
        .post(app.url("/api/auth/register"))
        .json(&serde_json::json!({ "username": username, "password": password }))
        .send()
        .await
        .expect("register request");
    let status = resp.status();
    let body: serde_json::Value = resp.json().await.expect("register response json");
    assert_eq!(status, 201, "register({}) failed: {:?}", username, body);
    RegisteredUser {
        username: username.to_string(),
        token: body["token"].as_str().expect("token field").to_string(),
    }
}

/// Registers a device for `user` via `/api/devices` and returns the raw
/// JSON device response. The first device registered for an account is
/// auto-approved by the server.
#[allow(dead_code)]
pub async fn register_device(
    app: &TestApp,
    user: &RegisteredUser,
    device_id: &str,
) -> serde_json::Value {
    let resp = app
        .http
        .post(app.url("/api/devices"))
        .header("Authorization", user.auth_header())
        .json(&serde_json::json!({
            "deviceId": device_id,
            "label": "test device",
        }))
        .send()
        .await
        .expect("register_device request");
    assert!(
        resp.status().is_success(),
        "register_device({}) failed: {}",
        device_id,
        resp.status()
    );
    resp.json().await.expect("register_device response json")
}

/// A minimal valid `.zali` archive body: 8-byte magic header the server
/// checks for, plus padding so it isn't a suspiciously tiny upload.
#[allow(dead_code)]
pub fn fake_zali_bytes() -> Vec<u8> {
    let mut bytes = b"ZALIMSSG".to_vec();
    bytes.extend_from_slice(&[1u8; 32]);
    bytes
}

/// Участник попадает на сервер только по приглашению (прямого добавления нет):
/// владелец выпускает код, `username` входит по нему. Роль потом меняется PATCH'ем.
#[allow(dead_code)]
pub async fn join_by_invite(
    app: &TestApp,
    owner: &RegisteredUser,
    server_id: &str,
    username: &str,
    password: &str,
) {
    let invite: serde_json::Value = app
        .http
        .post(app.url(&format!("/api/servers/{server_id}/invites")))
        .header("Authorization", owner.auth_header())
        .json(&serde_json::json!({ "max_uses": 0 }))
        .send()
        .await
        .expect("create invite")
        .json()
        .await
        .expect("invite json");
    let code = invite["code"].as_str().expect("invite code").to_string();
    let login: serde_json::Value = app
        .http
        .post(app.url("/api/auth/login"))
        .json(&serde_json::json!({ "username": username, "password": password }))
        .send()
        .await
        .expect("login request")
        .json()
        .await
        .expect("login json");
    let token = login["token"].as_str().expect("login token");
    let join = app
        .http
        .post(app.url(&format!("/api/invites/{code}/join")))
        .header("Authorization", format!("Bearer {token}"))
        .json(&serde_json::json!({ "code": code }))
        .send()
        .await
        .expect("join request");
    assert_eq!(join.status(), 200, "{username} joins {server_id} by invite");
}
