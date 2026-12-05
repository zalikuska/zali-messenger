//! Message pipeline: pack/upload/download, history pagination and refresh,
//! and the Core FFI dispatch used for crypto operations.

use reqwest::multipart;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::CString;
use std::path::{Path, PathBuf};
use tao::event_loop::EventLoopProxy;
use tokio_util::codec::{BytesCodec, FramedRead};
use uuid::Uuid;

use futures_util::{stream, StreamExt};
use zali_messenger_core::{zali_bus_dispatch, zali_bus_free_string};

use crate::native::{
    cache_decrypted_message, cached_decrypted_message, candidate_keys_fingerprint, MessageDecryptTurn,
    candidate_message_keys, decrypt_known_to_fail, dispatch_ui_event, forget_decrypted_message,
    any_decrypt_failed, release_history_inline_archives, remember_decrypt_failure, http_client, json_string_literal,
    make_data_url, new_request_id, retry_with_backoff, sanitize_file_name,
    take_history_inline_archives, trace, ApiSession, AppEvent, UiBusEvent, UploadError,
};

pub(crate) fn dispatch_core_command(address_command: &str, args: Value) -> Result<Value, String> {
    let command = CString::new(address_command).map_err(|e| e.to_string())?;
    let args_str = CString::new(args.to_string()).map_err(|e| e.to_string())?;

    let response_ptr = unsafe { zali_bus_dispatch(command.as_ptr(), args_str.as_ptr()) };
    if response_ptr.is_null() {
        return Err("Rust core returned a null response".to_string());
    }

    let response = unsafe {
        let text = std::ffi::CStr::from_ptr(response_ptr)
            .to_string_lossy()
            .into_owned();
        zali_bus_free_string(response_ptr);
        text
    };

    serde_json::from_str(&response).map_err(|e| e.to_string())
}

pub(crate) fn pack_message(
    sender: &str,
    text: &str,
    key: &str,
    output_path: &Path,
    key_version: u8,
    attachments: &[Value],
    call: Option<&str>,
    reply: Option<&str>,
) -> Result<PathBuf, String> {
    let args = json!({
        "sender": sender,
        "text": text,
        "key": key,
        "output_path": output_path.to_string_lossy().to_string(),
        "key_version": key_version,
        "attachments": attachments,
        // Opaque structured payload (call records). The core encrypts it with the
        // conversation key like the body; this layer only forwards it.
        "call": call,
        // Quote of the message being replied to — same deal: opaque here,
        // encrypted by the core with the conversation key.
        "reply": reply,
    });

    let response = dispatch_core_command("zali_net:pack_message", args)?;
    if response.get("success").and_then(Value::as_bool) == Some(true) {
        Ok(output_path.to_path_buf())
    } else {
        Err(response
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Failed to pack message")
            .to_string())
    }
}

/// Metadata for a packed .zali archive being uploaded via /api/upload.
pub(crate) struct OutgoingMessage {
    pub sender: String,
    pub receiver: String,
    pub client_id: String,
    pub archive_path: PathBuf,
    pub server_id: Option<String>,
    pub channel_id: Option<String>,
    pub key_version: u8,
}

/// Replaces an already-sent message's encrypted archive (`PUT /api/message/:id`).
///
/// Mirrors macOS `NetworkService.editMessage`. Kept separate from `upload_message`
/// rather than folded in behind a flag: different route, different method, and a
/// different field set — the message's scope is already fixed server-side, so
/// re-sending sender/receiver here could only ever disagree with it.
pub(crate) async fn edit_message(
    session: ApiSession,
    message_id: &str,
    archive_path: &Path,
    key_version: u8,
) -> Result<(), UploadError> {
    let ApiSession {
        api_base_url,
        auth_token,
        device_id,
    } = session;

    let message_id = message_id.trim();
    if message_id.is_empty() {
        return Err(UploadError::permanent("Не указано сообщение".to_string()));
    }

    // Built with path_segments_mut, never format!() — the id originates in server
    // data and must not be able to escape the path (same rule as elsewhere here).
    let mut url = reqwest::Url::parse(api_base_url.trim_end_matches('/'))
        .map_err(|e| UploadError::new(e.to_string()))?;
    url.path_segments_mut()
        .map_err(|_| UploadError::new("invalid api base url".to_string()))?
        .push("api")
        .push("message")
        .push(message_id);

    let file = tokio::fs::File::open(archive_path)
        .await
        .map_err(|e| UploadError::new(e.to_string()))?;
    let file_body = reqwest::Body::wrap_stream(FramedRead::new(file, BytesCodec::new()));

    let form = multipart::Form::new()
        .text("key_version", key_version.max(1).to_string())
        .part(
            "file",
            multipart::Part::stream(file_body)
                .file_name("msg.zali")
                .mime_str("application/octet-stream")
                .map_err(|e| UploadError::new(e.to_string()))?,
        );

    let http_request_id = new_request_id();
    let mut request = http_client()
        .put(url)
        .header("X-Request-ID", &http_request_id)
        .multipart(form);
    if let Some(token) = auth_token.filter(|value| !value.trim().is_empty()) {
        request = request.bearer_auth(token);
    }
    if !device_id.trim().is_empty() {
        request = request.header("X-Zali-Device-ID", device_id);
    }

    trace(format!(
        "edit_message start http_request_id={} message_id={}",
        http_request_id, message_id
    ));

    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            trace(format!(
                "edit_message transport_error http_request_id={} message_id={} err={}",
                http_request_id, message_id, error
            ));
            return Err(UploadError::from_reqwest(error));
        }
    };

    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        trace(format!(
            "edit_message http_fail http_request_id={} message_id={} status={}",
            http_request_id,
            message_id,
            status.as_u16()
        ));
        return Err(UploadError::http(status.as_u16(), body));
    }

    // The archive this cache was filled from no longer exists; keeping the entry
    // would make every later history render show the pre-edit text.
    forget_decrypted_message(message_id);
    trace(format!("edit_message ok message_id={}", message_id));
    Ok(())
}

