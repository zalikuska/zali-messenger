//! Shared reqwest clients (plain/API/auth), upload error type, and the
//! generic retry-with-backoff helper.

use serde_json::{json, Value};
use std::sync::OnceLock;
use std::time::Duration;

use crate::native::trace;

/// A fresh correlation ID for one outgoing HTTP request. Sent as
/// `X-Request-ID` and logged locally so a `trace()` line here can be matched
/// against the same ID in the server's access log by grep.
pub(crate) fn new_request_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// TCP keepalive для соединений в пуле. Пул переживает смену сети и сон: соединение,
/// чей путь умер без FIN, остаётся в нём «живым», и первый же запрос после этого
/// уходит в мёртвый сокет и ждёт свой полный таймаут (12 с у API), — повторной
/// попытки на свежем соединении, как у macOS (`attemptApiRequest`), здесь нет.
/// Keepalive-пробы ядра находят такое соединение сами, и hyper выкидывает его из
/// пула раньше, чем на него попадёт запрос. Отправка сообщения сверх этого повторяет
/// попытку на свежем клиенте (`fresh_upload_client`).
const POOLED_TCP_KEEPALIVE: Duration = Duration::from_secs(30);

pub(crate) fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .tcp_keepalive(POOLED_TCP_KEEPALIVE)
            .build()
            .unwrap_or_else(|error| {
                trace(format!(
                    "http_client builder failed err={}, falling back to default client",
                    error
                ));
                reqwest::Client::new()
            })
    })
}

/// Свой пул для отправки сообщений: отправка не встаёт в очередь за скачиванием истории и
/// вложений по общему `http_client()`. Потолок времени — на каждый запрос
/// (`upload_attempt_timeout`), он зависит от размера архива.
pub(crate) fn upload_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .tcp_keepalive(POOLED_TCP_KEEPALIVE)
            .pool_idle_timeout(Duration::from_secs(60))
            .build()
            .unwrap_or_else(|error| {
                trace(format!("upload_http_client builder failed err={}", error));
                reqwest::Client::new()
            })
    })
}

/// Повторная попытка отправки — по новому соединению: клиент без пула, живёт один запрос.
pub(crate) fn fresh_upload_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .pool_max_idle_per_host(0)
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

/// Потолок одной попытки отправки. Первая — короткая (10 с + время на тело при 256 КБ/с):
/// обычное текстовое сообщение весит сотни байт, и если оно не ушло за 10 с, соединение,
/// скорее всего, мертво. Вторая, по свежему соединению, рассчитана на медленную сеть.
pub(crate) fn upload_attempt_timeout(total_bytes: u64, attempt: u32) -> Duration {
    let (base, bytes_per_sec, cap) = if attempt <= 1 {
        (10u64, 256 * 1024u64, 300u64)
    } else {
        (60u64, 32 * 1024u64, 900u64)
    };
    Duration::from_secs((base + total_bytes / bytes_per_sec).min(cap))
}

/// Транспортный сбой, после которого отправку стоит повторить по новому соединению.
/// Ответ сервера с кодом сюда не попадает: `send()` возвращает его как `Ok`.
pub(crate) fn is_retryable_upload_error(error: &reqwest::Error) -> bool {
    error.is_timeout() || error.is_connect() || error.is_request() || error.is_body()
}

#[derive(Debug, Clone)]
pub(crate) struct UploadError {
    pub(crate) message: String,
    pub(crate) status_code: Option<u16>,
    pub(crate) response_body: String,
    pub(crate) timeout: bool,
}

impl UploadError {
    pub(crate) fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status_code: None,
            response_body: String::new(),
            timeout: false,
        }
    }

    pub(crate) fn permanent(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status_code: Some(400),
            response_body: String::new(),
            timeout: false,
        }
    }

    pub(crate) fn from_reqwest(error: reqwest::Error) -> Self {
        Self {
            message: error.to_string(),
            status_code: error.status().map(|status| status.as_u16()),
            response_body: String::new(),
            timeout: error.is_timeout(),
        }
    }

    pub(crate) fn http(status_code: u16, response_body: String) -> Self {
        let body = response_body.trim().to_string();
        let message = if body.is_empty() {
            format!("Upload failed with status {}", status_code)
        } else {
            format!("Upload failed with status {}: {}", status_code, body)
        };
        Self {
            message,
            status_code: Some(status_code),
            response_body: body,
            timeout: false,
        }
    }

    pub(crate) fn to_ui_payload(&self, client_id: &str) -> Value {
        json!({
            "clientId": client_id,
            "statusCode": self.status_code.unwrap_or_default(),
            "responseBody": self.response_body,
            "error": self.message,
            "timeout": self.timeout,
        })
    }
}

