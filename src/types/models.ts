export type BookFormat = 'txt' | 'md' | 'epub' | 'pdf';
export type ThemeMode = 'light' | 'sepia' | 'dark';
export type ReaderThemePreset = 'paper' | 'sepia' | 'sage' | 'mist' | 'forest' | 'oled';
export type PageTurnAnimation = 'slide' | 'cover' | 'simulation' | 'none';
export type PaginationMode = 'scroll' | 'paginated-single' | 'paginated-double';
export type StatusBarProgressMode = 'book' | 'chapter' | 'both';
export type StatusBarPosition = 'bottom' | 'top';
export type TocMetaDisplayMode =
    | 'wordCount'
    | 'percentage'
    | 'wordCountAndPct'
    | 'readingTime'
    | 'none';
export type StatusBarSlotKind =
    | 'none'
    | 'bookTitle'
    | 'chapterTitle'
    | 'bookProgress'
    | 'chapterProgress'
    | 'clock'
    | 'battery'
    | 'clockBattery';
export type ShelfColumns = 2 | 3 | 4;
export type TextScriptMode = 'zh-Hans' | 'zh-Hant' | 'original';
export type WritingDirection = 'horizontal' | 'vertical-rl';
export type HighlightColor = 'amber' | 'sage' | 'rose' | 'sky';
export type ReadingStatus = 'unread' | 'reading' | 'finished';
export type WorkspaceTab = 'desk' | 'shelf' | 'library' | 'notes' | 'stats';
export type Locale = 'zh-CN' | 'en';
export type BookVisibility = 'public' | 'private';
export type ReaderToolActionId =
    | 'bookmark'
    | 'search'
    | 'toc'
    | 'notes'
    | 'tts'
    | 'settings'
    | 'layout'
    | 'theme'
    | 'brightness'
    | 'eyeCare'
    | 'pageMode'
    | 'toolbar'
    | 'shortcuts';

export type ProtocolCapability =
    | 'catalog.read'
    | 'catalog.dedup'
    | 'catalog.libraries'
    | 'catalog.upload.library'
    | 'catalog.write.private'
    | 'catalog.write.public'
    | 'sync.state'
    | 'proxy.fetch';

export type AuthSchemeType =
    | 'none'
    | 'basic'
    | 'bearer_token'
    | 'pairing_token'
    | 'oauth2_pkce';

export type BookId = string; // "book:{format}:{sha256_hex}"

export interface PdfNormRect {
    x: number;
    y: number;
    w: number;
    h: number;
}

export interface ReadingLocator {
    schema_version?: number;
    chapterIndex: number;
    blockIndex: number;
    charOffset: number;
    charLength?: number;
    blockProgress: number;
    /** Visible position within a long block, independent of chapter progress. */
    blockOffsetRatio?: number;
    percentage: number;
    chapterTitle?: string;
    snippet?: string;
    cfi?: string;
    pdfRects?: PdfNormRect[];
}

export interface TocItem {
    id: string;
    title: string;
    level: number;
    locator: ReadingLocator;
    anchor?: string;
    children?: TocItem[];
}

export interface TxtChapter {
    index: number;
    title: string;
    startBlock: number;
    startCharOffset: number;
    paragraphs: string[];
}

export interface EpubChapterPayload {
    id: string;
    href: string;
    title: string;
    css: string;
    html: string;
    text: string;
    /** UTF-16 starts of the rendered blocks in text, including empty blocks. */
    blockStarts?: number[];
    assetPaths: string[];
    linear?: boolean;
}

export type BookPayload =
    | {
          id: BookId;
          format: 'txt';
          txtChapters: TxtChapter[];
          toc: TocItem[];
          totalParagraphs: number;
      }
    | {
          id: BookId;
          format: 'md';
          markdown: string;
          toc: TocItem[];
      }
    | {
          id: BookId;
          format: 'epub';
          epubChapters: EpubChapterPayload[];
          toc: TocItem[];
      }
    | {
          id: BookId;
          format: 'pdf';
          pdfBytes: Uint8Array;
          toc: TocItem[];
      };