pub(crate) async fn upload_message(
    session: ApiSession,
    message: OutgoingMessage,
) -> Result<Option<String>, UploadError> {
    let ApiSession {
        api_base_url,
        auth_token,
        device_id,
    } = session;
    let OutgoingMessage {
        sender,
        receiver,
        client_id,
        archive_path: file_url,
        server_id,
        channel_id,
        key_version,
    } = message;
    let client_id_for_trace = client_id.clone();
    let url = format!("{}/api/upload", api_base_url.trim_end_matches('/'));
    let file = tokio::fs::File::open(&file_url)
        .await
        .map_err(|e| UploadError::new(e.to_string()))?;
    let file_stream = FramedRead::new(file, BytesCodec::new());
    let file_body = reqwest::Body::wrap_stream(file_stream);
    let client = http_client();

    let mut form = multipart::Form::new()
        .text("sender", sender)
        .text("receiver", receiver)
        .text("client_id", client_id)
        .text("key_version", key_version.max(1).to_string())
        .part(
            "file",
            multipart::Part::stream(file_body)
                .file_name("msg.zali")
                .mime_str("application/octet-stream")
                .map_err(|e| UploadError::new(e.to_string()))?,
        );

    if let (Some(server_id), Some(channel_id)) = (server_id, channel_id) {
        if !server_id.trim().is_empty() && !channel_id.trim().is_empty() {
            form = form
                .text("server_id", server_id)
                .text("channel_id", channel_id);
        }
    }

    let http_request_id = new_request_id();
    let mut request = client
        .post(url)
        .header("X-Request-ID", &http_request_id)
        .multipart(form);
    if let Some(token) = auth_token.clone().filter(|value| !value.trim().is_empty()) {
        request = request.bearer_auth(token);
    }
    if !device_id.trim().is_empty() {
        request = request.header("X-Zali-Device-ID", device_id);
    }

    trace(format!(
        "upload_message start http_request_id={} client_id={}",
        http_request_id, client_id_for_trace
    ));

    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            trace(format!(
                "upload_message transport_error http_request_id={} client_id={} err={}",
                http_request_id, client_id_for_trace, error
            ));
            return Err(UploadError::from_reqwest(error));
        }
    };
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        trace(format!(
            "upload_message http_fail http_request_id={} client_id={} status={}",
            http_request_id,
            client_id_for_trace,
            status.as_u16()
        ));
        return Err(UploadError::http(status.as_u16(), body));
    }

    let message_id = match response.json::<Value>().await {
        Ok(json) => json
            .get("id")
            .and_then(Value::as_str)
            .map(|s| s.to_string()),
        Err(_) => None,
    };

    trace(format!(
        "upload_message done http_request_id={} client_id={} message_id={:?}",
        http_request_id, client_id_for_trace, message_id
    ));

    Ok(message_id)
}

pub(crate) async fn fetch_messages_page(
    api_base_url: String,
    auth_token: Option<String>,
    device_id: String,
    username: String,
    limit: i64,
    offset: i64,
    inline_archives: bool,
) -> Result<Vec<Value>, String> {
    // No trailing slash before path_segments_mut().push(): a trailing "/" makes the
    // parsed URL end in an implicit empty path segment, and push() appends AFTER it
    // rather than replacing it — "/api/messages/" + push("alice") produced
    // "/api/messages//alice" (double slash), a 404 on every single call. This made
    // fetch_messages_page (and everything built on it: fetch_messages,
    // refresh_direct_history, i.e. ALL DM history catch-up on this shell) fail
    // unconditionally — confirmed live 2026-07-04, every call logged
    // "fetch_messages_page http_fail ... status=404 Not Found". Real-time delivery
    // via the message WebSocket doesn't use this endpoint, which is why messages
    // sent while both sides were online kept working and masked this bug.
    let mut url = reqwest::Url::parse(&format!(
        "{}/api/messages",
        api_base_url.trim_end_matches('/')
    ))
    .map_err(|e| e.to_string())?;
    url.path_segments_mut()
        .map_err(|_| "cannot-be-base".to_string())?
        .push(&username);
    url.set_query(Some(&format!(
        "limit={}&offset={}{}",
        limit,
        offset,
        if inline_archives { "&inlineArchives=true" } else { "" }
    )));
    let url = url.to_string();
    trace(format!(
        "fetch_messages_page start user={} url={}",
        username, url
    ));
    let client = http_client();
    let mut request = client.get(url);
    if let Some(token) = auth_token.clone().filter(|value| !value.trim().is_empty()) {
        request = request.bearer_auth(token);
    }
    if !device_id.trim().is_empty() {
        request = request.header("X-Zali-Device-ID", device_id);
    }

    let response = request.send().await.map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        trace(format!(
            "fetch_messages_page http_fail user={} status={}",
            username,
            response.status()
        ));
        return Err(format!("Fetch failed with status {}", response.status()));
    }

    let messages = response
        .json::<Vec<Value>>()
        .await
        .map_err(|e| e.to_string())?;
    trace(format!(
        "fetch_messages_page success user={} count={} offset={}",
        username,
        messages.len(),
        offset
    ));
    Ok(messages)
}

