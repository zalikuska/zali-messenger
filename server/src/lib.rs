use axum::{
    body::Body,
    extract::DefaultBodyLimit,
    http::{header, HeaderName, HeaderValue, Method, Request, Uri},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, patch, post, put},
    Json, Router,
};
use dashmap::DashMap;
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions, SqliteSynchronous,
};
use sqlx::{ConnectOptions, Row};
use std::{
    collections::VecDeque,
    net::SocketAddr,
    path::PathBuf,
    str::FromStr,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{fs, sync::mpsc};
use tower_http::cors::{AllowOrigin, CorsLayer};
use tracing::{error, info, warn, Instrument};
use uuid::Uuid;

// Журнал: формат, файлы server/access/errors, приглушение повторов.
mod logging;
#[cfg(test)]
mod test_dirs;
mod voice;
// Видео звонков через сервер (selective forwarding unit) — см. sfu.rs.
mod sfu;
use voice::{
    decline_call_with_token, get_turn_credentials, revalidate_server_voice, get_server_voice_presence, get_voice_channel_presence, handle_voice_event, leave_voice_room, send_voice_room_snapshot_to_user,
    VoiceLeave, VoiceRoom,
};

mod devices;
use devices::*;

mod conversation_keys;
use conversation_keys::*;

mod models;
pub(crate) use models::*;
mod util;
pub(crate) use util::*;
mod storage;
pub(crate) use storage::*;
mod assets;
pub(crate) use assets::*;
mod auth;
pub(crate) use auth::*;
mod account_keys;
mod dm_kem;
mod contacts;
pub(crate) use contacts::*;
mod servers;
pub(crate) use servers::*;
mod channels;
pub(crate) use channels::*;
mod roles;
pub(crate) use roles::*;
mod messages;
pub(crate) use messages::*;
mod realtime;
pub(crate) use realtime::*;
mod push;
pub(crate) use push::*;
// Очистка устаревших вложений при нехватке места (по умолчанию выключена).
mod attachment_gc;
// Игровой статус «Играет в …» — без glob-реэкспорта: имена модуля короткие.
mod activity;
// Режим «в игре»: откладывание уведомлений о сообщениях. Тоже без glob-реэкспорта.
mod focus;
mod settings_sync;
// Отметки «прочитано до» — счётчик непрочитанного одинаков на всех устройствах аккаунта.
mod read_marks;
// Общий профиль «Общего браузера» сообщества (куки).
mod browser_profiles;
// Значки сайтов для ссылок профиля: выборка и кэш на сервере.
mod favicons;
// Обложки игр для профиля: SteamGridDB и кэш на сервере.
mod game_art;
// Галочки у пользователей и серверов: обычная (серая) и золотая (разработчики).
mod antifraud;
mod badges;
// Подпись аддонов, реестр авторов и казна аддонов (ZaliCoin).
mod addon_cloud;
mod addons;
mod addon_store;
mod raffles;
mod referral;
mod spaces;
mod oauth;
pub use oauth::OAuthSettings;
mod geo;
pub use geo::TileSettings;

/// Одна уборка карты (истёкший шаринг, следы, метки) — для интеграционных тестов:
/// тестовый сервер фоновых задач `main` не запускает.
#[doc(hidden)]
pub async fn run_geo_sweep(state: &std::sync::Arc<AppState>) {
    geo::sweep(state).await;
}
mod hub;
mod event_live;
mod fcm;
pub(crate) use fcm::*;
mod device_activity;
// «В сети» у собеседников — без glob-реэкспорта.
mod presence;
pub(crate) use device_activity::{note_device_activity, notify_route_for, send_notify_route, NotifyRoute};
mod coins;
pub(crate) use coins::*;
mod treasury;
pub(crate) use treasury::*;
mod updates;
pub(crate) use updates::*;
mod diagnostics;
pub(crate) use diagnostics::*;
mod bug_reports;
mod hash_chain;
pub(crate) use hash_chain::*;
mod profiles;
pub(crate) use profiles::*;
// Жалобы на сообщения, классификатор Jev (OpenRouter), лестница наказаний.
mod moderation;
// Почтовый сервер (исходящие письма), шаблоны писем, почта аккаунта и сброс
// пароля по ней, восстановление переписки через собеседника.
mod mail_templates;
mod mailer;
pub use mailer::MailSettings;
mod account_email;
mod history_recovery;
// Выбор GIF: сервер только отдаёт клиенту ключ KLIPY, поиск идёт из клиента.
mod gifs;

#[cfg(windows)]
fn set_windows_app_user_model_id() {
    use windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;

    // Stable AppUserModelID so the taskbar groups windows correctly on Windows.
    let app_id: Vec<u16> = "com.zalikus.zali_messenger"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        SetCurrentProcessExplicitAppUserModelID(app_id.as_ptr());
    }
}

#[cfg(not(windows))]
fn set_windows_app_user_model_id() {}

// ============================================================
// CONFIG
// ============================================================

#[allow(dead_code)]
pub struct Config {
    jwt_secret: Vec<u8>,
    allowed_origins: Vec<String>,
    max_upload_bytes: usize,
    allow_guest_mode: bool,
    auth_cookie_secure: bool,
    rate_limit_window_secs: u64,
    rate_limit_max_attempts: usize,
    // Failed logins allowed per IP per window, across *all* usernames. The
    // per-(username, IP) budget above cannot see a password spray at all — see
    // the comment at its second check in auth.rs::login.
    rate_limit_max_failed_per_ip: usize,
    ws_channel_capacity: usize,
    // Both unset (the common case until an operator opts in) simply disables Web Push:
    // send_web_push() no-ops and /api/push/vapid-public-key returns 404 so the browser
    // client never calls pushManager.subscribe() in the first place.
    vapid_public_key: Option<String>,
    vapid_private_key: Option<String>,
    vapid_subject: String,
    // Firebase Cloud Messaging for the native Android app (fcm.rs). Unset
    // FCM_SERVICE_ACCOUNT_FILE (the default) disables it: /api/push/fcm/register 404s
    // and send_fcm_push no-ops.
    fcm_service_account: Option<FcmServiceAccount>,
    // Unset (the default) disables POST /api/version entirely (always 403s) — same
    // opt-in-per-deployment shape as the VAPID keys above.
    release_admin_token: Option<String>,
    // Encrypts the conversation hash-chain `.zali` exports. Unlike the two
    // options above this one has no "disabled" state — the chain is written
    // whether or not an operator configured anything, so leaving it unset must
    // still produce a real key rather than an unencrypted archive. It is
    // derived from JWT_SECRET in that case: deterministic across restarts (an
    // export written yesterday still opens today) and one-way, so holding the
    // export key does not hand anyone the token-signing secret.
    hash_chain_key: String,
    // TURN relay credentials handed to clients.
    //
    // `turn_static_auth_secret` unset (the default) means this deployment has no
    // rotating credentials: GET /api/voice/turn-credentials 404s and the client
    // falls back to the static username/password baked into its bundle — same
    // opt-in-per-deployment shape as the VAPID keys and the release token above.
    // Only set it once coturn is actually running with `use-auth-secret` and the
    // same `static-auth-secret`, or every client that receives a credential from
    // here will be rejected by the relay, which looks exactly like a broken TURN.
    turn_static_auth_secret: Option<String>,
    turn_urls: Vec<String>,
    turn_credential_ttl_secs: u64,
    // SFU (sfu.rs). `SFU_UDP_PORT` не задан (по умолчанию) — SFU выключен, видео звонков
    // идёт в mesh, как раньше: та же схема «включается настройкой деплоя», что TURN выше.
    sfu: Option<sfu::SfuConfig>,
    // Классификатор жалоб (moderation.rs). Ключ не задан (по умолчанию) —
    // жалобы принимаются и копятся в очереди, классификатор не зовётся.
    openrouter_api_key: Option<String>,
    openrouter_base_url: String,
    moderation_model: String,
    // Ниже лимитов бесплатного тира OpenRouter (20/мин, 50/сутки без покупки
    // $10) с запасом: тот же ключ может понадобиться оператору руками.
    moderation_max_per_minute: u32,
    moderation_max_per_day: u32,
    // Почта (mailer.rs): MAIL_TRANSPORT и соседние переменные. В debug по умолчанию
    // письма пишутся в каталог, в релизе без настройки почта выключена.
    mail: mailer::MailSettings,
    // Ключ приложения KLIPY для выбора GIF (gifs.rs). Не задан — кнопки GIF нет.
    klipy_app_key: Option<String>,
    // Ключ SteamGridDB для обложек игр в профиле (game_art.rs). Не задан — обложек нет,
    // в профиле остаётся плитка с первой буквой. `steamgriddb_base` меняют только тесты.
    steamgriddb_key: Option<String>,
    steamgriddb_base: String,
    // Прокси подложки карты (geo.rs): ZALI_TILE_UPSTREAM (шаблон {z}/{x}/{y}, `off` —
    // выключен; по умолчанию OSM) и ZALI_TILE_CACHE_MB (предел дискового кеша).
    tiles: geo::TileSettings,
    // «Войти через Zali» (oauth.rs): OAUTH_ISSUER — публичный адрес API, OAUTH_WEB_CLIENT_URL —
    // веб-клиент с экраном согласия.
    oauth: oauth::OAuthSettings,
}

impl Config {
    /// Для интеграционных тестов почты: письма — в заданный каталог (или почта
    /// выключена), без переменных окружения, которые тесты делят между собой.
    pub fn with_mail(mut self, mail: mailer::MailSettings) -> Self {
        self.mail = mail;
        self
    }

    /// Для интеграционных тестов модерации: классификатор — локальная заглушка
    /// Decisions API вместо OpenRouter, лимиты — как задаст тест.
    pub fn with_moderation(mut self, base_url: &str, api_key: &str, per_minute: u32, per_day: u32) -> Self {
        self.openrouter_base_url = base_url.to_string();
        self.openrouter_api_key = Some(api_key.to_string());
        self.moderation_max_per_minute = per_minute;
        self.moderation_max_per_day = per_day;
        self
    }

    /// The key the conversation hash-chain `.zali` exports are encrypted with.
    /// Exposed so integration tests can open a real export without re-deriving
    /// (and drifting from) the derivation rule, and so an operator tool can be
    /// pointed at the same value the running server resolved.
    pub fn hash_chain_key(&self) -> &str {
        &self.hash_chain_key
    }

    /// Для интеграционных тестов операторских эндпоинтов: в окружении теста
    /// RELEASE_ADMIN_TOKEN нет, а тесты идут параллельно в одном процессе —
    /// трогать переменную окружения нельзя.
    pub fn with_release_admin_token(mut self, token: &str) -> Self {
        self.release_admin_token = Some(token.to_string());
        self
    }

    /// Включает гостевой режим в обход `from_env` (и его запрета на не-loopback):
    /// только для тестов, что деньги гостю не доступны.
    pub fn with_steamgriddb(mut self, base: &str, key: &str) -> Self {
        self.steamgriddb_base = base.trim_end_matches('/').to_string();
        self.steamgriddb_key = Some(key.to_string());
        self
    }

    /// Для интеграционных тестов входа через Zali: issuer — адрес тестового сервера.
    pub fn with_oauth(mut self, oauth: oauth::OAuthSettings) -> Self {
        self.oauth = oauth;
        self
    }

    /// Для интеграционных тестов карты: подложка — локальная заглушка.
    pub fn with_tiles(mut self, tiles: geo::TileSettings) -> Self {
        self.tiles = tiles;
        self
    }

    pub fn with_guest_mode(mut self, enabled: bool) -> Self {
        self.allow_guest_mode = enabled;
        self
    }