export interface BookResourceRecord {
    bookId: BookId;
    path: string;
    mime: string;
    blob: Blob;
}

export interface RemoteSourceRef {
    sourceId: string;
    sourceName: string;
    remoteId: string;
    visibility: BookVisibility;
    ownerId: string;
    libraryIds?: string[];
    canEdit: boolean;
    canDelete: boolean;
    hasRemoteCover: boolean;
    updatedAt: number;
}

export interface BookMeta {
    id: BookId;
    contentHash: string;
    filename: string;
    title: string;
    author: string;
    description: string;
    format: BookFormat;
    size: number;
    pageCount?: number;
    hasLocalPayload: boolean;
    hasLocalCover?: boolean;
    onShelf?: boolean;
    coverBlob?: Blob;
    readingStatus: ReadingStatus;
    collectionIds: string[];
    tags: string[];
    addedAt: number;
    lastOpenedAt: number;
    updatedAt: number;
    /** Last reading status or collection edit, independent of file metadata. */
    stateUpdatedAt?: number;
    stateDirty: boolean;
}

export interface RemoteLibraryInfo {
    id: string;
    slug: string;
    name: string;
    description: string;
    visibility: BookVisibility;
    sort_order: number;
    book_count: number;
    allow_client_upload?: boolean;
    can_upload?: boolean;
    max_books?: number;
    max_bytes?: number;
    used_bytes?: number;
}

export interface PersonalTokenInfo {
    id: string;
    user_id: string;
    device_name: string;
    platform: string;
    scope: 'catalog' | 'sync' | 'all' | string;
    library_ids: string[];
    created_at: number;
    last_seen_at: number;
}

export interface CreatedPersonalToken {
    session_id: string;
    token: string;
    device_name: string;
    platform: string;
    scope: 'catalog' | 'sync' | 'all';
    library_ids: string[];
    created_at: number;
}

export interface CatalogBook {
    id: string;
    book_key: BookId;
    content_hash: string;
    format: BookFormat;
    filename: string;
    title: string;
    author: string;
    description: string;
    page_count: number | null;
    size: number;
    has_cover: boolean;
    cover_mime: string;
    tags: string[];
    metadata_error?: string;
    visibility: BookVisibility;
    owner_id: string;
    library_ids?: string[];
    can_edit: boolean;
    can_delete: boolean;
    uploaded_at: number;
    updated_at: number;
}

export interface UnifiedBookItem {
    id: BookId;
    title: string;
    author: string;
    description: string;
    filename: string;
    format: BookFormat;
    size: number;
    pageCount?: number;
    hasLocalPayload: boolean;
    hasRemoteCopy: boolean;
    onShelf?: boolean;
    remoteRefs: RemoteSourceRef[];
    primaryRemoteRef?: RemoteSourceRef;
    hasRemoteCover: boolean;
    hasLocalCover?: boolean;
    localCoverBlob?: Blob;
    readingStatus: ReadingStatus;
    collectionIds: string[];
    tags: string[];
    progressPercentage: number;
    addedAt: number;
    lastOpenedAt: number;
    updatedAt: number;
    metadataError?: string;
}

export interface ReadingProgressRecord {
    bookId: BookId;
    locator: ReadingLocator;
    deviceId: string;
    deviceName: string;
    updatedAt: number;
    dirty: boolean;
}

export interface AnnotationRecord {
    id: string;
    bookId: BookId;
    kind: 'bookmark' | 'highlight';
    color: HighlightColor | null;
    quote: string;
    note: string;
    locator: ReadingLocator;
    createdAt: number;
    updatedAt: number;
    deletedAt: number | null;
    dirty: boolean;
}

export interface CollectionRecord {
    id: string;
    name: string;
    description: string;
    sortOrder: number;
    updatedAt: number;
    deletedAt: number | null;
    dirty: boolean;
}