pub(crate) async fn fetch_messages(
    api_base_url: String,
    auth_token: Option<String>,
    device_id: String,
    username: String,
    inline_archives: bool,
) -> Result<Vec<Value>, String> {
    let mut all = Vec::new();
    let page_size = 200_i64;
    let mut offset = 0_i64;

    loop {
        let page = fetch_messages_page(
            api_base_url.clone(),
            auth_token.clone(),
            device_id.clone(),
            username.clone(),
            page_size,
            offset,
            inline_archives,
        )
        .await?;
        let count = page.len();
        all.extend(page);
        if (count as i64) < page_size {
            break;
        }
        offset += page_size;
    }

    trace(format!(
        "fetch_messages success user={} count={}",
        username,
        all.len()
    ));
    Ok(all)
}

pub(crate) async fn fetch_server_messages_page(
    api_base_url: String,
    auth_token: Option<String>,
    device_id: String,
    server_id: String,
    channel_id: String,
    limit: i64,
    offset: i64,
    inline_archives: bool,
) -> Result<Vec<Value>, String> {
    // No trailing slash before path_segments_mut() — see fetch_messages_page's comment:
    // a trailing "/" leaves an implicit empty path segment that push() appends AFTER,
    // producing a double slash (".../servers//id/...") and a 404 on every call.
    let mut url = reqwest::Url::parse(&format!(
        "{}/api/servers",
        api_base_url.trim_end_matches('/')
    ))
    .map_err(|e| e.to_string())?;
    {
        let mut segments = url
            .path_segments_mut()
            .map_err(|_| "cannot-be-base".to_string())?;
        segments
            .push(&server_id)
            .push("channels")
            .push(&channel_id)
            .push("messages");
    }
    url.set_query(Some(&format!(
        "limit={}&offset={}{}",
        limit,
        offset,
        if inline_archives { "&inlineArchives=true" } else { "" }
    )));
    let url = url.to_string();
    trace(format!(
        "fetch_server_messages_page start server={} channel={} url={}",
        server_id, channel_id, url
    ));
    let client = http_client();
    let mut request = client.get(url);
    if let Some(token) = auth_token.clone().filter(|value| !value.trim().is_empty()) {
        request = request.bearer_auth(token);
    }
    if !device_id.trim().is_empty() {
        request = request.header("X-Zali-Device-ID", device_id);
    }

    let response = request.send().await.map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        trace(format!(
            "fetch_server_messages_page http_fail server={} channel={} status={}",
            server_id,
            channel_id,
            response.status()
        ));
        return Err(format!("Fetch failed with status {}", response.status()));
    }

    let messages = response
        .json::<Vec<Value>>()
        .await
        .map_err(|e| e.to_string())?;
    trace(format!(
        "fetch_server_messages_page success server={} channel={} count={} offset={}",
        server_id,
        channel_id,
        messages.len(),
        offset
    ));
    Ok(messages)
}

pub(crate) async fn fetch_server_messages(
    api_base_url: String,
    auth_token: Option<String>,
    device_id: String,
    server_id: String,
    channel_id: String,
    inline_archives: bool,
) -> Result<Vec<Value>, String> {
    let mut all = Vec::new();
    let page_size = 200_i64;
    let mut offset = 0_i64;

    loop {
        let page = fetch_server_messages_page(
            api_base_url.clone(),
            auth_token.clone(),
            device_id.clone(),
            server_id.clone(),
            channel_id.clone(),
            page_size,
            offset,
            inline_archives,
        )
        .await?;
        let count = page.len();
        all.extend(page);
        if (count as i64) < page_size {
            break;
        }
        offset += page_size;
    }

    trace(format!(
        "fetch_server_messages success server={} channel={} count={}",
        server_id,
        channel_id,
        all.len()
    ));
    Ok(all)
}