    pub fn from_env() -> Self {
        let jwt_secret = std::env::var("JWT_SECRET").ok();
        let jwt_secret = match jwt_secret {
            // Заглушка из `.env.example` длиной 47 символов проходила бы проверку
            // длины: деплой, скопировавший пример как есть, подписывал бы токены
            // публично известным ключом.
            Some(secret) if secret.trim().len() >= 32 && is_weak_jwt_secret(&secret) && !cfg!(debug_assertions) => {
                panic!("JWT_SECRET — заглушка или слишком предсказуемая строка: задайте случайный секрет (openssl rand -hex 32)");
            }
            Some(secret) if secret.trim().len() >= 32 => secret,
            Some(secret) if cfg!(debug_assertions) => {
                warn!(
                    "⚠️  JWT_SECRET слишком короткий для продакшена, но в debug будет использован dev-дефолт"
                );
                if secret.trim().is_empty() {
                    "CHANGE_ME_IN_PRODUCTION_ZALI_SECRET_KEY_MIN32CH".to_string()
                } else {
                    secret
                }
            }
            Some(_) | None if cfg!(debug_assertions) => {
                warn!("⚠️  JWT_SECRET не задан! Используется dev-дефолт для локальной разработки.");
                "CHANGE_ME_IN_PRODUCTION_ZALI_SECRET_KEY_MIN32CH".to_string()
            }
            _ => {
                panic!("JWT_SECRET должен быть задан и содержать не менее 32 символов");
            }
        };

        let allowed_origins: Vec<String> = sanitize_allowed_origins(
            &std::env::var("ALLOWED_ORIGINS").unwrap_or_else(|_| {
                // localhost:8090/8092 match .claude/launch.json's "web-static"/"web-static-mobile"
                // dev previews of web/index.html — without them, testing the browser client
                // against a local `cargo run` server fails CORS silently (fetch() rejects with a
                // generic "Failed to fetch", no hint that the origin is the problem).
                // Gated on debug_assertions (same pattern as the JWT dev-default above) so a
                // release binary — what actually runs in production — never falls back to
                // accepting these dev-only ports even if ALLOWED_ORIGINS is left unset there.
                // Релизный бинарник без ALLOWED_ORIGINS не доверяет ни одному
                // localhost: любая локальная веб-страница иначе читала бы API
                // с учётными данными пользователя.
                let base = "https://msgs.zalikus.org,zali://localhost";
                if cfg!(debug_assertions) {
                    format!(
                        "{base},http://localhost:3000,http://localhost,http://127.0.0.1:3000,http://127.0.0.1,http://localhost:8090,http://localhost:8092,http://127.0.0.1:8090,http://127.0.0.1:8092"
                    )
                } else {
                    base.to_string()
                }
            }),
        );

        let max_upload_bytes = std::env::var("MAX_UPLOAD_BYTES")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(10 * 1024 * 1024); // 10MB по умолчанию

        let allow_guest_mode = std::env::var("ALLOW_GUEST_MODE")
            .map(|v| v.to_lowercase() == "true")
            .unwrap_or(false);
        if allow_guest_mode && !guest_mode_bind_allowed() {
            // Гостевой режим на сокете, видимом снаружи, — это анонимный вход под
            // `Zalikus` для всего интернета. Отказ при старте, а не предупреждение:
            // предупреждение уже однажды не помогло.
            panic!(
                "ALLOW_GUEST_MODE=true запрещён, когда сервер слушает не loopback \
                 (BIND_ADDR={}). Поставьте ALLOW_GUEST_MODE=false; для локальной отладки \
                 привяжите BIND_ADDR=127.0.0.1:… или явно задайте \
                 ZALI_GUEST_MODE_I_UNDERSTAND=true",
                std::env::var("BIND_ADDR").unwrap_or_else(|_| "0.0.0.0:3000 (по умолчанию)".to_string())
            );
        }
        if allow_guest_mode {
            // Not a lax mode — a switch that turns every unauthenticated request
            // into the `Zalikus` account: reading its conversations, sending as it,
            // changing its settings. `.env.example` shipped it as `true` for a long
            // time, which is exactly how it ends up on a server nobody meant to open
            // up, so say so on every single start rather than once in a doc.
            warn!(
                "⚠️  ALLOW_GUEST_MODE=true — АУТЕНТИФИКАЦИЯ ОТКЛЮЧЕНА: любой запрос без токена выполняется от имени пользователя Zalikus"
            );
        }

        let auth_cookie_secure = std::env::var("AUTH_COOKIE_SECURE")
            .ok()
            .and_then(|v| match v.trim().to_lowercase().as_str() {
                "1" | "true" | "yes" | "on" => Some(true),
                "0" | "false" | "no" | "off" => Some(false),
                _ => None,
            })
            .unwrap_or(!cfg!(debug_assertions));

        let rate_limit_window_secs = std::env::var("RATE_LIMIT_WINDOW_SECS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(60);

        let rate_limit_max_attempts: usize = std::env::var("RATE_LIMIT_MAX_ATTEMPTS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(10);

        // Five times the per-account budget: high enough that a household or an
        // office behind one NAT address never trips it by fat-fingering their own
        // passwords, low enough that a spray is 50 guesses a minute instead of
        // unbounded.
        let rate_limit_max_failed_per_ip = std::env::var("RATE_LIMIT_MAX_FAILED_PER_IP")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(rate_limit_max_attempts.saturating_mul(5));

        let ws_channel_capacity = std::env::var("WS_CHANNEL_CAPACITY")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(128);

        let vapid_public_key = std::env::var("VAPID_PUBLIC_KEY")
            .ok()
            .filter(|v| !v.trim().is_empty());
        let vapid_private_key = std::env::var("VAPID_PRIVATE_KEY")
            .ok()
            .filter(|v| !v.trim().is_empty());
        if vapid_public_key.is_some() != vapid_private_key.is_some() {
            warn!("⚠️  Задан только один из VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY — Web Push отключён");
        }
        let vapid_subject = std::env::var("VAPID_SUBJECT")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .unwrap_or_else(|| "mailto:admin@zalikus.org".to_string());

        let release_admin_token = std::env::var("RELEASE_ADMIN_TOKEN")
            .ok()
            .filter(|v| !v.trim().is_empty());

        let hash_chain_key = std::env::var("HASH_CHAIN_KEY")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| {
                use sha2::{Digest, Sha256};
                let mut hasher = Sha256::new();
                hasher.update(b"zali.hashchain.export.v1");
                hasher.update(jwt_secret.as_bytes());
                hex_encode(&hasher.finalize())
            });

        let turn_static_auth_secret = std::env::var("TURN_STATIC_AUTH_SECRET")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        let turn_urls: Vec<String> = std::env::var("TURN_URLS")
            .unwrap_or_default()
            .split(',')
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .collect();
        if turn_static_auth_secret.is_some() && turn_urls.is_empty() {
            warn!(
                "⚠️  TURN_STATIC_AUTH_SECRET задан, но TURN_URLS пуст — /api/voice/turn-credentials выключен"
            );
        }
        let turn_credential_ttl_raw = std::env::var("TURN_CREDENTIAL_TTL_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok());
        if let Some(raw) = turn_credential_ttl_raw {
            if raw < 300 {
                warn!(
                    "⚠️  TURN_CREDENTIAL_TTL_SECS={} слишком мал (минимум 300) — используется 43200",
                    raw
                );
            }
        }
        // 12 h: longer than any call, short enough that a leaked credential is not
        // a permanent one. The floor exists because a credential that expires
        // mid-call cannot be renewed on an established RTCPeerConnection — the
        // relay drops the allocation and the call goes silent with nothing to blame.
        let turn_credential_ttl_secs = turn_credential_ttl_raw
            .filter(|v| *v >= 300)
            .unwrap_or(43200);

        let openrouter_api_key = std::env::var("OPENROUTER_API_KEY")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        let openrouter_base_url = std::env::var("OPENROUTER_BASE_URL")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "https://openrouter.ai/api".to_string());
        // Версия закреплена: пороги в moderation.rs подобраны под вероятности
        // конкретной модели, алиас `~typesafe/jev-latest` сдвинул бы их молча.
        let moderation_model = std::env::var("MODERATION_MODEL")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "typesafe/jev-1.14".to_string());
        let moderation_max_per_minute = std::env::var("MODERATION_MAX_PER_MINUTE")
            .ok()
            .and_then(|v| v.trim().parse::<u32>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(10);
        let moderation_max_per_day = std::env::var("MODERATION_MAX_PER_DAY")
            .ok()
            .and_then(|v| v.trim().parse::<u32>().ok())
            .filter(|v| *v > 0)
            .unwrap_or(40);

        Self {
            jwt_secret: jwt_secret.into_bytes(),
            allowed_origins,
            max_upload_bytes,
            allow_guest_mode,
            auth_cookie_secure,
            rate_limit_window_secs,
            rate_limit_max_attempts,
            rate_limit_max_failed_per_ip,
            ws_channel_capacity,
            vapid_public_key: vapid_public_key.filter(|_| vapid_private_key.is_some()),
            vapid_private_key,
            vapid_subject,
            fcm_service_account: load_fcm_service_account(),
            release_admin_token,
            hash_chain_key,
            turn_static_auth_secret: turn_static_auth_secret.filter(|_| !turn_urls.is_empty()),
            turn_urls,
            turn_credential_ttl_secs,
            sfu: sfu::SfuConfig::from_env(),
            openrouter_api_key,
            openrouter_base_url,
            moderation_model,
            moderation_max_per_minute,
            moderation_max_per_day,
            mail: mailer::MailSettings::from_env(),
            klipy_app_key: std::env::var("KLIPY_APP_KEY")
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()),
            steamgriddb_key: std::env::var("STEAMGRIDDB_API_KEY")
                .ok()
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty()),
            steamgriddb_base: game_art::DEFAULT_API_BASE.to_string(),
            tiles: geo::TileSettings::from_env(),
            oauth: oauth::OAuthSettings::from_env(),
        }
    }
}

/// Секрет, который нельзя держать в релизе: заглушка из примера или строка из
/// нескольких повторяющихся символов.
pub(crate) fn is_weak_jwt_secret(secret: &str) -> bool {
    let value = secret.trim().to_lowercase();
    if value.contains("change_me") || value.contains("changeme") || value.contains("zali_secret") {
        return true;
    }
    let distinct: std::collections::HashSet<char> = value.chars().collect();
    distinct.len() < 10
}

/// Parses `ALLOWED_ORIGINS` and drops the entries that must never be in it.
///
/// `null` is the `Origin` header a sandboxed iframe, a `data:` document and a
/// `file:` page all send — precisely what an attacker's page can arrange. The
/// CORS layer runs with `allow_credentials(true)`, so allowing `null` would let
/// such a document call this API with the user's cookie and read the answers.
/// It sat in `.env.example` for a long time, so filtering here rather than only
/// documenting it is deliberate: a deployment that copied that line must not
/// keep the hole after an upgrade.
pub(crate) fn sanitize_allowed_origins(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|origin| origin.trim().to_string())
        .filter(|origin| {
            if origin.is_empty() {
                return false;
            }
            if origin.eq_ignore_ascii_case("null") {
                warn!(
                    "⚠️  ALLOWED_ORIGINS содержит `null` — источник песочничных iframe/data:/file:. Игнорируется."
                );
                return false;
            }
            true
        })
        .collect()
}

async fn security_headers(req: axum::http::Request<axum::body::Body>, next: Next) -> Response {
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::STRICT_TRANSPORT_SECURITY,
        HeaderValue::from_static("max-age=31536000; includeSubDomains"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        ),
    );
    response
}

/// Correlation-ID middleware: the single change that lets a client-reported
/// problem be traced through the server logs in one pass. Reuses the
/// client-supplied `X-Request-ID` if present (web/Windows clients generate
/// one per API call and log it locally) — otherwise mints a fresh UUID — and
/// wraps the whole request in a tracing span carrying that ID, so every
/// existing `info!`/`warn!`/`error!` call inside the handler is automatically
/// tagged with it in the log output without touching those call sites. Also
/// emits a start/end access-log pair (status, duration) that didn't exist
/// before, and echoes the ID back in the response so the client can log it
/// too — `grep request_id=<id>` on the server log then shows the entire
/// request lifecycle end to end.
async fn request_id_middleware(
    axum::extract::ConnectInfo(remote_addr): axum::extract::ConnectInfo<SocketAddr>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let incoming_id = req
        .headers()
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .map(str::to_string);
    let request_id = incoming_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let start = Instant::now();

    // Контекст строк обработчика — коротко: первые 8 символов id и путь. Полный id,
    // метод, IP и пользователь — в строке доступа (access-файл), по id они сводятся.
    let span = tracing::info_span!(
        "req",
        id = %request_id.chars().take(8).collect::<String>(),
        %path,
    );

    // Кто сделал запрос — заполнит извлекатель авторизации (auth.rs).
    let user = logging::RequestUser::default();
    let mut req = req;
    req.extensions_mut().insert(user.clone());

    let mut response = next.run(req).instrument(span).await;

    let elapsed_ms = start.elapsed().as_millis();
    let status = response.status().as_u16();
    record_request_metric(method.as_str(), &path, status, elapsed_ms as u64);
    // Одна строка доступа на запрос (раньше — две: «start» и «done»). Обычный быстрый
    // ответ — DEBUG: он виден в access-файле (logging.rs), но не в общем журнале.
    let user = user.get();
    let ip = remote_addr.ip();
    macro_rules! access {
        ($level:ident) => {
            tracing::$level!(target: logging::ACCESS_TARGET,
                "{method} {path} {status} {elapsed_ms}ms ip={ip} user={user} id={request_id}")
        };
    }
    if status >= 500 {
        access!(warn);
    } else if status >= 400 || elapsed_ms >= logging::SLOW_REQUEST_MS {
        access!(info);
    } else {
        access!(debug);
    }

    if let Ok(value) = HeaderValue::from_str(&request_id) {
        response
            .headers_mut()
            .insert(HeaderName::from_static("x-request-id"), value);
    }

    response
}

async fn rewrite_api_v1(mut req: Request<Body>, next: Next) -> Response {
    if let Some(path_and_query) = req
        .uri()
        .path_and_query()
        .map(|value| value.as_str().to_string())
    {
        if let Some(rest) = path_and_query.strip_prefix("/api/v1") {
            if rest.is_empty() || rest.starts_with('/') {
                let rewritten = format!("/api{rest}");
                if let Ok(uri) = Uri::builder().path_and_query(rewritten).build() {
                    *req.uri_mut() = uri;
                }
            }
        }
    }

    next.run(req).await
}

// ============================================================
// STATE
// ============================================================

type WsSender = mpsc::Sender<String>;

pub struct AppState {
    db: SqlitePool,
    data_dir: PathBuf,
    uploads_dir: PathBuf,
    // Client release artifacts, served publicly and without auth by
    // `/releases/:filename`. Deliberately separate from `uploads_dir`, which
    // holds user attachments and must stay behind per-message authorization.
    releases_dir: PathBuf,
    user_connections: DashMap<String, Vec<WsSender>>,
    /// Участники идущих событий хаба (event_live.rs).
    event_rooms: DashMap<String, event_live::EventRoom>,
    // Per-socket presence for the Web Push decision, keyed by connection id — see
    // push.rs::push_suppressed_for.
    push_presence: DashMap<u64, ConnectionPresence>,
    // Когда на каждом устройстве пользователя что-то делали в последний раз — маршрут
    // уведомлений «только на активные, если такие есть» (device_activity.rs).
    device_activity: device_activity::DeviceActivityMap,
    // Сообщения, уведомление о которых отложено или ушло тихо (focus.rs), по id
    // сообщения. Живёт в памяти: теряется только отсрочка пуша, не сообщения.
    focus_pending: focus::PendingMap,
    // Закрытый ключ «свободной» подписи аддонов (addons.rs). Живёт в data_dir и
    // не покидает сервер: клиентам отдаётся только публичная часть.
    addon_signer: addons::AddonSigner,
    // Ключ подписи id_token «Войти через Zali» (oauth.rs) — создаётся при первом обращении.
    oidc_signer: tokio::sync::OnceCell<Arc<oauth::OidcSigner>>,
    voice_rooms: DashMap<String, VoiceRoom>,
    user_voice_rooms: DashMap<String, String>,
    // Voice rooms (DM: room id; channel: room id + username) that were ended by an
    // explicit hang-up, with when. A presence keepalive may rebuild a room the server
    // merely forgot (restart, eviction after a long outage) but never one of these.
    // See `mark_voice_room_ended` in voice.rs.
    ended_voice_rooms: DashMap<String, Instant>,
    // Поток SFU (sfu.rs); None — выключен или не смог занять порт.
    sfu: Option<sfu::SfuHandle>,
    ws_tickets: DashMap<String, WsTicketRecord>,
    // Coalesces `key_envelope_available` pushes: recipient → when one was last sent.
    // A republish sweep writes one envelope per device per scope, and each write used
    // to push a notification, so a single sweep produced hundreds of them — every one
    // making the recipient re-sync envelopes and re-decrypt its open conversation.
    // The notification carries no per-envelope detail (the client always fetches all
    // pending envelopes for its device), so collapsing a burst into one push loses
    // nothing. See `notify_key_envelope_available`.
    key_envelope_notified_at: DashMap<String, Instant>,
    // Rate limiting: username/IP → timestamps of recent login attempts
    login_attempts: DashMap<String, VecDeque<Instant>>,
    // Связи пользователя для подсказок имён (contacts.rs): считаются агрегатами по
    // messages/friend_links, а подсказки просят на каждый ввод — держим секунд десять.
    suggest_relations: DashMap<String, (Instant, Arc<std::collections::HashMap<String, contacts::Relation>>)>,
    // Кто видит «в сети» пользователя (presence.rs) — на минуту.
    presence_audience: presence::AudienceCache,
    // Throttles the full-map sweep in login() to once per rate-limit window instead
    // of on every request — see the comment at its call site for why.
    login_attempts_last_swept: std::sync::Mutex<Instant>,
    // Действующие ограничения аккаунтов, лимиты OpenRouter и будильник очереди
    // жалоб (moderation.rs).
    moderation: moderation::ModerationRuntime,
    // Антифрод: окна активности и кеш сверки отпечатков (antifraud.rs).
    antifraud: antifraud::Runtime,
    // Очередь исходящей почты (mailer.rs); выключенная почта — пустая ручка.
    mailer: mailer::Mailer,
    config: Config,
}

