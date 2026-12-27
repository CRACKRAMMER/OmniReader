use std::collections::HashMap;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::str::FromStr;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use base64::Engine;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use url::Url;

const MAX_RESPONSE_BYTES: usize = 105 * 1024 * 1024;
const MAX_BODY_BASE64_BYTES: usize = (MAX_RESPONSE_BYTES.div_ceil(3)) * 4 + 4;
const ALLOWED_METHODS: &[&str] = &[
    "GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE", "MKCOL", "PROPFIND", "MOVE", "COPY",
];

static PUBLIC_REDIRECT_HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
static PRIVATE_REDIRECT_HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
static PUBLIC_NO_REDIRECT_HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
static PRIVATE_NO_REDIRECT_HTTP_CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

#[derive(Debug)]
struct SsrfGuardedResolver {
    block_private: bool,
}

impl Resolve for SsrfGuardedResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_owned();
        let block_private = self.block_private;
        Box::pin(async move {
            let addrs: Vec<SocketAddr> =
                tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            if addrs.is_empty() {
                return Err(io::Error::new(
                    io::ErrorKind::AddrNotAvailable,
                    "DNS returned no addresses",
                )
                .into());
            }
            for addr in &addrs {
                if is_blocked_ip(addr.ip()) || (block_private && is_local_or_private_ip(addr.ip()))
                {
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "Resolved IP address is blocked by SSRF policy",
                    )
                    .into());
                }
            }
            let iter: Addrs = Box::new(addrs.into_iter());
            Ok(iter)
        })
    }
}

fn build_client(allow_redirects: bool, block_private: bool) -> Result<reqwest::Client, String> {
    let policy = if allow_redirects {
        reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 {
                return attempt.error("Too many redirects");
            }
            if let Err(msg) = validate_url_security(attempt.url()) {
                return attempt.error(msg);
            }
            if let Some(initial) = attempt.previous().first() {
                if initial.scheme() == "https" && attempt.url().scheme() != "https" {
                    return attempt.error("HTTPS to HTTP redirect downgrade is blocked");
                }
                if is_cross_zone_redirect(initial, attempt.url()) {
                    return attempt
                        .error("Cross-zone redirect from public host to private/loopback network is blocked");
                }
            }
            attempt.follow()
        })
    } else {
        reqwest::redirect::Policy::none()
    };

    reqwest::Client::builder()
        .dns_resolver(Arc::new(SsrfGuardedResolver { block_private }))
        .connect_timeout(Duration::from_secs(20))
        .pool_max_idle_per_host(8)
        .redirect(policy)
        .build()
        .map_err(|e| format!("Failed to construct HTTP client: {e}"))
}

fn shared_http_client(
    method: &Method,
    initial_url: &Url,
) -> Result<&'static reqwest::Client, String> {
    let allow_redirects = matches!(*method, Method::GET | Method::HEAD);
    let block_private = !is_local_or_private_host(initial_url);
    let slot = match (allow_redirects, block_private) {
        (true, true) => &PUBLIC_REDIRECT_HTTP_CLIENT,
        (true, false) => &PRIVATE_REDIRECT_HTTP_CLIENT,
        (false, true) => &PUBLIC_NO_REDIRECT_HTTP_CLIENT,
        (false, false) => &PRIVATE_NO_REDIRECT_HTTP_CLIENT,
    };
    let cached = slot.get_or_init(|| build_client(allow_redirects, block_private));
    cached.as_ref().map_err(|e| e.clone())
}

#[derive(Debug, Deserialize)]
pub struct NativeHttpRequest {
    pub url: String,
    pub method: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    pub body_base64: Option<String>,
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
struct NativeHttpResponseHeader {
    status: u16,
    headers: HashMap<String, String>,
}

fn is_blocked_ipv4(v4: Ipv4Addr) -> bool {
    let octets = v4.octets();
    v4.is_link_local()
        || v4.is_unspecified()
        || octets[0] == 0
        || v4.is_broadcast()
        || v4.is_multicast()
        // Alibaba Cloud metadata endpoint
        || octets == [100, 100, 100, 200]
}

pub(crate) fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_blocked_ipv4(v4);
            }
            let segs = v6.segments();
            // Deprecated IPv4-compatible IPv6 ::/96 (excluding ::1 loopback)
            if segs[0..6] == [0, 0, 0, 0, 0, 0] && !v6.is_loopback() {
                return true;
            }
            // AWS IMDSv2 IPv6 endpoint fd00:ec2::254
            if v6 == Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254) {
                return true;
            }
            // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48
            if segs[0] == 0x0064 && segs[1] == 0xff9b {
                return true;
            }
            let seg0 = segs[0];
            // Link-local fe80::/10, unspecified ::, multicast ff00::/8
            (seg0 & 0xffc0) == 0xfe80 || v6.is_unspecified() || v6.is_multicast()
        }
    }
}

