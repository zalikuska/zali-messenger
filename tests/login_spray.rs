//! Защита от password spray: один пароль против многих аккаунтов с одного адреса.
//!
//! Отдельный бинарник (свой `[[test]]` в server/Cargo.toml), потому что окно лимита
//! читается из окружения процесса. Каждая попытка здесь идёт через bcrypt — в debug-сборке
//! это около 1,5 с. С окном по умолчанию (60 с) неудачи начали бы выпадать из окна раньше,
//! чем набралось бы 50 (`RATE_LIMIT_MAX_FAILED_PER_IP`), и 429 не пришёл бы никогда.
//! Окно 600 с делает тест независимым от скорости машины; бюджеты остаются дефолтными.

mod common;

use common::spawn_app;

/// A password spray — one guess against many different accounts from one
/// address — must run into a limit.
///
/// The original limiter was keyed on (username, IP), so every request in a spray
/// landed in a different bucket and nothing ever throttled. `/api/users` hands
/// the account list to any logged-in user, so the usernames are not secret
/// either.
#[tokio::test]
async fn password_spray_across_usernames_is_throttled() {
    std::env::set_var("RATE_LIMIT_WINDOW_SECS", "600");
    let app = spawn_app().await;

    // Well under the per-(username, IP) budget for each individual name, so only
    // a limiter that counts failures per IP can stop this.
    let mut throttled_at = None;
    for i in 0..80 {
        let resp = app
            .http
            .post(app.url("/api/auth/login"))
            .json(&serde_json::json!({
                "username": format!("sprayvictim{}", i),
                "password": "Password123",
            }))
            .send()
            .await
            .expect("login attempt");
        if resp.status() == 429 {
            throttled_at = Some(i);
            break;
        }
        assert_eq!(resp.status(), 401, "attempt {} should be a plain rejection", i);
    }

    assert!(
        throttled_at.is_some(),
        "80 failed logins across 80 distinct usernames from one IP were never throttled"
    );
}