/// Runs all `CREATE TABLE`/`ALTER TABLE`/index migrations against a fresh or
/// existing sqlite db at `data_dir`. Shared by production startup and tests
/// so both get an identical schema.
async fn init_db(data_dir: &std::path::Path) -> SqlitePool {
    let db_path = data_dir.join("zali_messenger.db");

    let sqlite_options =
        SqliteConnectOptions::from_str(&format!("sqlite:{}?mode=rwc", db_path.to_string_lossy()))
            .expect("Ошибка разбора строки подключения к базе данных")
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .busy_timeout(Duration::from_secs(5))
            // Каждый запрос — не пишем; запрос дольше 250 мс — WARN с текстом SQL и
            // временем (цель `sqlx::query`, попадает в errors-файл). Раньше порог был
            // штатный (1 с), а цель отфильтровывалась — медленный SQL не был виден вовсе.
            .log_statements(log::LevelFilter::Off)
            .log_slow_statements(log::LevelFilter::Warn, Duration::from_millis(250));

    let pool = SqlitePoolOptions::new()
        .min_connections(1)
        .max_connections(8)
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(sqlite_options)
        .await
        .expect("Ошибка подключения к базе данных");

    // Run migrations
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS users (
            username TEXT PRIMARY KEY,
            password_hash TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы users");
    sqlx::query("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE users ADD COLUMN cloud_vault_sync_enabled INTEGER NOT NULL DEFAULT 1")
        .execute(&pool)
        .await
        .ok();
    // Когда в последний раз закрылся последний сокет (presence.rs): «был N назад».
    sqlx::query("ALTER TABLE users ADD COLUMN last_seen INTEGER")
        .execute(&pool)
        .await
        .ok();
    // Вход без пароля на сервере (account_keys.rs): схема, соль и параметры Argon2id.
    // Для `derived-v1` в password_hash лежит bcrypt от ключа входа, а не от пароля.
    for ddl in [
        "ALTER TABLE users ADD COLUMN auth_scheme TEXT NOT NULL DEFAULT 'password'",
        "ALTER TABLE users ADD COLUMN auth_salt TEXT",
        "ALTER TABLE users ADD COLUMN auth_params TEXT",
    ] {
        sqlx::query(ddl).execute(&pool).await.ok();
    }
    // Ключ аккаунта: открытая часть по версиям и зашифрованная на клиенте связка.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS account_keys (
            owner TEXT NOT NULL,
            version INTEGER NOT NULL,
            public_key TEXT NOT NULL,
            created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
            PRIMARY KEY (owner, version)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы account_keys");
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS account_key_bundles (
            owner TEXT PRIMARY KEY,
            revision INTEGER NOT NULL,
            key_version INTEGER NOT NULL,
            bundle TEXT NOT NULL,
            wrap_vault TEXT NOT NULL,
            wrap_recovery TEXT,
            updated_at INTEGER NOT NULL
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы account_key_bundles");
    // Выводимые ключи личных переписок: шифротексты ML-KEM на пару версий (dm_kem.rs).
    dm_kem::ensure_schema(&pool).await;
    // Почта аккаунта (account_email.rs). В `email` — только подтверждённый кодом
    // адрес, строчными; ждущий подтверждения живёт в email_challenges. Один адрес —
    // один аккаунт.
    sqlx::query("ALTER TABLE users ADD COLUMN email TEXT")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE users ADD COLUMN email_verified_at INTEGER")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (email) WHERE email IS NOT NULL")
        .execute(&pool)
        .await
        .expect("Ошибка создания индекса users.email");
    // Заявка на код: привязка почты (`link`) или сброс пароля (`reset`), одна на
    // аккаунт и назначение. code_hash — HMAC, не код; reset_token_hash — SHA-256
    // одноразового токена сброса, выданного за верный код.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS email_challenges (
            id TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            purpose TEXT NOT NULL,
            email TEXT NOT NULL,
            code_hash TEXT NOT NULL,
            attempts INTEGER NOT NULL DEFAULT 0,
            sends INTEGER NOT NULL DEFAULT 1,
            created_at INTEGER NOT NULL,
            last_sent_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            reset_token_hash TEXT,
            reset_token_expires_at INTEGER,
            UNIQUE (username, purpose)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы email_challenges");
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_email_challenges_reset_token
         ON email_challenges (reset_token_hash) WHERE reset_token_hash IS NOT NULL",
    )
    .execute(&pool)
    .await
    .ok();
    // Часовые бюджеты писем (на аккаунт, на адрес, запросы сброса на IP) — в базе,
    // чтобы рестарт сервера не обнулял защиту от рассылки писем на чужой ящик.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS email_send_log (
            key TEXT NOT NULL,
            sent_at INTEGER NOT NULL
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы email_send_log");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_email_send_log_key ON email_send_log (key, sent_at)")
        .execute(&pool)
        .await
        .ok();
    // Запросы «Восстановить переписку» (history_recovery.rs): ждут, пока собеседник
    // появится в сети.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS history_recovery_requests (
            id TEXT PRIMARY KEY,
            requester TEXT NOT NULL,
            peer TEXT NOT NULL,
            scope TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            UNIQUE (requester, peer)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы history_recovery_requests");
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_history_recovery_peer
         ON history_recovery_requests (peer, status, expires_at)",
    )
    .execute(&pool)
    .await
    .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY,
            client_id TEXT,
            sender TEXT NOT NULL,
            receiver TEXT NOT NULL,
            filename TEXT NOT NULL,
            timestamp DATETIME NOT NULL,
            key_version INTEGER NOT NULL DEFAULT 2
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы messages");

    sqlx::query("ALTER TABLE messages ADD COLUMN server_id TEXT")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE messages ADD COLUMN channel_id TEXT")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE messages ADD COLUMN client_id TEXT")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE messages ADD COLUMN key_version INTEGER")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("DROP INDEX IF EXISTS idx_messages_client_id")
        .execute(&pool)
        .await
        .ok();
    sqlx::query(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_scope
         ON messages (client_id, sender, receiver, COALESCE(server_id, ''), COALESCE(channel_id, ''))
         WHERE client_id IS NOT NULL AND client_id <> ''",
    )
        .execute(&pool)
        .await
        .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS contacts (
            owner TEXT NOT NULL,
            contact TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (owner, contact)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы contacts");

    // «Удалён из контактов». Список контактов — явные записи плюс все, с кем есть
    // личная переписка; удаление стирало только явную запись, и человек с историей
    // тут же возвращался. Метка скрывает его, пока в переписке не появится
    // сообщение новее метки (см. contacts.rs).
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS contacts_hidden (
            owner TEXT NOT NULL,
            contact TEXT NOT NULL,
            hidden_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (owner, contact)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы contacts_hidden");

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS avatars (
            username TEXT PRIMARY KEY,
            mime_type TEXT NOT NULL,
            data BLOB NOT NULL,
            updated_at DATETIME NOT NULL
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы avatars");

    // Legacy `conversation_keys` table — dropped, not created.
    //
    // Its `key_value` column held the *actual* AES key for a conversation, in
    // plaintext, on the server. Nothing has read or written it for a long time
    // (the registry below replaced it and deliberately stores only a
    // non-secret fingerprint), so the rows were pure liability: a server-side
    // copy of the keys that make the end-to-end encryption end-to-end, sitting
    // in the same file as the ciphertext they open, surviving every backup.
    //
    // Dropping it is the only way to actually remove that copy — an unused table
    // is still a readable one. The row count is logged first so a deploy that
    // finds real rows leaves a record of how many keys had been exposed.
    if let Ok(count) =
        sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM conversation_keys").fetch_one(&pool).await
    {
        if count > 0 {
            warn!(
                "Удаляется устаревшая таблица conversation_keys с {} строк(ами) открытых ключей переписок",
                count
            );
        }
    }
    sqlx::query("DROP TABLE IF EXISTS conversation_keys")
        .execute(&pool)
        .await
        .ok();

    // Authoritative "which key is canonical for this conversation" registry.
    // Holds only a client-computed SHA-256 fingerprint of the key, never key
    // material — see conversation_keys.rs for why this exists (clients used to
    // invent a competing key whenever their local store came up empty, which is
    // how a single DM ended up with seven different keys in production).
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS conversation_key_registry (
            scope_key TEXT PRIMARY KEY,
            key_id TEXT NOT NULL,
            claimed_by TEXT NOT NULL,
            claimed_device_id TEXT NOT NULL DEFAULT '',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы conversation_key_registry");

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS account_devices (
            owner TEXT NOT NULL,
            device_id TEXT NOT NULL,
            label TEXT NOT NULL DEFAULT '',
            public_key TEXT NOT NULL DEFAULT '',
            signing_key TEXT NOT NULL DEFAULT '',
            key_package TEXT NOT NULL DEFAULT '{}',
            group_epoch INTEGER NOT NULL DEFAULT 1,
            approved INTEGER NOT NULL DEFAULT 0,
            revoked INTEGER NOT NULL DEFAULT 0,
            approved_by TEXT,
            history_days INTEGER NOT NULL DEFAULT 30,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            approved_at DATETIME,
            revoked_at DATETIME,
            PRIMARY KEY (owner, device_id)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы account_devices");
    // SHA-256 секрета устройства (заголовок X-Zali-Device-Secret). ID устройства
    // публичен, поэтому одобрять, отзывать, перерегистрировать устройство и читать
    // его конверты можно только зная секрет, который есть лишь у самого устройства.
    sqlx::query("ALTER TABLE account_devices ADD COLUMN secret_hash TEXT NOT NULL DEFAULT ''")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE account_devices ADD COLUMN history_days INTEGER NOT NULL DEFAULT 30")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE account_devices ADD COLUMN approved_at DATETIME")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE account_devices ADD COLUMN revoked_at DATETIME")
        .execute(&pool)
        .await
        .ok();
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_account_devices_owner_epoch
         ON account_devices (owner, group_epoch, created_at)",
    )
    .execute(&pool)
    .await
    .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS account_vault_events (
            event_id TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            device_id TEXT NOT NULL,
            issued_to_device_id TEXT,
            vault_epoch INTEGER NOT NULL,
            encrypted_vault_event TEXT NOT NULL,
            signature TEXT NOT NULL DEFAULT '',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы account_vault_events");
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_account_vault_events_owner_epoch
         ON account_vault_events (owner, vault_epoch, created_at)",
    )
    .execute(&pool)
    .await
    .ok();
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_account_vault_events_target
         ON account_vault_events (owner, issued_to_device_id, created_at)",
    )
    .execute(&pool)
    .await
    .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS conversation_key_envelopes (
            envelope_id TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            scope_key TEXT NOT NULL,
            sender TEXT NOT NULL,
            sender_device_id TEXT NOT NULL,
            recipient_device_id TEXT NOT NULL,
            key_id TEXT NOT NULL DEFAULT '',
            encrypted_key TEXT NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(owner, scope_key, sender_device_id, recipient_device_id, key_id)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы conversation_key_envelopes");

    // `key_id` belongs to the row's identity, and adding it needs a table rebuild:
    // the old UNIQUE was declared inline, so ALTER TABLE cannot widen it.
    //
    // What the narrow constraint did: one (owner, scope, sender device, recipient
    // device) could hold exactly ONE envelope, so publishing several keys for a scope
    // to the same device was a sequence of upserts over a single row and only the
    // last survived. That silently defeated the mechanism built to repair an
    // unreadable conversation — handleKeyRepublishRequest answers a "I cannot decrypt
    // this scope" with every candidate it holds, precisely because the one key the
    // requester certainly already has is the active one, and all of them but the last
    // were overwritten before the requester could fetch them. It also meant a device
    // that was offline while the key changed lost the previous key from this channel
    // for good. Distinct keys now occupy distinct rows.
    let envelopes_have_key_id = sqlx::query_scalar::<_, i64>(
        "SELECT COUNT(*) FROM pragma_table_info('conversation_key_envelopes') WHERE name = 'key_id'",
    )
    .fetch_one(&pool)
    .await
    .unwrap_or(0)
        > 0;
    if !envelopes_have_key_id {
        // One connection, one transaction, and nothing destructive outside it.
        //
        // The first version of this ran each statement through the pool — so
        // potentially four different connections — and cleaned up after a failure by
        // dropping the half-built table. That is the worst possible pairing: the
        // original is dropped in the middle, and if anything after that point fails,
        // the cleanup deletes the replacement too and the table is simply gone along
        // with every envelope in it. The integration test
        // `adding_key_id_to_the_envelope_table_preserves_existing_rows` reproduced
        // exactly that. SQLite makes DDL transactional, so the whole rebuild either
        // lands or rolls back and leaves the old table untouched.
        let rebuild = async {
            let mut conn = pool.acquire().await?;
            sqlx::query("BEGIN IMMEDIATE").execute(&mut *conn).await?;
            let staged = async {
                // Left over from an earlier interrupted attempt, if any: harmless to
                // drop, since it is never the live table.
                sqlx::query("DROP TABLE IF EXISTS conversation_key_envelopes_v2")
                    .execute(&mut *conn)
                    .await?;
                sqlx::query(
                    "CREATE TABLE conversation_key_envelopes_v2 (
                        envelope_id TEXT PRIMARY KEY,
                        owner TEXT NOT NULL,
                        scope_key TEXT NOT NULL,
                        sender TEXT NOT NULL,
                        sender_device_id TEXT NOT NULL,
                        recipient_device_id TEXT NOT NULL,
                        key_id TEXT NOT NULL DEFAULT '',
                        encrypted_key TEXT NOT NULL,
                        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                        UNIQUE(owner, scope_key, sender_device_id, recipient_device_id, key_id)
                    )",
                )
                .execute(&mut *conn)
                .await?;
                // Existing rows keep the empty key_id they effectively already had, so
                // nothing is dropped and every envelope stays fetchable.
                sqlx::query(
                    "INSERT INTO conversation_key_envelopes_v2
                        (envelope_id, owner, scope_key, sender, sender_device_id,
                         recipient_device_id, key_id, encrypted_key, created_at)
                     SELECT envelope_id, owner, scope_key, sender, sender_device_id,
                            recipient_device_id, '', encrypted_key, created_at
                       FROM conversation_key_envelopes",
                )
                .execute(&mut *conn)
                .await?;
                // The index names the old table and would otherwise block the rename;
                // it is recreated against the new one immediately below this block.
                sqlx::query("DROP INDEX IF EXISTS idx_conversation_key_envelopes_owner_device")
                    .execute(&mut *conn)
                    .await?;
                sqlx::query("DROP TABLE conversation_key_envelopes")
                    .execute(&mut *conn)
                    .await?;
                sqlx::query(
                    "ALTER TABLE conversation_key_envelopes_v2 RENAME TO conversation_key_envelopes",
                )
                .execute(&mut *conn)
                .await?;
                Ok::<(), sqlx::Error>(())
            }
            .await;
            match staged {
                Ok(()) => {
                    sqlx::query("COMMIT").execute(&mut *conn).await?;
                    Ok::<(), sqlx::Error>(())
                }
                Err(e) => {
                    let _ = sqlx::query("ROLLBACK").execute(&mut *conn).await;
                    Err(e)
                }
            }
        }
        .await;
        match rebuild {
            Ok(()) => info!("conversation_key_envelopes: key_id добавлен, таблица перестроена"),
            Err(e) => {
                // Rolled back, so the old table and every envelope in it are still
                // there. It just keeps collapsing distinct keys onto one row until
                // this succeeds on a later start.
                error!(
                    "Не удалось перестроить conversation_key_envelopes, откат: {}",
                    e
                );
            }
        }
    }

    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_conversation_key_envelopes_owner_device
         ON conversation_key_envelopes (owner, recipient_device_id, created_at)",
    )
    .execute(&pool)
    .await
    .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS history_tickets (
            ticket_id TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            issued_by_device_id TEXT NOT NULL,
            issued_to_device_id TEXT NOT NULL,
            conversation_id TEXT NOT NULL,
            from_time DATETIME NOT NULL,
            to_time DATETIME NOT NULL,
            expires_at DATETIME NOT NULL,
            encrypted_export_secrets TEXT NOT NULL,
            signature TEXT NOT NULL DEFAULT '',
            revoked INTEGER NOT NULL DEFAULT 0,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы history_tickets");
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_history_tickets_owner_device
         ON history_tickets (owner, issued_to_device_id, expires_at)",
    )
    .execute(&pool)
    .await
    .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS transparency_log (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            owner TEXT NOT NULL,
            event_type TEXT NOT NULL,
            group_epoch INTEGER NOT NULL,
            actor_device_id TEXT NOT NULL,
            target_device_id TEXT,
            event_json TEXT NOT NULL,
            signature TEXT NOT NULL DEFAULT '',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы transparency_log");
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_transparency_log_owner_seq
         ON transparency_log (owner, seq)",
    )
    .execute(&pool)
    .await
    .ok();

    // Append-only hash chain over every message event in a conversation —
    // creates, edits and deletions alike. See `hash_chain.rs` for the format;
    // the two unique indexes below are load-bearing, not hygiene: they are what
    // turns a lost race between two concurrent senders into a failed insert
    // (logged, chain intact) instead of two entries silently sharing a
    // position or a "<message>.<version>" label.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS message_hash_chain (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            conversation_scope TEXT NOT NULL,
            position INTEGER NOT NULL,
            message_number INTEGER NOT NULL,
            version INTEGER NOT NULL,
            label TEXT NOT NULL,
            message_id TEXT NOT NULL,
            event TEXT NOT NULL,
            actor TEXT NOT NULL,
            payload_sha256 TEXT NOT NULL,
            payload_size INTEGER NOT NULL,
            prev_hash TEXT NOT NULL,
            entry_hash TEXT NOT NULL,
            created_at TEXT NOT NULL
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы message_hash_chain");
    sqlx::query(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_message_hash_chain_position
         ON message_hash_chain (conversation_scope, position)",
    )
    .execute(&pool)
    .await
    .ok();
    sqlx::query(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_message_hash_chain_label
         ON message_hash_chain (conversation_scope, message_number, version)",
    )
    .execute(&pool)
    .await
    .ok();
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_message_hash_chain_message
         ON message_hash_chain (conversation_scope, message_id, version)",
    )
    .execute(&pool)
    .await
    .ok();
    // Лента удалений (`list_deleted_messages`) идёт по событию и `seq`.
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_message_hash_chain_event_seq
         ON message_hash_chain (event, seq)",
    )
    .execute(&pool)
    .await
    .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS servers (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            icon TEXT NOT NULL DEFAULT 'S',
            color TEXT NOT NULL DEFAULT '#cbff00',
            join_link TEXT NOT NULL DEFAULT '',
            owner TEXT NOT NULL,
            is_public INTEGER NOT NULL DEFAULT 1,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы servers");

    sqlx::query("ALTER TABLE servers ADD COLUMN avatar_mime TEXT")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE servers ADD COLUMN avatar_data BLOB")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE servers ADD COLUMN banner_mime TEXT")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE servers ADD COLUMN banner_data BLOB")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE servers ADD COLUMN join_link TEXT NOT NULL DEFAULT ''")
        .execute(&pool)
        .await
        .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS server_members (
            server_id TEXT NOT NULL,
            username TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'member',
            joined_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (server_id, username)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы server_members");

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS server_roles (
            server_id TEXT NOT NULL,
            role_id TEXT NOT NULL,
            name TEXT NOT NULL,
            color TEXT NOT NULL DEFAULT '#cbff00',
            can_view INTEGER NOT NULL DEFAULT 1,
            can_send INTEGER NOT NULL DEFAULT 1,
            can_manage INTEGER NOT NULL DEFAULT 0,
            can_manage_channels INTEGER NOT NULL DEFAULT 0,
            can_manage_roles INTEGER NOT NULL DEFAULT 0,
            can_invite INTEGER NOT NULL DEFAULT 0,
            can_attach INTEGER NOT NULL DEFAULT 1,
            can_embed INTEGER NOT NULL DEFAULT 1,
            can_react INTEGER NOT NULL DEFAULT 1,
            can_pin INTEGER NOT NULL DEFAULT 0,
            can_mention INTEGER NOT NULL DEFAULT 0,
            can_voice INTEGER NOT NULL DEFAULT 1,
            can_kick INTEGER NOT NULL DEFAULT 0,
            can_ban INTEGER NOT NULL DEFAULT 0,
            position INTEGER NOT NULL DEFAULT 0,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (server_id, role_id)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы server_roles");

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS channels (
            id TEXT PRIMARY KEY,
            server_id TEXT NOT NULL,
            name TEXT NOT NULL,
            topic TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL DEFAULT 'text',
            position INTEGER NOT NULL DEFAULT 0,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(server_id, name)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы channels");

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS channel_permissions (
            channel_id TEXT NOT NULL,
            role TEXT NOT NULL,
            can_view INTEGER NOT NULL DEFAULT 1,
            can_send INTEGER NOT NULL DEFAULT 1,
            can_manage INTEGER NOT NULL DEFAULT 0,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (channel_id, role)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы channel_permissions");

    let extra_server_role_columns = [
        ("can_manage_channels", "INTEGER NOT NULL DEFAULT 0"),
        ("can_manage_roles", "INTEGER NOT NULL DEFAULT 0"),
        ("can_invite", "INTEGER NOT NULL DEFAULT 0"),
        ("can_attach", "INTEGER NOT NULL DEFAULT 1"),
        ("can_embed", "INTEGER NOT NULL DEFAULT 1"),
        ("can_react", "INTEGER NOT NULL DEFAULT 1"),
        ("can_pin", "INTEGER NOT NULL DEFAULT 0"),
        ("can_mention", "INTEGER NOT NULL DEFAULT 0"),
        ("can_voice", "INTEGER NOT NULL DEFAULT 1"),
        ("can_kick", "INTEGER NOT NULL DEFAULT 0"),
        ("can_ban", "INTEGER NOT NULL DEFAULT 0"),
    ];
    for (column, definition) in extra_server_role_columns {
        let query = format!(
            "ALTER TABLE server_roles ADD COLUMN {} {}",
            column, definition
        );
        sqlx::query(&query).execute(&pool).await.ok();
    }
    // Право «Казна» (treasury.rs). Админ распоряжается казной независимо от флага,
    // но у его встроенной роли флаг ставится, чтобы редактор ролей не показывал
    // выключенную галочку. Только в момент появления колонки — повторный старт
    // ALTER'а падает, и настройки, сделанные руками, не перетираются.
    if sqlx::query("ALTER TABLE server_roles ADD COLUMN can_manage_treasury INTEGER NOT NULL DEFAULT 0")
        .execute(&pool)
        .await
        .is_ok()
    {
        sqlx::query("UPDATE server_roles SET can_manage_treasury = 1 WHERE role_id = 'admin'")
            .execute(&pool)
            .await
            .ok();
    }

    // Право «Переносить участников» (voice.rs::can_move_voice_members). Админ переносит всегда,
    // но у его встроенной роли флаг ставится — редактор ролей не должен показывать ему выключенную
    // галочку. Только в момент появления колонки, как у казны выше.
    if sqlx::query("ALTER TABLE server_roles ADD COLUMN can_move_members INTEGER NOT NULL DEFAULT 0")
        .execute(&pool)
        .await
        .is_ok()
    {
        sqlx::query("UPDATE server_roles SET can_move_members = 1 WHERE role_id = 'admin'")
            .execute(&pool)
            .await
            .ok();
    }

    // «Приглашения» стали базовым правом: у встроенной роли «Участник» оно
    // включено по умолчанию, а сервер наконец его проверяет. Раньше флаг не
    // читался нигде, так что у всех существующих серверов он 0 — один раз
    // (по маркеру) включаем его у «Участника», дальше настройки владельца
    // не перетираются.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS schema_flags (name TEXT PRIMARY KEY, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    )
    .execute(&pool)
    .await
    .ok();
    let marker = sqlx::query("INSERT OR IGNORE INTO schema_flags (name) VALUES ('member_can_invite_default')")
        .execute(&pool)
        .await;
    if matches!(marker, Ok(ref r) if r.rows_affected() == 1) {
        // Только публичные серверы: туда и так входят все, а на закрытых право
        // «Приглашения» у участника могло быть выключено владельцем сознательно.
        sqlx::query(
            "UPDATE server_roles SET can_invite = 1
             WHERE role_id = 'member'
               AND server_id IN (SELECT id FROM servers WHERE is_public != 0)",
        )
            .execute(&pool)
            .await
            .ok();
    }

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS server_invites (
            code TEXT PRIMARY KEY,
            server_id TEXT NOT NULL,
            created_by TEXT NOT NULL,
            max_uses INTEGER NOT NULL DEFAULT 0,
            uses INTEGER NOT NULL DEFAULT 0,
            expires_at DATETIME,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы server_invites");

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS reactions (
            message_id TEXT NOT NULL,
            reactor TEXT NOT NULL,
            emoji TEXT NOT NULL,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (message_id, reactor, emoji)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы reactions");

    // A user used to be limited to one reaction per message: the original PK was
    // (message_id, reactor), so setting a second emoji replaced the first instead
    // of adding alongside it. Widening the PK above only takes effect on a brand
    // new table — an existing on-disk db still has the old constraint, so detect
    // it via PRAGMA table_info and rebuild the table in place if needed.
    let reactions_columns = sqlx::query("PRAGMA table_info(reactions)")
        .fetch_all(&pool)
        .await
        .unwrap_or_default();
    let emoji_already_in_pk = reactions_columns.iter().any(|row| {
        let name: String = row.get("name");
        name == "emoji" && row.get::<i64, _>("pk") > 0
    });
    if !reactions_columns.is_empty() && !emoji_already_in_pk {
        let mut tx = pool
            .begin()
            .await
            .expect("Не удалось начать транзакцию миграции reactions");
        sqlx::query(
            "CREATE TABLE reactions_v2 (
                message_id TEXT NOT NULL,
                reactor TEXT NOT NULL,
                emoji TEXT NOT NULL,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (message_id, reactor, emoji)
            )",
        )
        .execute(&mut *tx)
        .await
        .expect("Ошибка создания таблицы reactions_v2");
        sqlx::query(
            "INSERT OR IGNORE INTO reactions_v2 (message_id, reactor, emoji, updated_at)
             SELECT message_id, reactor, emoji, updated_at FROM reactions",
        )
        .execute(&mut *tx)
        .await
        .expect("Ошибка копирования данных reactions -> reactions_v2");
        sqlx::query("DROP TABLE reactions")
            .execute(&mut *tx)
            .await
            .expect("Ошибка удаления старой таблицы reactions");
        sqlx::query("ALTER TABLE reactions_v2 RENAME TO reactions")
            .execute(&mut *tx)
            .await
            .expect("Ошибка переименования reactions_v2 -> reactions");
        tx.commit()
            .await
            .expect("Ошибка коммита миграции reactions");
        info!("Миграция reactions: PK расширен до (message_id, reactor, emoji)");
    }

    // Create indexes for fast queries
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_messages_receiver ON messages (receiver)")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages (sender)")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages (timestamp)")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_messages_server_channel ON messages (server_id, channel_id, timestamp)")
        .execute(&pool)
        .await
        .ok();
    // История лички (get_messages): `(sender=a AND receiver=b) OR (sender=b AND
    // receiver=a)` по одиночным индексам sender/receiver перебирала ВСЕ сообщения
    // пользователя со всеми собеседниками и сортировала их. С парой в индексе каждая
    // половина OR — прямой диапазон, уже упорядоченный по времени.
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_messages_dm_pair
         ON messages (sender, receiver, timestamp) WHERE server_id IS NULL",
    )
    .execute(&pool)
    .await
    .ok();
    // Скачивание архива сообщения/вложения (GET /api/download/:filename) ищет
    // запись по имени файла — без индекса это полный перебор таблицы на каждое
    // скачивание.
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_messages_filename ON messages (filename)")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_contacts_owner ON contacts (owner)")
        .execute(&pool)
        .await
        .ok();
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_server_members_server_id ON server_members (server_id)",
    )
    .execute(&pool)
    .await
    .ok();
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_server_members_username ON server_members (username)",
    )
    .execute(&pool)
    .await
    .ok();
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_server_roles_server_id ON server_roles (server_id)",
    )
    .execute(&pool)
    .await
    .ok();
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_channels_server_id ON channels (server_id)")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_channel_permissions_channel_id ON channel_permissions (channel_id)")
        .execute(&pool)
        .await
        .ok();
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_server_invites_server_id ON server_invites (server_id)",
    )
    .execute(&pool)
    .await
    .ok();
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_reactions_message_id ON reactions (message_id)")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_reactions_reactor ON reactions (reactor)")
        .execute(&pool)
        .await
        .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS push_subscriptions (
            id TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            endpoint TEXT NOT NULL UNIQUE,
            p256dh TEXT NOT NULL,
            auth TEXT NOT NULL,
            device_id TEXT,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы push_subscriptions");
    // Existing databases predate device_id (push.rs::push_suppressed_for); fails harmlessly
    // once the column is there.
    sqlx::query("ALTER TABLE push_subscriptions ADD COLUMN device_id TEXT")
        .execute(&pool)
        .await
        .ok();
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_push_subscriptions_username ON push_subscriptions (username)",
    )
    .execute(&pool)
    .await
    .ok();

    // FCM tokens of the native Android app, one per device of an account (fcm.rs).
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS fcm_tokens (
            token TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            device_id TEXT NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы fcm_tokens");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_fcm_tokens_username ON fcm_tokens (username)")
        .execute(&pool)
        .await
        .ok();

    // Последнее действие на каждом устройстве аккаунта, unix-секунды (device_activity.rs).
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS device_activity (
            username TEXT NOT NULL,
            device_id TEXT NOT NULL,
            last_active_at INTEGER NOT NULL,
            PRIMARY KEY (username, device_id)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы device_activity");
    // Тип устройства (desktop / mobile / browser) — от него окно активности; NULL —
    // клиент до 0.2b57 тип не сообщал.
    sqlx::query("ALTER TABLE device_activity ADD COLUMN kind TEXT")
        .execute(&pool)
        .await
        .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS client_diagnostic_reports (
            id TEXT PRIMARY KEY,
            reported_by TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT 'other',
            app_version TEXT NOT NULL DEFAULT '',
            platform TEXT NOT NULL DEFAULT '',
            payload TEXT NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы client_diagnostic_reports");
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_client_diagnostic_reports_user_time
         ON client_diagnostic_reports (reported_by, created_at)",
    )
    .execute(&pool)
    .await
    .ok();
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_client_diagnostic_reports_created_at
         ON client_diagnostic_reports (created_at)",
    )
    .execute(&pool)
    .await
    .ok();

    // Сообщения об ошибках от пользователей (bug_reports.rs): текст отдельно от
    // картинок, чтобы список не тянул BLOB'ы.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS bug_reports (
            id TEXT PRIMARY KEY,
            reported_by TEXT NOT NULL,
            body TEXT NOT NULL,
            app_version TEXT NOT NULL DEFAULT '',
            platform TEXT NOT NULL DEFAULT '',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы bug_reports");
    // Журнал клиента, приложенный к сообщению (с 0.2b74); старые строки — NULL.
    sqlx::query("ALTER TABLE bug_reports ADD COLUMN log TEXT")
        .execute(&pool)
        .await
        .ok();
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_bug_reports_created_at ON bug_reports (created_at)",
    )
    .execute(&pool)
    .await
    .ok();
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS bug_report_images (
            report_id TEXT NOT NULL,
            idx INTEGER NOT NULL,
            mime TEXT NOT NULL,
            data BLOB NOT NULL,
            PRIMARY KEY (report_id, idx)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы bug_report_images");

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS decrypt_failure_reports (
            id TEXT PRIMARY KEY,
            reported_by TEXT NOT NULL,
            reason TEXT NOT NULL DEFAULT '',
            payload TEXT NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы decrypt_failure_reports");
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_decrypt_failure_reports_reported_by
         ON decrypt_failure_reports (reported_by)",
    )
    .execute(&pool)
    .await
    .ok();
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_decrypt_failure_reports_created_at
         ON decrypt_failure_reports (created_at)",
    )
    .execute(&pool)
    .await
    .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS app_releases (
            platform TEXT PRIMARY KEY,
            version TEXT NOT NULL,
            notes TEXT NOT NULL DEFAULT '',
            download_url TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            mandatory INTEGER NOT NULL DEFAULT 0,
            published_at INTEGER NOT NULL
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы app_releases");
    // Подпись релиза офлайн-ключом разработчиков (updates.rs): сумма и ссылка без
    // неё приходят из одного и того же ответа, и сервер сам себе не свидетель.
    sqlx::query("ALTER TABLE app_releases ADD COLUMN signature TEXT NOT NULL DEFAULT ''")
        .execute(&pool)
        .await
        .ok();
    updates::init_release_channels(&pool).await;

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS coin_balances (
            username TEXT PRIMARY KEY,
            balance INTEGER NOT NULL DEFAULT 0
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы coin_balances");
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS coin_transactions (
            id TEXT PRIMARY KEY,
            from_user TEXT NOT NULL,
            to_user TEXT NOT NULL,
            amount INTEGER NOT NULL,
            idempotency_key TEXT NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(from_user, idempotency_key)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы coin_transactions");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_coin_transactions_to_user ON coin_transactions (to_user)")
        .execute(&pool)
        .await
        .ok();
    // clientId сообщения-карточки о переводе (см. coins.rs::CoinTransferRequest).
    // NULL — перевод сделан до появления привязки, '' — карточки не было (кошелёк).
    sqlx::query("ALTER TABLE coin_transactions ADD COLUMN card_client_id TEXT")
        .execute(&pool)
        .await
        .ok();
    // ZaliCoin-карточки в каналах: деньги уходят с баланса отправителя на
    // удержание при создании и возвращаются ему только за неактивированные
    // заряды (см. coins.rs). Удерживаемое = amount * (total_claims - claimed_count)
    // у карточек в статусе 'active', поэтому отдельной колонки под него нет —
    // её пришлось бы держать согласованной руками.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS coin_gifts (
            id TEXT PRIMARY KEY,
            sender TEXT NOT NULL,
            server_id TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            amount INTEGER NOT NULL,
            total_claims INTEGER NOT NULL,
            claimed_count INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'active',
            idempotency_key TEXT NOT NULL,
            created_at TEXT NOT NULL,
            finished_at TEXT,
            UNIQUE(sender, idempotency_key)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы coin_gifts");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_coin_gifts_sender_status ON coin_gifts (sender, status)")
        .execute(&pool)
        .await
        .ok();
    // PRIMARY KEY (gift_id, username) — это и есть «один заряд на аккаунт»:
    // вторая активация тем же аккаунтом упирается в ключ даже в обход проверок.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS coin_gift_claims (
            gift_id TEXT NOT NULL,
            username TEXT NOT NULL,
            amount INTEGER NOT NULL,
            claimed_at TEXT NOT NULL,
            PRIMARY KEY (gift_id, username)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы coin_gift_claims");

    // ---- Казна серверов (treasury.rs) ----
    // Отдельная таблица, а не строка в coin_balances под особым именем: id
    // сервера делил бы пространство имён с логинами пользователей.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS server_treasuries (
            server_id TEXT PRIMARY KEY,
            balance INTEGER NOT NULL DEFAULT 0
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы server_treasuries");
    // Журнал операций казны. Имена источника и адресата — снимок на момент
    // операции, чтобы история не теряла смысл после переименования/удаления.
    // UNIQUE(actor, idempotency_key) — повтор запроса не проводит операцию дважды.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS treasury_operations (
            id TEXT PRIMARY KEY,
            actor TEXT NOT NULL,
            source_kind TEXT NOT NULL,
            source_id TEXT NOT NULL,
            source_name TEXT NOT NULL,
            target_kind TEXT NOT NULL,
            target_id TEXT NOT NULL,
            target_name TEXT NOT NULL,
            amount INTEGER NOT NULL,
            recipients INTEGER NOT NULL DEFAULT 0,
            total INTEGER NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            idempotency_key TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(actor, idempotency_key)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы treasury_operations");
    for index in [
        "CREATE INDEX IF NOT EXISTS idx_treasury_operations_source ON treasury_operations (source_kind, source_id, created_at)",
        "CREATE INDEX IF NOT EXISTS idx_treasury_operations_target ON treasury_operations (target_kind, target_id, created_at)",
    ] {
        sqlx::query(index).execute(&pool).await.ok();
    }
    // Выплаты с сервера людям — раздел «От серверов» на экране ZaliCoin.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS treasury_payouts (
            operation_id TEXT NOT NULL,
            username TEXT NOT NULL,
            server_id TEXT NOT NULL,
            amount INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (operation_id, username)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы treasury_payouts");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_treasury_payouts_username ON treasury_payouts (username, created_at)")
        .execute(&pool)
        .await
        .ok();

    // ---- Профили, подписки, дружба, комментарии и автографы ----
    // Строка в user_profiles создаётся лениво, при первом сохранении: до этого
    // профиль отдаётся дефолтами, чтобы "ничего не заполнил" и "нет такого
    // пользователя" не выглядели одинаково.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS user_profiles (
            username TEXT PRIMARY KEY,
            display_name TEXT NOT NULL DEFAULT '',
            bio TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT '',
            location TEXT NOT NULL DEFAULT '',
            links TEXT NOT NULL DEFAULT '[]',
            accent_color TEXT NOT NULL DEFAULT '',
            comment_policy TEXT NOT NULL DEFAULT 'anyone',
            autograph_policy TEXT NOT NULL DEFAULT 'anyone',
            autograph_auto_approve TEXT NOT NULL DEFAULT 'nobody',
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы user_profiles");

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS user_follows (
            follower TEXT NOT NULL,
            target TEXT NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (follower, target)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы user_follows");
    // Счётчик подписчиков читается на каждом открытии профиля и идёт по target,
    // тогда как первичный ключ начинается с follower — без этого индекса это
    // скан всей таблицы.
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_user_follows_target ON user_follows (target)")
        .execute(&pool)
        .await
        .ok();

    // Дружба хранится ОДНОЙ строкой на пару, в лексикографическом порядке.
    // ---- Аддоны (addons.rs) ----
    // Реестр: за кем закреплён id аддона и каким ключом он подписан.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS addon_registry (
            addon_id TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            kind TEXT NOT NULL,
            public_key TEXT NOT NULL,
            key_fp TEXT NOT NULL,
            name TEXT NOT NULL DEFAULT '',
            claimed_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы addon_registry");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_addon_registry_owner ON addon_registry (owner)")
        .execute(&pool)
        .await
        .ok();
    // Время официальной подписи, по которой аддон сейчас зарегистрирован:
    // register_official не принимает подписи старше неё (иначе любой мог бы
    // повторить давнюю подпись, вернуть прежнего владельца и стереть облако).
    sqlx::query("ALTER TABLE addon_registry ADD COLUMN official_signed_at INTEGER NOT NULL DEFAULT 0")
        .execute(&pool)
        .await
        .ok();
    // Облако аддонов (addon_cloud.rs): один пул 10 МБ на аддон; область —
    // `shared` или `u:<имя>`. Прежняя таблица addon_cloud_data (по аккаунтам) не
    // выходила за разработку — стираем её, чтобы не путать.
    sqlx::query("DROP TABLE IF EXISTS addon_cloud_data").execute(&pool).await.ok();
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS addon_cloud (
            addon_id TEXT NOT NULL,
            scope TEXT NOT NULL,
            key TEXT NOT NULL,
            kind TEXT NOT NULL,
            value BLOB NOT NULL,
            size INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (addon_id, scope, key)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы addon_cloud");
    // Журнал чтения личных данных автором и отозванные сборки (addon_cloud.rs).
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS addon_cloud_audit (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            addon_id TEXT NOT NULL,
            actor TEXT NOT NULL,
            subject TEXT,
            key TEXT NOT NULL,
            action TEXT NOT NULL,
            at INTEGER NOT NULL
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы addon_cloud_audit");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_addon_cloud_audit_addon ON addon_cloud_audit (addon_id, subject)")
        .execute(&pool)
        .await
        .ok();
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS addon_revocations (
            addon_id TEXT NOT NULL,
            digest TEXT NOT NULL,
            reason TEXT NOT NULL DEFAULT '',
            revoked_at INTEGER NOT NULL,
            PRIMARY KEY (addon_id, digest)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы addon_revocations");
    // Казна аддона — отдельная таблица, как и у серверов: id аддона не должен
    // делить пространство имён с логинами в coin_balances.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS addon_treasuries (
            addon_id TEXT PRIMARY KEY,
            balance INTEGER NOT NULL DEFAULT 0
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы addon_treasuries");
    // Журнал взносов и выводов. «Доступно к выводу» считается из него:
    // взносы старше срока удержания минус уже выведенное.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS addon_coin_ops (
            id TEXT PRIMARY KEY,
            addon_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            username TEXT NOT NULL,
            amount INTEGER NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            idempotency_key TEXT NOT NULL,
            created_ms INTEGER NOT NULL,
            UNIQUE(username, kind, idempotency_key)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы addon_coin_ops");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_addon_coin_ops_addon ON addon_coin_ops (addon_id, kind, created_ms)")
        .execute(&pool)
        .await
        .ok();
    // Магазин аддонов (addon_store.rs): листинг на аддон и покупки-лицензии.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS addon_store_listings (
            addon_id TEXT PRIMARY KEY,
            owner TEXT NOT NULL,
            version TEXT NOT NULL,
            digest TEXT NOT NULL,
            name TEXT NOT NULL,
            summary TEXT NOT NULL DEFAULT '',
            author TEXT NOT NULL DEFAULT '',
            permissions TEXT NOT NULL DEFAULT '[]',
            price INTEGER NOT NULL DEFAULT 0,
            size INTEGER NOT NULL,
            published_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'active',
            icon_ext TEXT NOT NULL DEFAULT '',
            bg_ext TEXT NOT NULL DEFAULT ''
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы addon_store_listings");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_addon_store_listings_owner ON addon_store_listings (owner, status)")
        .execute(&pool)
        .await
        .ok();
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS addon_store_purchases (
            addon_id TEXT NOT NULL,
            buyer TEXT NOT NULL,
            price INTEGER NOT NULL DEFAULT 0,
            version TEXT NOT NULL DEFAULT '',
            at INTEGER NOT NULL,
            tx_id TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (addon_id, buyer)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы addon_store_purchases");
    // Счётчики событий хаба (event_live.rs): вклад человека в общий прогресс.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS event_counters (
            event_id TEXT NOT NULL,
            key      TEXT NOT NULL,
            username TEXT NOT NULL,
            value    INTEGER NOT NULL,
            PRIMARY KEY (event_id, key, username)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы event_counters");
    // Розыгрыши ZaliCoin (raffles.rs): сам розыгрыш, диапазоны призов и участники.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS raffles (
            id TEXT PRIMARY KEY,
            creator TEXT NOT NULL,
            server_id TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            title TEXT NOT NULL,
            ends_at INTEGER NOT NULL,
            status TEXT NOT NULL,
            escrow INTEGER NOT NULL DEFAULT 0,
            refunded INTEGER NOT NULL DEFAULT 0,
            idempotency_key TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            drawn_at INTEGER NOT NULL DEFAULT 0,
            UNIQUE(creator, idempotency_key)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы raffles");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_raffles_due ON raffles (status, ends_at)")
        .execute(&pool)
        .await
        .ok();
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS raffle_prizes (
            raffle_id TEXT NOT NULL,
            from_place INTEGER NOT NULL,
            to_place INTEGER NOT NULL,
            kind TEXT NOT NULL,
            amount INTEGER NOT NULL DEFAULT 0,
            label TEXT NOT NULL,
            secret TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (raffle_id, from_place)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы raffle_prizes");
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS raffle_entries (
            raffle_id TEXT NOT NULL,
            username TEXT NOT NULL,
            joined_at INTEGER NOT NULL,
            place INTEGER NOT NULL DEFAULT 0,
            prize_label TEXT NOT NULL DEFAULT '',
            prize_secret TEXT NOT NULL DEFAULT '',
            prize_amount INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (raffle_id, username)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы raffle_entries");
    // Заявки на официальную подпись: одна на сборку (id + отпечаток), решает
    // оператор вручную. Одобрение относится к ровно этой сборке.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS addon_official_requests (
            addon_id TEXT NOT NULL,
            version TEXT NOT NULL,
            digest TEXT NOT NULL,
            owner TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL,
            decision_note TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            decided_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (addon_id, digest)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы addon_official_requests");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_addon_official_requests_owner ON addon_official_requests (owner, status)")
        .execute(&pool)
        .await
        .ok();
    // Заявка «на проверку и в магазин»: вместе с ней на сервер уходит сам файл
    // (addon_store::submit), а `store_price` ≥ 0 означает «после одобрения
    // подписать официально и выложить». −1 — обычная заявка только на подпись.
    sqlx::query("ALTER TABLE addon_official_requests ADD COLUMN store_price INTEGER NOT NULL DEFAULT -1")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("ALTER TABLE addon_official_requests ADD COLUMN store_summary TEXT NOT NULL DEFAULT ''")
        .execute(&pool)
        .await
        .ok();
    // Установки, запуски и выданные подписи. Статистика автора считается отсюда.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS addon_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            addon_id TEXT NOT NULL,
            username TEXT NOT NULL,
            kind TEXT NOT NULL,
            version TEXT NOT NULL DEFAULT '',
            at INTEGER NOT NULL
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы addon_events");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_addon_events_addon ON addon_events (addon_id, kind, at)")
        .execute(&pool)
        .await
        .ok();
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_addon_events_user ON addon_events (username, kind, at)")
        .execute(&pool)
        .await
        .ok();

    // Режим «в игре» (focus.rs): одна строка на аккаунт. `games` и `people` — JSON-
    // массивы строк; пустой `games` означает «в любой игре».
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS game_focus_settings (
            username TEXT PRIMARY KEY,
            mode TEXT NOT NULL DEFAULT 'off',
            audience TEXT NOT NULL DEFAULT 'everyone',
            games TEXT NOT NULL DEFAULT '[]',
            people TEXT NOT NULL DEFAULT '[]',
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы game_focus_settings");

    settings_sync::init_table(&pool).await;
    read_marks::init_table(&pool).await;
    browser_profiles::init_table(&pool).await;
    activity::init_game_history_table(&pool).await;
    favicons::init_table(&pool).await;
    game_art::init_table(&pool).await;
    badges::init_table(&pool).await;
    antifraud::init_tables(&pool).await;
    referral::init_tables(&pool).await;
    spaces::init_tables(&pool).await;
    geo::init_tables(&pool).await;
    oauth::init_tables(&pool).await;

    // Две зеркальные строки пришлось бы держать согласованными при каждом
    // удалении, а рассинхрон дал бы "друг у одного, не друг у другого".
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS friend_links (
            user_low TEXT NOT NULL,
            user_high TEXT NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (user_low, user_high)
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы friend_links");
    sqlx::query("CREATE INDEX IF NOT EXISTS idx_friend_links_high ON friend_links (user_high)")
        .execute(&pool)
        .await
        .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS friend_requests (
            id TEXT PRIMARY KEY,
            requester TEXT NOT NULL,
            target TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            message TEXT NOT NULL DEFAULT '',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            responded_at DATETIME
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы friend_requests");
    // Частичный UNIQUE: одна ЖИВАЯ заявка на пару. Полный UNIQUE запретил бы
    // повторно попроситься после отказа — то есть отказ работал бы как
    // вечный бан, чего никто не выбирал.
    sqlx::query(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_friend_requests_pending
         ON friend_requests (requester, target) WHERE status = 'pending'",
    )
    .execute(&pool)
    .await
    .ok();
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_friend_requests_target
         ON friend_requests (target, status)",
    )
    .execute(&pool)
    .await
    .ok();

    sqlx::query(
        "CREATE TABLE IF NOT EXISTS profile_comments (
            id TEXT PRIMARY KEY,
            profile_username TEXT NOT NULL,
            author TEXT NOT NULL,
            body TEXT NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы profile_comments");
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_profile_comments_profile
         ON profile_comments (profile_username, created_at)",
    )
    .execute(&pool)
    .await
    .ok();

    // Автографы ВЕКТОРНЫЕ: paths — JSON со штрихами в синтаксисе SVG path,
    // а x/y/width/height — ДОЛИ стены, а не пиксели. Поэтому стена одинаково
    // раскладывается на телефоне и на 5K-мониторе, и рисунок масштабируется
    // без потери качества. Растр здесь не хранится вообще.
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS profile_autographs (
            id TEXT PRIMARY KEY,
            profile_username TEXT NOT NULL,
            author TEXT NOT NULL,
            paths TEXT NOT NULL,
            view_box TEXT NOT NULL DEFAULT '0 0 100 100',
            x REAL NOT NULL DEFAULT 0,
            y REAL NOT NULL DEFAULT 0,
            width REAL NOT NULL DEFAULT 0.25,
            height REAL NOT NULL DEFAULT 0.25,
            rotation REAL NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'pending',
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            reviewed_at DATETIME
        )",
    )
    .execute(&pool)
    .await
    .expect("Ошибка создания таблицы profile_autographs");
    sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_profile_autographs_profile
         ON profile_autographs (profile_username, status)",
    )
    .execute(&pool)
    .await
    .ok();

    // Runs last: it rewrites rows in the two conversation-key tables, so both must
    // already exist. Idempotent, so a restart is free once everything is folded.
    match crate::conversation_keys::migrate_scope_casing(&pool).await {
        Ok(0) => {}
        Ok(folded) => tracing::info!("Скоупы ключей приведены к каноническому виду: {}", folded),
        // Not fatal: the clients canonicalise scopes on their side too, so a failed
        // fold degrades to the pre-migration behaviour rather than a dead server.
        Err(e) => tracing::error!("Ошибка миграции регистра scope-ключей: {}", e),
    }

    pool
}