pub(crate) async fn download_message(
    api_base_url: String,
    auth_token: Option<String>,
    device_id: String,
    message_id: String,
) -> Result<PathBuf, String> {
    // No trailing slash before path_segments_mut() — see fetch_messages_page's comment.
    // This one is a regression from earlier today's path_segments_mut() conversion
    // (fixing a path-injection issue): the original raw format!() string this replaced
    // never had this bug since it built "/api/download/{id}" directly with a single
    // slash. Confirmed broken exactly like fetch_messages_page: same trailing-slash
    // pattern, same double-slash-then-404 result.
    let mut url = reqwest::Url::parse(&format!(
        "{}/api/download",
        api_base_url.trim_end_matches('/')
    ))
    .map_err(|e| e.to_string())?;
    url.path_segments_mut()
        .map_err(|_| "cannot-be-base".to_string())?
        .push(&message_id);
    let url = url.to_string();
    let client = http_client();
    let http_request_id = new_request_id();
    let mut request = client.get(url).header("X-Request-ID", &http_request_id);
    if let Some(token) = auth_token.clone().filter(|value| !value.trim().is_empty()) {
        request = request.bearer_auth(token);
    }
    if !device_id.trim().is_empty() {
        request = request.header("X-Zali-Device-ID", device_id);
    }

    trace(format!(
        "download_message start http_request_id={} id={}",
        http_request_id, message_id
    ));

    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            trace(format!(
                "download_message transport_error http_request_id={} id={} err={}",
                http_request_id, message_id, error
            ));
            return Err(error.to_string());
        }
    };
    if !response.status().is_success() {
        trace(format!(
            "download_message http_fail http_request_id={} id={} status={}",
            http_request_id,
            message_id,
            response.status()
        ));
        return Err(format!("Download failed with status {}", response.status()));
    }

    let temp_dir = std::env::temp_dir().join("zali-messenger");
    let _ = tokio::fs::create_dir_all(&temp_dir).await;
    let safe_message_id = sanitize_file_name(&message_id, "zali");
    // Unique per download (mirrors macOS's `{id}-{UUID}.zali`): a live WS push racing a
    // history-reload/catch-up refresh of the same message id used to clobber a shared
    // fixed-name file mid-write, producing a spurious decrypt failure for a fine message.
    let file_path = temp_dir.join(format!("{}-{}.zali", safe_message_id, Uuid::new_v4()));
    let mut output = tokio::fs::File::create(&file_path)
        .await
        .map_err(|e| e.to_string())?;
    const MAX_MESSAGE_FILE_BYTES: u64 = 512 * 1024 * 1024;
    let mut total_written: u64 = 0;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| e.to_string())?;
        total_written += chunk.len() as u64;
        if total_written > MAX_MESSAGE_FILE_BYTES {
            return Err("Message file too large".to_string());
        }
        tokio::io::AsyncWriteExt::write_all(&mut output, &chunk)
            .await
            .map_err(|e| e.to_string())?;
    }
    trace(format!(
        "download_message done http_request_id={} id={} bytes={}",
        http_request_id, message_id, total_written
    ));
    Ok(file_path)
}

pub(crate) fn build_history_output(
    message_id: &str,
    record: &Value,
    decrypted: &Value,
    server_id: Option<String>,
    channel_id: Option<String>,
) -> Value {
    // Автор — тот, кого сервер проставил из JWT; `sender` внутри архива пишет сам
    // отправитель и может назваться кем угодно (аудит 2026-11-19). Архивный — только
    // запасной, если сервер имени не прислал.
    let record_sender = record
        .get("sender")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty());
    let sender = record_sender
        .or_else(|| decrypted.get("sender").and_then(Value::as_str))
        .unwrap_or("");
    let text = decrypted.get("text").and_then(Value::as_str).unwrap_or("");
    let attachments = decrypted
        .get("attachments")
        .cloned()
        .unwrap_or_else(|| json!([]));
    let server_id_value = server_id
        .or_else(|| {
            record
                .get("serverId")
                .and_then(Value::as_str)
                .map(|s| s.to_string())
        })
        .or_else(|| {
            record
                .get("server_id")
                .and_then(Value::as_str)
                .map(|s| s.to_string())
        });
    let channel_id_value = channel_id
        .or_else(|| {
            record
                .get("channelId")
                .and_then(Value::as_str)
                .map(|s| s.to_string())
        })
        .or_else(|| {
            record
                .get("channel_id")
                .and_then(Value::as_str)
                .map(|s| s.to_string())
        });

    let mut output = json!({
        "id": message_id,
        "clientId": record.get("clientId").or_else(|| record.get("client_id")).cloned().unwrap_or(Value::Null),
        "sender": sender,
        "receiver": record.get("receiver").and_then(Value::as_str).unwrap_or(""),
        "text": text,
        "call": decrypted.get("call").cloned().unwrap_or(Value::Null),
        "reply": decrypted.get("reply").cloned().unwrap_or(Value::Null),
        "attachments": attachments,
        "timestamp": record.get("timestamp").cloned().unwrap_or(Value::Null),
        "reactions": record.get("reactions").cloned().unwrap_or_else(|| json!([])),
        "myReactions": record.get("myReactions").or_else(|| record.get("my_reactions")).cloned().unwrap_or_else(|| json!([])),
    });
    if let Some(server_id_value) = server_id_value {
        output["serverId"] = Value::String(server_id_value);
    }
    if let Some(channel_id_value) = channel_id_value {
        output["channelId"] = Value::String(channel_id_value);
    }
    output
}

