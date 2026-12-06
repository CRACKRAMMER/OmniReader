# OmniReader Architecture

OmniReader is a **local-first, protocol-decoupled** e-book reader. All core reading, annotation, organization, and statistics features work completely offline; optional remote book libraries and cross-device reading-state sync plug in via the **Open Book Library Protocol (OBLP v1)** defined in [`protocol/SPEC.md`](../protocol/SPEC.md).

## 1. Layered Client Architecture

```text
┌────────────────────────────────────────────────────────────────────┐
│ UI Layer (src/components/workspace/, src/components/reader/)       │
│  Warm Paper Study UI · Desk / Shelf / Notes / Stats / Settings     │
│  4-Format Renderers: TXT · Markdown · EPUB (sandboxed) · PDF.js    │
├────────────────────────────────────────────────────────────────────┤
│ Reactive Stores (src/stores/)                                      │
│  libraryStore (unified local + multi-source books)                 │
│  readerStore  (locator, typography, highlights, locationHistory)   │
│  syncStore    (source registry, auth flows, paginated delta sync)  │
│  statsStore   (reading time aggregation)                           │
├──────────────────────────────────┬─────────────────────────────────┤
│ Local-First Storage              │ Pluggable Book Source Providers │
│ (src/storage/repositories.ts)    │ (src/providers/)                │
│  IndexedDB `omnireader_v2`       │  BookSourceRegistry             │
│  8 object stores                 │  OblpV1Provider (multi-source)  │
│  Offline payload & Blob cache    │  Auth: PKCE / Pairing / Bearer  │
├──────────────────────────────────┴─────────────────────────────────┤
│ Platform Runtime Bridge (src/providers/runtime.ts + src-tauri/)    │
│  Web PWA (Service Worker, /auth/callback)                          │
│  Tauri Desktop (binary FS IPC, 0o600 creds, 127.0.0.1:14290 OAuth) │
│  Tauri Android (insets, Back/Pause events, omnireader:// deep-link)│
└────────────────────────────────────────────────────────────────────┘
```

## 2. Local-First IndexedDB Persistence (`src/storage/`)

IndexedDB database `omnireader_v2` manages 8 stores:

1. `book_meta` — unified metadata for local and remote books (`LocalBookState`), keyed by content identity (`bookKey = sha256`), tracking per-source linkage (`sourceId`, `remoteBookId`, `visibility`, `ownerId`, `canEdit`, `canDelete`, `cachedLocally`).
2. `book_payloads` — parsed TXT/MD/EPUB/PDF payloads cached on demand and evictable without losing reading state.
3. `book_resources` — keyed `[bookId, path]`, storing raw `Blob` assets for EPUB images, stylesheets, and embedded fonts.
4. `reading_progress` — per-book position (`ReadingLocator`), percentage, device metadata, and `dirty` flag.
5. `annotations` — 4-color highlights (`amber`, `sage`, `rose`, `sky`), notes, bookmarks, and normalized PDF bounding boxes (`pdfRects`), soft-deleted via `deletedAt`.
6. `collections` — user-defined book shelves with soft deletion.
7. `reading_sessions` — active reading time slices capped at a 120s idle timeout (`IDLE_READING_CAP_MS`).
8. `kv` — device ID, `ReaderPreferences`, `ImportedFont` entries, per-book PDF zoom, registered `BookSourceConfig[]`, active sync source ID, and per-source sync cursors (`syncSeq`, `publicCatalogSeq`, `userCatalogSeq`).

## 3. Pluggable Provider Layer & OBLP v1 (`src/providers/`)

OmniReader has zero compile-time or runtime coupling to any specific backend software:

- **Discovery (`src/providers/oblp/discovery.ts`)**: Probes `<baseUrl>/.well-known/omnireader` (subpath-first, origin-root fallback) to negotiate `protocol_version`, `api_base`, `limits`, `capabilities`, `server.admin_console_url`, and advertised `auth[]` schemes.
- **Auth Drivers (`src/providers/auth/`)**:
  - `oauth2_pkce`: RFC 7636 S256 PKCE flow with single-flight `refresh_token` rotation on `401`. Uses `/auth/callback` on Web, an ephemeral `127.0.0.1:14290` (`SO_REUSEADDR`) loopback listener on Tauri Desktop, and `omnireader://auth/callback` deep-link intent on Android.
  - `pairing_token`: Exchanges a user-supplied pairing secret at `pair_url` for a revocable per-device token.
  - `bearer_token`: Direct Personal Access Token / static Bearer token.
  - `none`: Anonymous read-only public book catalogs.
- **Credential Isolation (`src/providers/auth/credentialStore.ts`)**: Keyed strictly by `sourceId`; stored via `src-tauri/src/commands/credentials.rs` (`0o600` + advisory lock) on native builds, or `sessionStorage`/IDB on Web.
- **Multi-Source Catalog & Paginated Delta Sync (`src/providers/oblp/oblpProvider.ts`, `src/stores/syncStore.ts`)**:
  - Supports mounting multiple independent OBLP v1 sources simultaneously; `GET /protocol/v1/auth/me` determines exact `granted_capabilities` per source to gate upload, visibility, edit/delete, and sync controls in the UI.
  - Designates one sync-capable source as the active reading-state sync target. `POST /protocol/v1/sync` loops while `has_more === true`, preserves concurrent local edits, merges `reading_sessions` by `max(duration_sec)`, and tracks composite `(public_catalog_seq, user_catalog_seq)` versions.
  - On HTTP `401` (after refresh failure), marks only that source `sessionExpired = true`, pauses background sync, and keeps all local books and edits fully usable offline.

## 4. Warm Paper Study UI & 4-Format Reader (`src/components/`)

- **Themes**: `light` (素纸白), `sepia` (暖羊皮纸), and `dark` (深林夜读).
- **Workspaces**: Responsive left rail (desktop `>= 768px`) / bottom nav (mobile/Android) across `Desk`, `Shelf` (progressive 60-book windowed rendering), `Notes`, and `Stats`, plus accessible modals/drawers and toast notifications.
- **Code-Split Renderers**: `ReaderWorkspace`, `TxtRenderer`, `MdRenderer`, `EpubRenderer`, `PdfRenderer`, `pdfRuntime`, `epubParser`, and `textReader` load lazily on demand.
- **PWA Offline Shell (`public/manifest.webmanifest`, `public/sw.js`)**: Active in production Web builds only; caches app shell & static assets while bypassing cross-origin APIs and `/protocol/*` requests.