/// Builds a fully migrated, seeded `AppState` rooted at `data_dir`. Used by
/// both production startup (`run`) and integration tests, so every test gets
/// the exact same schema/seed data production does — just in an isolated
/// per-test directory instead of the canonical one.
pub async fn build_app_state(data_dir: PathBuf, config: Config) -> Arc<AppState> {
    let uploads_dir = data_dir.join("uploads");
    let releases_dir = data_dir.join("releases");
    fs::create_dir_all(&data_dir).await.ok();
    fs::create_dir_all(&uploads_dir).await.ok();
    fs::create_dir_all(&releases_dir).await.ok();
    fs::create_dir_all(updates::release_notes_dir(&releases_dir)).await.ok();

    let pool = init_db(&data_dir).await;

    if let Err(e) =
        migrate_legacy_storage(&pool, &data_dir.join("zali_messenger.db"), &uploads_dir).await
    {
        warn!("Миграция legacy storage завершилась с ошибкой: {}", e);
    }
    if let Err(e) = migrate_asset_files(&pool, &data_dir).await {
        warn!("Миграция asset storage завершилась с ошибкой: {}", e);
    }

    // Was seed_default_servers(): it also ran this migration, then went on to
    // create six demo servers (Zali Hub, Dev Team, Friends, Music, Games,
    // Study) owned by a synthetic "system" account whenever the servers table
    // was empty — which on a fresh install is every single first boot. The
    // seeding itself is gone (see the removal note in storage.rs); this call
    // is the one part of that function that was a real schema migration and
    // still has to run on every boot.
    ensure_message_columns(&pool).await.ok();
    seed_zalicoin(&pool).await.ok();
    if let Err(e) = referral::fund_referral_pool(&pool).await {
        error!("Ошибка пополнения реферального фонда: {}", e);
    }
    sqlx::query(
        "INSERT OR IGNORE INTO server_members (server_id, username, role, joined_at)
         SELECT id, owner, 'owner', created_at FROM servers",
    )
    .execute(&pool)
    .await
    .ok();

    init_server_metrics();
    let addon_signer = addons::AddonSigner::load_or_create(&data_dir);
    let device_activity = device_activity::load_device_activity(&pool).await;
    let moderation = moderation::ModerationRuntime::load(&pool).await;
    let mailer = mailer::Mailer::start(&config.mail, &data_dir);
    let (sfu_out_tx, sfu_out_rx) = tokio::sync::mpsc::unbounded_channel();
    let sfu = config.sfu.clone().and_then(|cfg| sfu::start(cfg, sfu_out_tx));
    let state = Arc::new(AppState {
        db: pool,
        data_dir,
        uploads_dir,
        releases_dir,
        user_connections: DashMap::new(),
        event_rooms: DashMap::new(),
        push_presence: DashMap::new(),
        device_activity,
        focus_pending: DashMap::new(),
        addon_signer,
        oidc_signer: tokio::sync::OnceCell::new(),
        voice_rooms: DashMap::new(),
        user_voice_rooms: DashMap::new(),
        ended_voice_rooms: DashMap::new(),
        sfu,
        ws_tickets: DashMap::new(),
        key_envelope_notified_at: DashMap::new(),
        login_attempts: DashMap::new(),
        suggest_relations: DashMap::new(),
        presence_audience: DashMap::new(),
        login_attempts_last_swept: std::sync::Mutex::new(Instant::now()),
        moderation,
        antifraud: antifraud::Runtime::new(),
        mailer,
        config,
    });
    antifraud::spawn_janitor(Arc::clone(&state));
    // Очередь жалоб: без OPENROUTER_API_KEY задача не стартует, жалобы ждут.
    moderation::spawn_worker(Arc::clone(&state));
    voice::spawn_sfu_relay(Arc::clone(&state), sfu_out_rx);
    state
}

