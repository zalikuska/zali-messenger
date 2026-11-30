//! Обложки игр в профиле (server/src/game_art.rs) через настоящий сервер.
//!
//! «SteamGridDB» — локальная заглушка: поиск, список иконок и сама картинка. Сервер
//! получает её адрес как `steamgriddb_base`, ключ — тестовый.

mod common;

use axum::{
    extract::Path,
    http::{header, HeaderMap, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use common::{register_user, spawn_app, spawn_app_with_steamgriddb, RegisteredUser, TestApp};
use futures_util::SinkExt;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message as WsMessage};

fn png() -> Vec<u8> {
    let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    bytes.extend_from_slice(&[9u8; 64]);
    bytes
}

/// Игра попадает в историю профиля, когда человек её запускает.
async fn play(app: &TestApp, user: &RegisteredUser, game: &str) {
    let mut request = app.ws_url("/ws").into_client_request().unwrap();
    request.headers_mut().insert("Authorization", user.auth_header().parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(request).await.expect("ws");
    ws.send(WsMessage::Text(
        serde_json::json!({ "type": "client_activity",
            "activity": { "kind": "game", "name": game, "source": "process", "id": "proc:x" } })
        .to_string(),
    ))
    .await
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    // Сокет остаётся открытым до конца теста, иначе статус погаснет вместе с ним.
    std::mem::forget(ws);
}

#[tokio::test]
async fn game_art_comes_from_steamgriddb_is_cached_and_only_for_known_games() {
    let searches = Arc::new(AtomicUsize::new(0));
    let s = searches.clone();
    let stub = Router::new()
        .route(
            "/search/autocomplete/:term",
            get(move |headers: HeaderMap, Path(term): Path<String>| {
                let s = s.clone();
                async move {
                    // Ключ уходит заголовком, а не в адрес.
                    assert_eq!(headers.get(header::AUTHORIZATION).unwrap(), "Bearer test-key");
                    s.fetch_add(1, Ordering::Relaxed);
                    let body = if term == "Hades" {
                        r#"{"success":true,"data":[{"id":2,"name":"Hades","verified":true}]}"#
                    } else {
                        r#"{"success":true,"data":[]}"#
                    };
                    ([(header::CONTENT_TYPE, "application/json")], body)
                }
            }),
        )
        .route("/icons/game/:id", get(|Path(_id): Path<String>| async move {
            // thumb ведёт на ту же заглушку.
            ([(header::CONTENT_TYPE, "application/json")], r#"{"success":true,"data":[{"url":"__BASE__/img/full.png","thumb":"__BASE__/img/thumb.png"}]}"#.to_string())
        }))
        .route("/img/thumb.png", get(|| async { ([(header::CONTENT_TYPE, "text/plain")], png()).into_response() }))
        .route("/img/full.png", get(|| async { StatusCode::NOT_FOUND }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    // Заглушка подставляет собственный адрес в ссылки на картинки.
    let b = base.clone();
    let stub = stub.layer(axum::middleware::map_response(move |response: axum::response::Response| {
        let b = b.clone();
        async move {
            let (parts, body) = response.into_parts();
            let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap();
            let replaced = String::from_utf8_lossy(&bytes).replace("__BASE__", &b).into_bytes();
            let mut parts = parts;
            parts.headers.remove(header::CONTENT_LENGTH);
            axum::response::Response::from_parts(parts, axum::body::Body::from(if bytes.starts_with(&[0x89]) { bytes.to_vec() } else { replaced }))
        }
    }));
    tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });

    let app = spawn_app_with_steamgriddb(&base, "test-key").await;
    let alice = register_user(&app, "artalice01", "correct horse battery staple").await;
    let bob = register_user(&app, "artbobby01", "correct horse battery staple").await;
    let get_art = |viewer: &RegisteredUser, name: &str| {
        let req = app
            .http
            .get(app.url(&format!("/api/game-art/{}", name)))
            .header("Authorization", viewer.auth_header());
        async move { req.send().await.unwrap() }
    };

    // Названия, которого нет в истории профилей, в SteamGridDB не ищем.
    assert_eq!(get_art(&bob, "Hades").await.status(), 404);
    assert_eq!(searches.load(Ordering::Relaxed), 0, "unknown game must not reach SteamGridDB");

    play(&app, &alice, "Hades").await;
    let resp = get_art(&bob, "Hades").await;
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.headers()[header::CONTENT_TYPE], "image/png", "type comes from the bytes");
    assert_eq!(resp.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(resp.bytes().await.unwrap().as_ref(), png().as_slice());

    // Второй раз — из кэша, без обращения к SteamGridDB (регистр названия не важен).
    let again = get_art(&bob, "hades").await;
    assert_eq!(again.status(), 200);
    assert_eq!(searches.load(Ordering::Relaxed), 1, "served from cache");

    // Игра, которой в SteamGridDB нет: 404 и запоминается.
    play(&app, &alice, "Some Indie Nobody Knows").await;
    assert_eq!(get_art(&bob, "Some Indie Nobody Knows").await.status(), 404);
    assert_eq!(get_art(&bob, "Some Indie Nobody Knows").await.status(), 404);
    assert_eq!(searches.load(Ordering::Relaxed), 2, "a miss is remembered too");

    // Без входа нельзя.
    let anon = app.http.get(app.url("/api/game-art/Hades")).send().await.unwrap();
    assert_eq!(anon.status(), 401);
}

#[tokio::test]
async fn game_art_is_off_without_a_key() {
    let app = spawn_app().await;
    let alice = register_user(&app, "artnokey01", "correct horse battery staple").await;
    play(&app, &alice, "Hades").await;
    let resp = app
        .http
        .get(app.url("/api/game-art/Hades"))
        .header("Authorization", alice.auth_header())
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), 404);
}
