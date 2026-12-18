//! «Войти через Zali» (server/src/oauth.rs): полный путь стороннего сайта — регистрация
//! приложения, /oauth/authorize, решение человека, обмен кода, id_token по JWKS, userinfo,
//! и всё, что должно ломать вход: чужой адрес возврата, повтор кода, PKCE, отзыв, выход.

mod common;

use base64::Engine as _;
use common::{register_user, spawn_app, TestApp};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

const PASSWORD: &str = "correct-horse-battery-1";
const REDIRECT: &str = "https://app.example.org/callback";

fn no_redirect_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap()
}

fn query_param(url: &str, name: &str) -> Option<String> {
    reqwest::Url::parse(url)
        .ok()?
        .query_pairs()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
}

async fn create_client(app: &TestApp, token: &str, public: bool) -> Value {
    let resp = app
        .http
        .post(app.url("/api/oauth/clients"))
        .bearer_auth(token)
        .json(&json!({ "name": "Пример", "homepage": "https://app.example.org", "redirectUris": [REDIRECT], "public": public }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 201);
    resp.json().await.unwrap()
}

/// Решение человека с экрана согласия → адрес возврата.
async fn decide(app: &TestApp, token: &str, params: Value, approve: bool) -> String {
    let mut body = params;
    body["approve"] = json!(approve);
    let resp = app
        .http
        .post(app.url("/api/oauth/authorize"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 200);
    let data: Value = resp.json().await.unwrap();
    data["redirect"].as_str().unwrap().to_string()
}

fn pkce() -> (String, String) {
    let verifier = "v".repeat(20) + "-abcdefghijklmnopqrstuvwxyz0123456789";
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    (verifier, challenge)
}

#[tokio::test]
async fn confidential_client_full_flow_with_id_token() {
    let app = spawn_app().await;
    let dev = register_user(&app, "oauthdev", PASSWORD).await;
    let user = register_user(&app, "oauthuser", PASSWORD).await;
    let client = create_client(&app, &dev.token, false).await;
    let client_id = client["clientId"].as_str().unwrap().to_string();
    let secret = client["clientSecret"].as_str().unwrap().to_string();

    // Discovery описывает те же адреса, что работают.
    let disco: Value = app.http.get(app.url("/.well-known/openid-configuration")).send().await.unwrap().json().await.unwrap();
    let issuer = disco["issuer"].as_str().unwrap().to_string();
    assert_eq!(disco["code_challenge_methods_supported"], json!(["S256"]));

    // Точка входа отправляет на экран согласия веб-клиента с исходным запросом.
    let entry = no_redirect_client()
        .get(app.url("/oauth/authorize"))
        .query(&[
            ("response_type", "code"),
            ("client_id", client_id.as_str()),
            ("redirect_uri", REDIRECT),
            ("scope", "openid profile email"),
            ("state", "xyz"),
            ("nonce", "n-1"),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(entry.status(), 302);
    let location = entry.headers()["location"].to_str().unwrap().to_string();
    let forwarded = query_param(&location, "oauth").expect("oauth param");
    assert!(forwarded.contains("client_id="));

    // Экран согласия получает имя приложения и предпросмотр данных.
    let info: Value = app
        .http
        .get(app.url(&format!("/api/oauth/authorize/info?{forwarded}")))
        .bearer_auth(&user.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["client"]["name"], "Пример");
    assert_eq!(info["client"]["redirectHost"], "app.example.org");
    assert_eq!(info["granted"], false);
    assert_eq!(info["shared"]["preferred_username"], "oauthuser");
    assert!(info["shared"].get("email").is_none(), "почты нет — и в данных её нет");

    let params = json!({
        "response_type": "code", "client_id": client_id, "redirect_uri": REDIRECT,
        "scope": "openid profile email", "state": "xyz", "nonce": "n-1",
    });
    let back = decide(&app, &user.token, params.clone(), true).await;
    assert!(back.starts_with(REDIRECT));
    assert_eq!(query_param(&back, "state").as_deref(), Some("xyz"));
    assert_eq!(query_param(&back, "iss").as_deref(), Some(issuer.as_str()));
    let code = query_param(&back, "code").unwrap();

    // Без секрета — нельзя.
    let no_secret = app
        .http
        .post(app.url("/oauth/token"))
        .form(&[("grant_type", "authorization_code"), ("code", code.as_str()), ("redirect_uri", REDIRECT), ("client_id", client_id.as_str())])
        .send()
        .await
        .unwrap();
    assert_eq!(no_secret.status(), 401);

    let tokens: Value = app
        .http
        .post(app.url("/oauth/token"))
        .basic_auth(&client_id, Some(&secret))
        .form(&[("grant_type", "authorization_code"), ("code", code.as_str()), ("redirect_uri", REDIRECT)])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let access = tokens["access_token"].as_str().expect("access_token").to_string();
    assert_eq!(tokens["token_type"], "Bearer");
    assert_eq!(tokens["scope"], "openid profile email");

    // id_token проверяется ключом из JWKS, как это сделает любая библиотека OIDC.
    let id_token = tokens["id_token"].as_str().expect("id_token");
    let jwks: Value = app.http.get(app.url("/oauth/jwks")).send().await.unwrap().json().await.unwrap();
    let key = &jwks["keys"][0];
    let header = jsonwebtoken::decode_header(id_token).unwrap();
    assert_eq!(header.kid.as_deref(), key["kid"].as_str());
    let decoding = jsonwebtoken::DecodingKey::from_rsa_components(key["n"].as_str().unwrap(), key["e"].as_str().unwrap()).unwrap();
    let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::RS256);
    validation.set_audience(&[client_id.as_str()]);
    validation.set_issuer(&[issuer.as_str()]);
    let claims = jsonwebtoken::decode::<Value>(id_token, &decoding, &validation).unwrap().claims;
    assert_eq!(claims["nonce"], "n-1");
    assert_eq!(claims["preferred_username"], "oauthuser");
    let sub = claims["sub"].as_str().unwrap().to_string();
    assert_ne!(sub, "oauthuser", "sub непрозрачный, не ник");

    // Код одноразовый.
    let again = app
        .http
        .post(app.url("/oauth/token"))
        .basic_auth(&client_id, Some(&secret))
        .form(&[("grant_type", "authorization_code"), ("code", code.as_str()), ("redirect_uri", REDIRECT)])
        .send()
        .await
        .unwrap();
    assert_eq!(again.status(), 400);
    assert_eq!(again.json::<Value>().await.unwrap()["error"], "invalid_grant");

    let me: Value = app.http.get(app.url("/oauth/userinfo")).bearer_auth(&access).send().await.unwrap().json().await.unwrap();
    assert_eq!(me["sub"], sub.as_str());
    assert_eq!(me["name"], "oauthuser");

    // Токен приложения — не сессия Zali.
    let api = app.http.get(app.url("/api/auth/me")).bearer_auth(&access).send().await.unwrap();
    assert_eq!(api.status(), 401);

    // Сайт с JS может звать userinfo из браузера: CORS для любого origin.
    let cors = app
        .http
        .get(app.url("/oauth/userinfo"))
        .bearer_auth(&access)
        .header("Origin", "https://app.example.org")
        .send()
        .await
        .unwrap();
    assert_eq!(cors.headers()["access-control-allow-origin"], "*");

    // Повторный вход: согласие уже есть.
    let info: Value = app
        .http
        .get(app.url(&format!("/api/oauth/authorize/info?{forwarded}")))
        .bearer_auth(&user.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(info["granted"], true);

    // Отзыв в настройках гасит выданный токен.
    let grants: Value = app.http.get(app.url("/api/oauth/grants")).bearer_auth(&user.token).send().await.unwrap().json().await.unwrap();
    assert_eq!(grants["grants"][0]["clientId"], client_id.as_str());
    let revoke = app
        .http
        .delete(app.url(&format!("/api/oauth/grants/{client_id}")))
        .bearer_auth(&user.token)
        .send()
        .await
        .unwrap();
    assert_eq!(revoke.status(), 204);
    let gone = app.http.get(app.url("/oauth/userinfo")).bearer_auth(&access).send().await.unwrap();
    assert_eq!(gone.status(), 401);
}

#[tokio::test]
async fn bad_requests_never_redirect_to_unknown_addresses() {
    let app = spawn_app().await;
    let dev = register_user(&app, "oauthdev2", PASSWORD).await;
    let client = create_client(&app, &dev.token, false).await;
    let client_id = client["clientId"].as_str().unwrap();
    let http = no_redirect_client();

    // Чужой адрес возврата — страница с ошибкой, не редирект.
    let evil = http
        .get(app.url("/oauth/authorize"))
        .query(&[("response_type", "code"), ("client_id", client_id), ("redirect_uri", "https://evil.example/cb")])
        .send()
        .await
        .unwrap();
    assert_eq!(evil.status(), 400);
    assert!(evil.headers().get("location").is_none());

    // Неизвестный scope — ошибка сайту на его зарегистрированный адрес.
    let scope = http
        .get(app.url("/oauth/authorize"))
        .query(&[("response_type", "code"), ("client_id", client_id), ("redirect_uri", REDIRECT), ("scope", "openid messages"), ("state", "s")])
        .send()
        .await
        .unwrap();
    assert_eq!(scope.status(), 302);
    let location = scope.headers()["location"].to_str().unwrap();
    assert!(location.starts_with(REDIRECT));
    assert_eq!(query_param(location, "error").as_deref(), Some("invalid_scope"));
    assert_eq!(query_param(location, "state").as_deref(), Some("s"));

    // Адрес возврата при регистрации: только https (http — для localhost).
    let bad = app
        .http
        .post(app.url("/api/oauth/clients"))
        .bearer_auth(&dev.token)
        .json(&json!({ "name": "x", "redirectUris": ["http://example.org/cb"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), 400);

    // Чужое приложение не удалить и не изменить.
    let other = register_user(&app, "oauthother", PASSWORD).await;
    let del = app
        .http
        .delete(app.url(&format!("/api/oauth/clients/{client_id}")))
        .bearer_auth(&other.token)
        .send()
        .await
        .unwrap();
    assert_eq!(del.status(), 404);

    // Отказ человека — access_denied сайту.
    let back = decide(
        &app,
        &other.token,
        json!({ "response_type": "code", "client_id": client_id, "redirect_uri": REDIRECT, "state": "q" }),
        false,
    )
    .await;
    assert_eq!(query_param(&back, "error").as_deref(), Some("access_denied"));
    assert!(query_param(&back, "code").is_none());
}

#[tokio::test]
async fn public_client_needs_pkce_and_logout_revokes() {
    let app = spawn_app().await;
    let dev = register_user(&app, "oauthdev3", PASSWORD).await;
    let user = register_user(&app, "oauthuser3", PASSWORD).await;
    let client = create_client(&app, &dev.token, true).await;
    assert!(client.get("clientSecret").is_none());
    let client_id = client["clientId"].as_str().unwrap().to_string();

    // Без PKCE публичному клиенту код не выдаётся.
    let back = decide(
        &app,
        &user.token,
        json!({ "response_type": "code", "client_id": client_id, "redirect_uri": REDIRECT }),
        true,
    )
    .await;
    assert_eq!(query_param(&back, "error").as_deref(), Some("invalid_request"));

    let (verifier, challenge) = pkce();
    let params = json!({
        "response_type": "code", "client_id": client_id, "redirect_uri": REDIRECT, "scope": "profile",
        "code_challenge": challenge, "code_challenge_method": "S256",
    });
    let code = query_param(&decide(&app, &user.token, params.clone(), true).await, "code").unwrap();
    let wrong = app
        .http
        .post(app.url("/oauth/token"))
        .form(&[
            ("grant_type", "authorization_code"), ("code", code.as_str()), ("redirect_uri", REDIRECT),
            ("client_id", client_id.as_str()), ("code_verifier", &"w".repeat(50)),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(wrong.status(), 400);

    // Неверный verifier сжёг код — нужен новый.
    let code = query_param(&decide(&app, &user.token, params, true).await, "code").unwrap();
    let tokens: Value = app
        .http
        .post(app.url("/oauth/token"))
        .form(&[
            ("grant_type", "authorization_code"), ("code", code.as_str()), ("redirect_uri", REDIRECT),
            ("client_id", client_id.as_str()), ("code_verifier", verifier.as_str()),
        ])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(tokens.get("id_token").is_none(), "без openid — без id_token");
    let access = tokens["access_token"].as_str().unwrap();
    let me = app.http.get(app.url("/oauth/userinfo")).bearer_auth(access).send().await.unwrap();
    assert_eq!(me.status(), 200);

    // Выход из Zali гасит токены приложений.
    let logout = app.http.post(app.url("/api/auth/logout")).bearer_auth(&user.token).send().await.unwrap();
    assert!(logout.status().is_success());
    let gone = app.http.get(app.url("/oauth/userinfo")).bearer_auth(access).send().await.unwrap();
    assert_eq!(gone.status(), 401);
}