/// Можно ли держать `ALLOW_GUEST_MODE=true` при текущей привязке: только на
/// loopback-адресе из `BIND_ADDR` (сокет от systemd считается внешним) либо с явным
/// подтверждением `ZALI_GUEST_MODE_I_UNDERSTAND=true`.
pub(crate) fn guest_mode_bind_allowed() -> bool {
    if std::env::var("ZALI_GUEST_MODE_I_UNDERSTAND")
        .map(|v| v.trim().eq_ignore_ascii_case("true"))
        .unwrap_or(false)
    {
        return true;
    }
    if std::env::var_os("LISTEN_FDS").is_some() {
        return false;
    }
    match std::env::var("BIND_ADDR") {
        Ok(raw) => raw
            .parse::<SocketAddr>()
            .map(|addr| addr.ip().is_loopback())
            .unwrap_or(false),
        Err(_) => false,
    }
}

/// Builds the full route table wired to `state`, minus binding/serving —
/// callers decide how to run it (production binds a real port, tests bind
/// `127.0.0.1:0` and drive it with a real HTTP/WS client).
pub fn build_router(state: Arc<AppState>) -> Router {
    let origins: Vec<HeaderValue> = state
        .config
        .allowed_origins
        .iter()
        .filter_map(|o| o.parse::<HeaderValue>().ok())
        .collect();

    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::list(origins))
        .allow_credentials(true)
        .allow_headers([
            axum::http::header::AUTHORIZATION,
            axum::http::header::CONTENT_TYPE,
            axum::http::header::COOKIE,
            HeaderName::from_static("x-zali-device-id"),
            HeaderName::from_static("x-zali-device-secret"),
            // Случайный id установки приложения: по нему антифрод узнаёт устройство,
            // с которого уже входил приостановленный аккаунт (antifraud.rs).
            HeaderName::from_static("x-zali-install-id"),
            // Web client's apiFetch() stamps every request with this for log
            // correlation (see loadStoredMessageCache-adjacent apiHeaders() in
            // interface.js). Missing here made the browser's CORS preflight silently
            // refuse to send the actual request for ANY api call from a browser
            // context (fetch() rejects with a generic "Failed to fetch", no server
            // log entry at all) — native shells were unaffected since they bypass
            // fetch() via the native HTTP bridge.
            HeaderName::from_static("x-request-id"),
            // Отпечаток запущенной сборки аддона (облако, вклады в казну): без
            // него в списке браузерный preflight молча рвал бы каждый такой запрос.
            HeaderName::from_static("x-zali-addon-digest"),
        ])
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::DELETE,
            Method::PUT,
            Method::PATCH,
        ]);

    let max_upload = state.config.max_upload_bytes;

    Router::new()
        .route("/api/auth/register", post(register))
        .route("/api/auth/login", post(login))
        .route("/api/auth/refresh", post(refresh_session))
        .route("/api/auth/ws-ticket", post(create_ws_ticket))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/password", post(change_password))
        .route("/api/auth/params", get(account_keys::auth_params))
        .route("/api/auth/upgrade", post(account_keys::upgrade_auth))
        .route(
            "/api/account/key-bundle",
            get(account_keys::get_account_key_bundle).put(account_keys::put_account_key_bundle),
        )
        .route("/api/users/:username/account-keys", get(account_keys::get_user_account_keys))
        .route("/api/dm-kem", get(dm_kem::list_dm_kem).put(dm_kem::put_dm_kem))
        .route("/api/account/capabilities", put(dm_kem::put_capabilities))
        .route("/api/auth/me", get(me).patch(update_me))
        .route("/api/auth/email/config", get(account_email::email_config))
        .route("/api/gifs/config", get(gifs::gifs_config))
        .route(
            "/api/auth/email",
            get(account_email::email_status).post(account_email::start_email_link),
        )
        .route("/api/auth/email/resend", post(account_email::resend_email_link))
        .route("/api/auth/email/confirm", post(account_email::confirm_email_link))
        .route(
            "/api/auth/email/pending",
            axum::routing::delete(account_email::cancel_email_link),
        )
        .route("/api/auth/password-reset", post(account_email::start_password_reset))
        .route("/api/auth/password-reset/verify", post(account_email::verify_password_reset))
        .route("/api/auth/password-reset/complete", post(account_email::complete_password_reset))
        .route(
            "/api/history-recovery",
            get(history_recovery::list_recovery).post(history_recovery::request_recovery),
        )
        .route("/api/history-recovery/:id/fulfill", post(history_recovery::fulfill_recovery))
        .route("/api/users", get(get_users))
        .route("/api/users/suggest", get(suggest_users))
        .route("/api/users/:username/devices", get(get_user_public_devices))
        .route("/api/avatar/:username", get(get_avatar))
        .route("/api/avatar", post(upload_avatar).delete(delete_avatar))
        .route("/api/contacts", get(get_contacts).post(add_contact))
        .route(
            "/api/contacts/:username",
            axum::routing::delete(delete_contact),
        )
        .route("/api/servers", get(get_servers).post(create_server))
        .route("/api/discover/servers", get(get_public_servers))
        .route("/api/servers/join", post(join_server_link))
        .route(
            "/api/servers/:server_id/channels",
            get(get_channels).post(create_channel),
        )
        .route(
            "/api/servers/:server_id/channels/:channel_id",
            patch(update_channel).delete(delete_channel),
        )
        .route(
            "/api/servers/:server_id/channels/:channel_id/voice",
            get(get_voice_channel_presence),
        )
        .route("/api/servers/:server_id/voice", get(get_server_voice_presence))
        .route("/api/servers/:server_id", put(update_server))
        .route(
            "/api/servers/:server_id/assets/avatar",
            get(get_server_avatar)
                .put(set_server_avatar)
                .delete(delete_server_avatar),
        )
        .route(
            "/api/servers/:server_id/assets/banner",
            get(get_server_banner)
                .put(set_server_banner)
                .delete(delete_server_banner),
        )
        .route(
            "/api/servers/:server_id/members",
            get(get_server_members),
        )
        .route(
            "/api/servers/:server_id/members/:username",
            patch(update_server_member).delete(delete_server_member),
        )
        .route(
            "/api/servers/:server_id/membership",
            axum::routing::delete(leave_server),
        )
        .route(
            "/api/servers/:server_id/roles",
            get(get_server_roles).post(create_server_role),
        )
        .route(
            "/api/servers/:server_id/roles/:role_id",
            patch(update_server_role).delete(delete_server_role),
        )
        .route(
            "/api/servers/:server_id/invites",
            get(get_server_invites).post(create_server_invite),
        )
        .route("/api/invites/:code/join", post(join_server_invite))
        .route(
            "/api/servers/:server_id/channels/:channel_id/permissions",
            get(get_channel_permissions).put(update_channel_permissions),
        )
        .route(
            "/api/servers/:server_id",
            axum::routing::delete(delete_server),
        )
        .route(
            "/api/servers/:server_id/channels/:channel_id/messages",
            get(get_server_messages).post(upload_server_message),
        )
        .route("/api/devices", get(get_devices).post(register_device))
        .route("/api/devices/approve", post(approve_device))
        .route(
            "/api/devices/:device_id",
            axum::routing::delete(revoke_device),
        )
        .route(
            "/api/vault/events",
            get(get_vault_events)
                .post(post_vault_event)
                .delete(delete_vault_events),
        )
        .route(
            "/api/key-envelopes",
            get(get_key_envelopes)
                .post(post_key_envelope)
                .delete(delete_key_envelopes),
        )
        .route("/api/conversation-keys", get(get_conversation_keys))
        .route("/api/conversation-keys/claim", post(claim_conversation_key))
        .route(
            "/api/conversation-keys/republish",
            post(request_key_republish),
        )
        .route(
            "/api/history-tickets",
            get(get_history_tickets).post(create_history_ticket),
        )
        .route("/api/transparency-log", get(get_transparency_log))
        .route("/api/messages/:user", get(get_messages))
        .route("/api/message/:id/reaction", post(set_message_reaction))
        .route("/api/upload", post(upload_message))
        .route("/api/download/:id", get(download_message))
        .route(
            "/api/message/:id",
            put(edit_message).delete(delete_message),
        )
        // Scope goes in the query string, not the path: `dm:alice:bob` and
        // `server:<id>:<id>` both contain colons, and a path segment carrying
        // them has to survive every proxy and client URL encoder on the way in.
        .route(
            "/api/conversations/hash-chain",
            get(get_conversation_hash_chain),
        )
        .route(
            "/api/conversations/hash-chain/verify",
            get(verify_conversation_hash_chain),
        )
        .route(
            "/api/conversations/hash-chain.zali",
            get(download_conversation_hash_chain),
        )
        // Надгробия удалённых сообщений для устройств, пропустивших `message_deleted`.
        .route(
            "/api/conversations/deleted-messages",
            get(list_deleted_messages),
        )
        .route("/ws", get(ws_handler))
        .route("/api/voice/turn-credentials", get(get_turn_credentials))
        // Без сессии: секрет звонка из пуша (voice.rs, decline_call_with_token).
        .route("/api/voice/call/decline", post(decline_call_with_token))
        .route("/api/push/vapid-public-key", get(get_vapid_public_key))
        .route("/api/push/subscribe", post(subscribe_push))
        .route("/api/push/unsubscribe", post(unsubscribe_push))
        .route("/api/push/fcm/register", post(register_fcm_token))
        .route("/api/push/device/unregister", post(unregister_push_device))
        .route("/api/devices/activity", get(device_activity::get_device_activity))
        .route("/api/presence", get(presence::get_presence))
        .route(
            "/api/diagnostics/decrypt-failure",
            post(report_decrypt_failure),
        )
        // Общие отчёты клиентов и чтение для оператора (RELEASE_ADMIN_TOKEN) —
        // diagnostics.rs; клиент: sendDiagnosticReport, скрипт: scripts/diag_reports.py.
        .route("/api/diagnostics/report", post(report_client_diagnostics))
        .route("/api/diagnostics/reports", get(list_reports))
        .route("/api/diagnostics/reports/:id", get(get_report))
        .route("/api/diagnostics/metrics", get(get_metrics))
        // «Сообщить об ошибке»: текст + скриншоты base64 внутри JSON (bug_reports.rs);
        // чтение — оператор за RELEASE_ADMIN_TOKEN.
        .route(
            "/api/bug-reports",
            post(bug_reports::submit)
                .layer(DefaultBodyLimit::max(bug_reports::MAX_BODY_BYTES + 4096))
                .get(bug_reports::list),
        )
        .route("/api/bug-reports/:id", get(bug_reports::get))
        .route("/api/bug-reports/:id/images/:idx", get(bug_reports::image))
        // Жалобы на сообщения и состояние аккаунта (moderation.rs); оператор —
        // за RELEASE_ADMIN_TOKEN, как диагностика.
        .route("/api/moderation/reports", post(moderation::submit_report))
        .route("/api/moderation/standing", get(moderation::get_standing))
        .route("/api/moderation/violations/:id", get(moderation::get_violation))
        .route(
            "/api/moderation/violations/:id/appeal",
            post(moderation::appeal_violation),
        )
        .route("/api/admin/antifraud", get(antifraud::admin_overview))
        .route("/api/admin/moderation/queue", get(moderation::admin_queue))
        .route(
            "/api/admin/moderation/reports/:id/decide",
            post(moderation::admin_decide_report),
        )
        .route(
            "/api/admin/moderation/violations/:id/revoke",
            post(moderation::admin_revoke_violation),
        )
        .route(
            "/api/admin/moderation/violations/:id/confirm",
            post(moderation::admin_confirm_violation),
        )
        // ---- Профили ----
        // Порядок важен: axum матчит по дереву, и статические сегменты
        // (`/api/profile/comments/:id`) должны стоять ДО параметрических
        // (`/api/profile/:username`), иначе имя пользователя "comments"
        // перехватит удаление комментария.
        .route(
            "/api/profile/comments/:comment_id",
            axum::routing::delete(delete_profile_comment),
        )
        .route("/api/profile/autographs/:autograph_id", post(moderate_autograph))
        .route("/api/favicon/:host", get(favicons::get_favicon))
        // Галочки пользователей и серверов: справочник — всем, выдача — оператору (badges.rs).
        .route("/api/badges", get(badges::list_badges))
        .route("/api/admin/badges", put(badges::set_badge))
        .route("/api/game-art/:name", get(game_art::get_game_art))
        .route("/api/profile/:username", get(get_profile))
        .route(
            "/api/profile/:username/comments",
            get(get_profile_comments).post(create_profile_comment),
        )
        .route(
            "/api/profile/:username/autographs",
            get(get_autographs).post(create_autograph),
        )
        .route(
            "/api/profile/:username/follow",
            post(follow_user).delete(unfollow_user),
        )
        .route("/api/profile/:username/followers", get(get_followers))
        .route("/api/profile", put(update_profile))
        .route(
            "/api/friends",
            get(get_friends),
        )
        .route("/api/friends/:username", axum::routing::delete(remove_friend))
        .route(
            "/api/friends/requests",
            get(get_friend_requests).post(create_friend_request),
        )
        .route("/api/friends/requests/:request_id", post(respond_friend_request))
        .route("/api/coins/balance", get(get_coin_balance))
        .route("/api/coins/distribution", get(get_coin_distribution))
        .route("/api/coins/transfer", post(transfer_coins))
        .route("/api/coins/transfers/:transfer_id", get(get_coin_transfer))
        .route("/api/coins/gifts", get(lookup_coin_gifts).post(create_coin_gift))
        .route("/api/coins/gifts/mine", get(get_my_active_coin_gifts))
        .route("/api/coins/gifts/:gift_id/claim", post(claim_coin_gift))
        .route("/api/coins/gifts/:gift_id/cancel", post(cancel_coin_gift))
        .route("/api/raffles", get(raffles::lookup_raffles).post(raffles::create_raffle))
        .route("/api/raffles/mine", get(raffles::my_raffles))
        .route("/api/raffles/:id/join", post(raffles::join_raffle))
        .route("/api/raffles/:id/cancel", post(raffles::cancel_raffle))
        .route("/api/spaces", post(spaces::create_space))
        .route("/oauth/authorize", get(oauth::authorize_entry))
        .route("/api/oauth/authorize/info", get(oauth::authorize_info))
        .route("/api/oauth/authorize", post(oauth::authorize_decision))
        .route("/api/oauth/clients", get(oauth::list_clients).post(oauth::create_client))
        .route("/api/oauth/clients/:client_id", put(oauth::update_client).delete(oauth::delete_client))
        .route("/api/oauth/clients/:client_id/secret", post(oauth::rotate_client_secret))
        .route("/api/oauth/grants", get(oauth::list_grants))
        .route("/api/oauth/grants/:client_id", axum::routing::delete(oauth::revoke_grant))
        .route("/api/geo/state", get(geo::get_state))
        .route("/api/geo/circles", post(geo::create_circle))
        .route("/api/geo/circles/:circle_id", put(geo::rename_circle).delete(geo::delete_circle))
        .route("/api/geo/circles/:circle_id/members", post(geo::invite_members))
        .route("/api/geo/circles/:circle_id/members/:username", axum::routing::delete(geo::kick_member))
        .route("/api/geo/circles/:circle_id/accept", post(geo::accept_invite))
        .route("/api/geo/circles/:circle_id/leave", post(geo::leave_circle))
        .route("/api/geo/circles/:circle_id/share", put(geo::put_share).delete(geo::delete_share))
        .route("/api/geo/positions", post(geo::post_positions))
        .route("/api/geo/tracks", get(geo::get_tracks).put(geo::put_track))
        .route("/api/geo/marks", post(geo::create_mark))
        .route("/api/geo/marks/:mark_id", put(geo::update_mark).delete(geo::delete_mark))
        .route("/api/geo/tiles/:z/:x/:y", get(geo::get_tile))
        .route("/api/referral", get(referral::get_referral))
        .route("/api/referral/claim", post(referral::claim_referral))
        .route("/api/coins/treasuries/managed", get(get_managed_treasuries))
        .route("/api/coins/server-payouts", get(get_my_server_payouts))
        .route("/api/servers/:server_id/treasury", get(get_server_treasury))
        .route("/api/servers/:server_id/treasury/deposit", post(deposit_to_treasury))
        .route("/api/servers/:server_id/treasury/payout", post(payout_from_treasury))
        .route("/api/activity", get(activity::get_activity))
        .route(
            "/api/game-focus",
            get(focus::get_settings).put(focus::put_settings),
        )
        .route(
            "/api/servers/:server_id/browser-profile",
            get(browser_profiles::get_profile).put(browser_profiles::put_profile),
        )
        .route(
            "/api/settings-sync",
            get(settings_sync::get_settings).put(settings_sync::put_settings),
        )
        .route(
            "/api/read-marks",
            get(read_marks::get_marks).put(read_marks::put_marks),
        )
        .route("/api/message/:id/notify-now", post(focus::notify_now))
        .route("/api/addons/signing-key", get(addons::get_signing_keys))
        .route("/api/addons/sign", post(addons::sign_addon))
        .route("/api/addons/register-official", post(addons::register_official))
        .route("/api/addons/mine", get(addons::list_mine))
        .route("/api/addons/store", get(addon_store::list_store))
        // Файл аддона — base64 внутри JSON: до 16 МиБ на файл.
        .route(
            "/api/addons/store/publish",
            post(addon_store::publish).layer(DefaultBodyLimit::max(22 * 1024 * 1024 + 4096)),
        )
        // Отправка на проверку: файл уходит оператору, после одобрения сервер сам
        // подписывает его официально и выкладывает (addon_store::submit).
        .route(
            "/api/addons/store/submit",
            post(addon_store::submit).layer(DefaultBodyLimit::max(22 * 1024 * 1024 + 4096)),
        )
        .route("/api/addons/store/:id", axum::routing::delete(addon_store::unpublish))
        .route("/api/addons/store/:id/update", post(addon_store::update_listing))
        .route("/api/addons/store/:id/assets", get(addon_store::assets))
        .route("/api/addons/store/:id/buy", post(addon_store::buy))
        .route("/api/addons/store/:id/download", get(addon_store::download))
        .route("/api/addons/:id", get(addons::get_registry))
        .route("/api/addons/:id/deposit", post(addons::deposit))
        .route("/api/addons/:id/withdraw", post(addons::withdraw))
        .route("/api/addons/:id/payout", post(addons::payout))
        .route("/api/addons/:id/official-request", post(addons::request_official))
        .route("/api/admin/addons/requests", get(addons::admin_list_requests))
        .route("/api/admin/addons/requests/decide", post(addons::admin_decide_request))
        .route("/api/admin/addons/requests/file", get(addon_store::admin_request_file))
        .route("/api/admin/addons/revoke", post(addons::admin_revoke_build))
        .route("/api/addons/:id/manage", get(addons::manage_addon))
        .route("/api/addons/:id/unbind", post(addons::unbind_addon))
        // Значение — base64 внутри JSON: до ~14 МБ на тело при потолке 10 МиБ данных.
        .route(
            "/api/addons/:id/cloud",
            get(addon_cloud::list_cloud).delete(addon_cloud::clear_cloud),
        )
        .route("/api/addons/:id/cloud/audit", get(addon_cloud::my_audit))
        .route("/api/addons/:id/cloud/collect", get(addon_cloud::collect_list))
        .route("/api/addons/:id/cloud/collect/item", get(addon_cloud::collect_item))
        .route(
            "/api/addons/:id/cloud/item",
            get(addon_cloud::get_cloud_item)
                .put(addon_cloud::put_cloud_item)
                .delete(addon_cloud::delete_cloud_item)
                .layer(DefaultBodyLimit::max(14 * 1024 * 1024 + 4096)),
        )
        .route("/api/addons/:id/events", post(addons::record_event))
        .route("/api/version", get(get_latest_version).post(publish_version))
        .route("/api/announcement", post(publish_announcement))
        // Плитки хаба (hub.rs): читают все, публикует оператор.
        .route("/api/hub", get(hub::get_hub).put(hub::publish_hub))
        .route("/api/hub/media", post(hub::upload_media))
        .route(
            "/api/hub/pack",
            post(hub::upload_pack).layer(DefaultBodyLimit::max(hub::PACK_MAX_BYTES + 4096)),
        )
        .route("/api/hub/pack/:digest", get(hub::get_pack))
        .route("/api/events/:id/join", post(event_live::join))
        .route("/api/events/:id/state", get(event_live::state_of))
        .route("/api/events/:id/add", post(event_live::add))
        .route("/api/events/:id/send", post(event_live::send))
        .route("/api/events/:id/signal", post(event_live::signal))
        .route("/health", get(health_check))
        .route("/api/time", get(server_time))
        .route("/uploads/:filename", get(download_upload_file))
        // Public on purpose: the in-app updater (download_update in the Windows
        // client) and the Inno Setup online installer both fetch the artifact
        // with no Authorization header, so a release download cannot be gated.
        // Only files an operator explicitly places in releases_dir are exposed.
        .route("/releases/:filename", get(download_release_file))
        // Медиа патчноутов (updates.rs): картинки и видео экрана обновления. Тоже
        // публично — экран открывается и без входа. ServeDir отдаёт Range (без него
        // WebKit не играет mp4), тип по расширению и не выходит за каталог.
        .nest_service(
            "/hub-media",
            tower_http::services::ServeDir::new(hub::media_dir(&state.data_dir))
                .append_index_html_on_directories(false),
        )
        .nest_service(
            "/release-notes",
            tower_http::services::ServeDir::new(updates::release_notes_dir(&state.releases_dir))
                .append_index_html_on_directories(false),
        )
        .layer(middleware::from_fn(rewrite_api_v1))
        .layer(DefaultBodyLimit::max(max_upload))
        .layer(cors)
        // Discovery, JWKS, token, userinfo «Войти через Zali»: свой CORS (любой сайт, без
        // cookie) — снаружи общего, иначе его preflight отвечал бы чужим сайтам отказом.
        .merge(oauth::public_router())
        // Векторная подложка: MapLibre качает её сам из фонового потока, в оболочках — со
        // страницы http://localhost / zali:// / file:// (Origin: null). Свой CORS — любой источник,
        // без cookie: доступ по заголовку Authorization, ответ — общедоступная карта.
        .merge(geo::basemap_router())
        .layer(middleware::from_fn(security_headers))
        .layer(middleware::from_fn(request_id_middleware))
        .with_state(state)
}

