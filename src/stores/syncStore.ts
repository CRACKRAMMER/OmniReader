import { translate } from '../i18n/index.ts';
import type {
    AuthMeResponse,
    BookSourceAuthScope,
    BookSourceConfig,
    CreatedPersonalToken,
    PersonalTokenInfo,
    ProtocolCapability,
    RemoteLibraryInfo,
    SourceCredentialEntry,
} from '../types/index.ts';
import {
    deleteSourceCredential,
    loadActiveSyncSourceId,
    loadAllSourceCredentials,
    loadBookSources,
    saveActiveSyncSourceId,
    saveBookSources,
    saveSourceCredential,
} from '../providers/auth/credentialStore.ts';
import {
    cancelNativeOAuthFlow,
    consumeWebOAuthCallbackIfPresent,
    runNativeOAuthFlow,
    startWebOAuthRedirect,
    type OAuthTokenResult,
} from '../providers/auth/oauth2.ts';
import { discoverOblpServer, type DiscoveredServer } from '../providers/oblp/discovery.ts';
import { OblpV1Provider } from '../providers/oblp/oblpProvider.ts';
import { providerRegistry } from '../providers/registry.ts';
import { detectClientPlatform, isTauriRuntime } from '../providers/runtime.ts';
import { ProtocolApiError } from '../providers/types.ts';
import {
    applySyncDelta,
    collectDirtySyncBatch,
    countPendingSyncItems,
    EMPTY_DIRTY_KEYS,
    EMPTY_SENT_TIMESTAMPS,
    getCatalogVersion,
    getKv,
    getOrCreateDeviceId,
    getSyncCursor,
    setCatalogVersion,
    setKv,
} from '../storage/repositories.ts';
import { createStore } from './createStore.ts';
import {
    hydrateLocalLibrary,
    refreshAllRemoteCatalogs,
    refreshSourceCatalog,
    removeRemoteCatalog,
} from './libraryStore.ts';
import {
    flushPendingPreferences,
    flushPendingProgress,
    flushReadingSession,
    readerStore,
    refreshReaderAnnotationsAndPrefs,
    setReaderDeviceNameCache,
    setRemoteProgressOffer,
    startReadingLifecycle,
} from './readerStore.ts';
import { hydrateReadingStats } from './statsStore.ts';
import { registerSyncBridge } from './storeBridge.ts';

const MAX_SYNC_PAGES = 100;
const DEFAULT_SYNC_PAGE_LIMIT = 200;

export interface SourceHealthEntry {
    status: 'idle' | 'checking' | 'online' | 'offline';
    latencyMs?: number;
    version?: string;
    checkedAt?: number;
    error?: string;
}

export interface SyncState {
    sources: BookSourceConfig[];
    sourceHealth: Record<string, SourceHealthEntry>;
    activeSyncSourceId: string | null;
    deviceId: string;
    deviceName: string;
    autoSync: boolean;
    syncing: boolean;
    lastSyncAt: number | null;
    lastSeq: number;
    pendingCount: number;
    lastError: string | null;
}

function defaultDeviceName(): string {
    if (typeof navigator === 'undefined') return 'OmniReader Desktop';
    const ua = navigator.userAgent;
    if (/Android/i.test(ua)) return 'OmniReader Android';
    if (/iPhone|iPad/i.test(ua)) return 'OmniReader iOS';
    if (isTauriRuntime()) return 'OmniReader Desktop';
    return 'OmniReader Web';
}

export const syncStore = createStore<SyncState>({
    sources: [],
    sourceHealth: {},
    activeSyncSourceId: null,
    deviceId: '',
    deviceName: defaultDeviceName(),
    autoSync: true,
    syncing: false,
    lastSyncAt: null,
    lastSeq: 0,
    pendingCount: 0,
    lastError: null,
});

let inFlightSync: Promise<void> | null = null;
let rerunSyncRequested = false;
let rerunRefreshCatalog = false;
let scheduledSyncTimer: ReturnType<typeof setTimeout> | null = null;
let lifecycleStarted = false;

