<div align="center">
  <img src="public/icon-192.png" alt="OmniReader" width="80" height="80" />
  <h1>OmniReader</h1>
  <p><strong>Local-first, Warm Paper Study cross-platform e-book reader for TXT, Markdown, EPUB &amp; PDF</strong></p>
  <p>
    <strong>English</strong> · <a href="./README_zh.md">简体中文</a>
  </p>
  <p>
    <a href="https://github.com/CRACKRAMMER/OmniReader/releases"><img src="https://img.shields.io/github/v/release/CRACKRAMMER/OmniReader?style=flat-square&color=2b5f4c" alt="GitHub Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6b655c?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/platforms-Web%20PWA%20%7C%20macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Android-2b5f4c?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/protocol-OBLP%20v1-8b5e34?style=flat-square" alt="OBLP v1" />
  </p>
</div>

**OmniReader** is a cross-platform, local-first e-book reader built with **React**, **TypeScript**, and **Tauri 2**, covering **Web PWA**, **macOS**, **Windows**, **Linux**, and **Android**. It stores books locally for offline reading and optionally connects to any **Open Book Library Protocol (OBLP v1)** server such as [OmniVault](https://github.com/CRACKRAMMER/OmniVault) for multi-library browsing and cross-device reading sync.

## Screenshots

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/desktop-shelf-light.png" alt="OmniReader Desktop Shelf (Warm Paper)" />
      <br />
      <sub><strong>Warm Paper Bookshelf</strong> — Covers, collections, format filters, multi-select &amp; context menus</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/desktop-reader-light.png" alt="OmniReader Full-Height Slide-Over TOC Panel" />
      <br />
      <sub><strong>Full-Height Slide-Over TOC &amp; Search</strong> — Filterable chapters, bookmarks &amp; highlights</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/desktop-reader-dark.png" alt="OmniReader Forest Night Ink Dark Mode" />
      <br />
      <sub><strong>Forest Night Ink Theme</strong> — Seamless dark typography for EPUB, TXT, Markdown &amp; PDF</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/mobile-reader.png" alt="OmniReader Mobile Adaptive Dark EPUB Reader" height="360" />
      <br />
      <sub><strong>Mobile Reader</strong> — Edge-to-edge dark EPUB/PDF rendering &amp; long-press action sheet</sub>
    </td>
  </tr>
</table>

## Installation

### macOS (Homebrew Cask)

```bash
brew tap crackrammer/tap
brew install --cask omnireader
```

> If macOS Gatekeeper blocks the first launch of an open-source unsigned build, run `brew install --cask --no-quarantine crackrammer/tap/omnireader` or `xattr -dr com.apple.quarantine "/Applications/OmniReader.app"`.

### Arch Linux (Pacman Repository)

Add the `[crackrammer]` repository to `/etc/pacman.conf`:

```ini
[crackrammer]
SigLevel = Optional TrustAll
Server = https://crackrammer.github.io/arch-repo/arch/$arch
```

Then install (includes desktop launcher `.desktop` and MIME associations):

```bash
sudo pacman -Sy omnireader
```

### Windows / Linux / Android / Web PWA

Download pre-built installers, signed Android APKs, and Web PWA bundles with `SHA256SUMS.txt` from [GitHub Releases](https://github.com/CRACKRAMMER/OmniReader/releases):

| Platform | Artifact | Notes |
| --- | --- | --- |
| **macOS (Apple Silicon & Intel)** | `*_aarch64.dmg` / `*_x64.dmg` | Native Tauri 2 disk images (or Homebrew Cask) |
| **Windows (x64)** | `*.msi` / `*-setup.exe` | Native Windows installers |
| **Linux (x64)** | `*.pkg.tar.zst` / `*.deb` / `*.rpm` / `*.AppImage` | Arch Pacman, Debian/Ubuntu, Fedora/RHEL & portable AppImage |
| **Android (arm64)** | `OmniReader_v*_android_arm64.apk` | Signed arm64-v8a release APK |
| **Web PWA** | `omnireader-web-v*.tar.gz` | Static assets ready for Cloudflare Workers / Nginx / Caddy |

## Highlights & Format Support

| Format | Core Engine & Capabilities |
| --- | --- |
| **TXT** | Streaming encoding detection (`UTF-8`, `GB18030`, `UTF-16`, `Big5`, `Shift_JIS`), smart chapter parsing, full-text search |
| **Markdown** | GFM rendering with strict HAST sanitization (`rehype-raw` → `rehype-sanitize` → `rehype-highlight`) and fenced-code-aware TOC |
| **EPUB** | Sandboxed `<iframe sandbox="allow-same-origin">` with strict CSP, DOMPurify sanitization, raw `Blob` assets & adaptive light/sepia/dark themes |
| **PDF** | Offline PDF.js v6 runtime (bundled cMaps, standard fonts, WASM), virtualized scroll & dual spread, adaptive page theming & normalized highlights |

- **100% Standalone Local-First**: Instant offline book opening with bounded in-memory hot cache, 4-color highlights, a notes hub with filtered Markdown preview and export, collections, reading statistics, custom fonts/CSS, desktop right-click & mobile long-press context menus, and `scroll` / `single-page` / `dual-spread` layouts.
- **Open Book Library Protocol (OBLP v1)**: Optionally pair one or more self-hosted libraries (such as [OmniVault](https://github.com/CRACKRAMMER/OmniVault)) with SHA-256 download verification, per-library opt-in uploads, and cross-device reading-state sync. Ships with **no hardcoded remote library URL**.
- **Pluggable Authentication & Cloud Backup**: Supports `oauth2_pkce` (Web `/auth/callback`, Desktop `127.0.0.1:14290` loopback, Android `omnireader://auth/callback`), `pairing_token`, `bearer_token`, plus optional WebDAV and Google Drive sync.

## Architecture

```mermaid
flowchart LR
    UI["OmniReader UI (React + TypeScript + Tauri 2)"]
    IDB[("IndexedDB Local Store<br/>Books · Resources · Notes · Progress")]
    Render["Unified Renderers<br/>TXT · Markdown · Sandboxed EPUB · Offline PDF.js"]
    Sync["Sync & Auth Layer<br/>OBLP v1 · OAuth2 PKCE · WebDAV · Drive"]
    Vault[("OmniVault / Third-Party<br/>OBLP v1 Servers")]

    UI --> Render
    UI --> IDB
    UI --> Sync
    Sync <--> Vault
```

## Building from Source

```bash
npm ci
npm run dev

# Build Web PWA static assets
npm run build

# Build Desktop installer (Linux / Windows / macOS)
npm run tauri:build

# Build Android arm64 APK (requires Android SDK 36 + NDK 29)
npm run android:build
```

For static hosting (Cloudflare Workers Static Assets, Nginx, Caddy), serve `dist/` with SPA fallback to `/index.html` (required for `/auth/callback` OAuth2 PKCE redirects). Optionally pre-fill a server hint in the "Add Book Source" wizard at build time via `VITE_DEFAULT_SOURCE_URL=https://library.example.com npm run build`.

Serve the original build files at the origin root over HTTPS. On first use, keep the PWA online until the service worker finishes caching the app, all four readers and PDF fonts. Close all open tabs of the old version to activate a downloaded update. Clearing site data removes offline access and local books.

On Linux, `npm run package:local` puts verified packages and checksums in `releases/`. Partial builds such as `SKIP_WEB=1 SKIP_DESKTOP=1 npm run package:local` use `releases/vX.Y.Z/` and keep the last full release intact. The script needs `flock` from util-linux.

## Documentation

- [简体中文介绍 (Chinese README)](README_zh.md)
- [Client Architecture](docs/ARCHITECTURE.md)
- [Open Book Library Protocol (OBLP v1) Specification](protocol/SPEC.md)
- [OpenAPI 3.1 Contract](protocol/openapi.yaml)
- [Security Policy](SECURITY.md)

## License

[MIT](LICENSE)