/// Время сервера (мс Unix) — опорные часы для решений, которые нельзя доверять
/// часам устройства: окно совместимости конвертов ключей v2
/// (`LEGACY_ENVELOPE_V2_UNTIL_MS` в web/src/interface/key_resolution.js).
/// Без авторизации и без кэша: значение действительно только в момент ответа.
async fn server_time() -> impl IntoResponse {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    (
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(serde_json::json!({ "now": now })),
    )
}

async fn health_check() -> impl IntoResponse {
    Json(serde_json::json!({
        "status": "ok",
        "version": env!("CARGO_PKG_VERSION"),
        "uptimeSecs": server_uptime_secs(),
    }))
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};

        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = async {
                if let Some(ref mut stream) = sigterm {
                    let _ = stream.recv().await;
                }
            } => {},
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }

    info!("Получен сигнал завершения, сервер останавливается gracefully");
}

/// Слушающий сокет, переданный systemd (socket activation, протокол `sd_listen_fds`).
///
/// Порт держит `zali-server.socket`, а не процесс: пока сервис перезапускается,
/// ядро копит входящие соединения в очереди сокета, и клиенты видят задержку
/// на время старта вместо отказа (nginx — вместо 502). Без переменных systemd
/// (локальный запуск, Docker, тесты) возвращает `None`, и сервер сам делает
/// `bind` на `BIND_ADDR`, как раньше.
#[cfg(unix)]
fn systemd_listener() -> Option<tokio::net::TcpListener> {
    use std::os::unix::io::FromRawFd;

    // Первый переданный дескриптор по протоколу всегда 3 (SD_LISTEN_FDS_START).
    const SD_LISTEN_FDS_START: i32 = 3;

    // LISTEN_PID защищает от дескрипторов, унаследованных не тем процессом
    // (например, дочерним, которому systemd ничего не передавал). Переменные
    // не удаляем: рантайм уже многопоточный, а setenv/unsetenv там — гонка;
    // дочерний процесс всё равно отсеется по LISTEN_PID.
    let pid: u32 = std::env::var("LISTEN_PID").ok()?.parse().ok()?;
    if pid != std::process::id() {
        return None;
    }
    let fds: i32 = std::env::var("LISTEN_FDS").ok()?.parse().ok()?;
    if fds < 1 {
        return None;
    }
    if fds > 1 {
        tracing::warn!(
            "systemd передал {} сокетов, используется только первый (fd {})",
            fds,
            SD_LISTEN_FDS_START
        );
    }

    // SAFETY: по протоколу sd_listen_fds systemd передаёт процессу с LISTEN_PID
    // открытые дескрипторы начиная с 3; владение ими переходит к нам, больше
    // никто в процессе этот дескриптор не использует.
    let std_listener = unsafe { std::net::TcpListener::from_raw_fd(SD_LISTEN_FDS_START) };
    if let Err(err) = std_listener.set_nonblocking(true) {
        panic!("сокет от systemd не переводится в неблокирующий режим: {err}");
    }
    match tokio::net::TcpListener::from_std(std_listener) {
        Ok(listener) => Some(listener),
        Err(err) => panic!("сокет от systemd не принимается tokio (ожидался TCP ListenStream): {err}"),
    }
}

