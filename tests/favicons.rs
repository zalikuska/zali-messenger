//! Значки сайтов для ссылок профиля (server/src/favicons.rs) через настоящий сервер.
//!
//! «Сайт» — локальная заглушка; сервер подменяет `https://хост` ею через
//! `ZALI_FAVICON_TEST_ORIGIN` (только отладочная сборка) и ходит в неё как в чужой сайт.

mod common;

use axum::{
    http::{header, StatusCode},
    response::IntoResponse,
    routing::get,
    Router,
};
use common::{register_user, spawn_app};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

fn png() -> Vec<u8> {
    let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    bytes.extend_from_slice(&[7u8; 64]);
    bytes
}

#[tokio::test]
async fn favicon_is_fetched_like_a_browser_cached_and_kept_when_the_site_dies() {
    let page_hits = Arc::new(AtomicUsize::new(0));
    let icon_hits = Arc::new(AtomicUsize::new(0));
    let (p, i) = (page_hits.clone(), icon_hits.clone());
    let stub = Router::new()
        .route(
            "/",
            get(move || {
                let p = p.clone();
                async move {
                    p.fetch_add(1, Ordering::Relaxed);
                    (
                        [(header::CONTENT_TYPE, "text/html")],
                        r#"<html><head><link rel="icon" sizes="32x32" href="/assets/mark.png"></head></html>"#,
                    )
                }
            }),
        )
        .route(
            "/assets/mark.png",
            get(move || {
                let i = i.clone();
                async move {
                    i.fetch_add(1, Ordering::Relaxed);
                    ([(header::CONTENT_TYPE, "text/plain")], png()).into_response()
                }
            }),
        )
        .route("/missing", get(|| async { StatusCode::NOT_FOUND }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
    std::env::set_var("ZALI_FAVICON_TEST_ORIGIN", &origin);

    let app = spawn_app().await;
    let alice = register_user(&app, "favalice01", "correct horse battery staple").await;
    let bob = register_user(&app, "favbobby01", "correct horse battery staple").await;

    let get_icon = |viewer: &common::RegisteredUser, host: &str| {
        let req = app
            .http
            .get(app.url(&format!("/api/favicon/{}", host)))
            .header("Authorization", viewer.auth_header());
        async move { req.send().await.unwrap() }
    };

    // Хост, которого нет в ссылках ничьего профиля, не запрашивается вовсе.
    assert_eq!(get_icon(&bob, "stub.example.com").await.status(), 404);
    assert_eq!(page_hits.load(Ordering::Relaxed), 0, "unlinked host must not be fetched");

    // Без входа — нельзя.
    let anon = app.http.get(app.url("/api/favicon/stub.example.com")).send().await.unwrap();
    assert_eq!(anon.status(), 401);

    // Alice кладёт ссылку в профиль: значок подтягивается заранее.
    let saved = app
        .http
        .put(app.url("/api/profile"))
        .header("Authorization", alice.auth_header())
        .json(&serde_json::json!({ "links": [{ "label": "", "url": "https://stub.example.com/me", "color": "" }] }))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), 200);
    tokio::time::sleep(std::time::Duration::from_millis(600)).await;

    let resp = get_icon(&bob, "stub.example.com").await;
    assert_eq!(resp.status(), 200);
    assert_eq!(resp.headers()[header::CONTENT_TYPE], "image/png", "type comes from the bytes, not the site's header");
    assert_eq!(resp.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
    assert_eq!(resp.bytes().await.unwrap().as_ref(), png().as_slice());
    assert_eq!(icon_hits.load(Ordering::Relaxed), 1, "the declared 32x32 icon was taken from the page");

    // Сайт «умер»: значок отдаётся из кэша, на сайт никто не ходит.
    server.abort();
    let again = get_icon(&bob, "stub.example.com").await;
    assert_eq!(again.status(), 200);
    assert_eq!(again.bytes().await.unwrap().as_ref(), png().as_slice());
    assert_eq!(page_hits.load(Ordering::Relaxed), 1, "served from cache, the site was not asked again");

    // Хост из ссылки, у которого значка нет: 404 (и без падений).
    let _ = app
        .http
        .put(app.url("/api/profile"))
        .header("Authorization", alice.auth_header())
        .json(&serde_json::json!({ "links": [
            { "label": "", "url": "https://stub.example.com/me", "color": "" },
            { "label": "", "url": "https://no-icon.example.net/", "color": "" }
        ] }))
        .send()
        .await
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
    assert_eq!(get_icon(&bob, "no-icon.example.net").await.status(), 404);

    // Служебные имена и адреса отвергаются сразу.
    for bad in ["localhost", "127.0.0.1", "intranet.local"] {
        assert_eq!(get_icon(&bob, bad).await.status(), 404, "{bad}");
    }
    std::env::remove_var("ZALI_FAVICON_TEST_ORIGIN");
}
