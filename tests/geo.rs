//! «Карта» (server/src/geo.rs) — против настоящего сервера (tests/common/mod.rs).
//!
//! Стережётся: в круг не попадают без согласия; точка уходит только действующим участникам
//! и только пока человек сам делится; погасил шаринг, истёк срок, ушёл или убрали — его
//! точки и след исчезают сразу; след включает только сам человек; личная метка — только
//! автору; чужую метку не правят; владелец ушёл — круг переходит дальше; тайлы — под
//! авторизацией и из кеша.
//!
//! Ограничитель частоты точек и бюджет тайлов — на процесс, по имени: у каждого теста свои имена.

mod common;

use common::{register_user, spawn_app, spawn_app_with_tile_settings, spawn_app_with_tiles, RegisteredUser, TestApp};
use futures_util::StreamExt;
use reqwest::Method;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as WsMessage;

const PASSWORD: &str = "correct horse battery staple";
/// Чуть больше серверного POSITION_MIN_INTERVAL.
const POSITION_GAP: Duration = Duration::from_millis(950);

async fn call(app: &TestApp, user: &RegisteredUser, method: Method, path: &str, body: Option<Value>) -> (u16, Value) {
    let mut request = app.http.request(method, app.url(path)).header("Authorization", user.auth_header());
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.unwrap();
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    (status, serde_json::from_str(&text).unwrap_or(Value::Null))
}

async fn geo_state(app: &TestApp, user: &RegisteredUser) -> Value {
    let (status, body) = call(app, user, Method::GET, "/api/geo/state", None).await;
    assert_eq!(status, 200, "{body}");
    body
}

fn circle<'a>(state: &'a Value, id: &str) -> Option<&'a Value> {
    state["circles"].as_array().unwrap().iter().find(|c| c["id"] == id)
}

async fn create_group(app: &TestApp, owner: &RegisteredUser, name: &str, members: &[&str]) -> String {
    let (status, body) =
        call(app, owner, Method::POST, "/api/geo/circles", Some(json!({ "kind": "group", "name": name, "members": members }))).await;
    assert_eq!(status, 201, "{body}");
    body["id"].as_str().unwrap().to_string()
}

async fn accept(app: &TestApp, user: &RegisteredUser, circle: &str) {
    let (status, body) = call(app, user, Method::POST, &format!("/api/geo/circles/{circle}/accept"), None).await;
    assert_eq!(status, 204, "{body}");
}

async fn share(app: &TestApp, user: &RegisteredUser, circle: &str, until: Option<i64>, trail: bool) -> u16 {
    call(app, user, Method::PUT, &format!("/api/geo/circles/{circle}/share"), Some(json!({ "until": until, "trail": trail })))
        .await
        .0
}

async fn post_position(app: &TestApp, user: &RegisteredUser, circle: &str, blobs: Value) -> (u16, Value) {
    call(app, user, Method::POST, "/api/geo/positions", Some(json!({ "items": [{ "circleId": circle, "blobs": blobs }] }))).await
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect_ws(app: &TestApp, user: &RegisteredUser) -> Ws {
    let mut request = app.ws_url("/ws").into_client_request().unwrap();
    request.headers_mut().insert("Authorization", user.auth_header().parse().unwrap());
    let (stream, _) = tokio_tungstenite::connect_async(request).await.expect("ws connect");
    stream
}

/// Ждёт событие нужного типа, пропуская остальные.
async fn next_event(ws: &mut Ws, kind: &str) -> Value {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let frame = tokio::time::timeout_at(deadline, ws.next())
            .await
            .unwrap_or_else(|_| panic!("нет события {kind}"))
            .expect("ws закрыт")
            .expect("ws ошибка");
        if let WsMessage::Text(text) = frame {
            let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            if value["type"] == kind {
                return value;
            }
        }
    }
}

