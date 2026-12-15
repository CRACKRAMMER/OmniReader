use socket2::{Domain, Protocol, Socket, Type};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use url::Url;

pub const DEFAULT_OAUTH_LOOPBACK_PORT: u16 = 14290;
const LOOPBACK_TIMEOUT_SECS: u64 = 180;

/// Managed state holding a cancellation sender for any in-flight OAuth loopback listener.
#[derive(Default)]
pub struct OAuthLoopbackState {
    cancel_tx: Mutex<Option<oneshot::Sender<()>>>,
}

impl OAuthLoopbackState {
    pub fn cancel_active(&self) -> bool {
        if let Ok(mut guard) = self.cancel_tx.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(());
                return true;
            }
        }
        false
    }

    fn replace_sender(&self, tx: oneshot::Sender<()>) {
        if let Ok(mut guard) = self.cancel_tx.lock() {
            if let Some(prev) = guard.replace(tx) {
                let _ = prev.send(());
            }
        }
    }
}

/// Bind a loopback TCP listener on `127.0.0.1:<port>` with `SO_REUSEADDR` enabled so rapid
/// re-logins never stall on `TIME_WAIT`. Returns structured `LOOPBACK_PORT_IN_USE` error if busy.
pub fn bind_reusable_loopback(port: u16) -> Result<std::net::TcpListener, String> {
    let socket = Socket::new(Domain::IPV4, Type::STREAM, Some(Protocol::TCP))
        .map_err(|e| format!("LOOPBACK_SOCKET_ERROR: {e}"))?;
    #[cfg(not(windows))]
    socket
        .set_reuse_address(true)
        .map_err(|e| format!("LOOPBACK_SOCKET_ERROR: {e}"))?;
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    socket.bind(&addr.into()).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AddrInUse {
            format!(
                "LOOPBACK_PORT_IN_USE: Local OAuth callback port 127.0.0.1:{port} is busy. Close the conflicting app or sign in using a Personal Access Token."
            )
        } else {
            format!("LOOPBACK_BIND_ERROR: Cannot bind 127.0.0.1:{port}: {e}")
        }
    })?;
    socket
        .listen(8)
        .map_err(|e| format!("LOOPBACK_LISTEN_ERROR: {e}"))?;
    socket
        .set_nonblocking(true)
        .map_err(|e| format!("LOOPBACK_NONBLOCK_ERROR: {e}"))?;
    Ok(socket.into())
}

fn parse_request_target(raw: &str) -> Option<String> {
    let first_line = raw.lines().next()?;
    let mut parts = first_line.split_whitespace();
    let method = parts.next()?;
    let target = parts.next()?;
    if method != "GET" {
        return None;
    }
    Some(target.to_owned())
}

fn is_oauth_callback_target(target: &str) -> bool {
    target == "/auth/callback" || target.starts_with("/auth/callback?")
}

/// Validate that an external URL parses cleanly and uses strictly `http` or `https`.
pub fn validate_external_http_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid external URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed.to_string()),
        other => Err(format!(
            "Unsupported URL scheme '{other}': only http:// and https:// URLs can be opened externally"
        )),
    }
}

/// Run the loopback HTTP accept loop until a valid `/auth/callback` GET request arrives,
/// the cancellation signal fires, or the timeout elapses.
/// Browser speculative preconnects and `/favicon.ico` probes are answered and ignored so
/// they never kill the listener prematurely.
fn extract_query_state(full_url: &str) -> Option<String> {
    let parsed = Url::parse(full_url).ok()?;
    parsed
        .query_pairs()
        .find(|(k, _)| k == "state")
        .map(|(_, v)| v.into_owned())
}