export interface ReadingSessionRecord {
    id: string;
    bookId: BookId;
    dateKey: string; // YYYY-MM-DD
    durationSec: number;
    startedAt: number;
    endedAt: number;
    deviceId: string;
    synced: boolean;
}

export interface ImportedFont {
    id: string;
    name: string;
    mime: string;
    dataUrl: string;
    /** Optional in-memory Object URL backed by binary Blob in IndexedDB `assets` store. */
    blobUrl?: string;
    /** Optional asset ID in IndexedDB `assets` store. */
    assetId?: string;
}

export interface ReaderInfoBarConfig {
    enabled: boolean;
    left: StatusBarSlotKind;
    center: StatusBarSlotKind;
    right: StatusBarSlotKind;
}

export interface ReaderStatusBarPrefs {
    enabled: boolean;
    position: StatusBarPosition;
    showChapter: boolean;
    progressMode: StatusBarProgressMode;
    showClock: boolean;
    showBattery: boolean;
    topBar: ReaderInfoBarConfig;
    bottomBar: ReaderInfoBarConfig;
}

export interface ReaderBackgroundPrefs {
    enabled: boolean;
    dataUrl: string;
    /** Optional asset ID in IndexedDB `assets` store when stored as a binary Blob. */
    assetId?: string;
    blurPx: number;
    opacity: number;
}

export type BookSourceAuthScope = 'public_catalog' | 'catalog' | 'sync' | 'legacy' | 'all';

export interface ReaderToolbarPrefs {
    top: ReaderToolActionId[];
    bottom: ReaderToolActionId[];
    showProgressBar?: boolean;
}

export interface ReaderPreferences {
    theme: ThemeMode;
    readerTheme: ReaderThemePreset;
    useCustomColors: boolean;
    customBgColor: string;
    customTextColor: string;
    backgroundImage: ReaderBackgroundPrefs;
    eyeCareEnabled: boolean;
    eyeCareIntensity: number;
    brightness: number;
    followSystemBrightness: boolean;
    showSystemStatusBar: boolean;
    volumeKeyPaging: boolean;
    infiniteScroll: boolean;
    pageTurnAnimation: PageTurnAnimation;
    locale: Locale;
    shelfColumns: ShelfColumns;
    paginationMode: PaginationMode;
    textScript: TextScriptMode;
    writingDirection: WritingDirection;
    tapZonesEnabled: boolean;
    tapZoneLeftRatio: number;
    tapZoneRightRatio: number;
    statusBar: ReaderStatusBarPrefs;
    toolbarConfig: ReaderToolbarPrefs;
    tocAutoClose?: boolean;
    tocMetaDisplay?: TocMetaDisplayMode;
    fontSize: number;
    fontWeight: number;
    fontScaleX: number;
    letterSpacing: number;
    lineHeight: number;
    paragraphSpacing: number;
    marginHorizontal: number;
    marginTop: number;
    marginBottom: number;
    marginLeft: number;
    marginRight: number;
    textIndent: number;
    fontFamily: string;
    customCss: string;
    updatedAt: number;
}

export interface DiscoveryAuthMethod {
    type: AuthSchemeType;
    scope?: BookSourceAuthScope;
    label: string;
    pair_url?: string;
    authorize_url?: string;
    token_url?: string;
    logout_url?: string;
    revoke_url?: string;
    client_id?: string;
    scopes?: string[];
    supports_signup?: boolean;
    signup_hint_param?: string;
}

export interface DiscoveryDocument {
    protocol: 'omnireader-library';
    protocol_version: number;
    server: {
        name: string;
        software: string;
        version: string;
        admin_console_url?: string | null;
    };
    api_base: string;
    limits: {
        max_upload_bytes: number;
        supported_formats: BookFormat[];
    };
    capabilities: ProtocolCapability[];
    auth: DiscoveryAuthMethod[];
}

export interface ProtocolUserInfo {
    id: string;
    email: string;
    name: string;
    avatar_url?: string;
}