#[tokio::test]
async fn nobody_is_on_the_map_without_consent_and_points_reach_only_active_members() {
    let app = spawn_app().await;
    let anna = register_user(&app, "c1_anna", PASSWORD).await;
    let boris = register_user(&app, "c1_boris", PASSWORD).await;
    let vera = register_user(&app, "c1_vera", PASSWORD).await;
    let gleb = register_user(&app, "c1_gleb", PASSWORD).await;

    // Имя приглашённого — без учёта регистра и с «@».
    let id = create_group(&app, &anna, "Семья", &["@C1_Boris", "c1_vera"]).await;
    let boris_view = geo_state(&app, &boris).await;
    assert_eq!(circle(&boris_view, &id).unwrap()["myStatus"], "invited");
    assert_eq!(circle(&boris_view, &id).unwrap()["invitedBy"], "c1_anna");

    assert_eq!(share(&app, &anna, &id, None, false).await, 204);
    // Пока Борис не принял, класть ему точку нельзя.
    let (status, body) = post_position(&app, &anna, &id, json!({ "c1_boris": "QUJD" })).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["rejected"][0]["error"], "bad_blobs", "{body}");

    accept(&app, &boris, &id).await;
    let mut boris_ws = connect_ws(&app, &boris).await;
    tokio::time::sleep(POSITION_GAP).await;
    let (status, body) = post_position(&app, &anna, &id, json!({ "c1_boris": "QUJD" })).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["accepted"], json!([id]), "{body}");
    let event = next_event(&mut boris_ws, "geo_position").await;
    assert_eq!(event["from"], "c1_anna");
    assert_eq!(event["blob"], "QUJD");
    assert_eq!(event["circleId"], id.as_str());

    let boris_view = geo_state(&app, &boris).await;
    assert_eq!(boris_view["positions"].as_array().unwrap().len(), 1, "{boris_view}");
    let anna_in_circle = &circle(&boris_view, &id).unwrap()["members"][0];
    assert_eq!(anna_in_circle["username"], "c1_anna");
    assert!(anna_in_circle["share"]["until"].is_null());

    // Вера только приглашена — ничего не получает; чужой о круге не знает.
    assert!(geo_state(&app, &vera).await["positions"].as_array().unwrap().is_empty());
    assert!(geo_state(&app, &gleb).await["circles"].as_array().unwrap().is_empty());
    let (status, _) = post_position(&app, &gleb, &id, json!({ "c1_anna": "QUJD" })).await;
    assert_eq!(status, 200);
    let (status, _) = call(&app, &gleb, Method::PUT, &format!("/api/geo/circles/{id}/share"), Some(json!({}))).await;
    assert_eq!(status, 404);

    // Слишком часто — 429.
    let (status, _) = post_position(&app, &anna, &id, json!({ "c1_boris": "QUJD" })).await;
    assert_eq!(status, 429);
}

#[tokio::test]
async fn stopping_expiry_and_removal_erase_points_at_once() {
    let app = spawn_app().await;
    let anna = register_user(&app, "c2_anna", PASSWORD).await;
    let boris = register_user(&app, "c2_boris", PASSWORD).await;
    let id = create_group(&app, &anna, "Друзья", &["c2_boris"]).await;
    accept(&app, &boris, &id).await;

    assert_eq!(share(&app, &anna, &id, None, false).await, 204);
    post_position(&app, &anna, &id, json!({ "c2_boris": "QUJD" })).await;
    assert_eq!(geo_state(&app, &boris).await["positions"].as_array().unwrap().len(), 1);
    let (status, _) = call(&app, &anna, Method::DELETE, &format!("/api/geo/circles/{id}/share"), None).await;
    assert_eq!(status, 204);
    assert!(geo_state(&app, &boris).await["positions"].as_array().unwrap().is_empty());

    // Срок в прошлом и дальше месяца — отказ; короткий срок гаснет без уборки.
    assert_eq!(share(&app, &anna, &id, Some(now_ms() - 1), false).await, 400);
    assert_eq!(share(&app, &anna, &id, Some(now_ms() + 31 * 24 * 3600 * 1000), false).await, 400);
    assert_eq!(share(&app, &anna, &id, Some(now_ms() + 1500), false).await, 204);
    tokio::time::sleep(POSITION_GAP).await;
    let (_, body) = post_position(&app, &anna, &id, json!({ "c2_boris": "QUJD" })).await;
    assert_eq!(body["accepted"], json!([id]), "{body}");
    tokio::time::sleep(Duration::from_millis(1600)).await;
    let view = geo_state(&app, &boris).await;
    assert!(view["positions"].as_array().unwrap().is_empty(), "{view}");
    assert!(circle(&view, &id).unwrap()["members"][0]["share"].is_null(), "{view}");
    let (_, body) = post_position(&app, &anna, &id, json!({ "c2_boris": "QUJD" })).await;
    assert_eq!(body["rejected"][0]["error"], "not_sharing", "{body}");

    // Убрали Бориса — его точки и всё, что ему было адресовано, ушли; круг ему больше не виден.
    assert_eq!(share(&app, &boris, &id, None, false).await, 204);
    tokio::time::sleep(POSITION_GAP).await;
    post_position(&app, &boris, &id, json!({ "c2_anna": "QUJD" })).await;
    assert_eq!(geo_state(&app, &anna).await["positions"].as_array().unwrap().len(), 1);
    let (status, _) = call(&app, &boris, Method::DELETE, &format!("/api/geo/circles/{id}/members/c2_anna"), None).await;
    assert_eq!(status, 403, "участник не убирает владельца");
    let (status, _) = call(&app, &anna, Method::DELETE, &format!("/api/geo/circles/{id}/members/c2_boris"), None).await;
    assert_eq!(status, 204);
    assert!(geo_state(&app, &anna).await["positions"].as_array().unwrap().is_empty());
    assert!(circle(&geo_state(&app, &boris).await, &id).is_none());
}