async fn await_oauth_callback(
    listener: TcpListener,
    listen_port: u16,
    expected_state: Option<String>,
    mut cancel_rx: oneshot::Receiver<()>,
    timeout: Duration,
) -> Option<String> {
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);

    loop {
        let accepted = tokio::select! {
            _ = &mut deadline => return None,
            _ = &mut cancel_rx => return None,
            res = listener.accept() => res,
        };

        let Ok((mut stream, _)) = accepted else {
            return None;
        };

        let mut buf = [0u8; 8192];
        let bytes_read = tokio::select! {
            _ = &mut deadline => {
                let _ = stream.shutdown().await;
                return None;
            }
            _ = &mut cancel_rx => {
                let _ = stream.shutdown().await;
                return None;
            }
            read_res = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buf)) => {
                read_res.unwrap_or(Ok(0)).unwrap_or(0)
            }
        };

        if bytes_read == 0 {
            let _ = stream.shutdown().await;
            continue;
        }

        let req_text = String::from_utf8_lossy(&buf[..bytes_read]);
        if let Some(target) = parse_request_target(&req_text) {
            if is_oauth_callback_target(&target) {
                let full_url = format!("http://127.0.0.1:{listen_port}{target}");
                if let Some(ref wanted) = expected_state {
                    let received = extract_query_state(&full_url);
                    if received.as_deref() != Some(wanted.as_str()) {
                        let bad = "HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Length: 19\r\nConnection: close\r\n\r\nInvalid OAuth state";
                        let _ = stream.write_all(bad.as_bytes()).await;
                        let _ = stream.shutdown().await;
                        continue;
                    }
                }
                let body = "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>OmniReader</title></head><body style=\"font-family:system-ui;display:grid;place-items:center;min-height:100vh;background:#f7f5f0;color:#1f1e1b\"><div><h2>登录已完成 / Sign-in Complete</h2><p>您可以关闭此页面并返回 OmniReader。</p></div></body></html>";
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; style-src 'unsafe-inline'\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(response.as_bytes()).await;
                let _ = stream.shutdown().await;
                return Some(full_url);
            }
        }

        // Ignore favicon / preflight / unrelated probes and keep listening for /auth/callback.
        let ignore_resp = "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n";
        let _ = stream.write_all(ignore_resp.as_bytes()).await;
        let _ = stream.shutdown().await;
    }
}

/// Start a cancellable OAuth2 loopback receiver on `127.0.0.1:14290/auth/callback`.
/// Any previously active loopback listener is cancelled cleanly before binding.
#[tauri::command]
pub async fn start_oauth_loopback(
    app: AppHandle,
    state: State<'_, OAuthLoopbackState>,
    port: Option<u16>,
    expected_state: Option<String>,
) -> Result<String, String> {
    let requested_port = port.unwrap_or(DEFAULT_OAUTH_LOOPBACK_PORT);
    if requested_port != 0 && requested_port < 1024 {
        return Err("LOOPBACK_PORT_INVALID: Privileged ports (< 1024) are not permitted".into());
    }
    let expected_val = expected_state
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "LOOPBACK_STATE_REQUIRED: expected_state must be non-empty".to_owned())?;
    let had_previous = state.cancel_active();

    let std_listener = {
        let mut last_err = String::new();
        let max_attempts = if had_previous { 12 } else { 1 };
        let mut bound = None;
        for attempt in 0..max_attempts {
            match bind_reusable_loopback(requested_port) {
                Ok(l) => {
                    bound = Some(l);
                    break;
                }
                Err(err) => {
                    last_err = err;
                    if attempt + 1 < max_attempts {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                }
            }
        }
        bound.ok_or(last_err)?
    };

    let bound_port = std_listener
        .local_addr()
        .map_err(|e| format!("LOOPBACK_ADDR_ERROR: {e}"))?
        .port();
    let listener =
        TcpListener::from_std(std_listener).map_err(|e| format!("LOOPBACK_ASYNC_ERROR: {e}"))?;
    let redirect_uri = format!("http://127.0.0.1:{bound_port}/auth/callback");
    let expected = Some(expected_val);
    let (cancel_tx, cancel_rx) = oneshot::channel();
    state.replace_sender(cancel_tx);

    tokio::spawn(async move {
        if let Some(full_url) = await_oauth_callback(
            listener,
            bound_port,
            expected,
            cancel_rx,
            Duration::from_secs(LOOPBACK_TIMEOUT_SECS),
        )
        .await
        {
            let _ = app.emit("omnireader-oauth-callback", full_url);
        }
    });

    Ok(redirect_uri)
}

/// Cancel an active OAuth2 loopback listener immediately and release the port.
#[tauri::command]
pub fn cancel_oauth_loopback(state: State<'_, OAuthLoopbackState>) -> bool {
    state.cancel_active()
}