function generateSourceId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `src_${crypto.randomUUID().slice(0, 12)}`;
    }
    return `src_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function hasActiveSyncSource(): boolean {
    return Boolean(providerRegistry.getActiveSyncProvider());
}

function registerProviderForSource(
    source: BookSourceConfig,
    credential: SourceCredentialEntry | null,
): OblpV1Provider {
    const provider = new OblpV1Provider(source, credential, {
        callbacks: {
            onUnauthorized: sourceId => {
                const updated = syncStore.getState().sources.map(s =>
                    s.id === sourceId
                        ? {
                              ...s,
                              sessionExpired: true,
                              lastError: 'Session expired or revoked. Sign in again to reconnect.',
                          }
                        : s,
                );
                const updatedSource = updated.find(s => s.id === sourceId);
                if (updatedSource) {
                    providerRegistry.get(sourceId)?.updateConfig(updatedSource);
                }
                syncStore.setState({
                    sources: updated,
                    syncing: false,
                    lastError: 'Session expired or revoked. Sign in again to reconnect.',
                });
                void saveBookSources(updated).catch(() => {});
            },
            onCredentialUpdated: async nextCred => {
                const src = syncStore.getState().sources.find(s => s.id === nextCred.source_id);
                await saveSourceCredential(nextCred, {
                    persistWebSession: src?.persistWebSession ?? true,
                    setActiveSync: syncStore.getState().activeSyncSourceId === nextCred.source_id,
                });
            },
        },
    });
    providerRegistry.register(provider);
    return provider;
}

export async function refreshPendingCount(): Promise<number> {
    const count = await countPendingSyncItems();
    syncStore.setState({ pendingCount: count });
    return count;
}

export function scheduleAutoSync(): void {
    const state = syncStore.getState();
    if (!state.autoSync || !hasActiveSyncSource()) return;
    if (scheduledSyncTimer) clearTimeout(scheduledSyncTimer);
    scheduledSyncTimer = setTimeout(() => {
        scheduledSyncTimer = null;
        void syncNow().catch(() => {});
    }, 1500);
}

registerSyncBridge(
    () => scheduleAutoSync(),
    () => {
        void refreshPendingCount();
    },
);

export async function hydrateSyncStore(): Promise<void> {
    const [deviceId, savedDeviceName, savedAutoSync, savedSources, savedActiveSync, credBundle] =
        await Promise.all([
            getOrCreateDeviceId(),
            getKv<string>('device_name'),
            getKv<boolean>('auto_sync'),
            loadBookSources(),
            loadActiveSyncSourceId(),
            loadAllSourceCredentials(),
        ]);

    const deviceName = savedDeviceName || defaultDeviceName();
    setReaderDeviceNameCache(deviceName);

    providerRegistry.clearAll();
    const hydratedSources: BookSourceConfig[] = [];

    for (const src of savedSources) {
        const cred = credBundle.credentials.get(src.id) ?? null;
        const missingCred = src.authType !== 'none' && !cred?.access_token;
        const normalized: BookSourceConfig = {
            ...src,
            sessionExpired: missingCred ? true : Boolean(src.sessionExpired),
        };
        hydratedSources.push(normalized);
        if (normalized.enabled) {
            registerProviderForSource(normalized, cred);
        }
    }

    const explicitlyDisabled = savedActiveSync === null;
    let activeSyncId: string | null = explicitlyDisabled
        ? null
        : (savedActiveSync ?? credBundle.tauriActiveSyncSourceId ?? null);
    if (activeSyncId && !hydratedSources.some(s => s.id === activeSyncId)) {
        activeSyncId = null;
    }
    if (!activeSyncId && !explicitlyDisabled) {
        const candidate = hydratedSources.find(
            s =>
                s.enabled &&
                !s.sessionExpired &&
                s.grantedCapabilities.includes('sync.state'),
        );
        activeSyncId = candidate?.id ?? null;
    }

    providerRegistry.setActiveSyncSourceId(activeSyncId);
    const lastSeq = activeSyncId ? await getSyncCursor(activeSyncId) : 0;
    const pendingCount = await countPendingSyncItems();

    syncStore.setState({
        sources: hydratedSources,
        activeSyncSourceId: activeSyncId,
        deviceId,
        deviceName,
        autoSync: savedAutoSync ?? true,
        lastSeq,
        pendingCount,
        lastError: null,
    });
}

export async function discoverBookSource(rawUrl: string): Promise<DiscoveredServer> {
    return discoverOblpServer(rawUrl);
}

function normalizeUrlForDuplicateCheck(raw: string): string {
    try {
        const parsed = new URL(raw.trim());
        const pathname = parsed.pathname.replace(/\/+$/, '');
        return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
    } catch {
        return raw.trim().replace(/\/+$/, '').toLowerCase();
    }
}

export function resolveEffectiveAuthScope(source: {
    authScope?: BookSourceAuthScope;
    authType: BookSourceConfig['authType'];
    grantedCapabilities: ProtocolCapability[];
}): BookSourceAuthScope {
    if (source.authScope) return source.authScope;
    const hasCatalog = source.grantedCapabilities.includes('catalog.read');
    const hasSync = source.grantedCapabilities.includes('sync.state');
    if (source.authType === 'none' && hasCatalog && !hasSync) return 'public_catalog';
    if (hasCatalog && !hasSync) return 'catalog';
    if (hasSync && !hasCatalog) return 'sync';
    return 'all';
}

export function findExistingSourceByBaseUrl(
    baseUrl: string,
    authScope?: BookSourceAuthScope,
    sourcesList: BookSourceConfig[] = syncStore.getState().sources,
): BookSourceConfig | undefined {
    const target = normalizeUrlForDuplicateCheck(baseUrl);
    const matchingByUrl = sourcesList.filter(
        s => normalizeUrlForDuplicateCheck(s.baseUrl) === target,
    );
    if (matchingByUrl.length === 0) return undefined;
    if (!authScope) return matchingByUrl[0];
    if (authScope === 'all' || authScope === 'legacy') {
        return matchingByUrl.find(s => {
            const eff = resolveEffectiveAuthScope(s);
            return eff === 'all' || eff === 'legacy';
        });
    }
    return matchingByUrl.find(s => resolveEffectiveAuthScope(s) === authScope);
}

export async function cancelPendingOAuthLogin(): Promise<void> {
    await cancelNativeOAuthFlow();
}

async function finalizeSourceConnection(params: {
    sourceId: string;
    sourceName: string;
    baseUrl: string;
    apiBaseUrl: string;
    adminConsoleUrl: string | null;
    authType: BookSourceConfig['authType'];
    authScope?: BookSourceAuthScope;
    expectedRole?: 'catalog' | 'sync';
    capabilities: ProtocolCapability[];
    oauthConfig?: BookSourceConfig['oauthConfig'];
    pairUrl?: string;
    credential: SourceCredentialEntry | null;
    persistWebSession: boolean;
    makeActiveSync?: boolean;
}): Promise<BookSourceConfig> {
    const tempConfig: BookSourceConfig = {
        id: params.sourceId,
        name: params.sourceName,
        kind: 'oblp-v1',
        baseUrl: params.baseUrl,
        apiBaseUrl: params.apiBaseUrl,
        authType: params.authType,
        authScope: params.authScope,
        oauthConfig: params.oauthConfig,
        pairUrl: params.pairUrl,
        capabilities: params.capabilities,
        grantedCapabilities: params.capabilities,
        permissions: [],
        adminConsoleUrl: params.adminConsoleUrl,
        sessionId: params.credential?.session_id ?? null,
        persistWebSession: params.persistWebSession,
        enabled: true,
        sessionExpired: false,
        lastError: null,
    };

    const provider = registerProviderForSource(tempConfig, params.credential);
    let me: AuthMeResponse | null = null;
    try {
        me = await provider.getAuthMe();
    } catch (err) {
        if (params.authType !== 'none') {
            providerRegistry.unregister(params.sourceId);
            throw err;
        }
    }

    if (
        (params.authScope === 'catalog' && me?.auth_scope === 'sync') ||
        (params.authScope === 'sync' && me?.auth_scope === 'catalog')
    ) {
        if (params.authType === 'pairing_token') {
            await provider.revokeSession().catch(() => {});
        }
        providerRegistry.unregister(params.sourceId);
        throw new Error(
            params.authScope === 'catalog'
                ? 'This password belongs to Reading Sync, not Private Bookstore. Switch role to Reading Sync or enter the Private Bookstore password.'
                : 'This password belongs to Private Bookstore, not Reading Sync. Switch role to Private Bookstore or enter the Reading Sync password.',
        );
    }

    const grantedCapabilities: ProtocolCapability[] = me?.granted_capabilities?.length
        ? me.granted_capabilities
        : params.authScope === 'public_catalog'
          ? params.capabilities.filter(c => c === 'catalog.read')
          : params.capabilities;

    if (params.expectedRole === 'catalog' && !grantedCapabilities.includes('catalog.read')) {
        providerRegistry.unregister(params.sourceId);
        throw new Error(
            'This token only grants Reading Sync, not Bookstore access. Please add it under the Reading Sync tab.',
        );
    }
    if (params.expectedRole === 'sync' && !grantedCapabilities.includes('sync.state')) {
        providerRegistry.unregister(params.sourceId);
        throw new Error(
            'This token only grants Bookstore access, not Reading Sync. Please add it under the Online Bookstore tab.',
        );
    }

    const resolvedAuthScope =
        me?.auth_scope ??
        params.authScope ??
        resolveEffectiveAuthScope({
            authType: params.authType,
            grantedCapabilities,
        });

    const finalConfig: BookSourceConfig = {
        ...tempConfig,
        authScope: resolvedAuthScope,
        grantedCapabilities,
        permissions: me?.permissions ?? [],
        user: me?.user,
        role: me?.role,
        sessionId: me?.session_id ?? params.credential?.session_id ?? null,
        canIssueTokens: Boolean(me?.can_issue_tokens),
    };

    const finalCredential: SourceCredentialEntry | null = params.credential
        ? {
              ...params.credential,
              session_id: finalConfig.sessionId ?? params.credential.session_id,
              user_id: me?.user?.id ?? params.credential.user_id,
              user_email: me?.user?.email ?? params.credential.user_email,
              user_name: me?.user?.name ?? params.credential.user_name,
          }
        : null;

    provider.updateConfig(finalConfig);
    provider.updateCredential(finalCredential);

    const prevSources = syncStore.getState().sources.filter(s => s.id !== finalConfig.id);
    const nextSources = [...prevSources, finalConfig];

    let nextActiveSync = syncStore.getState().activeSyncSourceId;
    const canSync = finalConfig.grantedCapabilities.includes('sync.state');
    if (canSync && (params.makeActiveSync || !nextActiveSync)) {
        nextActiveSync = finalConfig.id;
    }

    if (finalCredential) {
        await saveSourceCredential(finalCredential, {
            persistWebSession: params.persistWebSession,
            setActiveSync: nextActiveSync === finalConfig.id,
        });
    }
    await saveBookSources(nextSources);
    await saveActiveSyncSourceId(nextActiveSync);
    providerRegistry.setActiveSyncSourceId(nextActiveSync);

    const lastSeq = nextActiveSync ? await getSyncCursor(nextActiveSync) : 0;
    syncStore.setState({
        sources: nextSources,
        activeSyncSourceId: nextActiveSync,
        lastSeq,
        lastError: null,
    });

    if (finalConfig.grantedCapabilities.includes('catalog.read')) {
        await refreshSourceCatalog(finalConfig.id).catch(() => {});
    }
    void probeSourceHealth(finalConfig.id).catch(() => {});
    if (nextActiveSync === finalConfig.id) {
        await syncNow().catch(() => {});
    }

    return finalConfig;
}

export async function probeSourceHealth(sourceId: string): Promise<SourceHealthEntry> {
    const provider = providerRegistry.get(sourceId);
    if (!provider || !provider.checkHealth) {
        const entry: SourceHealthEntry = {
            status: 'offline',
            checkedAt: Date.now(),
            error: 'Source not registered',
        };
        syncStore.setState(prev => ({
            sourceHealth: { ...prev.sourceHealth, [sourceId]: entry },
        }));
        return entry;
    }

    syncStore.setState(prev => ({
        sourceHealth: {
            ...prev.sourceHealth,
            [sourceId]: { ...(prev.sourceHealth[sourceId] ?? {}), status: 'checking' },
        },
    }));

    const res = await provider.checkHealth();
    const entry: SourceHealthEntry = {
        status: res.ok ? 'online' : 'offline',
        latencyMs: res.latencyMs,
        version: res.version,
        checkedAt: Date.now(),
        error: res.error,
    };
    syncStore.setState(prev => ({
        sourceHealth: { ...prev.sourceHealth, [sourceId]: entry },
    }));
    return entry;
}

export async function probeAllSourcesHealth(): Promise<void> {
    const sources = syncStore.getState().sources.filter(s => s.enabled);
    await Promise.allSettled(sources.map(s => probeSourceHealth(s.id)));
}

export async function connectPairingSource(input: {
    discovered: DiscoveredServer;
    masterSecret: string;
    authScope?: BookSourceAuthScope;
    deviceName?: string;
    customName?: string;
    persistWebSession?: boolean;
    existingSourceId?: string;
}): Promise<BookSourceConfig> {
    if (!input.existingSourceId) {
        const duplicate = findExistingSourceByBaseUrl(input.discovered.baseUrl, input.authScope);
        if (duplicate) {
            throw new Error(
                `Source "${duplicate.name}" (${duplicate.baseUrl}) is already connected. Reconnect or remove it first.`,
            );
        }
    }

    const deviceName =
        (input.deviceName ?? syncStore.getState().deviceName).trim() || defaultDeviceName();
    await setKv('device_name', deviceName);
    setReaderDeviceNameCache(deviceName);

    const pairMethod =
        input.discovered.document.auth.find(
            a => a.type === 'pairing_token' && (!input.authScope || a.scope === input.authScope),
        ) ?? input.discovered.document.auth.find(a => a.type === 'pairing_token');
    const sourceId = input.existingSourceId || generateSourceId();
    const sourceName =
        input.customName?.trim() || input.discovered.document.server.name || input.discovered.baseUrl;
    const persistWebSession = input.persistWebSession ?? true;

    const pairingProvider = new OblpV1Provider(
        {
            id: sourceId,
            name: sourceName,
            kind: 'oblp-v1',
            baseUrl: input.discovered.baseUrl,
            apiBaseUrl: input.discovered.apiBaseUrl,
            authType: 'pairing_token',
            authScope: input.authScope,
            pairUrl: pairMethod?.pair_url,
            capabilities: input.discovered.document.capabilities,
            grantedCapabilities: input.discovered.document.capabilities,
            permissions: [],
            adminConsoleUrl: input.discovered.adminConsoleUrl,
            persistWebSession,
            enabled: true,
        },
        null,
    );

    const created = await pairingProvider.pairWithSecret(
        input.masterSecret.trim(),
        deviceName,
        detectClientPlatform(),
    );

    const credential: SourceCredentialEntry = {
        source_id: sourceId,
        base_url: input.discovered.baseUrl,
        auth_type: 'pairing_token',
        access_token: created.session_token,
        refresh_token: null,
        expires_at: null,
        session_id: created.session_id,
        updated_at: Date.now(),
    };

    return finalizeSourceConnection({
        sourceId,
        sourceName,
        baseUrl: input.discovered.baseUrl,
        apiBaseUrl: input.discovered.apiBaseUrl,
        adminConsoleUrl: input.discovered.adminConsoleUrl,
        authType: 'pairing_token',
        authScope: input.authScope,
        capabilities: input.discovered.document.capabilities,
        pairUrl: pairMethod?.pair_url,
        credential,
        persistWebSession,
    });
}

export async function connectBearerSource(input: {
    discovered: DiscoveredServer;
    accessToken?: string;
    authScope?: BookSourceAuthScope;
    expectedRole?: 'catalog' | 'sync';
    customName?: string;
    persistWebSession?: boolean;
    existingSourceId?: string;
}): Promise<BookSourceConfig> {
    if (!input.existingSourceId) {
        const duplicate = findExistingSourceByBaseUrl(input.discovered.baseUrl, input.authScope);
        if (duplicate) {
            throw new Error(
                `Source "${duplicate.name}" (${duplicate.baseUrl}) is already connected. Reconnect or remove it first.`,
            );
        }
    }

    const sourceId = input.existingSourceId || generateSourceId();
    const sourceName =
        input.customName?.trim() || input.discovered.document.server.name || input.discovered.baseUrl;
    const persistWebSession = input.persistWebSession ?? true;
    const token = (input.accessToken ?? '').trim();
    const authType: BookSourceConfig['authType'] = token ? 'bearer_token' : 'none';

    const credential: SourceCredentialEntry | null = token
        ? {
              source_id: sourceId,
              base_url: input.discovered.baseUrl,
              auth_type: 'bearer_token',
              access_token: token,
              refresh_token: null,
              expires_at: null,
              session_id: null,
              updated_at: Date.now(),
          }
        : null;

    return finalizeSourceConnection({
        sourceId,
        sourceName,
        baseUrl: input.discovered.baseUrl,
        apiBaseUrl: input.discovered.apiBaseUrl,
        adminConsoleUrl: input.discovered.adminConsoleUrl,
        authType,
        authScope: input.authScope ?? (authType === 'none' ? 'public_catalog' : undefined),
        expectedRole: input.expectedRole,
        capabilities: input.discovered.document.capabilities,
        credential,
        persistWebSession,
    });
}

export async function startOAuthSourceLogin(input: {
    discovered: DiscoveredServer;
    authScope?: BookSourceAuthScope;
    customName?: string;
    persistWebSession?: boolean;
    signup?: boolean;
    existingSourceId?: string;
}): Promise<BookSourceConfig | null> {
    if (!input.existingSourceId) {
        const duplicate = findExistingSourceByBaseUrl(input.discovered.baseUrl, input.authScope);
        if (duplicate) {
            throw new Error(
                `Source "${duplicate.name}" (${duplicate.baseUrl}) is already connected. Reconnect or remove it first.`,
            );
        }
    }

    const oauthMethod =
        input.discovered.document.auth.find(
            a => a.type === 'oauth2_pkce' && (!input.authScope || a.scope === input.authScope),
        ) ?? input.discovered.document.auth.find(a => a.type === 'oauth2_pkce');
    if (
        !oauthMethod ||
        !oauthMethod.authorize_url ||
        !oauthMethod.token_url ||
        !oauthMethod.client_id
    ) {
        throw new Error('Server does not advertise OAuth2 PKCE endpoints');
    }
    const effectiveAuthScope = input.authScope ?? oauthMethod.scope;

    const sourceId = input.existingSourceId || generateSourceId();
    const sourceName =
        input.customName?.trim() || input.discovered.document.server.name || input.discovered.baseUrl;
    const persistWebSession = input.persistWebSession ?? true;
    const oauthConfig: NonNullable<BookSourceConfig['oauthConfig']> = {
        authorizeUrl: oauthMethod.authorize_url,
        tokenUrl: oauthMethod.token_url,
        logoutUrl: oauthMethod.logout_url,
        revokeUrl: oauthMethod.revoke_url,
        clientId: oauthMethod.client_id,
        scopes: oauthMethod.scopes ?? ['books:read', 'sync:rw'],
        supportsSignup: oauthMethod.supports_signup,
        signupHintParam: oauthMethod.signup_hint_param,
    };

    if (!isTauriRuntime()) {
        await startWebOAuthRedirect({
            sourceId,
            sourceName,
            baseUrl: input.discovered.baseUrl,
            apiBaseUrl: input.discovered.apiBaseUrl,
            adminConsoleUrl: input.discovered.adminConsoleUrl,
            capabilities: input.discovered.document.capabilities,
            oauthConfig,
            authScope: effectiveAuthScope,
            persistWebSession,
            signup: input.signup,
        });
        return null;
    }

    const token: OAuthTokenResult = await runNativeOAuthFlow({
        oauthConfig,
        signup: input.signup,
    });

    const credential: SourceCredentialEntry = {
        source_id: sourceId,
        base_url: input.discovered.baseUrl,
        auth_type: 'oauth2_pkce',
        access_token: token.access_token,
        refresh_token: token.refresh_token,
        expires_at: token.expires_at,
        session_id: null,
        updated_at: Date.now(),
    };

    return finalizeSourceConnection({
        sourceId,
        sourceName,
        baseUrl: input.discovered.baseUrl,
        apiBaseUrl: input.discovered.apiBaseUrl,
        adminConsoleUrl: input.discovered.adminConsoleUrl,
        authType: 'oauth2_pkce',
        authScope: effectiveAuthScope,
        capabilities: input.discovered.document.capabilities,
        oauthConfig,
        credential,
        persistWebSession,
    });
}

export async function completeWebOAuthCallbackIfPresent(): Promise<BookSourceConfig | null> {
    const result = await consumeWebOAuthCallbackIfPresent();
    if (!result) return null;

    const { pending, token } = result;
    const credential: SourceCredentialEntry = {
        source_id: pending.sourceId,
        base_url: pending.baseUrl,
        auth_type: 'oauth2_pkce',
        access_token: token.access_token,
        refresh_token: token.refresh_token,
        expires_at: token.expires_at,
        session_id: null,
        updated_at: Date.now(),
    };

    return finalizeSourceConnection({
        sourceId: pending.sourceId,
        sourceName: pending.sourceName,
        baseUrl: pending.baseUrl,
        apiBaseUrl: pending.apiBaseUrl,
        adminConsoleUrl: pending.adminConsoleUrl,
        authType: 'oauth2_pkce',
        authScope: pending.authScope,
        capabilities: pending.capabilities,
        oauthConfig: pending.oauthConfig,
        credential,
        persistWebSession: pending.persistWebSession,
    });
}

export async function removeBookSource(sourceId: string): Promise<void> {
    const provider = providerRegistry.get(sourceId);
    if (provider?.isAuthenticated() && provider.revokeSession) {
        await provider.revokeSession().catch(() => {});
    }
    providerRegistry.unregister(sourceId);
    await deleteSourceCredential(sourceId).catch(() => {});
    removeRemoteCatalog(sourceId);

    const remaining = syncStore.getState().sources.filter(s => s.id !== sourceId);
    let nextActiveSync = syncStore.getState().activeSyncSourceId;
    if (nextActiveSync === sourceId) {
        const fallback = remaining.find(
            s => s.enabled && !s.sessionExpired && s.grantedCapabilities.includes('sync.state'),
        );
        nextActiveSync = fallback?.id ?? null;
    }

    await saveBookSources(remaining);
    await saveActiveSyncSourceId(nextActiveSync);
    providerRegistry.setActiveSyncSourceId(nextActiveSync);

    const lastSeq = nextActiveSync ? await getSyncCursor(nextActiveSync) : 0;
    const nextHealth = { ...syncStore.getState().sourceHealth };
    delete nextHealth[sourceId];
    syncStore.setState({
        sources: remaining,
        sourceHealth: nextHealth,
        activeSyncSourceId: nextActiveSync,
        lastSeq,
        lastSyncAt: nextActiveSync ? syncStore.getState().lastSyncAt : null,
    });
}

export async function setActiveSyncSource(sourceId: string | null): Promise<void> {
    if (sourceId) {
        const target = syncStore.getState().sources.find(s => s.id === sourceId);
        if (!target || !target.grantedCapabilities.includes('sync.state')) {
            throw new Error('Selected source does not support reading-state sync');
        }
    }
    await saveActiveSyncSourceId(sourceId);
    providerRegistry.setActiveSyncSourceId(sourceId);
    const lastSeq = sourceId ? await getSyncCursor(sourceId) : 0;
    syncStore.setState({ activeSyncSourceId: sourceId, lastSeq });
    if (sourceId) {
        await syncNow().catch(() => {});
    }
}

export async function refreshSourceAuthMe(sourceId: string): Promise<AuthMeResponse | null> {
    const provider = providerRegistry.get(sourceId);
    if (!provider || !provider.isAuthenticated()) return null;
    const me = await provider.getAuthMe();
    const nextSources = syncStore.getState().sources.map(s =>
        s.id === sourceId
            ? {
                  ...s,
                  authScope: me.auth_scope ?? s.authScope,
                  grantedCapabilities: me.granted_capabilities,
                  permissions: me.permissions,
                  user: me.user,
                  role: me.role,
                  sessionId: me.session_id,
                  sessionExpired: false,
                  lastError: null,
              }
            : s,
    );
    const updatedSource = nextSources.find(s => s.id === sourceId);
    if (updatedSource) provider.updateConfig(updatedSource);
    await saveBookSources(nextSources);
    syncStore.setState({ sources: nextSources });
    return me;
}

export async function updateSyncPreferences(patch: {
    autoSync?: boolean;
    deviceName?: string;
}): Promise<void> {
    const state = syncStore.getState();
    const autoSync = patch.autoSync ?? state.autoSync;
    const deviceName = patch.deviceName?.trim() || state.deviceName;
    await setKv('auto_sync', autoSync);
    await setKv('device_name', deviceName);
    setReaderDeviceNameCache(deviceName);
    syncStore.setState({ autoSync, deviceName });
}

export async function syncNow(options: { refreshCatalog?: boolean } = {}): Promise<void> {
    const provider = providerRegistry.getActiveSyncProvider();
    if (!provider) {
        return;
    }
    if (inFlightSync) {
        rerunSyncRequested = true;
        if (options.refreshCatalog) {
            rerunRefreshCatalog = true;
        }
        return inFlightSync;
    }

    inFlightSync = (async () => {
        const syncSourceId = provider.sourceId;
        let syncFailed = false;
        syncStore.setState({ syncing: true, lastError: null });
        try {
            await flushPendingPreferences();
            await flushPendingProgress();
            await flushReadingSession(Date.now(), 5);

            const state = syncStore.getState();
            const deviceId = state.deviceId || (await getOrCreateDeviceId());
            const deviceName = state.deviceName;
            const [initialSeq, prevCatalogVersion] = await Promise.all([
                getSyncCursor(syncSourceId),
                getCatalogVersion(syncSourceId),
            ]);

            let cursor = initialSeq;
            let page = 0;
            let lastServerTime = Date.now();
            let lastCatalogVersion = prevCatalogVersion;
            let anyRemoteStateDelta = false;
            let incomplete = false;

            while (page < MAX_SYNC_PAGES) {
                const isFirstPage = page === 0;
                const batch = isFirstPage ? await collectDirtySyncBatch() : null;

                const res = await provider.sync({
                    device_id: deviceId,
                    device_name: deviceName,
                    since_seq: cursor,
                    limit: DEFAULT_SYNC_PAGE_LIMIT,
                    changes: batch ? batch.payload : {},
                });

                if (res.has_more && !(res.head_seq > cursor)) {
                    incomplete = true;
                    break;
                }

                const deltaResult = await applySyncDelta(
                    syncSourceId,
                    deviceId,
                    readerStore.getState().activeBookId,
                    res,
                    batch ? batch.dirtyKeys : EMPTY_DIRTY_KEYS,
                    batch ? batch.sentSnapshotTimestamps : EMPTY_SENT_TIMESTAMPS,
                );

                if (deltaResult.remoteProgressOffer) {
                    setRemoteProgressOffer(deltaResult.remoteProgressOffer);
                }

                if (
                    (res.deltas.book_states?.length ?? 0) > 0 ||
                    (res.deltas.collections?.length ?? 0) > 0 ||
                    (res.deltas.reading_progress?.length ?? 0) > 0
                ) {
                    anyRemoteStateDelta = true;
                }

                cursor = res.head_seq;
                lastServerTime = res.server_time;
                if (res.catalog_version) {
                    lastCatalogVersion = res.catalog_version;
                }
                page++;

                incomplete = Boolean(res.has_more);
                if (!incomplete) break;
            }

            await Promise.all([hydrateLocalLibrary(), refreshReaderAnnotationsAndPrefs()]);

            const catalogChanged =
                Boolean(lastCatalogVersion) && lastCatalogVersion !== prevCatalogVersion;
            if (options.refreshCatalog) {
                await refreshAllRemoteCatalogs().catch(() => {});
            } else if ((catalogChanged || anyRemoteStateDelta) && provider.hasCapability('catalog.read')) {
                await refreshSourceCatalog(syncSourceId).catch(() => {});
            }
            if (lastCatalogVersion) {
                await setCatalogVersion(syncSourceId, lastCatalogVersion);
            }
            await hydrateReadingStats();

            const pendingCount = await countPendingSyncItems();
            if (incomplete) {
                if (syncStore.getState().activeSyncSourceId === syncSourceId) {
                    syncStore.setState({ lastSeq: cursor, pendingCount });
                }
                throw new Error(translate(readerStore.getState().preferences.locale, 'sync.incomplete'));
            }
            if (syncStore.getState().activeSyncSourceId === syncSourceId) {
                syncStore.setState({
                    syncing: false,
                    lastSeq: cursor,
                    lastSyncAt: lastServerTime,
                    pendingCount,
                    lastError: null,
                });
            } else {
                syncStore.setState({
                    syncing: false,
                    pendingCount,
                    lastError: null,
                });
            }
        } catch (err) {
            syncFailed = true;
            const msg = err instanceof Error ? err.message : 'Sync failed';
            if (err instanceof ProtocolApiError && err.status === 401) {
                const updated = syncStore.getState().sources.map(s =>
                    s.id === syncSourceId ? { ...s, sessionExpired: true, lastError: msg } : s,
                );
                const updatedSource = updated.find(s => s.id === syncSourceId);
                if (updatedSource) {
                    providerRegistry.get(syncSourceId)?.updateConfig(updatedSource);
                }
                syncStore.setState({
                    sources: updated,
                    syncing: false,
                    lastError: msg,
                });
                void saveBookSources(updated).catch(() => {});
            } else {
                syncStore.setState({
                    syncing: false,
                    lastError: msg,
                });
            }
            throw err;
        } finally {
            inFlightSync = null;
            const shouldRerun = rerunSyncRequested && !syncFailed && hasActiveSyncSource();
            const nextRefreshCatalog = rerunRefreshCatalog;
            rerunSyncRequested = false;
            rerunRefreshCatalog = false;
            if (shouldRerun) {
                void syncNow({ refreshCatalog: nextRefreshCatalog }).catch(() => {});
            }
        }
    })();

    return inFlightSync;
}

export async function listSourceLibraries(sourceId: string): Promise<RemoteLibraryInfo[]> {
    const provider = providerRegistry.get(sourceId);
    if (!provider || !provider.listLibraries) return [];
    return provider.listLibraries();
}

export async function listSourcePersonalTokens(sourceId: string): Promise<PersonalTokenInfo[]> {
    const provider = providerRegistry.get(sourceId);
    if (!provider || !provider.listPersonalTokens) return [];
    return provider.listPersonalTokens();
}

export async function createSourcePersonalToken(
    sourceId: string,
    input: {
        device_name: string;
        platform?: string;
        scope: 'catalog' | 'sync' | 'all';
        library_ids?: string[];
    },
): Promise<CreatedPersonalToken> {
    const provider = providerRegistry.get(sourceId);
    if (!provider || !provider.createPersonalToken) {
        throw new Error('This source does not support issuing personal scoped tokens');
    }
    return provider.createPersonalToken(input);
}

export async function revokeSourcePersonalToken(
    sourceId: string,
    sessionId: string,
): Promise<void> {
    const provider = providerRegistry.get(sourceId);
    if (!provider || !provider.revokePersonalToken) {
        throw new Error('This source does not support revoking personal tokens');
    }
    await provider.revokePersonalToken(sessionId);
}

export function startBackgroundSyncLifecycle(): void {
    if (lifecycleStarted || typeof window === 'undefined') return;
    lifecycleStarted = true;
    startReadingLifecycle();

    window.addEventListener('online', () => {
        const s = syncStore.getState();
        if (s.autoSync && hasActiveSyncSource()) {
            void Promise.all([syncNow({ refreshCatalog: true }), refreshAllRemoteCatalogs()]).catch(
                () => {},
            );
        }
    });

    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') return;
            const s = syncStore.getState();
            if (s.autoSync && hasActiveSyncSource()) {
                void syncNow().catch(() => {});
            }
        });
    }

    const interval = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        const s = syncStore.getState();
        if (s.autoSync && hasActiveSyncSource()) {
            void syncNow().catch(() => {});
        }
    }, 30_000);
    const maybe = interval as unknown as { unref?: () => void };
    maybe.unref?.();
}
