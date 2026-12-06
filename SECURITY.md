# Security Policy

## Supported Versions

Security updates are provided for the latest `1.x` release line of **OmniReader**.

| Version | Supported |
| ------- | --------- |
| `1.x`   | Yes       |
| `< 1.0` | No        |

## Reporting a Vulnerability

Please **do not** disclose security vulnerabilities in public GitHub issues.

Instead, report vulnerabilities privately through **GitHub Security Advisories** ("Report a vulnerability" under the repository's **Security** tab), or contact the repository maintainers directly. Include:

1. Affected surface (`web`, `src-tauri` desktop, `android`, or `protocol` client handling) and version.
2. Reproduction steps or a minimal proof of concept.
3. Expected impact (e.g., XSS, sandbox escape, OAuth CSRF/open-redirect, credential leakage).

We aim to acknowledge reports within 72 hours and provide a coordinated remediation plan.

## Client-Side Content Isolation

- **Markdown**: Rendered through `rehype-raw` followed by strict `rehype-sanitize` HAST filtering before `rehype-highlight`.
- **EPUB**: HTML is pre-sanitized with DOMPurify and rendered inside `<iframe sandbox="allow-same-origin">` with a strict CSP (`default-src 'none'; img-src blob: data:; media-src blob: data:; font-src blob: data: 'self'; style-src 'unsafe-inline';`). Zip extraction enforces entry count and decompression size budgets.
- **PDF**: Uses a bundled offline PDF.js runtime with local cMaps, standard fonts, and WASM—no runtime third-party CDN fetches.

## Authentication & Credential Security

- **OAuth2 PKCE (S256)**: Every remote book source login generates high-entropy PKCE `code_verifier` + SHA-256 `code_challenge` and random `state` verified on callback.
- **Desktop OAuth Loopback**: Binds strictly to `127.0.0.1:14290` (`SO_REUSEADDR` on POSIX only) for the duration of an active OAuth handshake, validates the expected `state` parameter on callback, sends `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, and shuts down immediately after receiving the valid callback.
- **Credential Storage**:
  - **Tauri Desktop & Android**: Persists per-source credentials atomically via `src-tauri/src/commands/credentials.rs` with in-process mutex serialization, temporary file + atomic rename, and explicit `0o700` directory / `0o600` file POSIX permissions, completely isolated by `sourceId`. Android release manifests disable cloud/ADB backups (`android:allowBackup="false"`, restrictive `data_extraction_rules.xml`) and disable global cleartext HTTP.
  - **Web**: Supports ephemeral `sessionStorage` or explicit user opt-in persistence in browser storage; static deployments enforce `Content-Security-Policy`, `Strict-Transport-Security`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and restrictive `Permissions-Policy` in `public/_headers`.
- **Tauri WebView & Native FS**: Enforces an explicit WebView CSP in `src-tauri/tauri.conf.json`, blocks top-level navigation to untrusted origins via `on_navigation` (routing external `http(s)://` links to the OS browser), validates trusted app origin on the Android WebView bridge, grants minimal Tauri capabilities (`core:default`, `dialog:allow-open`), enforces SSRF DNS-resolution and cross-zone redirect filtering in `native_http_request`, restricts native file reads strictly to canonical paths inside Tauri's `fs` scope plus book extension whitelisting, and uses binary IPC (`tauri::ipc::Response`) for local imports.
- **Server-Side Security**: If you self-host an OBLP v1 server such as OmniVault, refer to that server repository's security policy for TLS, CORS, rate-limiting, and identity provider hardening.