#[tokio::test]
async fn only_the_person_turns_on_their_trail() {
    let app = spawn_app().await;
    let anna = register_user(&app, "c3_anna", PASSWORD).await;
    let boris = register_user(&app, "c3_boris", PASSWORD).await;
    let id = create_group(&app, &anna, "Поход", &["c3_boris"]).await;
    accept(&app, &boris, &id).await;

    let track = json!({ "circleId": id, "blobs": { "c3_boris": "VFJBQ0s=" } });
    assert_eq!(share(&app, &anna, &id, None, false).await, 204);
    let (status, _) = call(&app, &anna, Method::PUT, "/api/geo/tracks", Some(track.clone())).await;
    assert_eq!(status, 409, "без согласия на след — нельзя");

    assert_eq!(share(&app, &anna, &id, None, true).await, 204);
    let mut boris_ws = connect_ws(&app, &boris).await;
    let (status, body) = call(&app, &anna, Method::PUT, "/api/geo/tracks", Some(track.clone())).await;
    assert_eq!(status, 204, "{body}");
    assert_eq!(next_event(&mut boris_ws, "geo_track").await["from"], "c3_anna");
    let (_, tracks) = call(&app, &boris, Method::GET, &format!("/api/geo/tracks?circle={id}"), None).await;
    assert_eq!(tracks["tracks"][0]["blob"], "VFJBQ0s=", "{tracks}");
    assert_eq!(geo_state(&app, &boris).await["tracks"].as_array().unwrap().len(), 1);
    // Анне её же след не адресован.
    let (_, tracks) = call(&app, &anna, Method::GET, "/api/geo/tracks", None).await;
    assert!(tracks["tracks"].as_array().unwrap().is_empty());

    // Шифртекст — только base64 и в пределах.
    let bad = json!({ "circleId": id, "blobs": { "c3_boris": "not base64!" } });
    assert_eq!(call(&app, &anna, Method::PUT, "/api/geo/tracks", Some(bad)).await.0, 413);

    // Выключила след — выложенный трек исчез сразу.
    assert_eq!(share(&app, &anna, &id, None, false).await, 204);
    let (_, tracks) = call(&app, &boris, Method::GET, "/api/geo/tracks", None).await;
    assert!(tracks["tracks"].as_array().unwrap().is_empty(), "{tracks}");
}

