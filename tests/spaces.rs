//! Группы и каналы «как в Telegram» — против настоящего сервера (tests/common/mod.rs).
//!
//! Стережётся: в канале пишут только админы, подписчики читают и комментируют; публичная
//! ссылка — обычный вход по ссылке сервера; адрес не занять дважды; структуру (каналы
//! внутри) руками не менять; группы и каналы не попадают в каталог серверов.

mod common;

use common::{register_user, spawn_app, RegisteredUser, TestApp};
use futures_util::StreamExt;
use reqwest::Method;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message as WsMessage};
use zali_messenger_core::net::pack_message_bytes;

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect_ws(app: &TestApp, user: &RegisteredUser) -> Ws {
    let mut request = app.ws_url("/ws").into_client_request().unwrap();
    request.headers_mut().insert("Authorization", user.auth_header().parse().unwrap());
    tokio_tungstenite::connect_async(request).await.expect("ws connect").0
}

/// Пришло ли по сокету `server_structure_changed` об этом сервере (остальные кадры пропускаются).
async fn structure_changed(ws: &mut Ws, server_id: &str) -> bool {
    let wait = async {
        while let Some(Ok(frame)) = ws.next().await {
            let WsMessage::Text(text) = frame else { continue };
            let event: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            if event["type"] == "server_structure_changed" && event["serverId"] == server_id {
                return true;
            }
        }
        false
    };
    tokio::time::timeout(std::time::Duration::from_secs(3), wait).await.unwrap_or(false)
}

const PASSWORD: &str = "correct horse battery staple";

async fn send(app: &TestApp, user: &RegisteredUser, method: Method, path: &str, body: Option<Value>) -> (u16, Value) {
    let mut request = app.http.request(method, app.url(path)).header("Authorization", user.auth_header());
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request.send().await.unwrap();
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    (status, serde_json::from_str(&text).unwrap_or(Value::Null))
}

async fn create(app: &TestApp, owner: &RegisteredUser, body: Value) -> (u16, Value) {
    send(app, owner, Method::POST, "/api/spaces", Some(body)).await
}

async fn join(app: &TestApp, user: &RegisteredUser, link: &str) -> u16 {
    send(app, user, Method::POST, "/api/servers/join", Some(json!({ "link": link }))).await.0
}

fn channel_key(scope: &str) -> String {
    use base64::Engine;
    use sha2::{Digest, Sha256};
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(format!("zali-channel-key-v1:{scope}").as_bytes()))
}

/// Пытается отправить сообщение в канал сервера; возвращает код ответа.
async fn post(app: &TestApp, user: &RegisteredUser, server: &str, channel: &str, text: &str) -> u16 {
    let key = channel_key(&format!("server:{server}:{channel}"));
    let archive = pack_message_bytes(&user.username, text, &key, 2, vec![], None, None).unwrap();
    let form = reqwest::multipart::Form::new()
        .text("sender", user.username.clone())
        .text("receiver", "channel")
        .part(
            "file",
            reqwest::multipart::Part::bytes(archive).file_name("msg.zali").mime_str("application/octet-stream").unwrap(),
        );
    app.http
        .post(app.url(&format!("/api/servers/{server}/channels/{channel}/messages")))
        .header("Authorization", user.auth_header())
        .multipart(form)
        .send()
        .await
        .unwrap()
        .status()
        .as_u16()
}

fn group_link(server: &Value) -> String {
    server["joinLink"].as_str().unwrap_or_default().to_string()
}

async fn my_servers(app: &TestApp, user: &RegisteredUser) -> Vec<Value> {
    let (status, body) = send(app, user, Method::GET, "/api/servers", None).await;
    assert_eq!(status, 200, "{body}");
    body["servers"].as_array().cloned().unwrap_or_default()
}

#[tokio::test]
async fn a_group_is_one_chat_where_everyone_writes() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let boris = register_user(&app, "boris", PASSWORD).await;

    let (status, group) = create(&app, &anna, json!({ "kind": "group", "name": "Семья", "public": true, "handle": "family_chat" })).await;
    assert_eq!(status, 201, "{group}");
    assert_eq!(group["space"]["kind"], "group");
    assert_eq!(group["space"]["handle"], "family_chat");
    assert!(group["space"].get("commentChannelId").is_none(), "{group}");
    assert_eq!(group["channels"].as_array().unwrap().len(), 1, "{group}");
    assert_eq!(group["myRole"], "owner");

    let server_id = group["id"].as_str().unwrap();
    let chat = group["space"]["postChannelId"].as_str().unwrap();
    assert_eq!(join(&app, &boris, "https://msg.zalikus.org/g/family_chat").await, 200);
    assert_eq!(group_link(&group), "https://msg.zalikus.org/g/family_chat");
    assert_eq!(post(&app, &anna, server_id, chat, "привет").await, 201);
    assert_eq!(post(&app, &boris, server_id, chat, "и тебе").await, 201, "в группе пишут все участники");
}