#[cfg(not(unix))]
fn systemd_listener() -> Option<tokio::net::TcpListener> {
    None
}

/// `zali_server mail …` — проверка настройки почты, проверочное письмо, DKIM-ключ,
/// превью писем (mailer.rs). Код возврата — для оболочки.
pub async fn mail_cli(args: &[String]) -> i32 {
    mailer::cli(args).await
}

/// Production entry point: initializes tracing, builds state rooted at the
/// canonical data dir, binds `BIND_ADDR`, and serves until shutdown.
pub async fn run() {
    logging::init();

    set_windows_app_user_model_id();

    let config = Config::from_env();
    let data_dir = canonical_data_dir();

    info!("Каноническая директория данных: {}", data_dir.display());

    let state = build_app_state(data_dir, config).await;

    info!(
        "Серверное хранилище активировано: data_dir={}, uploads_dir={}",
        state.data_dir.display(),
        state.uploads_dir.display()
    );

    {
        let cleanup_state = Arc::clone(&state);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(60));
            loop {
                interval.tick().await;
                cleanup_state
                    .ws_tickets
                    .retain(|_, record| record.expires_at > Instant::now());
            }
        });
    }

    // Просроченные коды почты, счётчики писем и запросы восстановления переписки.
    {
        let sweep_state = Arc::clone(&state);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(600));
            loop {
                interval.tick().await;
                account_email::sweep_expired(&sweep_state).await;
                history_recovery::sweep_expired(&sweep_state).await;
            }
        });
    }

    // Очистка устаревших вложений при нехватке места: ZALI_ATTACHMENT_GC=off|dry|on.
    attachment_gc::spawn(Arc::clone(&state));

    // Итоги розыгрышей подводятся не по запросу клиента, а по часам: карточка
    // должна «выстрелить» вовремя, даже если никто не смотрит на неё.
    {
        let raffle_state = Arc::clone(&state);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(5));
            loop {
                interval.tick().await;
                raffles::sweep_due(&raffle_state).await;
            }
        });
    }

    // Реферальные выплаты: порог активности берётся молча, без запроса клиента.
    {
        let referral_state = Arc::clone(&state);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(300));
            loop {
                interval.tick().await;
                referral::sweep(&referral_state).await;
            }
        });
    }

    // Карта (geo.rs): истёкший шаринг, старые следы и метки — раз в минуту; кеш тайлов — раз в час.
    {
        let geo_state = Arc::clone(&state);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(60));
            let mut ticks: u64 = 0;
            loop {
                interval.tick().await;
                geo::sweep(&geo_state).await;
                if ticks % 60 == 0 {
                    geo::sweep_tile_cache(&geo_state).await;
                }
                ticks += 1;
            }
        });
    }

    auth::warn_invalid_trusted_proxy_cidrs();

    let app = build_router(Arc::clone(&state));

    let listener = match systemd_listener() {
        Some(listener) => {
            match listener.local_addr() {
                Ok(addr) => info!("🚀 Zali Server запущен на сокете от systemd: http://{}", addr),
                Err(_) => info!("🚀 Zali Server запущен на сокете от systemd"),
            }
            listener
        }
        None => {
            let addr: SocketAddr = std::env::var("BIND_ADDR")
                .unwrap_or_else(|_| "0.0.0.0:3000".to_string())
                .parse()
                .expect("Неверный BIND_ADDR");
            info!("🚀 Zali Server запущен на http://{}", addr);
            tokio::net::TcpListener::bind(addr).await.unwrap()
        }
    };
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    // Без TCP_NODELAY ядро придерживает мелкие записи (алгоритм Нейгла) до ACK
    // предыдущих — а почти весь трафик сервера мелкий: WS-кадры сигналинга звонка,
    // pong, уведомления, короткие JSON-ответы. В паре с delayed ACK на стороне
    // клиента это до 40 мс (Linux) и до 200 мс (Windows) на кадр, идущий следом за
    // неподтверждённым. За nginx это петля, но в Docker и при прямом подключении
    // сокет смотрит прямо в интернет.
    .tcp_nodelay(true)
    .with_graceful_shutdown(shutdown_signal())
    .await
    .unwrap();
}