#[tokio::test]
async fn a_personal_circle_is_one_per_pair_and_dies_with_either_side() {
    let app = spawn_app().await;
    let anna = register_user(&app, "c4_anna", PASSWORD).await;
    let boris = register_user(&app, "c4_boris", PASSWORD).await;

    let (status, first) =
        call(&app, &anna, Method::POST, "/api/geo/circles", Some(json!({ "kind": "personal", "members": ["c4_boris"] }))).await;
    assert_eq!(status, 201, "{first}");
    let id = first["id"].as_str().unwrap().to_string();
    let (status, _) = call(
        &app,
        &anna,
        Method::POST,
        "/api/geo/circles",
        Some(json!({ "kind": "personal", "members": ["c4_boris", "c4_anna"] })),
    )
    .await;
    assert_eq!(status, 200, "второй личный круг с тем же человеком — тот же");
    // Встречный «создать» от Бориса — тот же круг и согласие.
    let (status, again) =
        call(&app, &boris, Method::POST, "/api/geo/circles", Some(json!({ "kind": "personal", "members": ["c4_anna"] }))).await;
    assert_eq!(status, 200);
    assert_eq!(again["id"], id.as_str());
    assert_eq!(circle(&geo_state(&app, &boris).await, &id).unwrap()["myStatus"], "active");

    let (status, _) = call(&app, &anna, Method::POST, &format!("/api/geo/circles/{id}/members"), Some(json!({ "usernames": ["x"] }))).await;
    assert_eq!(status, 409, "третьего в личный круг не зовут");
    let (status, _) =
        call(&app, &anna, Method::POST, "/api/geo/circles", Some(json!({ "kind": "personal", "members": ["nobody_here"] }))).await;
    assert_eq!(status, 404);

    let (status, _) = call(&app, &boris, Method::POST, &format!("/api/geo/circles/{id}/leave"), None).await;
    assert_eq!(status, 204);
    assert!(circle(&geo_state(&app, &anna).await, &id).is_none());
}