#[tokio::test]
async fn in_a_channel_only_admins_post_and_subscribers_read_and_comment() {
    let app = spawn_app().await;
    let owner = register_user(&app, "owner1", PASSWORD).await;
    let fan = register_user(&app, "fanat", PASSWORD).await;

    let (status, channel) = create(&app, &owner, json!({ "kind": "channel", "name": "Новости", "public": true, "handle": "zali_news" })).await;
    assert_eq!(status, 201, "{channel}");
    assert_eq!(channel["space"]["kind"], "channel");
    let server_id = channel["id"].as_str().unwrap();
    let posts = channel["space"]["postChannelId"].as_str().unwrap();
    let comments = channel["space"]["commentChannelId"].as_str().expect("комментарии по умолчанию включены");
    assert_ne!(posts, comments);

    assert_eq!(group_link(&channel), "https://msg.zalikus.org/c/@zali_news");
    assert_eq!(join(&app, &fan, "@zali_news").await, 200, "вход по @адресу");
    assert_eq!(post(&app, &owner, server_id, posts, "первый пост").await, 201);
    assert_eq!(post(&app, &fan, server_id, posts, "я тоже хочу").await, 403, "подписчик в посты не пишет");
    assert_eq!(post(&app, &fan, server_id, comments, "отличный пост").await, 201, "а комментирует — да");

    let subscribers = send(&app, &fan, Method::GET, "/api/servers", None).await.1;
    let mine = subscribers["servers"][0].clone();
    assert_eq!(mine["space"]["kind"], "channel");
    assert_eq!(mine["memberCount"], 2);
}

#[tokio::test]
async fn comments_can_be_switched_off_for_a_channel() {
    let app = spawn_app().await;
    let owner = register_user(&app, "owner1", PASSWORD).await;
    let (status, channel) = create(&app, &owner, json!({ "kind": "channel", "name": "Тишина", "comments": false })).await;
    assert_eq!(status, 201, "{channel}");
    assert!(channel["space"].get("commentChannelId").is_none(), "{channel}");
    assert_eq!(channel["channels"].as_array().unwrap().len(), 1, "{channel}");
    assert_eq!(channel["is_public"], false, "{channel}");
}

#[tokio::test]
async fn a_public_address_is_unique_and_validated() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let boris = register_user(&app, "boris", PASSWORD).await;

    assert_eq!(create(&app, &anna, json!({ "kind": "group", "name": "Первая", "public": true, "handle": "Mine_Name" })).await.0, 201);
    let (status, body) = create(&app, &boris, json!({ "kind": "group", "name": "Вторая", "public": true, "handle": "mine_name" })).await;
    assert_eq!(status, 409, "адрес занят независимо от регистра: {body}");

    for handle in ["abc", "1abc2", "кириллица", "with space", "dash-ed"] {
        let (status, body) = create(&app, &boris, json!({ "kind": "group", "name": "X", "public": true, "handle": handle })).await;
        assert_eq!(status, 400, "{handle}: {body}");
    }
    let (status, _) = create(&app, &boris, json!({ "kind": "group", "name": "Без адреса", "public": true })).await;
    assert_eq!(status, 400, "публичной нужен адрес");
    let (status, _) = create(&app, &boris, json!({ "kind": "chat", "name": "Не тот тип" })).await;
    assert_eq!(status, 400);
    let (status, _) = create(&app, &boris, json!({ "kind": "group", "name": "  " })).await;
    assert_eq!(status, 400);
}

#[tokio::test]
async fn a_private_group_is_not_joinable_by_its_name_or_id() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let boris = register_user(&app, "boris", PASSWORD).await;
    let (status, group) = create(&app, &anna, json!({ "kind": "group", "name": "Свои" })).await;
    assert_eq!(status, 201, "{group}");
    assert!(group["space"]["handle"].is_null(), "{group}");
    let id = group["id"].as_str().unwrap();
    assert_eq!(join(&app, &boris, id).await, 404, "приватную по id не найти");
    assert_eq!(join(&app, &boris, "svoi").await, 404);
}