/// Open an external http(s) URL in the OS system browser via `tauri-plugin-opener`.
#[tauri::command]
pub fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    let validated = validate_external_http_url(&url)?;
    app.opener()
        .open_url(&validated, None::<&str>)
        .map_err(|e| format!("Cannot open external browser: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpStream;

    #[test]
    fn binds_with_reuseaddr_and_parses_callback_target() {
        let l = bind_reusable_loopback(0).unwrap();
        let port = l.local_addr().unwrap().port();
        assert!(port > 0);
        drop(l);

        assert_eq!(
            parse_request_target(
                "GET /auth/callback?code=abc&state=xyz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"
            ),
            Some("/auth/callback?code=abc&state=xyz".to_owned())
        );
        assert_eq!(
            parse_request_target("POST /auth/callback HTTP/1.1\r\n\r\n"),
            None
        );
        assert!(is_oauth_callback_target("/auth/callback?code=1"));
        assert!(is_oauth_callback_target("/auth/callback"));
        assert!(!is_oauth_callback_target("/favicon.ico"));
    }

    #[test]
    fn validates_external_http_urls_strictly() {
        assert!(validate_external_http_url("https://example.com/oauth?a=1").is_ok());
        assert!(validate_external_http_url("http://127.0.0.1:8080/login").is_ok());
        assert!(validate_external_http_url("javascript:alert(1)").is_err());
        assert!(validate_external_http_url("file:///etc/passwd").is_err());
        assert!(validate_external_http_url("data:text/html,hi").is_err());
        assert!(validate_external_http_url("not a url").is_err());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn ignores_favicon_and_captures_subsequent_callback() {
        let std_l = bind_reusable_loopback(0).unwrap();
        let port = std_l.local_addr().unwrap().port();
        let listener = TcpListener::from_std(std_l).unwrap();
        let (_tx, rx) = oneshot::channel();

        let server = tokio::spawn(async move {
            await_oauth_callback(
                listener,
                port,
                Some("st456".to_owned()),
                rx,
                Duration::from_secs(5),
            )
            .await
        });

        // 1. Browser sends /favicon.ico probe first
        let mut s1 = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s1.write_all(b"GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
            .await
            .unwrap();
        let mut resp1 = [0u8; 128];
        let n1 = s1.read(&mut resp1).await.unwrap();
        assert!(String::from_utf8_lossy(&resp1[..n1]).contains("204 No Content"));
        drop(s1);

        // 1b. Wrong-state probe must be rejected (400) without aborting the listener!
        let mut s_bad = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s_bad
            .write_all(
                b"GET /auth/callback?code=fake&state=wrong HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
            )
            .await
            .unwrap();
        let mut resp_bad = [0u8; 256];
        let n_bad = s_bad.read(&mut resp_bad).await.unwrap();
        assert!(String::from_utf8_lossy(&resp_bad[..n_bad]).contains("400 Bad Request"));
        drop(s_bad);

        // 2. Real OAuth callback arrives afterwards
        let mut s2 = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        s2.write_all(
            b"GET /auth/callback?code=ok123&state=st456 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
        )
        .await
        .unwrap();
        let mut resp2 = [0u8; 512];
        let n2 = s2.read(&mut resp2).await.unwrap();
        let resp2_text = String::from_utf8_lossy(&resp2[..n2]);
        assert!(resp2_text.contains("200 OK"));
        assert!(resp2_text.contains("Cache-Control: no-store"));
        assert!(resp2_text.contains("Referrer-Policy: no-referrer"));

        let captured = server.await.unwrap();
        assert_eq!(
            captured,
            Some(format!(
                "http://127.0.0.1:{port}/auth/callback?code=ok123&state=st456"
            ))
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancellation_stops_listener_and_frees_port() {
        let std_l = bind_reusable_loopback(0).unwrap();
        let port = std_l.local_addr().unwrap().port();
        let listener = TcpListener::from_std(std_l).unwrap();
        let (tx, rx) = oneshot::channel();

        let server = tokio::spawn(async move {
            await_oauth_callback(listener, port, None, rx, Duration::from_secs(30)).await
        });

        tx.send(()).unwrap();
        let res = server.await.unwrap();
        assert_eq!(res, None);

        // Port must be immediately re-bindable after cancellation
        let rebound = bind_reusable_loopback(port);
        assert!(rebound.is_ok());
    }
}