fn is_local_or_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || (o[0] == 100 && (o[1] & 0xc0) == 64)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_local_or_private_ip(IpAddr::V4(v4));
            }
            let seg0 = v6.segments()[0];
            v6.is_loopback() || (seg0 & 0xfe00) == 0xfc00 || (seg0 & 0xffc0) == 0xfe80
        }
    }
}

fn is_local_or_private_host(parsed: &Url) -> bool {
    let Some(host) = parsed.host_str() else {
        return true;
    };
    let lower = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
    {
        return true;
    }
    if let Ok(ip) = lower.parse::<IpAddr>() {
        return is_local_or_private_ip(ip);
    }
    false
}

pub(crate) fn is_cross_zone_redirect(initial: &Url, target: &Url) -> bool {
    !is_local_or_private_host(initial) && is_local_or_private_host(target)
}

fn is_blocked_metadata_host(parsed: &Url) -> bool {
    let Some(host) = parsed.host_str() else {
        return true;
    };
    let lower = host.trim_matches(['[', ']']).to_ascii_lowercase();
    if lower == "metadata.google.internal"
        || lower == "metadata.goog"
        || lower.ends_with(".metadata.google.internal")
        || lower == "0.0.0.0"
        || lower == "::"
    {
        return true;
    }
    if let Ok(ip) = lower.parse::<IpAddr>() {
        return is_blocked_ip(ip);
    }
    false
}

fn validate_url_security(parsed: &Url) -> Result<(), String> {
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("Only http:// and https:// URLs are permitted".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URLs must not contain embedded credentials".to_string());
    }
    if is_blocked_metadata_host(parsed) {
        return Err("Access to link-local or metadata host is blocked".to_string());
    }
    Ok(())
}

fn validate_request_target(raw_url: &str, raw_method: &str) -> Result<(Url, Method), String> {
    let parsed = Url::parse(raw_url.trim()).map_err(|_| "Invalid request URL".to_string())?;
    validate_url_security(&parsed)?;
    let normalized_method = raw_method.trim().to_ascii_uppercase();
    if !ALLOWED_METHODS.contains(&normalized_method.as_str()) {
        return Err(format!("Unsupported HTTP method: {normalized_method}"));
    }
    let method = Method::from_bytes(normalized_method.as_bytes())
        .map_err(|_| format!("Invalid HTTP method: {normalized_method}"))?;
    Ok((parsed, method))
}

