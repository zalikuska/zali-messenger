//! Продление сессии: `POST /api/auth/refresh` (server/src/auth.rs, `refresh_session`).
//! Токен живёт 7 дней; продлить можно действующий или истёкший не дольше 30 дней назад,
//! и только если `token_version` не менялся (выход и смена пароля отзывают сессию).

mod common;

use common::{register_user, spawn_app};
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use serde::{Deserialize, Serialize};

/// Секрет этого тестового бинарника: сервер стартует с ним (`Config::from_env`), а тесты
/// подписывают токены с истёкшим сроком. Отдельный процесс на каждый файл в tests/ —
/// переменная не влияет на соседние тесты.
const SECRET: &str = "session-refresh-test-secret-0123456789abcdef";

#[derive(Serialize, Deserialize)]
struct Claims {
    sub: String,
    iss: String,
    aud: String,
    token_version: i64,
    jti: String,
    exp: usize,
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

fn sign(claims: &Claims, secret: &str) -> String {
    encode(
        &Header::new(Algorithm::HS256),
        claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .unwrap()
}

/// Берёт `token_version` из выданного при регистрации токена (подписан тем же секретом).
fn token_version_of(token: &str) -> i64 {
    let mut validation = Validation::new(Algorithm::HS256);
    validation.validate_exp = false;
    validation.set_issuer(&["zali-server"]);
    validation.set_audience(&["zali-messenger"]);
    decode::<Claims>(token, &DecodingKey::from_secret(SECRET.as_bytes()), &validation)
        .unwrap()
        .claims
        .token_version
}

fn forged(username: &str, token_version: i64, exp: i64, secret: &str) -> String {
    sign(
        &Claims {
            sub: username.to_string(),
            iss: "zali-server".to_string(),
            aud: "zali-messenger".to_string(),
            token_version,
            jti: "forged".to_string(),
            exp: exp as usize,
        },
        secret,
    )
}

#[tokio::test]
async fn refresh_issues_a_new_token_for_a_live_session() {
    std::env::set_var("JWT_SECRET", SECRET);
    let app = spawn_app().await;
    let user = register_user(&app, "alice", "hunter22").await;

    let resp = app
        .http
        .post(app.url("/api/auth/refresh"))
        .bearer_auth(&user.token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: serde_json::Value = resp.json().await.unwrap();
    assert_eq!(body["username"], "alice");
    let fresh = body["token"].as_str().unwrap();
    assert!(!fresh.is_empty());
    assert_eq!(token_version_of(fresh), token_version_of(&user.token));
}

#[tokio::test]
async fn refresh_recovers_a_token_expired_within_the_grace_window() {
    std::env::set_var("JWT_SECRET", SECRET);
    let app = spawn_app().await;
    let user = register_user(&app, "bob", "hunter22").await;
    let expired_three_days_ago = forged("bob", token_version_of(&user.token), now_secs() - 3 * 86400, SECRET);

    let resp = app
        .http
        .post(app.url("/api/auth/refresh"))
        .bearer_auth(&expired_three_days_ago)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200, "истёкший недавно токен должен продлеваться");
}

#[tokio::test]
async fn refresh_refuses_a_token_expired_beyond_the_grace_window() {
    std::env::set_var("JWT_SECRET", SECRET);
    let app = spawn_app().await;
    let user = register_user(&app, "carol", "hunter22").await;
    let ancient = forged("carol", token_version_of(&user.token), now_secs() - 40 * 86400, SECRET);

    let resp = app
        .http
        .post(app.url("/api/auth/refresh"))
        .bearer_auth(&ancient)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401);
}

#[tokio::test]
async fn refresh_refuses_a_session_that_was_logged_out() {
    std::env::set_var("JWT_SECRET", SECRET);
    let app = spawn_app().await;
    let user = register_user(&app, "dave", "hunter22").await;

    let logout = app
        .http
        .post(app.url("/api/auth/logout"))
        .bearer_auth(&user.token)
        .send()
        .await
        .unwrap();
    assert!(logout.status().is_success());

    let resp = app
        .http
        .post(app.url("/api/auth/refresh"))
        .bearer_auth(&user.token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 401, "после выхода токен продлению не подлежит");
}

#[tokio::test]
async fn refresh_refuses_missing_and_forged_tokens() {
    std::env::set_var("JWT_SECRET", SECRET);
    let app = spawn_app().await;
    let user = register_user(&app, "erin", "hunter22").await;

    let no_token = app.http.post(app.url("/api/auth/refresh")).send().await.unwrap();
    assert_eq!(no_token.status(), 401);

    let other_secret = forged("erin", token_version_of(&user.token), now_secs() + 3600, "attacker-secret-0123456789abcdefgh");
    let wrong_key = app
        .http
        .post(app.url("/api/auth/refresh"))
        .bearer_auth(&other_secret)
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_key.status(), 401);
}