/// The stand-in rendered for a message this device could not open, so it stays
/// visible in the conversation instead of silently vanishing. Shared by the path that
/// just failed a decrypt sweep and the one that skips a sweep already known to fail.
fn undecryptable_placeholder(
    message_id: &str,
    record: &Value,
    server_id: Option<String>,
    channel_id: Option<String>,
    decryption_error: &str,
) -> Value {
    let mut output = json!({
        "id": message_id,
        "clientId": record.get("clientId").or_else(|| record.get("client_id")).cloned().unwrap_or(Value::Null),
        "sender": record.get("sender").and_then(Value::as_str).unwrap_or(""),
        "receiver": record.get("receiver").and_then(Value::as_str).unwrap_or(""),
        "text": "Не удалось расшифровать сообщение: нет E2E-ключа для этой переписки",
        "attachments": [],
        "timestamp": record.get("timestamp").cloned().unwrap_or(Value::Null),
        "reactions": record.get("reactions").cloned().unwrap_or_else(|| json!([])),
        "myReactions": record.get("myReactions").or_else(|| record.get("my_reactions")).cloned().unwrap_or_else(|| json!([])),
        "decryptionError": decryption_error,
    });
    if let Some(server_id_value) = server_id
        .or_else(|| record.get("serverId").and_then(Value::as_str).map(str::to_string))
        .or_else(|| record.get("server_id").and_then(Value::as_str).map(str::to_string))
    {
        output["serverId"] = Value::String(server_id_value);
    }
    if let Some(channel_id_value) = channel_id
        .or_else(|| record.get("channelId").and_then(Value::as_str).map(str::to_string))
        .or_else(|| record.get("channel_id").and_then(Value::as_str).map(str::to_string))
    {
        output["channelId"] = Value::String(channel_id_value);
    }
    output
}

/// Байты из поля `inlineArchive` (base64) кадра доставки или строки истории —
/// сервер кладёт туда небольшие архивы (server/src/messages.rs). Нет поля или оно
/// битое — `None`, и архив скачивается как раньше.
pub(crate) fn decode_inline_archive(raw: &Value) -> Option<Vec<u8>> {
    use base64::prelude::BASE64_STANDARD;
    use base64::Engine;
    raw.get("inlineArchive")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .and_then(|value| BASE64_STANDARD.decode(value).ok())
        .filter(|bytes| !bytes.is_empty())
}