#[cfg(test)]
mod config_tests {
    use super::{is_weak_jwt_secret, sanitize_allowed_origins};

    #[test]
    fn placeholder_and_repetitive_secrets_are_weak() {
        assert!(is_weak_jwt_secret("CHANGE_ME_IN_PRODUCTION_ZALI_SECRET_KEY_MIN32CH"));
        assert!(is_weak_jwt_secret("changeme-changeme-changeme-changeme-0000"));
        assert!(is_weak_jwt_secret("abababababababababababababababababababab"));
        assert!(!is_weak_jwt_secret("9f2c4b7e1a60d3558ce2b41f07a9d6c3e8b5f0214a7d9c6e3b8a1f5d204c97e6"));
    }

    #[test]
    fn null_origin_is_dropped() {
        let origins = sanitize_allowed_origins("https://msgs.zalikus.org, null ,zali://localhost");
        assert_eq!(origins, vec!["https://msgs.zalikus.org", "zali://localhost"]);
    }

    #[test]
    fn null_is_dropped_case_insensitively() {
        assert!(sanitize_allowed_origins("NULL,Null").is_empty());
    }

    #[test]
    fn empty_entries_do_not_become_origins() {
        // A trailing comma used to produce an empty string that `HeaderValue`
        // happily parsed, adding an origin nothing could ever match but that
        // still sat in the allow-list.
        assert_eq!(
            sanitize_allowed_origins("https://msgs.zalikus.org,,"),
            vec!["https://msgs.zalikus.org"]
        );
    }
}