#[tokio::test]
async fn the_structure_of_a_group_or_channel_cannot_be_edited() {
    let app = spawn_app().await;
    let owner = register_user(&app, "owner1", PASSWORD).await;
    let (_, channel) = create(&app, &owner, json!({ "kind": "channel", "name": "Новости" })).await;
    let server_id = channel["id"].as_str().unwrap();
    let posts = channel["space"]["postChannelId"].as_str().unwrap();

    let (status, _) = send(&app, &owner, Method::POST, &format!("/api/servers/{server_id}/channels"), Some(json!({ "name": "лишний" }))).await;
    assert_eq!(status, 409, "добавить канал нельзя");
    let (status, _) = send(&app, &owner, Method::DELETE, &format!("/api/servers/{server_id}/channels/{posts}"), None).await;
    assert_eq!(status, 409, "удалить канал постов нельзя");
    let (status, _) = send(&app, &owner, Method::PATCH, &format!("/api/servers/{server_id}/channels/{posts}"), Some(json!({ "name": "Другое" }))).await;
    assert_eq!(status, 409, "переименовать канал внутри нельзя");
}

#[tokio::test]
async fn spaces_stay_out_of_the_server_catalog_but_servers_have_no_space_field() {
    let app = spawn_app().await;
    let owner = register_user(&app, "owner1", PASSWORD).await;
    let viewer = register_user(&app, "viewer", PASSWORD).await;
    assert_eq!(create(&app, &owner, json!({ "kind": "channel", "name": "Публичный", "public": true, "handle": "open_one" })).await.0, 201);
    let (status, plain) = send(&app, &owner, Method::POST, "/api/servers", Some(json!({ "name": "Обычный сервер", "is_public": true }))).await;
    assert_eq!(status, 201);
    assert!(plain.get("space").is_none(), "{plain}");

    let (status, catalog) = send(&app, &viewer, Method::GET, "/api/discover/servers", None).await;
    assert_eq!(status, 200);
    let names: Vec<&str> = catalog["servers"].as_array().unwrap().iter().filter_map(|s| s["name"].as_str()).collect();
    assert_eq!(names, vec!["Обычный сервер"], "в каталоге серверов только серверы: {catalog}");

    let owned = my_servers(&app, &owner).await;
    assert_eq!(owned.iter().filter(|s| s.get("space").is_some()).count(), 1);
}

#[tokio::test]
async fn one_account_cannot_create_unlimited_spaces() {
    let app = spawn_app().await;
    let owner = register_user(&app, "owner1", PASSWORD).await;
    for i in 0..25 {
        assert_eq!(create(&app, &owner, json!({ "kind": "group", "name": format!("G{i}") })).await.0, 201);
    }
    assert_eq!(create(&app, &owner, json!({ "kind": "group", "name": "лишняя" })).await.0, 422);
}