#[tokio::test]
async fn marks_personal_and_shared() {
    let app = spawn_app().await;
    let anna = register_user(&app, "c5_anna", PASSWORD).await;
    let boris = register_user(&app, "c5_boris", PASSWORD).await;
    let vera = register_user(&app, "c5_vera", PASSWORD).await;
    let id = create_group(&app, &anna, "Встреча", &["c5_boris", "c5_vera"]).await;
    accept(&app, &boris, &id).await;

    // Личная — только автору.
    let (status, _) = call(
        &app,
        &anna,
        Method::POST,
        "/api/geo/marks",
        Some(json!({ "blobs": { "c5_anna": "TUFSSw==", "c5_boris": "TUFSSw==" } })),
    )
    .await;
    assert_eq!(status, 403);
    let (status, personal) =
        call(&app, &anna, Method::POST, "/api/geo/marks", Some(json!({ "blobs": { "c5_anna": "TUFSSw==" } }))).await;
    assert_eq!(status, 201, "{personal}");
    assert!(geo_state(&app, &boris).await["marks"].as_array().unwrap().is_empty());

    // Общая — участникам круга, приглашённой Вере класть нельзя.
    let (status, _) = call(
        &app,
        &anna,
        Method::POST,
        "/api/geo/marks",
        Some(json!({ "circleId": id, "blobs": { "c5_anna": "QQ==", "c5_vera": "QQ==" } })),
    )
    .await;
    assert_eq!(status, 403);
    let in_hour = now_ms() + 3_600_000;
    let (status, shared) = call(
        &app,
        &boris,
        Method::POST,
        "/api/geo/marks",
        Some(json!({ "circleId": id, "expiresAt": in_hour, "blobs": { "c5_anna": "QQ==", "c5_boris": "Qg==" } })),
    )
    .await;
    assert_eq!(status, 201, "{shared}");
    let mark_id = shared["id"].as_str().unwrap().to_string();
    let anna_view = geo_state(&app, &anna).await;
    let seen: Vec<&Value> = anna_view["marks"].as_array().unwrap().iter().filter(|m| m["id"] == mark_id.as_str()).collect();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0]["blob"], "QQ==");
    assert_eq!(seen[0]["author"], "c5_boris");
    assert_eq!(seen[0]["expiresAt"], in_hour);

    // Чужую метку не правят; владелец круга может удалить.
    let (status, _) = call(
        &app,
        &anna,
        Method::PUT,
        &format!("/api/geo/marks/{mark_id}"),
        Some(json!({ "circleId": id, "blobs": { "c5_anna": "QQ==" } })),
    )
    .await;
    assert_eq!(status, 403);
    let personal_id = personal["id"].as_str().unwrap();
    let (status, _) = call(&app, &boris, Method::DELETE, &format!("/api/geo/marks/{personal_id}"), None).await;
    assert_eq!(status, 404, "о чужой личной метке не сообщаем");

    // Вера вошла — автору подсказка, что метку надо пере-зашифровать и для неё.
    accept(&app, &vera, &id).await;
    let boris_view = geo_state(&app, &boris).await;
    let missing = &boris_view["marksMissingRecipients"];
    assert_eq!(missing[0]["markId"], mark_id.as_str(), "{boris_view}");
    assert_eq!(missing[0]["recipients"], json!(["c5_vera"]));
    let (status, _) = call(
        &app,
        &boris,
        Method::PUT,
        &format!("/api/geo/marks/{mark_id}"),
        Some(json!({ "expiresAt": in_hour, "blobs": { "c5_anna": "QQ==", "c5_boris": "Qg==", "c5_vera": "Qw==" } })),
    )
    .await;
    assert_eq!(status, 204);
    assert!(geo_state(&app, &boris).await["marksMissingRecipients"].as_array().unwrap().is_empty());
    assert_eq!(geo_state(&app, &vera).await["marks"][0]["blob"], "Qw==");

    let (status, _) = call(&app, &anna, Method::DELETE, &format!("/api/geo/marks/{mark_id}"), None).await;
    assert_eq!(status, 204);
    assert!(geo_state(&app, &vera).await["marks"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn the_circle_outlives_its_owner() {
    let app = spawn_app().await;
    let anna = register_user(&app, "c6_anna", PASSWORD).await;
    let boris = register_user(&app, "c6_boris", PASSWORD).await;
    let vera = register_user(&app, "c6_vera", PASSWORD).await;
    let id = create_group(&app, &anna, "Дача", &["c6_boris", "c6_vera"]).await;
    accept(&app, &boris, &id).await;

    let (status, _) = call(&app, &boris, Method::POST, &format!("/api/geo/circles/{id}/members"), Some(json!({ "usernames": ["c6_vera"] }))).await;
    assert_eq!(status, 403, "приглашает только владелец");
    let (status, _) = call(&app, &anna, Method::POST, &format!("/api/geo/circles/{id}/leave"), None).await;
    assert_eq!(status, 204);
    let view = geo_state(&app, &boris).await;
    assert_eq!(circle(&view, &id).unwrap()["owner"], "c6_boris");
    assert_eq!(circle(&view, &id).unwrap()["myRole"], "owner");

    // Владелец удаляет круг — он пропадает и у приглашённых.
    let (status, _) = call(&app, &boris, Method::DELETE, &format!("/api/geo/circles/{id}"), None).await;
    assert_eq!(status, 204);
    assert!(circle(&geo_state(&app, &vera).await, &id).is_none());
}

/// Заглушка тайл-сервера: отдаёт PNG и считает обращения.
async fn spawn_tile_stub() -> (String, Arc<AtomicUsize>) {
    use axum::{extract::Path, routing::get, Router};
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&hits);
    let app = Router::new().route(
        "/:z/:x/:y",
        get(move |Path((_z, _x, _y)): Path<(u32, u32, String)>| {
            let counter = Arc::clone(&counter);
            async move {
                counter.fetch_add(1, Ordering::SeqCst);
                let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
                png.extend_from_slice(b"fake-tile");
                ([("content-type", "image/png")], png)
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (format!("http://{addr}/{{z}}/{{x}}/{{y}}.png"), hits)
}

#[tokio::test]
async fn tiles_are_proxied_cached_and_need_a_login() {
    let (upstream, hits) = spawn_tile_stub().await;
    let app = spawn_app_with_tiles(Some(upstream), 64 * 1024 * 1024).await;
    let anna = register_user(&app, "c7_anna", PASSWORD).await;

    let unauth = app.http.get(app.url("/api/geo/tiles/3/4/2.png")).send().await.unwrap();
    assert_eq!(unauth.status().as_u16(), 401);

    for _ in 0..2 {
        let response =
            app.http.get(app.url("/api/geo/tiles/3/4/2.png")).header("Authorization", anna.auth_header()).send().await.unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(response.headers()["content-type"], "image/png");
        assert!(response.bytes().await.unwrap().ends_with(b"fake-tile"));
    }
    assert_eq!(hits.load(Ordering::SeqCst), 1, "второй раз — из кеша");
    assert!(app.data_dir.join("tiles/3/4/2.png").exists());

    let (status, _) = call(&app, &anna, Method::GET, "/api/geo/tiles/3/8/0.png", None).await;
    assert_eq!(status, 400, "x за пределами мира");
    let (status, _) = call(&app, &anna, Method::GET, "/api/geo/tiles/20/0/0", None).await;
    assert_eq!(status, 400);

    let off = spawn_app_with_tiles(None, 0).await;
    let gleb = register_user(&off, "c7_gleb", PASSWORD).await;
    let (status, _) = call(&off, &gleb, Method::GET, "/api/geo/tiles/0/0/0.png", None).await;
    assert_eq!(status, 404);
}

#[tokio::test]
async fn dense_tiles_come_from_their_own_upstream() {
    let (upstream, hits) = spawn_tile_stub().await;
    // Без плотной подложки `@2x` — 404, клиент по нему переходит на обычные тайлы.
    let plain = spawn_app_with_tiles(Some(upstream.clone()), 64 * 1024 * 1024).await;
    let vera = register_user(&plain, "c7_vera", PASSWORD).await;
    let (status, _) = call(&plain, &vera, Method::GET, "/api/geo/tiles/3/4/2@2x.png", None).await;
    assert_eq!(status, 404);
    assert_eq!(hits.load(Ordering::SeqCst), 0);

    let dense = upstream.replace("{y}.png", "{y}@2x.png");
    let app = spawn_app_with_tile_settings(zali_server::TileSettings {
        upstream: Some(upstream),
        upstream_2x: Some(dense),
        vector: None,
        cache_bytes: 64 * 1024 * 1024,
    })
    .await;
    let lev = register_user(&app, "c7_lev", PASSWORD).await;
    for _ in 0..2 {
        let (status, _) = call(&app, &lev, Method::GET, "/api/geo/tiles/3/4/2@2x.png", None).await;
        assert_eq!(status, 200);
    }
    assert_eq!(hits.load(Ordering::SeqCst), 1, "второй раз — из кеша");
    assert!(app.data_dir.join("tiles/3/4/2@2x.png").exists());
    assert!(!app.data_dir.join("tiles/3/4/2.png").exists(), "плотный тайл не подменяет обычный");
}

#[tokio::test]
async fn the_sweep_removes_what_expired() {
    let data_dir = std::env::temp_dir().join(format!("zali-server-test-geo-sweep-{}", std::process::id()));
    let state = zali_server::build_app_state(data_dir.clone(), zali_server::Config::from_env()).await;
    let router = zali_server::build_router(Arc::clone(&state));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, router.into_make_service_with_connect_info::<std::net::SocketAddr>()).await.unwrap()
    });
    let app = TestApp { addr, http: reqwest::Client::new(), data_dir: data_dir.clone(), hash_chain_key: String::new() };
    let anna = register_user(&app, "c8_anna", PASSWORD).await;
    let boris = register_user(&app, "c8_boris", PASSWORD).await;
    let id = create_group(&app, &anna, "Прогулка", &["c8_boris"]).await;
    accept(&app, &boris, &id).await;

    let soon = now_ms() + 1200;
    assert_eq!(share(&app, &anna, &id, Some(soon), true).await, 204);
    post_position(&app, &anna, &id, json!({ "c8_boris": "QUJD" })).await;
    let track = json!({ "circleId": id, "blobs": { "c8_boris": "VA==" } });
    assert_eq!(call(&app, &anna, Method::PUT, "/api/geo/tracks", Some(track)).await.0, 204);
    let (status, _) = call(
        &app,
        &anna,
        Method::POST,
        "/api/geo/marks",
        Some(json!({ "circleId": id, "expiresAt": soon, "blobs": { "c8_anna": "QQ==", "c8_boris": "QQ==" } })),
    )
    .await;
    assert_eq!(status, 201);

    let mut boris_ws = connect_ws(&app, &boris).await;
    tokio::time::sleep(Duration::from_millis(1400)).await;
    zali_server::run_geo_sweep(&state).await;
    assert_eq!(next_event(&mut boris_ws, "geo_changed").await["circleId"], id.as_str());

    let pool = sqlx::SqlitePool::connect(&format!("sqlite://{}", data_dir.join("zali_messenger.db").display())).await.unwrap();
    for table in ["geo_shares", "geo_positions", "geo_tracks", "geo_marks", "geo_mark_blobs"] {
        let left: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}")).fetch_one(&pool).await.unwrap();
        assert_eq!(left, 0, "{table} не убрана");
    }
    // Сам круг и участники остаются.
    let members: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM geo_members").fetch_one(&pool).await.unwrap();
    assert_eq!(members, 2);
}

/// Заглушка OpenFreeMap: TileJSON, векторные тайлы, глифы и значки; считает обращения.
async fn spawn_vector_stub() -> (String, Arc<AtomicUsize>) {
    use axum::{extract::Path, routing::get, Router};
    let hits = Arc::new(AtomicUsize::new(0));
    let (h1, h2, h3) = (Arc::clone(&hits), Arc::clone(&hits), Arc::clone(&hits));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base = format!("http://{addr}");
    let tilejson = json!({ "tilejson": "3.0.0", "tiles": [format!("{base}/planet/v1/{{z}}/{{x}}/{{y}}.pbf")] });
    let app = Router::new()
        .route("/planet", get(move || async move { axum::Json(tilejson) }))
        .route(
            "/planet/v1/:z/:x/:y",
            get(move |Path((_z, _x, _y)): Path<(u32, u32, String)>| {
                let h = Arc::clone(&h1);
                async move {
                    h.fetch_add(1, Ordering::SeqCst);
                    ([("content-type", "application/vnd.mapbox-vector-tile")], vec![0x1a, 0x02, 0x08, 0x01])
                }
            }),
        )
        .route(
            "/fonts/:stack/:range",
            get(move |Path((stack, _r)): Path<(String, String)>| {
                let h = Arc::clone(&h2);
                async move {
                    h.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(stack, "Noto Sans Regular");
                    vec![0x0a, 0x00]
                }
            }),
        )
        .route(
            "/sprites/ofm_f384/:name",
            get(move |Path(name): Path<String>| {
                let h = Arc::clone(&h3);
                async move {
                    h.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(name, "ofm@2x.json");
                    axum::Json(json!({ "park": { "x": 0, "y": 0, "width": 8, "height": 8, "pixelRatio": 2 } }))
                }
            }),
        );
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, hits)
}