export interface AuthMeResponse {
    user: ProtocolUserInfo;
    role: string;
    permissions: string[];
    granted_capabilities: ProtocolCapability[];
    auth_mode: AuthSchemeType;
    auth_scope?: BookSourceAuthScope;
    session_id: string | null;
    can_issue_tokens?: boolean;
    token_library_ids?: string[];
    accessible_library_ids?: string[];
}

export interface BookSourceConfig {
    /** Local session binding. Absent on connections created before v2.2. */
    connectionId?: string;
    id: string;
    name: string;
    kind: 'oblp-v1';
    baseUrl: string;
    apiBaseUrl: string;
    authType: AuthSchemeType;
    authScope?: BookSourceAuthScope;
    oauthConfig?: {
        authorizeUrl: string;
        tokenUrl: string;
        logoutUrl?: string;
        revokeUrl?: string;
        clientId: string;
        scopes: string[];
        supportsSignup?: boolean;
        signupHintParam?: string;
    };
    pairUrl?: string;
    capabilities: ProtocolCapability[];
    grantedCapabilities: ProtocolCapability[];
    permissions: string[];
    adminConsoleUrl?: string | null;
    user?: ProtocolUserInfo;
    role?: string;
    sessionId?: string | null;
    canIssueTokens?: boolean;
    persistWebSession: boolean;
    enabled: boolean;
    sessionExpired?: boolean;
    lastError?: string | null;
    catalogVersion?: string;
}

export interface SourceCredentialEntry {
    connection_id?: string;
    source_id: string;
    base_url: string;
    auth_type: AuthSchemeType;
    access_token: string;
    refresh_token?: string | null;
    expires_at?: number | null;
    session_id?: string | null;
    user_id?: string | null;
    user_email?: string | null;
    user_name?: string | null;
    updated_at: number;
}

export interface WireCollection {
    id: string;
    name: string;
    description: string;
    sort_order: number;
    updated_at: number;
    deleted_at: number | null;
}

export interface WireBookState {
    book_key: BookId;
    reading_status: ReadingStatus;
    collection_ids: string[];
    updated_at: number;
}

export interface WireProgress {
    book_key: BookId;
    locator: ReadingLocator;
    percentage: number;
    device_id: string;
    device_name: string;
    updated_at: number;
}

export interface WireAnnotation {
    id: string;
    book_key: BookId;
    kind: 'bookmark' | 'highlight';
    color: HighlightColor | null;
    quote: string;
    note: string;
    locator: ReadingLocator;
    created_at: number;
    updated_at: number;
    deleted_at: number | null;
}

export interface WireReadingSession {
    id: string;
    book_key: BookId;
    date_key: string;
    duration_sec: number;
    started_at: number;
    ended_at: number;
    device_id: string;
}

export interface WirePreferences {
    preferences: Omit<ReaderPreferences, 'updatedAt'>;
    updated_at: number;
}

export interface SyncChangesPayload {
    collections?: WireCollection[];
    book_states?: WireBookState[];
    reading_progress?: WireProgress[];
    annotations?: WireAnnotation[];
    reading_sessions?: WireReadingSession[];
    preferences?: WirePreferences | null;
}

export interface SyncResponse {
    head_seq: number;
    has_more: boolean;
    catalog_version: string;
    public_catalog_seq: number;
    user_catalog_seq: number;
    server_time: number;
    deltas: {
        collections: WireCollection[];
        book_states: WireBookState[];
        reading_progress: WireProgress[];
        annotations: WireAnnotation[];
        reading_sessions: WireReadingSession[];
        preferences: WirePreferences | null;
    };
}

export interface SearchHit {
    id: string;
    chapterIndex?: number;
    chapterTitle: string;
    excerpt: string;
    matchStart: number;
    matchLength: number;
    locator: ReadingLocator;
}

export type ReaderSearchHit = SearchHit;

export interface UploadTask {
    id: string;
    filename: string;
    sourceId: string;
    progress: number;
    status: 'queued' | 'uploading' | 'done' | 'error';
    error?: string;
}