/// Посты канала выходят от имени канала: имя автора не отдаётся ни историей, ни списком участников,
/// ни владельцем сервера. Сам автор видит себя; в группе авторы видны как обычно.
#[tokio::test]
async fn channel_posts_never_reveal_their_author() {
    let app = spawn_app().await;
    let owner = register_user(&app, "owner_secret", PASSWORD).await;
    let fan = register_user(&app, "fan_reader", PASSWORD).await;

    let (_, channel) = create(&app, &owner, json!({ "kind": "channel", "name": "Новости", "public": true, "handle": "anon_news" })).await;
    let server_id = channel["id"].as_str().unwrap();
    let posts = channel["space"]["postChannelId"].as_str().unwrap();
    let comments = channel["space"]["commentChannelId"].as_str().unwrap();
    assert_eq!(join(&app, &fan, "@anon_news").await, 200);
    assert_eq!(post(&app, &owner, server_id, posts, "пост").await, 201);
    assert_eq!(post(&app, &fan, server_id, comments, "коммент").await, 201);

    // История постов у подписчика: автор — общая подпись, логина владельца нет нигде в ответе.
    let (status, history) = send(&app, &fan, Method::GET, &format!("/api/servers/{server_id}/channels/{posts}/messages"), None).await;
    assert_eq!(status, 200, "{history}");
    assert_eq!(history[0]["sender"], "@channel", "{history}");
    assert!(!history.to_string().contains("owner_secret"), "{history}");

    // Автор видит себя.
    let (_, own) = send(&app, &owner, Method::GET, &format!("/api/servers/{server_id}/channels/{posts}/messages"), None).await;
    assert_eq!(own[0]["sender"], "owner_secret");

    // Комментарии — обычные сообщения: их автора видно.
    let (_, talk) = send(&app, &fan, Method::GET, &format!("/api/servers/{server_id}/channels/{comments}/messages"), None).await;
    assert_eq!(talk[0]["sender"], "fan_reader");

    // Владелец сервера в ответах для подписчика скрыт, список участников — без ролей.
    let listed = my_servers(&app, &fan).await;
    assert_eq!(listed[0]["owner"], "@channel", "{listed:?}");
    assert!(!serde_json::to_string(&listed).unwrap().contains("owner_secret"));
    let (_, members) = send(&app, &fan, Method::GET, &format!("/api/servers/{server_id}/members"), None).await;
    assert!(members["members"].as_array().unwrap().iter().all(|m| m["role"] == "member"), "{members}");

    // Цепочка постов (в ней есть автор) подписчику недоступна.
    let (status, _) = send(&app, &fan, Method::GET, &format!("/api/conversations/hash-chain?scope=server:{server_id}:{posts}"), None).await;
    assert_eq!(status, 403);
    let (status, _) = send(&app, &owner, Method::GET, &format!("/api/conversations/hash-chain?scope=server:{server_id}:{posts}"), None).await;
    assert_eq!(status, 200);
}

/// Состав и сама группа меняются на глазах у всех, кого это касается: раньше событие уходило
/// только при правке каналов, и исключённый видел группу до перезапуска приложения.
#[tokio::test]
async fn membership_rename_and_deletion_reach_everyone_involved() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let boris = register_user(&app, "boris", PASSWORD).await;
    let (_, group) = create(&app, &anna, json!({ "kind": "group", "name": "Семья", "public": true, "handle": "live_group" })).await;
    let id = group["id"].as_str().unwrap().to_string();
    let path = format!("/api/servers/{id}");
    let mut anna_ws = connect_ws(&app, &anna).await;
    let mut boris_ws = connect_ws(&app, &boris).await;

    assert_eq!(join(&app, &boris, "live_group").await, 200);
    assert!(structure_changed(&mut anna_ws, &id).await, "вход виден остальным");
    assert!(structure_changed(&mut boris_ws, &id).await, "и другим устройствам вошедшего");

    let member = format!("{path}/members/boris");
    assert_eq!(send(&app, &anna, Method::PATCH, &member, Some(json!({ "role": "admin" }))).await.0, 200);
    assert!(structure_changed(&mut boris_ws, &id).await, "новая роль");

    assert_eq!(send(&app, &anna, Method::PUT, &path, Some(json!({ "name": "Родня" }))).await.0, 200);
    assert!(structure_changed(&mut boris_ws, &id).await, "переименование");

    assert_eq!(send(&app, &anna, Method::DELETE, &member, None).await.0, 200);
    assert!(structure_changed(&mut boris_ws, &id).await, "исключённый узнаёт сразу");
    assert!(my_servers(&app, &boris).await.is_empty());

    assert_eq!(join(&app, &boris, "live_group").await, 200);
    assert!(structure_changed(&mut boris_ws, &id).await);
    assert_eq!(send(&app, &anna, Method::DELETE, &path, None).await.0, 204);
    assert!(structure_changed(&mut boris_ws, &id).await, "удаление группы");
}

#[tokio::test]
async fn deleting_a_space_frees_its_public_address() {
    let app = spawn_app().await;
    let anna = register_user(&app, "anna", PASSWORD).await;
    let body = json!({ "kind": "channel", "name": "Новости", "public": true, "handle": "once_more" });
    let (status, channel) = create(&app, &anna, body.clone()).await;
    assert_eq!(status, 201, "{channel}");
    let path = format!("/api/servers/{}", channel["id"].as_str().unwrap());
    assert_eq!(send(&app, &anna, Method::DELETE, &path, None).await.0, 204);
    let (status, again) = create(&app, &anna, body).await;
    assert_eq!(status, 201, "адрес свободен после удаления: {again}");
}