#[tokio::test]
async fn vector_basemap_is_proxied_and_cached() {
    let (base, hits) = spawn_vector_stub().await;
    let app = spawn_app_with_tile_settings(zali_server::TileSettings {
        upstream: None,
        upstream_2x: None,
        vector: Some(base),
        cache_bytes: 64 * 1024 * 1024,
    })
    .await;
    let ira = register_user(&app, "c7_ira", PASSWORD).await;

    let unauth = app.http.get(app.url("/api/geo/vt/10/619/320.pbf")).send().await.unwrap();
    assert_eq!(unauth.status().as_u16(), 401);
    for _ in 0..2 {
        let response =
            app.http.get(app.url("/api/geo/vt/10/619/320.pbf")).header("Authorization", ira.auth_header()).send().await.unwrap();
        assert_eq!(response.status().as_u16(), 200);
        assert_eq!(response.headers()["content-type"], "application/x-protobuf");
        assert_eq!(response.bytes().await.unwrap().as_ref(), &[0x1a, 0x02, 0x08, 0x01]);
    }
    assert_eq!(hits.load(Ordering::SeqCst), 1, "второй раз — из кеша");

    // MapLibre в оболочке: страница file:// (Origin: null) или http://localhost — preflight и
    // ответ с `*`, но без credentials.
    let preflight = app
        .http
        .request(Method::OPTIONS, app.url("/api/geo/vt/10/619/320.pbf"))
        .header("Origin", "null")
        .header("Access-Control-Request-Method", "GET")
        .header("Access-Control-Request-Headers", "authorization,x-request-id,x-zali-install-id")
        .send()
        .await
        .unwrap();
    assert!(preflight.status().is_success());
    assert_eq!(preflight.headers()["access-control-allow-origin"], "*");
    assert!(preflight.headers().get("access-control-allow-credentials").is_none());
    let cross = app
        .http
        .get(app.url("/api/geo/vt/10/619/320.pbf"))
        .header("Origin", "http://localhost")
        .header("Authorization", ira.auth_header())
        .send()
        .await
        .unwrap();
    assert_eq!(cross.status().as_u16(), 200);
    assert_eq!(cross.headers()["access-control-allow-origin"], "*");

    let glyphs = app
        .http
        .get(app.url("/api/geo/glyphs/Noto%20Sans%20Regular/0-255.pbf"))
        .header("Authorization", ira.auth_header())
        .send()
        .await
        .unwrap();
    assert_eq!(glyphs.status().as_u16(), 200);
    let (status, sprite) = call(&app, &ira, Method::GET, "/api/geo/sprite/ofm@2x.json", None).await;
    assert_eq!(status, 200);
    assert_eq!(sprite["park"]["pixelRatio"], 2);
    assert_eq!(hits.load(Ordering::SeqCst), 3);

    let (status, _) = call(&app, &ira, Method::GET, "/api/geo/vt/15/0/0.pbf", None).await;
    assert_eq!(status, 400, "векторных тайлов глубже 14-го уровня нет");
    let (status, _) = call(&app, &ira, Method::GET, "/api/geo/sprite/..%2Fsecret", None).await;
    assert_eq!(status, 400);
    let (status, _) = call(&app, &ira, Method::GET, "/api/geo/glyphs/Noto/1-2.pbf", None).await;
    assert_eq!(status, 400);
    // Растровая подложка здесь выключена — клиент это видит по 404.
    let (status, _) = call(&app, &ira, Method::GET, "/api/geo/tiles/0/0/0.png", None).await;
    assert_eq!(status, 404);

    let off = spawn_app_with_tiles(None, 0).await;
    let oleg = register_user(&off, "c7_oleg", PASSWORD).await;
    let (status, _) = call(&off, &oleg, Method::GET, "/api/geo/vt/0/0/0.pbf", None).await;
    assert_eq!(status, 404, "без векторной подложки клиент берёт растровую");
}