#[tauri::command]
pub async fn native_http_request(req: NativeHttpRequest) -> Result<tauri::ipc::Response, String> {
    let (url, method) = validate_request_target(&req.url, &req.method)?;
    let timeout = Duration::from_millis(req.timeout_ms.unwrap_or(60_000).clamp(1_000, 180_000));

    let client = shared_http_client(&method, &url)?;

    let mut header_map = HeaderMap::new();
    for (k, v) in &req.headers {
        let name =
            HeaderName::from_str(k.trim()).map_err(|_| format!("Invalid header name: {k}"))?;
        let val = HeaderValue::from_str(v).map_err(|_| format!("Invalid header value for {k}"))?;
        header_map.insert(name, val);
    }

    let mut builder = client
        .request(method, url)
        .timeout(timeout)
        .headers(header_map);
    if let Some(encoded) = req.body_base64 {
        if encoded.len() > MAX_BODY_BASE64_BYTES {
            return Err("Request body exceeds 105 MiB limit".to_string());
        }
        let bytes = if encoded.len() > 1_048_576 {
            tokio::task::spawn_blocking(move || {
                base64::engine::general_purpose::STANDARD
                    .decode(encoded.as_bytes())
                    .map_err(|_| "Invalid base64 request body".to_string())
            })
            .await
            .map_err(|e| format!("Failed to decode request body: {e}"))??
        } else {
            base64::engine::general_purpose::STANDARD
                .decode(encoded.as_bytes())
                .map_err(|_| "Invalid base64 request body".to_string())?
        };
        if bytes.len() > MAX_RESPONSE_BYTES {
            return Err("Request body exceeds 105 MiB limit".to_string());
        }
        builder = builder.body(bytes);
    }

    let mut response = builder
        .send()
        .await
        .map_err(|e| format!("HTTP request failed: {e}"))?;

    let status = response.status().as_u16();
    let mut out_headers = HashMap::new();
    for (k, v) in response.headers() {
        if let Ok(text) = v.to_str() {
            out_headers.insert(k.as_str().to_ascii_lowercase(), text.to_string());
        }
    }

    let initial_cap = if let Some(len) = response.content_length() {
        let len = len as usize;
        if len > MAX_RESPONSE_BYTES {
            return Err("Response exceeds 105 MiB limit".to_string());
        }
        len.min(16 * 1024 * 1024)
    } else {
        0
    };

    let header_json = serde_json::to_vec(&NativeHttpResponseHeader {
        status,
        headers: out_headers,
    })
    .map_err(|e| format!("Failed to serialize HTTP response metadata: {e}"))?;
    let header_len = u32::try_from(header_json.len())
        .map_err(|_| "HTTP response metadata too large".to_string())?;

    // Binary IPC frame: [4-byte big-endian header JSON length][UTF-8 header JSON][raw body bytes]
    let mut frame = Vec::with_capacity(4 + header_json.len() + initial_cap);
    frame.extend_from_slice(&header_len.to_be_bytes());
    frame.extend_from_slice(&header_json);

    let mut body_len: usize = 0;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("Failed to read HTTP response body: {e}"))?
    {
        body_len = body_len.saturating_add(chunk.len());
        if body_len > MAX_RESPONSE_BYTES {
            return Err("Response exceeds 105 MiB limit".to_string());
        }
        frame.extend_from_slice(&chunk);
    }

    Ok(tauri::ipc::Response::new(frame))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_webdav_methods_and_rejects_unsafe_schemes() {
        assert!(validate_request_target("https://dav.example.com/OmniReader/", "PROPFIND").is_ok());
        assert!(validate_request_target("http://127.0.0.1:8080/dav", "mkcol").is_ok());
        assert!(validate_request_target("http://192.168.1.50:5244/dav", "GET").is_ok());
        assert!(validate_request_target("file:///etc/passwd", "GET").is_err());
        assert!(validate_request_target("javascript:alert(1)", "GET").is_err());
        assert!(validate_request_target("https://dav.example.com/", "TRACE").is_err());
        assert!(validate_request_target("https://user:pass@dav.example.com/", "GET").is_err());
        assert!(
            validate_request_target("http://169.254.169.254/latest/meta-data/", "GET").is_err()
        );
        assert!(validate_request_target("http://100.100.100.200/latest/", "GET").is_err());
        assert!(validate_request_target("http://[fd00:ec2::254]/latest/", "GET").is_err());
        assert!(validate_request_target("http://metadata.google.internal/", "GET").is_err());
        assert!(validate_request_target("http://[fe80::1]/", "GET").is_err());
    }

    #[test]
    fn resolved_ip_filter_blocks_metadata_nat64_and_deprecated_ipv6() {
        let blocked_ips = [
            "169.254.169.254",
            "100.100.100.200",
            "0.0.0.0",
            "0.1.2.3",
            "255.255.255.255",
            "224.0.0.1",
            "::",
            "fe80::1",
            "ff02::1",
            "fd00:ec2::254",
            "::ffff:169.254.169.254",
            "::ffff:100.100.100.200",
            "::169.254.169.254",
            "64:ff9b::169.254.169.254",
        ];
        for raw in blocked_ips {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(is_blocked_ip(ip), "expected blocked IP: {raw}");
        }

        let allowed_ips = [
            "1.1.1.1",
            "93.184.216.34",
            "192.168.1.50",
            "127.0.0.1",
            "::1",
            "2606:4700:4700::1111",
        ];
        for raw in allowed_ips {
            let ip: IpAddr = raw.parse().unwrap();
            assert!(!is_blocked_ip(ip), "expected allowed IP: {raw}");
        }
    }

    #[test]
    fn redirect_hop_validator_blocks_ssrf_and_cross_zone_redirects() {
        let blocked = [
            "http://169.254.169.254/latest/meta-data/",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://[fe80::1]/",
            "http://0.0.0.0/",
            "file:///etc/passwd",
            "https://user:pass@dav.example.com/OmniReader/",
        ];
        for raw in blocked {
            let parsed = Url::parse(raw).expect("valid test url");
            assert!(
                validate_url_security(&parsed).is_err(),
                "expected redirect target to be blocked: {raw}"
            );
        }

        let public = Url::parse("https://cdn.example.com/book.epub").unwrap();
        let loopback = Url::parse("http://127.0.0.1:8080/secret").unwrap();
        let lan = Url::parse("http://192.168.1.10/admin").unwrap();
        let other_public = Url::parse("https://files.example.org/book.epub").unwrap();

        assert!(is_cross_zone_redirect(&public, &loopback));
        assert!(is_cross_zone_redirect(&public, &lan));
        assert!(!is_cross_zone_redirect(&public, &other_public));
        assert!(!is_cross_zone_redirect(&lan, &loopback));
    }
}