/// `inline_archive` — байты архива, приехавшие вместе с кадром доставки или в
/// ответе истории (`decode_inline_archive`); `None` — архив скачивается как раньше.
pub(crate) async fn process_history_record(
    session: ApiSession,
    keys: Vec<String>,
    record: Value,
    context_label: &str,
    server_id: Option<String>,
    channel_id: Option<String>,
    inline_archive: Option<Vec<u8>>,
) -> Option<Value> {
    let message_id = record
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if message_id.is_empty() {
        return None;
    }
    // Одно сообщение — одна расшифровка за раз. Переключение чата и `refreshAfterKey`
    // в пределах секунды запускают два обновления истории, а кеш наполняется только
    // по окончании: оба качали один и тот же архив (на проде — 30 МБ трижды за 14 с) и
    // забивали канал так, что мелкие запросы ждали ответа по 3–7 с. Второй теперь ждёт
    // первого и берёт результат из кеша.
    let _turn = MessageDecryptTurn::acquire(&message_id).await;
    process_history_record_once(
        session,
        keys,
        record,
        context_label,
        server_id,
        channel_id,
        inline_archive,
        message_id,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn process_history_record_once(
    session: ApiSession,
    keys: Vec<String>,
    record: Value,
    context_label: &str,
    server_id: Option<String>,
    channel_id: Option<String>,
    inline_archive: Option<Vec<u8>>,
    message_id: String,
) -> Option<Value> {

    // Already decrypted once — skip the download and the PBKDF2 work entirely.
    if let Some(cached) = cached_decrypted_message(&message_id) {
        return Some(build_history_output(
            &message_id,
            &record,
            &cached,
            server_id,
            channel_id,
        ));
    }

    // Already tried against exactly this key material, and none of it worked. Redoing
    // the sweep costs two PBKDF2-SHA256 passes per candidate for a verdict we already
    // have. The fingerprint covers every key the shell holds, so the first byte of new
    // key material invalidates this and the retry happens on the very next pass.
    let key_fingerprint = candidate_keys_fingerprint(&keys);
    if decrypt_known_to_fail(&message_id, key_fingerprint) {
        trace(format!(
            "{} skipped message_id={} reason=known_undecryptable_with_current_keys",
            context_label, message_id
        ));
        // The SAME placeholder the failing path below produces, not None: returning
        // nothing would drop the message out of history entirely, turning a saved
        // round of PBKDF2 into a message that visibly disappears.
        return Some(undecryptable_placeholder(
            &message_id,
            &record,
            server_id,
            channel_id,
            "known undecryptable with the current key set",
        ));
    }

    // Архив, приехавший прямо в кадре доставки (server/src/messages.rs, `inlineArchive`),
    // избавляет от отдельного GET /api/download/:id — это круг до сервера на каждое
    // входящее сообщение, а на остывшем пуле ещё и TLS-рукопожатие поверх него.
    // Записываем его туда же, куда положил бы загрузчик, дальше путь общий.
    let inline_path = match inline_archive {
        Some(bytes) if !bytes.is_empty() => {
            let path = std::env::temp_dir().join(format!("zali-inline-{}.zali", Uuid::new_v4()));
            match tokio::fs::write(&path, &bytes).await {
                Ok(()) => {
                    trace(format!(
                        "{} inline_archive message_id={} bytes={}",
                        context_label,
                        message_id,
                        bytes.len()
                    ));
                    Some(path)
                }
                Err(error) => {
                    // Не фатально: ниже сработает обычное скачивание.
                    trace(format!(
                        "{} inline_archive_write_failed message_id={} err={}",
                        context_label, message_id, error
                    ));
                    None
                }
            }
        }
        _ => None,
    };

    let file_url = match if let Some(path) = inline_path {
        Ok(path)
    } else {
        retry_with_backoff(
            &format!("{}_download_message id={}", context_label, message_id),
            3,
            || {
                let session = session.clone();
                let message_id = message_id.clone();
                async move {
                    download_message(
                        session.api_base_url,
                        session.auth_token,
                        session.device_id,
                        message_id,
                    )
                    .await
                }
            },
        )
        .await
    } {
        Ok(path) => path,
        Err(error) => {
            trace(format!(
                "{} download_error message_id={} err={}",
                context_label, message_id, error
            ));
            return None;
        }
    };

    let temp_dir = std::env::temp_dir().join(format!("zali-unpack-{}", Uuid::new_v4()));
    let _ = tokio::fs::create_dir_all(&temp_dir).await;

    let mut unpacked: Option<Value> = None;
    let mut last_unpack_error = String::new();
    for key in keys {
        // Single attempt per candidate key: decryption is deterministic, so a wrong
        // key fails identically every time. This used to run through
        // retry_with_backoff(3), which re-derived PBKDF2 (210k iterations) three
        // times and slept 250+500ms between attempts — per wrong key, per message.
        // В пуле блокирующих задач: распаковка — синхронный вызов ядра с PBKDF2 на
        // 210k итераций. Прямо в async-коде она занимала поток рантайма, и
        // buffer_unordered(4) в истории параллелил её только на бумаге — все
        // расшифровки шли по очереди на одном потоке, а прочее на нём стояло.
        let archive_path = file_url.to_string_lossy().to_string();
        let temp_dir_path = temp_dir.to_string_lossy().to_string();
        let unpack_attempt = tokio::task::spawn_blocking(move || {
            let response = dispatch_core_command(
                "zali_net:unpack_message",
                json!({
                    "archive_path": archive_path,
                    "temp_dir": temp_dir_path,
                    "key": key,
                }),
            )?;
            if response.get("success").and_then(Value::as_bool) != Some(true) {
                return Err(response
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Failed to unpack message")
                    .to_string());
            }
            response
                .get("data")
                .cloned()
                .ok_or_else(|| "Unpack response does not contain data".to_string())
                .and_then(|data| {
                    if let Some(error) = data.get("decryptionError").and_then(Value::as_str) {
                        if !error.trim().is_empty() {
                            return Err(error.to_string());
                        }
                    }
                    Ok(data)
                })
        })
        .await
        .unwrap_or_else(|e| Err(format!("unpack task failed: {}", e)));

        match unpack_attempt {
            Ok(value) => {
                unpacked = Some(value);
                break;
            }
            Err(error) => {
                trace(format!(
                    "{}_unpack_message id={} err={}",
                    context_label, message_id, error
                ));
                last_unpack_error = error;
            }
        }
    }

    let Some(unpacked) = unpacked else {
        trace(format!(
            "{} unpack_error message_id={} err={}",
            context_label, message_id, last_unpack_error
        ));
        let _ = tokio::fs::remove_file(&file_url).await;
        let _ = tokio::fs::remove_dir_all(&temp_dir).await;
        // Recorded against the key set that failed, so the next refresh does not repeat
        // the identical sweep. Only decryption failures land here — a download failure
        // returns earlier and stays retryable, because that one really is transient.
        remember_decrypt_failure(&message_id, key_fingerprint);
        return Some(undecryptable_placeholder(
            &message_id,
            &record,
            server_id,
            channel_id,
            &last_unpack_error,
        ));
    };

    // zali_net:unpack_message (core/src/net.rs) only returns attachment metadata
    // (name/archivePath/mimeType/kind/size) — the actual bytes stay on disk under
    // temp_dir. Read each one back and embed it as a dataUrl before the temp dir is
    // wiped below, mirroring what macOS's Swift unpack helpers do inline. Without
    // this, every attachment arrived at the web UI with a name but no way to render
    // or download it.
    let attachments_with_data = unpacked
        .get("attachments")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|mut attachment| {
            let archive_path = attachment
                .get("archivePath")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mime_type = attachment
                .get("mimeType")
                .and_then(Value::as_str)
                .unwrap_or("application/octet-stream")
                .to_string();
            // archivePath comes from message.json INSIDE the (peer-authored)
            // archive — unlike the extracted entry names, the SDK never
            // validates it, so a malicious value like "../../secret" would make
            // this read an arbitrary local file and embed it into the message
            // payload. Only accept plain relative paths under temp_dir.
            let path_is_safe = !archive_path.is_empty() && {
                let p = std::path::Path::new(&archive_path);
                !p.is_absolute()
                    && p.components().all(|c| {
                        matches!(c, std::path::Component::Normal(_) | std::path::Component::CurDir)
                    })
            };
            if path_is_safe {
                if let Ok(data) = std::fs::read(temp_dir.join(&archive_path)) {
                    attachment["dataUrl"] = Value::String(make_data_url(&data, &mime_type));
                }
            }
            attachment
        })
        .collect::<Vec<_>>();

    let _ = tokio::fs::remove_file(&file_url).await;
    let _ = tokio::fs::remove_dir_all(&temp_dir).await;

    let decrypted = json!({
        "sender": unpacked.get("sender").cloned().unwrap_or(Value::Null),
        "text": unpacked.get("text").cloned().unwrap_or(Value::Null),
        "call": unpacked.get("call").cloned().unwrap_or(Value::Null),
        "reply": unpacked.get("reply").cloned().unwrap_or(Value::Null),
        "attachments": Value::Array(attachments_with_data),
    });
    cache_decrypted_message(&message_id, &decrypted);

    Some(build_history_output(
        &message_id,
        &record,
        &decrypted,
        server_id,
        channel_id,
    ))
}

pub(crate) async fn refresh_direct_history(
    api_base_url: String,
    auth_token: Option<String>,
    peer: String,
    key: String,
    conversation_keys: HashMap<String, String>,
    current_username: String,
    device_id: String,
    proxy: EventLoopProxy<AppEvent>,
) {
    if key.trim().is_empty() {
        trace(format!(
            "refresh_direct_history skip user={} reason=empty_key",
            peer
        ));
        return;
    }
    trace(format!(
        "refresh_direct_history start user={} api={} token={} key_set={}",
        peer,
        api_base_url,
        auth_token.is_some(),
        !key.trim().is_empty()
    ));

    let inline_scope = format!("dm:{}", peer);
    let inline_archives = take_history_inline_archives(&inline_scope);
    let records = match fetch_messages(
        api_base_url.clone(),
        auth_token.clone(),
        device_id.clone(),
        peer.clone(),
        inline_archives,
    )
    .await
    {
        Ok(records) => records,
        Err(error) => {
            release_history_inline_archives(&inline_scope, inline_archives);
            trace(format!(
                "refresh_direct_history fetch_error user={} err={}",
                peer, error
            ));
            let log = format!(
                "window.addLog({}, {});",
                json_string_literal("ERROR"),
                json_string_literal(&format!("Не удалось загрузить историю: {}", error))
            );
            let _ = proxy.send_event(AppEvent::EvaluateScript(log));
            return;
        }
    };
    trace(format!(
        "refresh_direct_history records user={} count={}",
        peer,
        records.len()
    ));

    let total_records = records.len();
    let record_ids: Vec<String> = records
        .iter()
        .filter_map(|r| r.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let session = ApiSession {
        api_base_url,
        auth_token,
        device_id,
    };
    let rendered = stream::iter(records.into_iter().map(|record| {
        let session = session.clone();
        // The whole key map, not just the one key the page asked with: history is
        // exactly where messages written under an older (`alt:`) key live, and an empty
        // map here made every one of them «нет E2E-ключа» while the live-delivery path
        // (transport.rs) opened the same message with the same device's keys.
        let keys = candidate_message_keys(
            &key,
            &conversation_keys,
            &current_username,
            &record,
            None,
            None,
        );
        let inline_archive = decode_inline_archive(&record);
        async move {
            process_history_record(
                session,
                keys,
                record,
                "refresh_direct_history",
                None,
                None,
                inline_archive,
            )
            .await
        }
    }))
    .buffer_unordered(4)
    .filter_map(|item| async move { item })
    .collect::<Vec<_>>()
    .await;

    if any_decrypt_failed(&record_ids) {
        release_history_inline_archives(&inline_scope, inline_archives);
    }
    let rendered_count = rendered.len();
    if rendered_count < total_records {
        let skipped = total_records.saturating_sub(rendered_count);
        dispatch_ui_event(
            &proxy,
            UiBusEvent::AddLogEntry,
            json!({
                "type": "WARN",
                "msg": format!("История чата: пропущено сообщений: {}", skipped),
            }),
        );
    }
    let payload = Value::Array(rendered);
    let script = format!("window.loadHistory && window.loadHistory({});", payload);
    let _ = proxy.send_event(AppEvent::EvaluateScript(script));
    trace(format!(
        "refresh_direct_history dispatch user={} rendered={}",
        peer, rendered_count
    ));
}

pub(crate) async fn refresh_server_history(
    api_base_url: String,
    auth_token: Option<String>,
    device_id: String,
    server_id: String,
    channel_id: String,
    key: String,
    conversation_keys: HashMap<String, String>,
    proxy: EventLoopProxy<AppEvent>,
) {
    if key.trim().is_empty() {
        trace(format!(
            "refresh_server_history skip server={} channel={} reason=empty_key",
            server_id, channel_id
        ));
        return;
    }
    trace(format!(
        "refresh_server_history start server={} channel={} api={} token={} key_set={}",
        server_id,
        channel_id,
        api_base_url,
        auth_token.is_some(),
        !key.trim().is_empty()
    ));

    let inline_scope = format!("channel:{}:{}", server_id, channel_id);
    let inline_archives = take_history_inline_archives(&inline_scope);
    let records = match fetch_server_messages(
        api_base_url.clone(),
        auth_token.clone(),
        device_id.clone(),
        server_id.clone(),
        channel_id.clone(),
        inline_archives,
    )
    .await
    {
        Ok(records) => records,
        Err(error) => {
            release_history_inline_archives(&inline_scope, inline_archives);
            trace(format!(
                "refresh_server_history fetch_error server={} channel={} err={}",
                server_id, channel_id, error
            ));
            let log = format!(
                "window.addLog({}, {});",
                json_string_literal("ERROR"),
                json_string_literal(&format!("Не удалось загрузить историю канала: {}", error))
            );
            let _ = proxy.send_event(AppEvent::EvaluateScript(log));
            return;
        }
    };

    trace(format!(
        "refresh_server_history records server={} channel={} count={}",
        server_id,
        channel_id,
        records.len()
    ));

    let total_records = records.len();
    let record_ids: Vec<String> = records
        .iter()
        .filter_map(|r| r.get("id").and_then(Value::as_str).map(str::to_string))
        .collect();
    let session = ApiSession {
        api_base_url,
        auth_token,
        device_id,
    };
    let rendered = stream::iter(records.into_iter().map(|record| {
        let session = session.clone();
        let server_id = server_id.clone();
        let channel_id = channel_id.clone();
        let keys = candidate_message_keys(
            &key,
            &conversation_keys,
            "",
            &record,
            Some(&server_id),
            Some(&channel_id),
        );
        let inline_archive = decode_inline_archive(&record);
        async move {
            process_history_record(
                session,
                keys,
                record,
                "refresh_server_history",
                Some(server_id),
                Some(channel_id),
                inline_archive,
            )
            .await
        }
    }))
    .buffer_unordered(4)
    .filter_map(|item| async move { item })
    .collect::<Vec<_>>()
    .await;

    if any_decrypt_failed(&record_ids) {
        release_history_inline_archives(&inline_scope, inline_archives);
    }
    let rendered_count = rendered.len();
    if rendered_count < total_records {
        let skipped = total_records.saturating_sub(rendered_count);
        dispatch_ui_event(
            &proxy,
            UiBusEvent::AddLogEntry,
            json!({
                "type": "WARN",
                "msg": format!("История канала: пропущено сообщений: {}", skipped),
            }),
        );
    }
    dispatch_ui_event(
        &proxy,
        UiBusEvent::LoadServerHistory,
        json!({
            "serverId": server_id,
            "channelId": channel_id,
            "messages": rendered,
        }),
    );
    trace(format!(
        "refresh_server_history dispatch server={} channel={} rendered={}",
        server_id, channel_id, rendered_count
    ));
}

#[cfg(test)]
mod download_tests {
    use super::*;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[tokio::test]
    async fn download_message_streams_body_to_a_file() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/download/msg-123"))
            .respond_with(
                ResponseTemplate::new(200).set_body_bytes(b"encrypted-archive-bytes".to_vec()),
            )
            .mount(&server)
            .await;

        let path = download_message(
            server.uri(),
            Some("token".to_string()),
            "device-1".to_string(),
            "msg-123".to_string(),
        )
        .await
        .unwrap();

        let content = tokio::fs::read(&path).await.unwrap();
        assert_eq!(content, b"encrypted-archive-bytes");
        tokio::fs::remove_file(&path).await.ok();
    }

    #[tokio::test]
    async fn download_message_errs_on_http_failure() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/download/missing"))
            .respond_with(ResponseTemplate::new(404))
            .mount(&server)
            .await;

        let result =
            download_message(server.uri(), None, String::new(), "missing".to_string()).await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn download_message_sends_a_request_id_header() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/api/download/msg-1"))
            .and(wiremock::matchers::header_exists("X-Request-ID"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"x".to_vec()))
            .mount(&server)
            .await;

        let path = download_message(server.uri(), None, String::new(), "msg-1".to_string())
            .await
            .unwrap();
        tokio::fs::remove_file(&path).await.ok();
    }

    #[tokio::test]
    async fn upload_message_sends_a_request_id_header() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/upload"))
            .and(wiremock::matchers::header_exists("X-Request-ID"))
            .respond_with(
                ResponseTemplate::new(201).set_body_json(serde_json::json!({ "id": "msg-9" })),
            )
            .mount(&server)
            .await;

        let archive_path =
            std::env::temp_dir().join(format!("zali-win-upload-test-{}.zali", std::process::id()));
        tokio::fs::write(&archive_path, b"ZALIMSSGfake-archive-bytes")
            .await
            .unwrap();

        let result = upload_message(
            ApiSession {
                api_base_url: server.uri(),
                auth_token: None,
                device_id: String::new(),
            },
            OutgoingMessage {
                sender: "alice".to_string(),
                receiver: "bob".to_string(),
                client_id: "client-1".to_string(),
                archive_path: archive_path.clone(),
                server_id: None,
                channel_id: None,
                key_version: 2,
            },
        )
        .await
        .unwrap();

        assert_eq!(result, Some("msg-9".to_string()));
        tokio::fs::remove_file(&archive_path).await.ok();
    }
}