#[tokio::test]
async fn each_device_keeps_its_own_point() {
    let app = spawn_app().await;
    let anna = register_user(&app, "c7_anna", PASSWORD).await;
    let boris = register_user(&app, "c7_boris", PASSWORD).await;
    let id = create_group(&app, &anna, "Двое", &["c7_boris"]).await;
    accept(&app, &boris, &id).await;
    assert_eq!(share(&app, &anna, &id, None, false).await, 204);

    let post = |device: &'static str, blob: &'static str| {
        let body = json!({ "device": device, "items": [{ "circleId": id, "blobs": { "c7_boris": blob } }] });
        call(&app, &anna, Method::POST, "/api/geo/positions", Some(body))
    };
    // Телефон и ноутбук шлют подряд — частота считается на устройство, точки не перетираются.
    let (status, body) = post("phone-1", "UEhPTkU").await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = post("laptop-1", "TEFQVE9Q").await;
    assert_eq!(status, 200, "{body}");
    let (status, _) = post("phone-1", "UEhPTkU").await;
    assert_eq!(status, 429);
    let (status, _) = post("bad device!", "QUJD").await;
    assert_eq!(status, 400);

    let view = geo_state(&app, &boris).await;
    let mut devices: Vec<String> = view["positions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["device"].as_str().unwrap().to_string())
        .collect();
    devices.sort();
    assert_eq!(devices, vec!["laptop-1", "phone-1"], "{view}");
}