pub(crate) fn api_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(12))
            .tcp_keepalive(POOLED_TCP_KEEPALIVE)
            .build()
            .unwrap_or_else(|error| {
                trace(format!(
                    "api_http_client builder failed err={}, falling back to default client",
                    error
                ));
                reqwest::Client::new()
            })
    })
}

pub(crate) fn auth_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(6))
            .build()
            .unwrap_or_else(|error| {
                trace(format!(
                    "auth_http_client builder failed err={}, falling back to api client",
                    error
                ));
                api_http_client().clone()
            })
    })
}

pub(crate) async fn retry_with_backoff<T, F, Fut>(
    label: &str,
    attempts: usize,
    mut op: F,
) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let max_attempts = attempts.max(1);
    let mut last_error = String::new();
    for attempt in 1..=max_attempts {
        match op().await {
            Ok(value) => return Ok(value),
            Err(error) => {
                last_error = error.clone();
                trace(format!("{} retry={} err={}", label, attempt, error));
                if attempt < max_attempts {
                    let delay_ms =
                        250_u64.saturating_mul(1_u64 << (attempt.saturating_sub(1) as u32));
                    tokio::time::sleep(std::time::Duration::from_millis(delay_ms.min(2_000))).await;
                }
            }
        }
    }

    Err(last_error)
}

// Merge the immutable decrypted payload ({sender, text, attachments}) with the
// volatile fields of the freshly fetched server record (reactions, timestamps, ids)
// into the shape window.loadHistory()/receiveMessage() expects.

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn upload_first_attempt_is_short_and_scales_with_size() {
        assert_eq!(upload_attempt_timeout(300, 1), Duration::from_secs(10));
        assert_eq!(upload_attempt_timeout(2_621_440, 1), Duration::from_secs(20));
        assert_eq!(upload_attempt_timeout(u64::MAX, 1), Duration::from_secs(300));
        assert_eq!(upload_attempt_timeout(300, 2), Duration::from_secs(60));
        assert_eq!(upload_attempt_timeout(u64::MAX, 2), Duration::from_secs(900));
    }

    #[tokio::test]
    async fn retry_with_backoff_returns_first_success_without_retrying() {
        let calls = AtomicUsize::new(0);
        let result: Result<&str, String> = retry_with_backoff("test", 3, || {
            calls.fetch_add(1, Ordering::SeqCst);
            async { Ok("done") }
        })
        .await;
        assert_eq!(result, Ok("done"));
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn retry_with_backoff_retries_until_success() {
        let calls = AtomicUsize::new(0);
        let result: Result<&str, String> = retry_with_backoff("test", 3, || {
            let attempt = calls.fetch_add(1, Ordering::SeqCst) + 1;
            async move {
                if attempt < 3 {
                    Err(format!("fail-{}", attempt))
                } else {
                    Ok("recovered")
                }
            }
        })
        .await;
        assert_eq!(result, Ok("recovered"));
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn retry_with_backoff_exhausts_attempts_and_returns_last_error() {
        let calls = AtomicUsize::new(0);
        let result: Result<&str, String> = retry_with_backoff("test", 3, || {
            let attempt = calls.fetch_add(1, Ordering::SeqCst) + 1;
            async move { Err(format!("fail-{}", attempt)) }
        })
        .await;
        assert_eq!(result, Err("fail-3".to_string()));
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn retry_with_backoff_treats_zero_attempts_as_one() {
        let calls = AtomicUsize::new(0);
        let _: Result<&str, String> = retry_with_backoff("test", 0, || {
            calls.fetch_add(1, Ordering::SeqCst);
            async { Err("nope".to_string()) }
        })
        .await;
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn upload_error_http_formats_message_with_and_without_body() {
        let with_body = UploadError::http(404, "  not found  ".to_string());
        assert_eq!(
            with_body.message,
            "Upload failed with status 404: not found"
        );
        assert_eq!(with_body.status_code, Some(404));
        assert_eq!(with_body.response_body, "not found");
        assert!(!with_body.timeout);

        let without_body = UploadError::http(500, "".to_string());
        assert_eq!(without_body.message, "Upload failed with status 500");
    }

    #[test]
    fn upload_error_permanent_defaults_to_status_400() {
        let error = UploadError::permanent("bad request");
        assert_eq!(error.status_code, Some(400));
        assert_eq!(error.message, "bad request");
    }

    #[test]
    fn upload_error_to_ui_payload_has_expected_shape() {
        let error = UploadError::http(413, "too large".to_string());
        let payload = error.to_ui_payload("client-123");
        assert_eq!(payload["clientId"], "client-123");
        assert_eq!(payload["statusCode"], 413);
        assert_eq!(payload["responseBody"], "too large");
        assert_eq!(payload["timeout"], false);
    }
}
