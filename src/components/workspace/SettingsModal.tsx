import {
    Button as IconButton,
    Card,
    Checkbox,
    Form,
    Input,
    Segmented,
    Slider,
    Switch,
} from '@crackrammer/prism-design-react';
import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    type FormEvent,
    type ReactNode,
} from 'react';
import { utf8Length } from '../../utils/syncBatches.ts';
import { useI18n, type I18nKey } from '../../i18n/index.ts';
import type { DiscoveredServer } from '../../providers/oblp/discovery.ts';
import { isAndroidRuntime, isTauriRuntime } from '../../providers/runtime.ts';
import {
    exportLocalBackupSnapshot,
    importLocalBackupSnapshot,
} from '../../services/localBackup.ts';
import {
    checkForAppUpdate,
    openReleasesUrl,
    RELEASES_PAGE_URL,
    type UpdateCheckResult,
} from '../../services/updateChecker.ts';
import {
    evictSyncedCloudCaches,
    getLocalStorageSummary,
    type LocalStorageSummary,
} from '../../storage/repositories.ts';
import { useStore } from '../../stores/createStore.ts';
import { hydrateLocalLibrary, libraryStore } from '../../stores/libraryStore.ts';
import {
    flushPendingPreferences,
    flushPendingProgress,
    hydrateReaderStore,
    readerStore,
    resetReaderPreferencesToDefaults,
    updateReaderPreferences,
} from '../../stores/readerStore.ts';
import { hydrateReadingStats } from '../../stores/statsStore.ts';
import {
    cancelPendingOAuthLogin,
    connectBearerSource,
    connectPairingSource,
    createSourcePersonalToken,
    discoverBookSource,
    findExistingSourceByBaseUrl,
    listSourceLibraries,
    listSourcePersonalTokens,
    probeAllSourcesHealth,
    probeSourceHealth,
    refreshPendingCount,
    removeBookSource,
    resolveEffectiveAuthScope,
    revokeSourcePersonalToken,
    scheduleAutoSync,
    setActiveSyncSource,
    startOAuthSourceLogin,
    syncNow,
    syncStore,
    updateSyncPreferences,
} from '../../stores/syncStore.ts';
import { pushToast } from '../../stores/toastStore.ts';
import type {
    BookSourceConfig,
    CreatedPersonalToken,
    DiscoveryAuthMethod,
    Locale,
    PersonalTokenInfo,
    RemoteLibraryInfo,
    ShelfColumns,
    ThemeMode,
} from '../../types/index.ts';
import { exportTextFile } from '../../utils/fileExport.ts';
import { formatBytes } from '../../utils/format.ts';
import { READER_THEME_ORDER, READER_THEME_PRESETS } from '../../utils/readerThemes.ts';
import type { ReaderThemePreset } from '../../types/index.ts';
import { ReaderDisplaySettingsPanel } from '../reader/ReaderDisplaySettingsPanel.tsx';
import { Badge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { useDialogLayer } from '../ui/useDialogLayer.ts';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { Modal } from '../ui/Modal.tsx';
import {
    IconBookOpen,
    IconCheck,
    IconChevronLeft,
    IconDownload,
    IconFolder,
    IconGlobe,
    IconServer,
    IconSunMoon,
    IconSync,
    IconTrash,
    IconUpload,
} from '../ui/Icons.tsx';
import { Select } from '../ui/Select.tsx';
import { CloudSyncSection } from './CloudSyncSection.tsx';

declare const __APP_VERSION__: string | undefined;

export type SettingsCategory = 'general' | 'reading' | 'sources' | 'sync' | 'data';

const APP_VERSION = typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : '2.1.0';

const READER_THEME_LABEL_KEYS: Record<ReaderThemePreset, I18nKey> = {
    paper: 'readerTheme.paper',
    sepia: 'readerTheme.sepia',
    sage: 'readerTheme.sage',
    mist: 'readerTheme.mist',
    forest: 'readerTheme.forest',
    oled: 'readerTheme.oled',
};

interface PendingBackupPreview {
    raw: unknown;
    exportedAt: number | null;
    collections: number;
    progress: number;
    annotations: number;
    sessions: number;
}

function describeError(err: unknown, fallback: string): string {
    if (err instanceof Error && err.message.trim()) return err.message;
    if (typeof err === 'string' && err.trim()) return err;
    if (
        err &&
        typeof err === 'object' &&
        'message' in err &&
        typeof (err as { message?: unknown }).message === 'string' &&
        (err as { message: string }).message.trim()
    ) {
        return (err as { message: string }).message;
    }
    return fallback;
}

function authMethodKey(method: DiscoveryAuthMethod): string {
    return `${method.type}:${method.scope ?? ''}`;
}

function getAuthMethodDisplayLabel(
    method: DiscoveryAuthMethod,
    t: (key: I18nKey, params?: Record<string, string | number>) => string,
): string {
    if (method.scope === 'public_catalog') return t('settings.authRolePublicCatalog');
    if (method.scope === 'catalog') return t('settings.authRolePrivateCatalog');
    if (method.scope === 'sync') return t('settings.authRoleSync');
    return method.label || method.type;
}

function filterAuthMethodsForMode(
    discovered: DiscoveredServer | null,
    mode: 'catalog' | 'sync',
): DiscoveryAuthMethod[] {
    if (!discovered) return [];
    const caps = discovered.document.capabilities;
    if (mode === 'catalog') {
        if (!caps.includes('catalog.read')) return [];
        return discovered.document.auth.filter(m => m.scope !== 'sync');
    }
    if (!caps.includes('sync.state')) return [];
    return discovered.document.auth.filter(
        m => m.type !== 'none' && m.scope !== 'public_catalog' && m.scope !== 'catalog',
    );
}

function getSourceRoleBadge(
    src: BookSourceConfig,
    t: (key: I18nKey, params?: Record<string, string | number>) => string,
): { label: string; tone: 'neutral' | 'success' | 'accent' } {
    const scope = resolveEffectiveAuthScope(src);
    if (scope === 'public_catalog') {
        return { label: t('settings.rolePublicCatalog'), tone: 'neutral' };
    }
    if (scope === 'catalog') {
        return { label: t('settings.rolePrivateCatalog'), tone: 'success' };
    }
    if (scope === 'sync') {
        return { label: t('settings.roleSync'), tone: 'accent' };
    }
    return { label: t('settings.roleFull'), tone: 'success' };
}

function defaultServerUrlHint(): string {
    const envHint = (import.meta.env.VITE_DEFAULT_SOURCE_URL as string | undefined)?.trim();
    return envHint ? envHint.replace(/\/+$/, '') : '';
}

const SETTINGS_EXIT_MS = 250;

function settingsPrefersReducedMotion(): boolean {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function SettingsModal({
    open,
    onClose,
    onOpenLibrary,
    initialCategory = 'general',
}: {
    open: boolean;
    onClose: () => void;
    onOpenLibrary?: (sourceId?: string) => void;
    initialCategory?: SettingsCategory;
}) {
    const [rendered, setRendered] = useState(open);
    const [entered, setEntered] = useState(false);

    if (open && !rendered) {
        setRendered(true);
    }

    useEffect(() => {
        if (!rendered) return;
        if (open) {
            let raf2 = 0;
            const raf1 = requestAnimationFrame(() => {
                raf2 = requestAnimationFrame(() => {
                    setEntered(true);
                });
            });
            return () => {
                cancelAnimationFrame(raf1);
                if (raf2) cancelAnimationFrame(raf2);
            };
        }
        const delay = settingsPrefersReducedMotion() ? 0 : SETTINGS_EXIT_MS;
        const timer = window.setTimeout(() => {
            setRendered(false);
            setEntered(false);
        }, delay);
        return () => window.clearTimeout(timer);
    }, [open, rendered]);

    if (!rendered) return null;
    return (
        <SettingsModalInner
            open={open}
            isOpenState={open && entered}
            onClose={onClose}
            onOpenLibrary={onOpenLibrary}
            initialCategory={initialCategory}
        />
    );
}

function SettingsCard({
    title,
    trailing,
    testId,
    children,
}: {
    title: string;
    trailing?: ReactNode;
    testId?: string;
    children: ReactNode;
}) {
    return (
        <section
            data-testid={testId}
            className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-[var(--shadow-card)] p-4 sm:p-5 flex flex-col gap-3.5"
        >
            <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[var(--text-primary)] m-0">{title}</h3>
                {trailing}
            </div>
            {children}
        </section>
    );
}

function SettingsModalInner({
    open,
    isOpenState,
    onClose,
    onOpenLibrary,
    initialCategory,
}: {
    open: boolean;
    isOpenState: boolean;
    onClose: () => void;
    onOpenLibrary?: (sourceId?: string) => void;
    initialCategory: SettingsCategory;
}) {
    const { t, locale, setLocale } = useI18n();
    const { preferences } = useStore(readerStore);
    const sync = useStore(syncStore);
    const lib = useStore(libraryStore);

    const [activeCategory, setActiveCategory] = useState<SettingsCategory>(initialCategory);
    const [prevOpen, setPrevOpen] = useState(open);
    if (open && !prevOpen) {
        setPrevOpen(true);
        setActiveCategory(initialCategory);
    } else if (!open && prevOpen) {
        setPrevOpen(false);
    }
    const [serverUrl, setServerUrl] = useState(() => defaultServerUrlHint());
    const [discovered, setDiscovered] = useState<DiscoveredServer | null>(null);
    const [reconnectingSource, setReconnectingSource] = useState<BookSourceConfig | null>(null);
    const [selectedAuthKey, setSelectedAuthKey] = useState<string>('pairing_token:');
    const [customName, setCustomName] = useState('');
    const [masterSecret, setMasterSecret] = useState('');
    const [bearerToken, setBearerToken] = useState('');
    const [deviceName, setDeviceName] = useState(sync.deviceName);
    const [syncDeviceNameDraft, setSyncDeviceNameDraft] = useState(sync.deviceName);
    const [persistWeb, setPersistWeb] = useState(true);
    const [busy, setBusy] = useState(false);
    const [oauthWaiting, setOauthWaiting] = useState(false);
    const [removeTarget, setRemoveTarget] = useState<BookSourceConfig | null>(null);
    const [revokeTokenTarget, setRevokeTokenTarget] = useState<{
        sourceId: string;
        token: PersonalTokenInfo;
    } | null>(null);
    const [pendingBackup, setPendingBackup] = useState<PendingBackupPreview | null>(null);
    const [confirmClearCache, setConfirmClearCache] = useState(false);
    const [storageSummary, setStorageSummary] = useState<LocalStorageSummary | null>(null);
    const [checkingUpdate, setCheckingUpdate] = useState(false);
    const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
    const [updateError, setUpdateError] = useState<string | null>(null);

    useEffect(() => {
        setSyncDeviceNameDraft(sync.deviceName);
    }, [sync.deviceName]);

    // Self-service scoped token manager state (for signed-in Citadel / primary-account sources)
    const [tokenManagerSourceId, setTokenManagerSourceId] = useState<string | null>(null);
    const [personalTokens, setPersonalTokens] = useState<PersonalTokenInfo[]>([]);
    const [tokenSourceLibraries, setTokenSourceLibraries] = useState<RemoteLibraryInfo[]>([]);
    const [tokenBusy, setTokenBusy] = useState(false);
    const [newTokenDevice, setNewTokenDevice] = useState('');
    const [newTokenScope, setNewTokenScope] = useState<'catalog' | 'sync' | 'all'>('catalog');
    const [newTokenLibIds, setNewTokenLibIds] = useState<string[]>([]);
    const [mintedPersonalToken, setMintedPersonalToken] = useState<CreatedPersonalToken | null>(null);

    const backupInputRef = useRef<HTMLInputElement | null>(null);
    const contentScrollRef = useRef<HTMLDivElement | null>(null);

    const dialog = useDialogLayer(open, onClose);

    // Scroll content pane back to top and center active mobile tab on category switch
    useEffect(() => {
        contentScrollRef.current?.scrollTo({ top: 0 });
        const tabEl = document.querySelector(`[data-testid="settings-tab-${activeCategory}"]`);
        tabEl?.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'smooth' });
    }, [activeCategory]);

    const remoteBookIds = useMemo(() => {
        const ids = new Set<string>();
        for (const slice of Object.values(lib.remoteCatalogs)) {
            for (const book of slice.books) {
                ids.add(book.book_key);
            }
        }
        return ids;
    }, [lib.remoteCatalogs]);

    const refreshStorageSummary = useCallback(async () => {
        try {
            const summary = await getLocalStorageSummary(remoteBookIds);
            setStorageSummary(summary);
        } catch {
            // Ignore IndexedDB transient errors
        }
    }, [remoteBookIds]);

    useEffect(() => {
        void refreshStorageSummary();
    }, [refreshStorageSummary, lib.localMetas]);

    useEffect(() => {
        if (sync.sources.length > 0) {
            void probeAllSourcesHealth();
        }
    }, [sync.sources.length]);

    const catalogSources = useMemo(
        () => sync.sources.filter(s => s.grantedCapabilities.includes('catalog.read')),
        [sync.sources],
    );

    const syncSources = useMemo(
        () => sync.sources.filter(s => s.grantedCapabilities.includes('sync.state')),
        [sync.sources],
    );

    const syncCapableSources = useMemo(
        () => syncSources.filter(s => s.enabled && !s.sessionExpired),
        [syncSources],
    );

    const wizardMode: 'catalog' | 'sync' = activeCategory === 'sync' ? 'sync' : 'catalog';

    const availableAuthMethods = useMemo(
        () => filterAuthMethodsForMode(discovered, wizardMode),
        [discovered, wizardMode],
    );

    const selectedAuthMethod = useMemo(() => {
        if (!discovered || availableAuthMethods.length === 0) return null;
        return (
            availableAuthMethods.find(a => authMethodKey(a) === selectedAuthKey) ??
            availableAuthMethods[0] ??
            null
        );
    }, [discovered, availableAuthMethods, selectedAuthKey]);

    const selectedAuthType = selectedAuthMethod?.type ?? 'none';

    const duplicateSource = useMemo(() => {
        if (!discovered || reconnectingSource || !selectedAuthMethod) return null;
        return (
            findExistingSourceByBaseUrl(
                discovered.baseUrl,
                selectedAuthMethod.scope,
                sync.sources,
            ) ?? null
        );
    }, [discovered, reconnectingSource, selectedAuthMethod, sync.sources]);

    const resetWizard = useCallback(() => {
        setDiscovered(null);
        setReconnectingSource(null);
        setMasterSecret('');
        setBearerToken('');
        setCustomName('');
    }, []);

    const handleSelectCategory = useCallback(
        (cat: SettingsCategory) => {
            if (cat !== activeCategory) {
                resetWizard();
                setActiveCategory(cat);
            }
        },
        [activeCategory, resetWizard],
    );

    const handleDiscover = async (e: FormEvent, targetMode: 'catalog' | 'sync') => {
        e.preventDefault();
        if (!serverUrl.trim()) return;
        setBusy(true);
        setReconnectingSource(null);
        try {
            const res = await discoverBookSource(serverUrl);
            const filtered = filterAuthMethodsForMode(res, targetMode);
            setDiscovered(res);
            setCustomName(res.document.server.name || res.baseUrl);
            const firstMethod = filtered[0];
            setSelectedAuthKey(firstMethod ? authMethodKey(firstMethod) : 'none:');
            pushToast(
                t('settings.discoverSuccess', {
                    name: res.document.server.name,
                    software: res.document.server.software,
                    version: res.document.server.version,
                }),
                'success',
            );
        } catch (err) {
            setDiscovered(null);
            pushToast(describeError(err, 'Discovery failed'), 'error');
        } finally {
            setBusy(false);
        }
    };

    const handleReconnectSource = async (src: BookSourceConfig, mode: 'catalog' | 'sync') => {
        setBusy(true);
        try {
            const res = await discoverBookSource(src.baseUrl);
            const filtered = filterAuthMethodsForMode(res, mode);
            const pool = filtered.length > 0 ? filtered : res.document.auth;
            const preferredMethod =
                pool.find(
                    a => a.type === src.authType && (!src.authScope || a.scope === src.authScope),
                ) ??
                pool.find(a => a.type === src.authType) ??
                pool[0];
            const preferredAuth = preferredMethod?.type ?? src.authType;

            if (preferredAuth === 'oauth2_pkce') {
                setOauthWaiting(isTauriRuntime());
                try {
                    const connected = await startOAuthSourceLogin({
                        discovered: res,
                        authScope: preferredMethod?.scope ?? src.authScope,
                        customName: src.name,
                        persistWebSession: src.persistWebSession,
                        existingSourceId: src.id,
                    });
                    if (connected) {
                        pushToast(connected.name, 'success');
                        resetWizard();
                    }
                } finally {
                    setOauthWaiting(false);
                }
                return;
            }

            setActiveCategory(mode === 'sync' ? 'sync' : 'sources');
            setServerUrl(src.baseUrl);
            setDiscovered(res);
            setReconnectingSource(src);
            setCustomName(src.name);
            setPersistWeb(src.persistWebSession);
            setSelectedAuthKey(
                preferredMethod ? authMethodKey(preferredMethod) : `${preferredAuth}:`,
            );
        } catch (err) {
            pushToast(describeError(err, 'Reconnect failed'), 'error');
        } finally {
            setBusy(false);
        }
    };

    const handleConnectNonOAuth = async (e: FormEvent) => {
        e.preventDefault();
        if (!discovered) return;
        setBusy(true);
        try {
            const existingSourceId = reconnectingSource?.id;
            const authScope = selectedAuthMethod?.scope;
            if (selectedAuthType === 'pairing_token') {
                const connected = await connectPairingSource({
                    discovered,
                    masterSecret,
                    authScope,
                    deviceName,
                    customName,
                    persistWebSession: persistWeb,
                    existingSourceId,
                });
                pushToast(connected.name, 'success');
            } else {
                const connected = await connectBearerSource({
                    discovered,
                    accessToken: selectedAuthType === 'bearer_token' ? bearerToken : '',
                    authScope: authScope ?? (selectedAuthType === 'none' ? 'public_catalog' : undefined),
                    expectedRole: wizardMode,
                    customName,
                    persistWebSession: persistWeb,
                    existingSourceId,
                });
                pushToast(connected.name, 'success');
            }
            resetWizard();
        } catch (err) {
            pushToast(describeError(err, 'Connection failed'), 'error');
        } finally {
            setBusy(false);
        }
    };

    const handleOpenTokenManager = async (sourceId: string) => {
        if (tokenManagerSourceId === sourceId) {
            setTokenManagerSourceId(null);
            setMintedPersonalToken(null);
            return;
        }
        setTokenManagerSourceId(sourceId);
        setMintedPersonalToken(null);
        setPersonalTokens([]);
        setTokenSourceLibraries([]);
        setNewTokenLibIds([]);
        setTokenBusy(true);
        try {
            const [tokens, libs] = await Promise.all([
                listSourcePersonalTokens(sourceId),
                listSourceLibraries(sourceId).catch(() => []),
            ]);
            setPersonalTokens(tokens);
            setTokenSourceLibraries(libs);
        } catch (err) {
            pushToast(describeError(err, 'Failed to load tokens'), 'error');
        } finally {
            setTokenBusy(false);
        }
    };

    const handleCreatePersonalToken = async (e: FormEvent, sourceId: string) => {
        e.preventDefault();
        if (!newTokenDevice.trim()) return;
        setTokenBusy(true);
        try {
            const created = await createSourcePersonalToken(sourceId, {
                device_name: newTokenDevice.trim(),
                scope: newTokenScope,
                library_ids: newTokenScope === 'sync' ? [] : newTokenLibIds,
            });
            setMintedPersonalToken(created);
            setNewTokenDevice('');
            const refreshed = await listSourcePersonalTokens(sourceId);
            setPersonalTokens(refreshed);
        } catch (err) {
            pushToast(describeError(err, 'Failed to create token'), 'error');
        } finally {
            setTokenBusy(false);
        }
    };

    const handleRevokePersonalToken = async (sourceId: string, sessionId: string) => {
        setTokenBusy(true);
        try {
            await revokeSourcePersonalToken(sourceId, sessionId);
            setPersonalTokens(prev => prev.filter(tok => tok.id !== sessionId));
            pushToast(t('settings.tokenRevoked'), 'info');
        } catch (err) {
            pushToast(describeError(err, 'Failed to revoke token'), 'error');
        } finally {
            setTokenBusy(false);
        }
    };

    const handleStartOAuth = async (signup: boolean) => {
        if (!discovered) return;
        setBusy(true);
        setOauthWaiting(isTauriRuntime());
        try {
            const connected = await startOAuthSourceLogin({
                discovered,
                authScope: selectedAuthMethod?.scope,
                customName,
                persistWebSession: persistWeb,
                signup,
                existingSourceId: reconnectingSource?.id,
            });
            if (connected) {
                pushToast(connected.name, 'success');
                resetWizard();
            }
        } catch (err) {
            pushToast(describeError(err, 'OAuth login failed'), 'error');
        } finally {
            setOauthWaiting(false);
            setBusy(false);
        }
    };

    const handleCancelOAuth = async () => {
        await cancelPendingOAuthLogin();
        setOauthWaiting(false);
        setBusy(false);
    };

    const handleSyncNow = async () => {
        setBusy(true);
        try {
            await syncNow({ refreshCatalog: true });
            pushToast(t('settings.syncNow'), 'success');
        } catch (err) {
            pushToast(describeError(err, 'Sync failed'), 'error');
        } finally {
            setBusy(false);
        }
    };

    const handleExportBackup = async () => {
        setBusy(true);
        try {
            await Promise.all([flushPendingPreferences(), flushPendingProgress()]);
            const snapshot = await exportLocalBackupSnapshot();
            const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            const outcome = await exportTextFile(
                `omnireader-backup-${stamp}.json`,
                JSON.stringify(snapshot, null, 2),
                'application/json',
            );
            if (outcome === 'cancelled') return;
            pushToast(
                outcome === 'copied'
                    ? t('common.copied')
                    : outcome === 'shared'
                      ? t('common.shared')
                      : t('settings.backupExported'),
                'success',
            );
        } catch (err) {
            pushToast(describeError(err, 'Backup export failed'), 'error');
        } finally {
            setBusy(false);
        }
    };

    const handleCommitSyncDeviceName = async () => {
        const trimmed = syncDeviceNameDraft.trim();
        if (!trimmed) {
            setSyncDeviceNameDraft(sync.deviceName);
            return;
        }
        if (utf8Length(trimmed) > 128) {
            pushToast(t('sync.deviceLimit'), 'error');
            return;
        }
        if (trimmed !== sync.deviceName) {
            await updateSyncPreferences({ deviceName: trimmed });
        }
    };

    const handleCheckUpdates = async () => {
        setCheckingUpdate(true);
        setUpdateError(null);
        try {
            const res = await checkForAppUpdate(APP_VERSION);
            setUpdateResult(res);
            if (res.status === 'update-available') {
                pushToast(t('settings.updateAvailable', { version: res.latestVersion }), 'info');
            } else {
                pushToast(t('settings.updateUpToDate', { version: res.currentVersion }), 'success');
            }
        } catch (err) {
            const reason = describeError(err, 'Network error');
            setUpdateError(reason);
            pushToast(t('settings.updateCheckFailed', { reason }), 'error');
        } finally {
            setCheckingUpdate(false);
        }
    };

    const handleOpenReleases = async (url: string = RELEASES_PAGE_URL) => {
        try {
            await openReleasesUrl(url);
        } catch (err) {
            pushToast(describeError(err, 'Failed to open releases page'), 'error');
        }
    };

    const handleSelectBackupFile = async (file: File | undefined) => {
        if (!file) return;
        try {
            const text = await file.text();
            const parsed: unknown = JSON.parse(text);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error('Invalid backup file: expected a JSON object');
            }
            const obj = parsed as Record<string, unknown>;
            if (obj.schema_version !== 1) {
                throw new Error(
                    `Unsupported backup schema version: ${String(obj.schema_version ?? 'unknown')}`,
                );
            }
            setPendingBackup({
                raw: parsed,
                exportedAt:
                    typeof obj.exported_at === 'number' && Number.isFinite(obj.exported_at)
                        ? obj.exported_at
                        : null,
                collections: Array.isArray(obj.collections) ? obj.collections.length : 0,
                progress: Array.isArray(obj.reading_progress) ? obj.reading_progress.length : 0,
                annotations: Array.isArray(obj.annotations) ? obj.annotations.length : 0,
                sessions: Array.isArray(obj.reading_sessions) ? obj.reading_sessions.length : 0,
            });
        } catch (err) {
            pushToast(describeError(err, 'Backup import failed'), 'error');
        }
    };

    const handleConfirmImportBackup = async (forceRestore: boolean) => {
        if (!pendingBackup) return;
        setBusy(true);
        try {
            await Promise.all([flushPendingPreferences(), flushPendingProgress()]);
            const stats = await importLocalBackupSnapshot(pendingBackup.raw, { forceRestore });
            await Promise.all([
                hydrateLocalLibrary(),
                hydrateReaderStore(),
                hydrateReadingStats(),
                refreshPendingCount(),
            ]);
            scheduleAutoSync();
            setPendingBackup(null);
            pushToast(
                t('settings.backupImported', {
                    progress: stats.progressMerged,
                    annotations: stats.annotationsMerged,
                    collections: stats.collectionsMerged,
                    sessions: stats.sessionsMerged,
                }),
                'success',
            );
        } catch (err) {
            pushToast(describeError(err, 'Backup import failed'), 'error');
        } finally {
            setBusy(false);
        }
    };

    const handleClearCloudCaches = async () => {
        setBusy(true);
        try {
            const res = await evictSyncedCloudCaches(remoteBookIds);
            await hydrateLocalLibrary();
            await refreshStorageSummary();
            setConfirmClearCache(false);
            pushToast(
                t('settings.clearCloudCacheDone', {
                    count: res.evictedCount,
                    size: formatBytes(res.freedBytes),
                }),
                'success',
            );
        } catch (err) {
            pushToast(describeError(err, 'Cache cleanup failed'), 'error');
        } finally {
            setBusy(false);
        }
    };

    const categories: { id: SettingsCategory; label: string; icon: ReactNode; badge?: number }[] = [
        {
            id: 'general',
            label: t('settings.tabGeneral'),
            icon: <IconSunMoon size={16} />,
        },
        {
            id: 'reading',
            label: t('settings.tabReading'),
            icon: <IconBookOpen size={16} />,
        },
        {
            id: 'sources',
            label: t('settings.tabSources'),
            icon: <IconServer size={16} />,
            badge: catalogSources.length > 0 ? catalogSources.length : undefined,
        },
        {
            id: 'sync',
            label: t('settings.tabSync'),
            icon: <IconSync size={16} />,
            badge: syncSources.length > 0 ? syncSources.length : undefined,
        },
        {
            id: 'data',
            label: t('settings.tabData'),
            icon: <IconFolder size={16} />,
        },
    ];

    const renderSourceCard = (src: BookSourceConfig, mode: 'catalog' | 'sync') => {
        const health = sync.sourceHealth[src.id];
        const healthDot = src.sessionExpired
            ? 'bg-[var(--danger)]'
            : health?.status === 'online'
              ? 'bg-[var(--success)]'
              : health?.status === 'offline'
                ? 'bg-[var(--danger)]'
                : 'bg-[var(--text-muted)]';
        const healthText =
            health?.status === 'checking'
                ? t('settings.healthChecking')
                : health?.status === 'online'
                  ? t('settings.healthOnline', {
                        ms: health.latencyMs ?? 1,
                    })
                  : health?.status === 'offline'
                    ? t('settings.healthOffline')
                    : null;
        const catalogCount = lib.remoteCatalogs[src.id]?.books.length;
        const roleBadge = getSourceRoleBadge(src, t);
        const isPublicGuest =
            src.authType === 'none' && resolveEffectiveAuthScope(src) === 'public_catalog';

        return (
            <div
                key={`${mode}-${src.id}`}
                data-testid={`source-card-${src.id}`}
                className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3.5 flex flex-col gap-2.5"
            >
                {/* Row 1 & 2: Full-width identity + URL (never squeezed horizontally by action buttons) */}
                <div className="flex flex-col gap-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${healthDot}`} />
                        <span className="text-sm font-semibold text-[var(--text-primary)] truncate max-w-full">
                            {src.name}
                        </span>
                        <Badge tone={src.sessionExpired ? 'danger' : roleBadge.tone}>
                            {src.sessionExpired ? 'Expired' : roleBadge.label}
                        </Badge>
                        {mode === 'sync' && sync.activeSyncSourceId === src.id ? (
                            <Badge tone="accent">{t('settings.activeSyncBadge')}</Badge>
                        ) : null}
                        {healthText ? (
                            <span
                                data-testid={`source-health-${src.id}`}
                                className={`text-[11px] font-medium tabular-nums ml-auto ${
                                    health?.status === 'offline'
                                        ? 'text-[var(--danger)]'
                                        : 'text-[var(--text-muted)]'
                                }`}
                            >
                                {healthText}
                            </span>
                        ) : null}
                    </div>

                    <div
                        data-testid={`source-url-${src.id}`}
                        className="text-xs text-[var(--text-muted)] break-all leading-snug"
                    >
                        {src.baseUrl}
                        {mode === 'catalog' && catalogCount !== undefined
                            ? ` · ${catalogCount} books`
                            : ''}
                    </div>

                    {src.user && !isPublicGuest ? (
                        <div className="text-xs text-[var(--text-secondary)]">
                            {t('settings.connectedAs', {
                                user: src.user.email || src.user.name || src.user.id,
                                role: src.role || 'member',
                            })}
                        </div>
                    ) : null}
                </div>

                {src.sessionExpired ? (
                    <div
                        role="alert"
                        className="rounded-lg bg-[var(--danger-soft)] px-2.5 py-1.5 text-xs text-[var(--danger)]"
                    >
                        {t('settings.sessionExpired')}
                    </div>
                ) : null}

                <div className="flex flex-wrap gap-1">
                    {src.grantedCapabilities.map(cap => (
                        <span
                            key={cap}
                            className="rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-mono text-[var(--text-muted)]"
                        >
                            {cap}
                        </span>
                    ))}
                </div>

                {/* Dedicated full-width bottom action row */}
                <div className="pt-2 border-t border-[var(--border-subtle)]/70 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                        <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy || health?.status === 'checking'}
                            onClick={() => void probeSourceHealth(src.id)}
                            data-testid={`source-ping-${src.id}`}
                        >
                            {t('settings.checkHealth')}
                        </Button>
                        {mode === 'catalog' && !src.sessionExpired && onOpenLibrary ? (
                            <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => onOpenLibrary(src.id)}
                                data-testid={`source-open-library-${src.id}`}
                            >
                                {t('settings.openLibrary')}
                            </Button>
                        ) : null}
                        {mode === 'sync' &&
                        !src.sessionExpired &&
                        sync.activeSyncSourceId !== src.id ? (
                            <Button
                                size="sm"
                                variant="secondary"
                                disabled={busy}
                                onClick={() => void setActiveSyncSource(src.id)}
                                data-testid={`source-set-sync-${src.id}`}
                            >
                                {t('settings.setAsActiveSync')}
                            </Button>
                        ) : null}
                        {src.sessionExpired ? (
                            <Button
                                size="sm"
                                variant="primary"
                                disabled={busy}
                                onClick={() => void handleReconnectSource(src, mode)}
                                data-testid={`source-reconnect-${src.id}`}
                            >
                                {t('settings.reconnect')}
                            </Button>
                        ) : null}
                        {!src.sessionExpired &&
                        (src.canIssueTokens || src.authType === 'oauth2_pkce') ? (
                            <Button
                                size="sm"
                                variant={tokenManagerSourceId === src.id ? 'primary' : 'secondary'}
                                disabled={tokenBusy}
                                onClick={() => void handleOpenTokenManager(src.id)}
                                data-testid={`source-manage-tokens-${src.id}`}
                            >
                                {t('settings.manageTokens')}
                            </Button>
                        ) : null}
                    </div>
                    <IconButton
                        iconOnly
                        icon={<IconTrash size={14} />}
                        onClick={() => setRemoveTarget(src)}
                        aria-label={t('settings.removeSource')}
                        data-testid={`source-remove-${src.id}`}
                        className="p-1.5 rounded-lg text-[var(--text-muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer shrink-0 ml-auto"
                    />
                </div>

                {tokenManagerSourceId === src.id && !src.sessionExpired ? (
                    <div
                        data-testid="source-tokens-panel"
                        className="mt-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 flex flex-col gap-3"
                    >
                        <div className="flex flex-col gap-0.5">
                            <div className="text-xs font-semibold text-[var(--text-primary)]">
                                {t('settings.tokensTitle')}
                            </div>
                            <p className="text-[11px] text-[var(--text-muted)] m-0 leading-relaxed">
                                {t('settings.tokensDesc')}
                            </p>
                        </div>

                        <Form
                            onSubmit={e => void handleCreatePersonalToken(e, src.id)}
                            className="flex flex-col gap-2.5"
                        >
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                <label className="flex flex-col gap-1 text-xs">
                                    <span className="font-medium text-[var(--text-secondary)]">
                                        {t('settings.tokenDeviceLabel')}
                                    </span>
                                    <Input
                                        type="text"
                                        required
                                        value={newTokenDevice}
                                        onChange={e => setNewTokenDevice(e.target.value)}
                                        placeholder={t('settings.tokenDevicePlaceholder')}
                                        data-testid="self-token-device-input"
                                        className="h-8 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                    />
                                </label>
                                <div className="flex flex-col gap-1 text-xs">
                                    <span className="font-medium text-[var(--text-secondary)]">
                                        {t('settings.tokenScopeLabel')}
                                    </span>
                                    <Select<'catalog' | 'sync' | 'all'>
                                        value={newTokenScope}
                                        onChange={setNewTokenScope}
                                        ariaLabel={t('settings.tokenScopeLabel')}
                                        testId="self-token-scope-select"
                                        size="sm"
                                        options={[
                                            { value: 'catalog', label: t('settings.tokenScopeCatalog') },
                                            { value: 'sync', label: t('settings.tokenScopeSync') },
                                            { value: 'all', label: t('settings.tokenScopeAll') },
                                        ]}
                                    />
                                </div>
                            </div>

                            {newTokenScope !== 'sync' && tokenSourceLibraries.length > 0 ? (
                                <div className="flex flex-col gap-1.5">
                                    <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                                        {t('settings.tokenLibrariesLabel')}
                                    </span>
                                    <div className="flex flex-wrap gap-2">
                                        {tokenSourceLibraries.map(libItem => {
                                            const checked = newTokenLibIds.includes(libItem.id);
                                            return (
                                                <label
                                                    key={libItem.id}
                                                    className="inline-flex items-center gap-1.5 text-xs text-[var(--text-primary)] cursor-pointer rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2 py-1"
                                                >
                                                    <Checkbox
                                                        nativeAppearance
                                                        wrapLabel={false}
                                                        checked={checked}
                                                        onChange={() =>
                                                            setNewTokenLibIds(prev =>
                                                                prev.includes(libItem.id)
                                                                    ? prev.filter(x => x !== libItem.id)
                                                                    : [...prev, libItem.id],
                                                            )
                                                        }
                                                    />
                                                    <span>{libItem.name}</span>
                                                </label>
                                            );
                                        })}
                                    </div>
                                </div>
                            ) : null}

                            <div>
                                <Button
                                    type="submit"
                                    size="sm"
                                    variant="primary"
                                    disabled={tokenBusy || !newTokenDevice.trim()}
                                    data-testid="self-token-create-btn"
                                >
                                    {t('settings.tokenGenerateBtn')}
                                </Button>
                            </div>
                        </Form>

                        {mintedPersonalToken ? (
                            <div
                                data-testid="self-token-minted-box"
                                className="rounded-lg border border-[var(--accent)]/40 bg-[var(--accent-soft)] p-2.5 flex flex-col gap-1.5"
                            >
                                <div className="text-[11px] font-semibold text-[var(--accent)]">
                                    {t('settings.tokenMintedHint')}
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                    <code
                                        data-testid="self-token-minted-value"
                                        className="text-[11px] font-mono break-all text-[var(--text-primary)] flex-1 min-w-0"
                                    >
                                        {mintedPersonalToken.token}
                                    </code>
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        onClick={() => {
                                            void navigator.clipboard
                                                ?.writeText(mintedPersonalToken.token)
                                                .then(() =>
                                                    pushToast(t('settings.tokenCopied'), 'success'),
                                                );
                                        }}
                                    >
                                        {t('settings.tokenCopyBtn')}
                                    </Button>
                                </div>
                            </div>
                        ) : null}

                        <div className="flex flex-col gap-1.5 pt-2 border-t border-[var(--border-subtle)]/70">
                            {personalTokens.length === 0 ? (
                                <div className="text-xs text-[var(--text-muted)]">
                                    {t('settings.tokenListEmpty')}
                                </div>
                            ) : (
                                personalTokens.map(tok => (
                                    <div
                                        key={tok.id}
                                        data-testid={`self-token-row-${tok.id}`}
                                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--bg-canvas)] px-2.5 py-2 text-xs"
                                    >
                                        <div className="flex flex-col gap-0.5 min-w-0">
                                            <div className="flex flex-wrap items-center gap-1.5">
                                                <span className="font-medium text-[var(--text-primary)]">
                                                    {tok.device_name}
                                                </span>
                                                <Badge tone={tok.scope === 'sync' ? 'accent' : 'neutral'}>
                                                    {tok.scope}
                                                </Badge>
                                            </div>
                                            <span className="text-[11px] text-[var(--text-muted)]">
                                                {tok.scope === 'sync'
                                                    ? tok.platform
                                                    : tok.library_ids.length === 0
                                                      ? t('settings.tokenLibrariesAll')
                                                      : tok.library_ids
                                                            .map(
                                                                id =>
                                                                    tokenSourceLibraries.find(
                                                                        l => l.id === id,
                                                                    )?.name || id,
                                                            )
                                                            .join(', ')}
                                            </span>
                                        </div>
                                        <Button
                                            size="sm"
                                            variant="ghost"
                                            disabled={tokenBusy}
                                            onClick={() =>
                                                setRevokeTokenTarget({ sourceId: src.id, token: tok })
                                            }
                                            data-testid={`self-token-revoke-${tok.id}`}
                                            className="text-[var(--danger)]"
                                        >
                                            {t('settings.tokenRevokeBtn')}
                                        </Button>
                                    </div>
                                ))
                            )}
                        </div>
                    </div>
                ) : null}
            </div>
        );
    };

    const renderAddSourceWizard = (mode: 'catalog' | 'sync') => (
        <div
            data-testid={mode === 'sync' ? 'add-sync-wizard' : 'add-source-wizard'}
            className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-4 flex flex-col gap-3"
        >
            <div className="text-xs font-semibold text-[var(--text-primary)]">
                {mode === 'sync' ? t('settings.addSyncTitle') : t('settings.addSourceTitle')}
            </div>

            <Form
                onSubmit={e => void handleDiscover(e, mode)}
                className="flex flex-row flex-wrap sm:flex-nowrap gap-2"
            >
                <Input
                    type="url"
                    required
                    value={serverUrl}
                    onChange={e => setServerUrl(e.target.value)}
                    placeholder="https://books.example.com"
                    data-testid="source-url-input"
                    className="flex-1 min-w-[160px] h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
                <Button
                    type="submit"
                    variant="secondary"
                    disabled={busy || !serverUrl.trim()}
                    data-testid="source-discover-btn"
                    className="whitespace-nowrap"
                >
                    {t('settings.discoverBtn')}
                </Button>
            </Form>

            {discovered ? (
                <div
                    data-testid="source-discovered-panel"
                    className="flex flex-col gap-3 pt-3 border-t border-[var(--border-subtle)]"
                >
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-[var(--text-primary)]">
                            {t('settings.discoverSuccess', {
                                name: discovered.document.server.name,
                                software: discovered.document.server.software,
                                version: discovered.document.server.version,
                            })}
                        </span>
                        <Button
                            variant="plain"
                            onClick={resetWizard}
                            className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                            {t('common.cancel')}
                        </Button>
                    </div>

                    {availableAuthMethods.length === 0 ? (
                        <div
                            data-testid="source-role-unavailable-notice"
                            className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3 py-2 text-xs text-[var(--text-secondary)] leading-relaxed"
                        >
                            {mode === 'sync'
                                ? t('settings.noSyncAuthMethods')
                                : t('settings.noCatalogAuthMethods')}
                        </div>
                    ) : (
                        <>
                            {reconnectingSource ? (
                                <div className="rounded-lg bg-[var(--accent-soft)] px-2.5 py-1.5 text-xs text-[var(--accent)]">
                                    {t('settings.reconnectingSource', {
                                        name: reconnectingSource.name,
                                    })}
                                </div>
                            ) : duplicateSource ? (
                                <div
                                    data-testid="duplicate-source-notice"
                                    className="rounded-lg bg-[var(--danger-soft)] px-2.5 py-2 text-xs text-[var(--danger)] flex flex-wrap items-center justify-between gap-2"
                                >
                                    <span>
                                        {t('settings.duplicateSource', {
                                            name: duplicateSource.name,
                                        })}
                                    </span>
                                    <Button
                                        size="sm"
                                        variant="secondary"
                                        onClick={() => {
                                            setReconnectingSource(duplicateSource);
                                            setCustomName(duplicateSource.name);
                                            setPersistWeb(duplicateSource.persistWebSession);
                                        }}
                                    >
                                        {t('settings.switchToReconnect')}
                                    </Button>
                                </div>
                            ) : null}

                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                <label className="flex flex-col gap-1 text-xs">
                                    <span className="font-medium text-[var(--text-secondary)]">
                                        {t('settings.sourceName')}
                                    </span>
                                    <Input
                                        type="text"
                                        value={customName}
                                        onChange={e => setCustomName(e.target.value)}
                                        data-testid="source-name-input"
                                        className="h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                    />
                                </label>

                                {availableAuthMethods.length > 1 ? (
                                    <div className="flex flex-col gap-1 text-xs">
                                        <span className="font-medium text-[var(--text-secondary)]">
                                            {t('settings.authMethod')}
                                        </span>
                                        <Select<string>
                                            value={
                                                selectedAuthMethod
                                                    ? authMethodKey(selectedAuthMethod)
                                                    : selectedAuthKey
                                            }
                                            onChange={val => setSelectedAuthKey(val)}
                                            ariaLabel={t('settings.authMethod')}
                                            testId="source-auth-method-select"
                                            className="w-full bg-[var(--bg-surface)]"
                                            options={availableAuthMethods.map(m => ({
                                                value: authMethodKey(m),
                                                label: getAuthMethodDisplayLabel(m, t),
                                            }))}
                                        />
                                    </div>
                                ) : null}
                            </div>

                            {!isTauriRuntime() && selectedAuthType !== 'none' ? (
                                <label className="flex items-center justify-between gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
                                    <span>{t('settings.persistWeb')}</span>
                                    <Switch
                                        wrapLabel={false}
                                        checked={persistWeb}
                                        onChange={e => setPersistWeb(e.target.checked)}
                                    />
                                </label>
                            ) : null}

                            {selectedAuthMethod?.type === 'oauth2_pkce' ? (
                                <div className="flex flex-wrap items-center gap-2">
                                    <Button
                                        variant="primary"
                                        disabled={busy || Boolean(duplicateSource)}
                                        onClick={() => void handleStartOAuth(false)}
                                        data-testid="source-oauth-signin-btn"
                                    >
                                        {t('settings.oauthSignIn')}
                                    </Button>
                                </div>
                            ) : (
                                <Form
                                    onSubmit={e => void handleConnectNonOAuth(e)}
                                    className="flex flex-col gap-3"
                                >
                                    {selectedAuthType === 'pairing_token' ? (
                                        <>
                                            <label className="flex flex-col gap-1 text-xs">
                                                <span className="font-medium text-[var(--text-secondary)]">
                                                    {t('settings.deviceName')}
                                                </span>
                                                <Input
                                                    type="text"
                                                    required
                                                    value={deviceName}
                                                    onChange={e => setDeviceName(e.target.value)}
                                                    data-testid="source-device-name"
                                                    className="h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                                />
                                            </label>
                                            <label className="flex flex-col gap-1 text-xs">
                                                <span className="font-medium text-[var(--text-secondary)]">
                                                    {selectedAuthMethod?.scope === 'catalog'
                                                        ? t('settings.catalogPassword')
                                                        : selectedAuthMethod?.scope === 'sync'
                                                          ? t('settings.syncPassword')
                                                          : t('settings.masterSecret')}
                                                </span>
                                                <Input
                                                    type="password"
                                                    visibilityToggle={false}
                                                    required
                                                    value={masterSecret}
                                                    onChange={e => setMasterSecret(e.target.value)}
                                                    data-testid="source-pairing-secret"
                                                    className="h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                                />
                                            </label>
                                        </>
                                    ) : selectedAuthType === 'bearer_token' ? (
                                        <label className="flex flex-col gap-1 text-xs">
                                            <span className="font-medium text-[var(--text-secondary)]">
                                                {t('settings.bearerToken')}
                                            </span>
                                            <Input
                                                type="password"
                                                visibilityToggle={false}
                                                required
                                                value={bearerToken}
                                                onChange={e => setBearerToken(e.target.value)}
                                                data-testid="source-bearer-token"
                                                className="h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                            />
                                        </label>
                                    ) : (
                                        <div
                                            data-testid="source-public-catalog-hint"
                                            className="rounded-lg bg-[var(--bg-surface)] border border-[var(--border-subtle)] px-3 py-2 text-xs text-[var(--text-secondary)] leading-relaxed"
                                        >
                                            {t('settings.publicCatalogHint')}
                                        </div>
                                    )}

                                    <div className="flex justify-end">
                                        <Button
                                            type="submit"
                                            variant="primary"
                                            disabled={
                                                busy ||
                                                Boolean(duplicateSource) ||
                                                (selectedAuthType === 'pairing_token' &&
                                                    !masterSecret.trim()) ||
                                                (selectedAuthType === 'bearer_token' &&
                                                    !bearerToken.trim())
                                            }
                                            data-testid="source-connect-btn"
                                        >
                                            {reconnectingSource
                                                ? t('settings.reconnect')
                                                : selectedAuthType === 'none'
                                                  ? t('settings.connectPublicBtn')
                                                  : mode === 'sync'
                                                    ? t('settings.connectSyncBtn')
                                                    : t('settings.connectBtn')}
                                        </Button>
                                    </div>
                                </Form>
                            )}
                        </>
                    )}
                </div>
            ) : null}
        </div>
    );

    const shelfColumns: ShelfColumns = preferences.shelfColumns ?? 3;

    return (
        <>
            <div
                aria-hidden="true"
                data-state={isOpenState ? 'open' : 'closed'}
                className="or-settings-backdrop fixed inset-0 z-40 bg-[var(--bg-overlay)] pointer-events-none"
            />
            <div
                ref={dialog}
                tabIndex={-1}
                inert={!open}
                role="dialog"
                aria-modal="true"
                aria-label={t('settings.title')}
                data-testid="settings-modal"
                data-state={isOpenState ? 'open' : 'closed'}
                className={`or-settings-page fixed inset-0 z-40 flex flex-col bg-[var(--bg-canvas)] text-[var(--text-primary)] shadow-[var(--shadow-float)] ${open ? '' : 'pointer-events-none'}`}
            >
                {/* Sticky Top Header */}
                <header
                    className="shrink-0 bg-[var(--bg-surface)]/95 backdrop-blur-md border-b border-[var(--border-subtle)]"
                    style={{ paddingTop: 'var(--overlay-safe-top)' }}
                >
                    <div className="max-w-5xl mx-auto w-full h-14 px-3 sm:px-6 flex items-center justify-between gap-3">
                        <div className="flex items-center gap-2 min-w-0">
                            <Button
                                variant="plain"
                                onClick={onClose}
                                data-testid="settings-back-btn"
                                aria-label={t('common.back')}
                                className="inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-sm font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-elevated)] transition-colors cursor-pointer shrink-0"
                            >
                                <IconChevronLeft size={18} />
                                <span>{t('common.back')}</span>
                            </Button>
                            <span
                                aria-hidden="true"
                                className="h-4 w-px bg-[var(--border-subtle)] shrink-0"
                            />
                            <h2 className="text-base font-semibold tracking-tight text-[var(--text-primary)] m-0 truncate">
                                {t('settings.title')}
                            </h2>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                            {sync.pendingCount > 0 ? (
                                <Badge tone="accent">
                                    {t('settings.pendingCount', { count: sync.pendingCount })}
                                </Badge>
                            ) : null}
                            <span className="hidden sm:inline-flex items-center rounded-full bg-[var(--bg-elevated)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-muted)] tabular-nums">
                                v{APP_VERSION}
                            </span>
                        </div>
                    </div>
                </header>

                {/* Categorized Split Body (Single-Row Scrollable Tabs on Mobile / Left Sidebar on Desktop) */}
                <div className="flex-1 min-h-0 flex flex-col md:flex-row max-w-5xl mx-auto w-full">
                    <nav
                        aria-label={t('settings.title')}
                        data-testid="settings-category-tabs"
                        data-scroll-x="true"
                        className="shrink-0 flex flex-nowrap items-center overflow-x-auto or-no-scrollbar md:flex-col md:items-stretch md:overflow-visible md:w-60 gap-1.5 md:gap-1 px-3 py-2 md:p-4 border-b md:border-b-0 md:border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]/75"
                    >
                        {categories.map(cat => {
                            const active = activeCategory === cat.id;
                            return (
                                <button
                                    key={cat.id}
                                    type="button"
                                    data-testid={`settings-tab-${cat.id}`}
                                    aria-current={active ? 'page' : undefined}
                                    onClick={e => {
                                        handleSelectCategory(cat.id);
                                        e.currentTarget.scrollIntoView({
                                            inline: 'nearest',
                                            block: 'nearest',
                                            behavior: 'smooth',
                                        });
                                    }}
                                    className={`shrink-0 whitespace-nowrap flex items-center justify-center md:justify-between gap-1.5 md:gap-2 px-3 py-1.5 md:py-2.5 rounded-full md:rounded-xl text-xs sm:text-[13px] font-medium transition-colors cursor-pointer ${
                                        active
                                            ? 'bg-[var(--accent-soft)] text-[var(--accent)] ring-1 ring-inset ring-[var(--accent)]/25'
                                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                                    }`}
                                >
                                    <span className="flex items-center gap-1.5 md:gap-2">
                                        <span className="shrink-0">{cat.icon}</span>
                                        <span>{cat.label}</span>
                                    </span>
                                    {cat.badge !== undefined ? (
                                        <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] md:min-w-[20px] md:h-5 px-1 md:px-1.5 rounded-full bg-[var(--bg-surface)] text-[10px] font-semibold text-[var(--text-secondary)] border border-[var(--border-subtle)] tabular-nums">
                                            {cat.badge}
                                        </span>
                                    ) : null}
                                </button>
                            );
                        })}

                        <div className="hidden md:flex mt-auto pt-4 border-t border-[var(--border-subtle)] flex-col gap-0.5 px-2.5 text-[11px] text-[var(--text-muted)]">
                            <span className="font-semibold text-[var(--text-secondary)]">
                                {t('app.brand')}
                            </span>
                            <span className="tabular-nums">
                                {t('settings.aboutVersion')} v{APP_VERSION}
                            </span>
                        </div>
                    </nav>

                    <div
                        ref={contentScrollRef}
                        className="flex-1 min-w-0 overflow-y-auto px-4 sm:px-6 py-5"
                        style={{
                            paddingBottom: 'calc(2rem + var(--overlay-safe-bottom))',
                        }}
                    >
                        <div
                            key={activeCategory}
                            className="or-settings-content-enter max-w-2xl mx-auto flex flex-col gap-5"
                        >
                            {/* Category 1: Appearance & Shelf */}
                            {activeCategory === 'general' ? (
                                <>
                                    <SettingsCard
                                        title={t('settings.appearance')}
                                        testId="settings-general-appearance"
                                    >
                                        <div className="flex flex-col gap-4">
                                            <div className="flex flex-col gap-2">
                                                <span className="text-xs font-medium text-[var(--text-secondary)]">
                                                    {t('typo.theme')}
                                                </span>
                                                <Segmented<ThemeMode>
                                                    aria-label={t('typo.theme')}
                                                    value={preferences.theme}
                                                    onChange={theme =>
                                                        void updateReaderPreferences({ theme })
                                                    }
                                                    className="w-full"
                                                    options={[
                                                        {
                                                            value: 'light',
                                                            label: t('theme.light'),
                                                        },
                                                        {
                                                            value: 'sepia',
                                                            label: t('theme.sepia'),
                                                        },
                                                        {
                                                            value: 'dark',
                                                            label: t('theme.dark'),
                                                        },
                                                    ]}
                                                />
                                            </div>
                                            <div className="flex flex-col gap-2">
                                                <span className="text-xs font-medium text-[var(--text-secondary)]">
                                                    {t('settings.language')}
                                                </span>
                                                <Segmented<Locale>
                                                    aria-label={t('settings.language')}
                                                    value={locale}
                                                    onChange={setLocale}
                                                    className="w-full"
                                                    options={[
                                                        { value: 'zh-CN', label: '简体中文' },
                                                        { value: 'en', label: 'English' },
                                                    ]}
                                                />
                                            </div>
                                        </div>
                                    </SettingsCard>

                                    <SettingsCard
                                        title={t('settings.shelfDensityTitle')}
                                        testId="settings-shelf-columns"
                                    >
                                        <p className="text-xs text-[var(--text-secondary)] m-0 leading-relaxed">
                                            {t('settings.shelfDensityHint')}
                                        </p>
                                        <Segmented<'2' | '3' | '4'>
                                            aria-label={t('settings.shelfDensityTitle')}
                                            value={String(shelfColumns) as '2' | '3' | '4'}
                                            onChange={cols =>
                                                void updateReaderPreferences({
                                                    shelfColumns: Number(cols) as ShelfColumns,
                                                })
                                            }
                                            className="w-full"
                                            options={[
                                                {
                                                    value: '2',
                                                    label: t('settings.shelfColsOption', { n: 2 }),
                                                },
                                                {
                                                    value: '3',
                                                    label: t('settings.shelfColsOption', { n: 3 }),
                                                },
                                                {
                                                    value: '4',
                                                    label: t('settings.shelfColsOption', { n: 4 }),
                                                },
                                            ]}
                                        />
                                        <div
                                            aria-hidden="true"
                                            className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3"
                                        >
                                            <div
                                                className="grid gap-2"
                                                style={{
                                                    gridTemplateColumns: `repeat(${shelfColumns}, minmax(0, 1fr))`,
                                                }}
                                            >
                                                {Array.from({ length: shelfColumns }).map((_, i) => (
                                                    <div
                                                        key={i}
                                                        className="flex flex-col gap-1.5"
                                                    >
                                                        <div className="aspect-[2/3] max-h-16 rounded-md bg-[var(--accent-soft)] border border-[var(--accent)]/25" />
                                                        <div className="h-1.5 w-3/4 rounded-full bg-[var(--border-strong)]/60" />
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    </SettingsCard>
                                </>
                            ) : null}

                            {/* Category 2: Reading Preferences */}
                            {activeCategory === 'reading' ? (
                                <>
                                    <SettingsCard
                                        title={t('settings.readingQuickTitle')}
                                        testId="settings-reading-quick-section"
                                        trailing={
                                            <Button
                                                size="sm"
                                                variant="ghost"
                                                data-testid="settings-reset-reading-defaults-btn"
                                                onClick={() =>
                                                    void resetReaderPreferencesToDefaults().then(
                                                        () =>
                                                            pushToast(
                                                                t('typo.resetDefaultsDone'),
                                                                'info',
                                                            ),
                                                    )
                                                }
                                            >
                                                {t('typo.resetDefaults')}
                                            </Button>
                                        }
                                    >
                                        <div className="flex flex-col gap-3">
                                            <div className="flex flex-col gap-1.5">
                                                <span className="text-xs font-medium text-[var(--text-secondary)]">
                                                    {t('typo.theme')}
                                                </span>
                                                <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                                                    {READER_THEME_ORDER.map(presetId => {
                                                        const pal = READER_THEME_PRESETS[presetId];
                                                        const active =
                                                            !preferences.useCustomColors &&
                                                            preferences.readerTheme === presetId;
                                                        return (
                                                            <button
                                                                key={presetId}
                                                                type="button"
                                                                data-testid={`settings-reader-theme-${presetId}`}
                                                                onClick={() =>
                                                                    void updateReaderPreferences({
                                                                        readerTheme: presetId,
                                                                        useCustomColors: false,
                                                                    })
                                                                }
                                                                style={{
                                                                    backgroundColor: pal.bg,
                                                                    color: pal.text,
                                                                }}
                                                                className={`py-2 px-2 rounded-xl border text-xs font-medium transition-all cursor-pointer ${
                                                                    active
                                                                        ? 'ring-2 ring-[var(--accent)] border-transparent'
                                                                        : 'border-[var(--border-subtle)]'
                                                                }`}
                                                            >
                                                                <span className="block truncate">
                                                                    {t(
                                                                        READER_THEME_LABEL_KEYS[
                                                                            presetId
                                                                        ],
                                                                    )}
                                                                </span>
                                                            </button>
                                                        );
                                                    })}
                                                </div>
                                            </div>

                                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                                <label className="flex flex-col gap-1 text-xs">
                                                    <div className="flex justify-between text-[var(--text-secondary)]">
                                                        <span>{t('typo.fontSize')}</span>
                                                        <span className="font-mono tabular-nums">
                                                            {preferences.fontSize}px
                                                        </span>
                                                    </div>
                                                    <Slider
                                                        nativeAppearance
                                                        min={12}
                                                        max={36}
                                                        step={1}
                                                        value={preferences.fontSize}
                                                        onChange={e =>
                                                            void updateReaderPreferences(
                                                                { fontSize: Number(e.target.value) },
                                                                { deferPersist: true },
                                                            )
                                                        }
                                                        className="accent-[var(--accent)]"
                                                    />
                                                </label>

                                                <label className="flex flex-col gap-1 text-xs">
                                                    <div className="flex justify-between text-[var(--text-secondary)]">
                                                        <span>{t('typo.lineHeight')}</span>
                                                        <span className="font-mono tabular-nums">
                                                            {preferences.lineHeight.toFixed(2)}
                                                        </span>
                                                    </div>
                                                    <Slider
                                                        nativeAppearance
                                                        min={1.2}
                                                        max={2.6}
                                                        step={0.05}
                                                        value={preferences.lineHeight}
                                                        onChange={e =>
                                                            void updateReaderPreferences(
                                                                {
                                                                    lineHeight: Number(
                                                                        e.target.value,
                                                                    ),
                                                                },
                                                                { deferPersist: true },
                                                            )
                                                        }
                                                        className="accent-[var(--accent)]"
                                                    />
                                                </label>
                                            </div>

                                            <div className="flex flex-col gap-2 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] px-3 py-2.5">
                                                <label className="flex items-center justify-between gap-3 cursor-pointer">
                                                    <span className="text-xs font-medium text-[var(--text-primary)]">
                                                        {t('typo.eyeCareTitle')}
                                                    </span>
                                                    <Switch
                                                        wrapLabel={false}
                                                        checked={preferences.eyeCareEnabled}
                                                        data-testid="settings-toggle-eye-care"
                                                        onChange={e =>
                                                            void updateReaderPreferences({
                                                                eyeCareEnabled: e.target.checked,
                                                            })
                                                        }
                                                    />
                                                </label>
                                                {preferences.eyeCareEnabled ? (
                                                    <label className="flex flex-col gap-1 text-xs">
                                                        <div className="flex justify-between text-[var(--text-secondary)]">
                                                            <span>{t('typo.eyeCareIntensity')}</span>
                                                            <span className="font-mono tabular-nums">
                                                                {Math.round(
                                                                    preferences.eyeCareIntensity *
                                                                        100,
                                                                )}
                                                                %
                                                            </span>
                                                        </div>
                                                        <Slider
                                                            nativeAppearance
                                                            min={0.1}
                                                            max={0.65}
                                                            step={0.02}
                                                            value={preferences.eyeCareIntensity}
                                                            onChange={e =>
                                                                void updateReaderPreferences(
                                                                    {
                                                                        eyeCareIntensity: Number(
                                                                            e.target.value,
                                                                        ),
                                                                    },
                                                                    { deferPersist: true },
                                                                )
                                                            }
                                                            className="accent-[var(--accent)]"
                                                        />
                                                    </label>
                                                ) : null}
                                            </div>
                                        </div>
                                    </SettingsCard>

                                    <SettingsCard
                                        title={t('settings.readingTitle')}
                                        testId="settings-reading-section"
                                    >
                                        <div className="flex flex-col gap-2">
                                            <span className="text-xs font-medium text-[var(--text-secondary)]">
                                                {t('typo.mode')}
                                            </span>
                                            <Segmented<'paginated' | 'scroll'>
                                                aria-label={t('typo.mode')}
                                                value={
                                                    preferences.paginationMode === 'scroll'
                                                        ? 'scroll'
                                                        : 'paginated'
                                                }
                                                onChange={mode =>
                                                    void updateReaderPreferences({
                                                        paginationMode:
                                                            mode === 'scroll'
                                                                ? 'scroll'
                                                                : preferences.paginationMode ===
                                                                    'paginated-double'
                                                                  ? 'paginated-double'
                                                                  : 'paginated-single',
                                                    })
                                                }
                                                className="w-full"
                                                options={[
                                                    {
                                                        value: 'paginated',
                                                        label: t('typo.modePaginated'),
                                                    },
                                                    { value: 'scroll', label: t('typo.modeScroll') },
                                                ]}
                                            />
                                            {preferences.paginationMode !== 'scroll' ? (
                                                <label className="flex items-start justify-between gap-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] px-3 py-2.5 cursor-pointer">
                                                    <div className="min-w-0 flex-1">
                                                        <div className="text-xs font-medium text-[var(--text-primary)]">
                                                            {t('typo.wideDoubleCol')}
                                                        </div>
                                                        <div className="text-[11px] text-[var(--text-muted)] mt-0.5 leading-snug">
                                                            {t('typo.wideDoubleColHint')}
                                                        </div>
                                                    </div>
                                                    <Switch
                                                        wrapLabel={false}
                                                        checked={
                                                            preferences.paginationMode ===
                                                            'paginated-double'
                                                        }
                                                        data-testid="settings-toggle-wide-double-column"
                                                        onChange={e =>
                                                            void updateReaderPreferences({
                                                                paginationMode: e.target.checked
                                                                    ? 'paginated-double'
                                                                    : 'paginated-single',
                                                            })
                                                        }
                                                        className="mt-0.5 shrink-0"
                                                    />
                                                </label>
                                            ) : null}
                                        </div>
                                        <div className="pt-2 border-t border-[var(--border-subtle)]">
                                            <ReaderDisplaySettingsPanel
                                                preferences={preferences}
                                                onUpdate={patch => void updateReaderPreferences(patch)}
                                            />
                                        </div>
                                    </SettingsCard>
                                </>
                            ) : null}

                            {/* Category 3: Online Bookstores (Catalog Sources Only) */}
                            {activeCategory === 'sources' ? (
                                <SettingsCard
                                    title={t('settings.sourcesTitle')}
                                    trailing={<Badge>{catalogSources.length}</Badge>}
                                >
                                    {catalogSources.length === 0 ? (
                                        <div className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-4 text-xs text-[var(--text-secondary)] leading-relaxed">
                                            {t('settings.sourcesEmpty')}
                                        </div>
                                    ) : (
                                        <div
                                            data-testid="settings-sources-list"
                                            className="flex flex-col gap-2.5"
                                        >
                                            {catalogSources.map(src =>
                                                renderSourceCard(src, 'catalog'),
                                            )}
                                        </div>
                                    )}

                                    {oauthWaiting ? (
                                        <div
                                            data-testid="oauth-waiting-banner"
                                            className="rounded-xl bg-[var(--accent-soft)] border border-[var(--accent)]/30 p-3 flex flex-wrap items-center justify-between gap-3 text-xs"
                                        >
                                            <span className="text-[var(--text-primary)] font-medium min-w-0 flex-1">
                                                {t('settings.oauthWaiting')}
                                            </span>
                                            <Button
                                                size="sm"
                                                variant="secondary"
                                                onClick={() => void handleCancelOAuth()}
                                                data-testid="cancel-oauth-btn"
                                            >
                                                {t('settings.cancelOAuth')}
                                            </Button>
                                        </div>
                                    ) : null}

                                    {renderAddSourceWizard('catalog')}
                                </SettingsCard>
                            ) : null}

                            {/* Category 4: Reading State Sync (Dedicated Sync Servers + WebDAV / Google Drive) */}
                            {activeCategory === 'sync' ? (
                                <>
                                    <SettingsCard
                                        title={t('settings.syncTitle')}
                                        testId="settings-sync-section"
                                        trailing={
                                            <Badge
                                                tone={sync.pendingCount > 0 ? 'accent' : 'neutral'}
                                            >
                                                {t('settings.pendingCount', {
                                                    count: sync.pendingCount,
                                                })}
                                            </Badge>
                                        }
                                    >
                                        {syncSources.length === 0 ? (
                                            <div className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-4 text-xs text-[var(--text-secondary)] leading-relaxed">
                                                {t('settings.syncSourcesEmpty')}
                                            </div>
                                        ) : (
                                            <div
                                                data-testid="settings-sync-sources-list"
                                                className="flex flex-col gap-2.5"
                                            >
                                                {syncSources.map(src =>
                                                    renderSourceCard(src, 'sync'),
                                                )}
                                            </div>
                                        )}

                                        {syncCapableSources.length > 0 ? (
                                            <div className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-4 flex flex-col gap-3">
                                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                                    <div className="flex flex-col gap-1 text-xs">
                                                        <span className="font-medium text-[var(--text-secondary)]">
                                                            {t('settings.syncSourceSelect')}
                                                        </span>
                                                        <Select
                                                            value={sync.activeSyncSourceId ?? ''}
                                                            onChange={val =>
                                                                void setActiveSyncSource(
                                                                    val || null,
                                                                )
                                                            }
                                                            ariaLabel={t(
                                                                'settings.syncSourceSelect',
                                                            )}
                                                            testId="settings-sync-source-select"
                                                            className="w-full bg-[var(--bg-surface)]"
                                                            options={[
                                                                {
                                                                    value: '',
                                                                    label: t('settings.syncNone'),
                                                                },
                                                                ...syncCapableSources.map(src => ({
                                                                    value: src.id,
                                                                    label: src.name,
                                                                })),
                                                            ]}
                                                        />
                                                    </div>

                                                    <label className="flex flex-col gap-1 text-xs">
                                                        <span className="font-medium text-[var(--text-secondary)]">
                                                            {t('settings.deviceName')}
                                                        </span>
                                                        <Input
                                                            type="text"
                                                            value={syncDeviceNameDraft}
                                                            onChange={e =>
                                                                setSyncDeviceNameDraft(
                                                                    e.target.value,
                                                                )
                                                            }
                                                            onBlur={() =>
                                                                void handleCommitSyncDeviceName()
                                                            }
                                                            onKeyDown={e => {
                                                                if (
                                                                    e.key === 'Enter' &&
                                                                    !e.nativeEvent.isComposing &&
                                                                    e.keyCode !== 229
                                                                ) {
                                                                    e.currentTarget.blur();
                                                                }
                                                            }}
                                                            data-testid="settings-device-name-input"
                                                            className="h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                                        />
                                                    </label>
                                                </div>

                                                <div className="text-xs text-[var(--text-muted)]">
                                                    {sync.lastSyncAt
                                                        ? t('settings.lastSync', {
                                                              time: new Date(
                                                                  sync.lastSyncAt,
                                                              ).toLocaleTimeString(),
                                                              seq: sync.lastSeq,
                                                          })
                                                        : t('settings.neverSynced')}
                                                </div>

                                                {sync.lastError ? (
                                                    <div
                                                        role="alert"
                                                        data-testid="sync-error-banner"
                                                        className="rounded-lg bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--danger)] flex flex-wrap items-center justify-between gap-2"
                                                    >
                                                        <span className="min-w-0 flex-1 break-words">
                                                            {t('settings.syncErrorBanner', {
                                                                error: sync.lastError,
                                                            })}
                                                        </span>
                                                        <Button
                                                            size="sm"
                                                            variant="secondary"
                                                            disabled={busy || sync.syncing}
                                                            onClick={() => void handleSyncNow()}
                                                            data-testid="sync-error-retry-btn"
                                                        >
                                                            {t('common.retry')}
                                                        </Button>
                                                    </div>
                                                ) : null}

                                                <label className="flex items-center justify-between gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
                                                    <span>{t('settings.autoSync')}</span>
                                                    <Switch
                                                        wrapLabel={false}
                                                        checked={sync.autoSync}
                                                        onChange={e =>
                                                            void updateSyncPreferences({
                                                                autoSync: e.target.checked,
                                                            })
                                                        }
                                                    />
                                                </label>

                                                <div className="flex items-center gap-2">
                                                    <Button
                                                        variant="primary"
                                                        size="sm"
                                                        onClick={() => void handleSyncNow()}
                                                        disabled={
                                                            busy ||
                                                            sync.syncing ||
                                                            !sync.activeSyncSourceId
                                                        }
                                                        data-testid="settings-sync-now-btn"
                                                    >
                                                        <IconSync size={14} />
                                                        {t('settings.syncNow')}
                                                    </Button>
                                                </div>
                                            </div>
                                        ) : null}

                                        {oauthWaiting ? (
                                            <div
                                                data-testid="oauth-waiting-banner"
                                                className="rounded-xl bg-[var(--accent-soft)] border border-[var(--accent)]/30 p-3 flex flex-wrap items-center justify-between gap-3 text-xs"
                                            >
                                                <span className="text-[var(--text-primary)] font-medium min-w-0 flex-1">
                                                    {t('settings.oauthWaiting')}
                                                </span>
                                                <Button
                                                    size="sm"
                                                    variant="secondary"
                                                    onClick={() => void handleCancelOAuth()}
                                                    data-testid="cancel-oauth-btn"
                                                >
                                                    {t('settings.cancelOAuth')}
                                                </Button>
                                            </div>
                                        ) : null}

                                        {renderAddSourceWizard('sync')}
                                    </SettingsCard>

                                    {/* Third-Party Cloud Sync (Google Drive / WebDAV) */}
                                    <Card className="rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] shadow-[var(--shadow-card)] p-4 sm:p-5">
                                        <CloudSyncSection />
                                    </Card>
                                </>
                            ) : null}

                            {/* Category 4: Backup, Storage & About */}
                            {activeCategory === 'data' ? (
                                <>
                                    <SettingsCard
                                        title={t('settings.backupTitle')}
                                        testId="settings-backup-section"
                                    >
                                        <p className="text-xs text-[var(--text-secondary)] m-0 leading-relaxed">
                                            {t('settings.backupDesc')}
                                        </p>
                                        <input
                                            ref={backupInputRef}
                                            type="file"
                                            accept={
                                                isAndroidRuntime()
                                                    ? undefined
                                                    : '.json,application/json'
                                            }
                                            className="hidden"
                                            onChange={e => {
                                                const file = e.target.files?.[0];
                                                e.target.value = '';
                                                void handleSelectBackupFile(file);
                                            }}
                                        />
                                        <div className="flex flex-wrap items-center gap-2">
                                            <Button
                                                size="sm"
                                                variant="secondary"
                                                disabled={busy}
                                                onClick={() => void handleExportBackup()}
                                                data-testid="settings-backup-export-btn"
                                            >
                                                <IconDownload size={14} />
                                                {t('settings.backupExport')}
                                            </Button>
                                            <Button
                                                size="sm"
                                                variant="secondary"
                                                disabled={busy}
                                                onClick={() => backupInputRef.current?.click()}
                                                data-testid="settings-backup-import-btn"
                                            >
                                                <IconUpload size={14} />
                                                {t('settings.backupImport')}
                                            </Button>
                                        </div>
                                    </SettingsCard>

                                    <SettingsCard
                                        title={t('settings.storageTitle')}
                                        testId="settings-storage-section"
                                    >
                                        <div className="flex flex-col gap-2.5 text-xs">
                                            {storageSummary ? (
                                                <>
                                                    <div className="text-[var(--text-primary)] font-medium">
                                                        {t('settings.storageSummary', {
                                                            total: storageSummary.totalLocalBooks,
                                                            cached: storageSummary.cachedPayloadBooks,
                                                            cachedSize: formatBytes(
                                                                storageSummary.cachedBytes,
                                                            ),
                                                        })}
                                                    </div>
                                                    {storageSummary.quotaUsageBytes !== null &&
                                                    storageSummary.quotaLimitBytes !== null ? (
                                                        <div className="text-[var(--text-muted)]">
                                                            {t('settings.storageQuota', {
                                                                used: formatBytes(
                                                                    storageSummary.quotaUsageBytes,
                                                                ),
                                                                quota: formatBytes(
                                                                    storageSummary.quotaLimitBytes,
                                                                ),
                                                            })}
                                                        </div>
                                                    ) : null}
                                                    <div className="text-[var(--text-secondary)] leading-relaxed">
                                                        {storageSummary.evictableCloudBooks > 0
                                                            ? t('settings.storageEvictable', {
                                                                  count: storageSummary.evictableCloudBooks,
                                                                  size: formatBytes(
                                                                      storageSummary.evictableCloudBytes,
                                                                  ),
                                                              })
                                                            : t('settings.storageNoEvictable')}
                                                    </div>
                                                    <div className="pt-1">
                                                        <Button
                                                            size="sm"
                                                            variant="secondary"
                                                            disabled={
                                                                busy ||
                                                                storageSummary.evictableCloudBooks ===
                                                                    0
                                                            }
                                                            onClick={() =>
                                                                setConfirmClearCache(true)
                                                            }
                                                            data-testid="settings-clear-cloud-cache-btn"
                                                        >
                                                            <IconTrash size={14} />
                                                            {t('settings.clearCloudCache')}
                                                        </Button>
                                                    </div>
                                                </>
                                            ) : (
                                                <div className="text-[var(--text-muted)]">
                                                    {t('common.loading')}
                                                </div>
                                            )}
                                        </div>
                                    </SettingsCard>

                                    <SettingsCard
                                        title={t('settings.aboutTitle')}
                                        testId="settings-about-section"
                                        trailing={<Badge tone="accent">v{APP_VERSION}</Badge>}
                                    >
                                        <div className="flex flex-col gap-3">
                                            <div className="min-w-0">
                                                <div className="text-sm font-semibold text-[var(--text-primary)]">
                                                    {t('app.brand')}
                                                </div>
                                                <div className="text-xs text-[var(--text-muted)] mt-0.5 truncate">
                                                    {t('app.subtitle')} · com.crackrammer.omnireader
                                                </div>
                                            </div>

                                            <div className="flex flex-wrap items-center gap-2">
                                                <Button
                                                    size="sm"
                                                    variant="secondary"
                                                    disabled={checkingUpdate}
                                                    onClick={() => void handleCheckUpdates()}
                                                    data-testid="check-updates-btn"
                                                >
                                                    <IconSync
                                                        size={14}
                                                        className={
                                                            checkingUpdate ? 'animate-spin' : ''
                                                        }
                                                    />
                                                    {checkingUpdate
                                                        ? t('settings.checkingUpdates')
                                                        : t('settings.checkUpdates')}
                                                </Button>
                                                <Button
                                                    size="sm"
                                                    variant="secondary"
                                                    onClick={() =>
                                                        void handleOpenReleases(RELEASES_PAGE_URL)
                                                    }
                                                    data-testid="open-releases-btn"
                                                >
                                                    <IconGlobe size={14} />
                                                    {t('settings.viewReleases')}
                                                </Button>
                                            </div>

                                            {updateResult ? (
                                                <div
                                                    data-testid="update-check-result"
                                                    data-update-status={updateResult.status}
                                                    className={
                                                        updateResult.status === 'update-available'
                                                            ? 'rounded-xl border border-[var(--accent)]/40 bg-[var(--accent-soft)] p-3 flex flex-col gap-2 text-xs'
                                                            : 'rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3 flex items-center justify-between gap-2 text-xs'
                                                    }
                                                >
                                                    {updateResult.status === 'update-available' ? (
                                                        <>
                                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                                                <span className="font-semibold text-[var(--text-primary)]">
                                                                    {t('settings.updateAvailable', {
                                                                        version:
                                                                            updateResult.latestVersion,
                                                                    })}
                                                                </span>
                                                                {updateResult.publishedAt ? (
                                                                    <span className="text-[11px] text-[var(--text-muted)]">
                                                                        {t(
                                                                            'settings.updatePublishedAt',
                                                                            {
                                                                                date: new Date(
                                                                                    updateResult.publishedAt,
                                                                                ).toLocaleDateString(),
                                                                            },
                                                                        )}
                                                                    </span>
                                                                ) : null}
                                                            </div>
                                                            {updateResult.notesPreview ? (
                                                                <p className="m-0 text-[var(--text-secondary)] whitespace-pre-line leading-relaxed">
                                                                    {updateResult.notesPreview}
                                                                </p>
                                                            ) : null}
                                                            <div className="pt-0.5">
                                                                <Button
                                                                    size="sm"
                                                                    variant="primary"
                                                                    onClick={() =>
                                                                        void handleOpenReleases(
                                                                            updateResult.releaseUrl,
                                                                        )
                                                                    }
                                                                    data-testid="download-update-btn"
                                                                >
                                                                    <IconDownload size={14} />
                                                                    {t('settings.openReleaseNotes')}
                                                                </Button>
                                                            </div>
                                                        </>
                                                    ) : (
                                                        <>
                                                            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                                                                <IconCheck
                                                                    size={14}
                                                                    className="text-[var(--accent)] shrink-0"
                                                                />
                                                                {t('settings.updateUpToDate', {
                                                                    version:
                                                                        updateResult.currentVersion,
                                                                })}
                                                            </span>
                                                            <Button
                                                                variant="plain"
                                                                onClick={() =>
                                                                    void handleOpenReleases(
                                                                        updateResult.releaseUrl,
                                                                    )
                                                                }
                                                                className="text-[var(--accent)] hover:underline cursor-pointer shrink-0"
                                                            >
                                                                {t('settings.viewReleases')}
                                                            </Button>
                                                        </>
                                                    )}
                                                </div>
                                            ) : null}

                                            {updateError ? (
                                                <div
                                                    data-testid="update-check-error"
                                                    className="text-xs text-[var(--danger)]"
                                                >
                                                    {t('settings.updateCheckFailed', {
                                                        reason: updateError,
                                                    })}
                                                </div>
                                            ) : null}
                                        </div>
                                    </SettingsCard>
                                </>
                            ) : null}
                        </div>
                    </div>
                </div>
            </div>

            <ConfirmDialog
                open={Boolean(removeTarget)}
                title={t('settings.removeSource')}
                message={t('settings.removeSourceConfirm', {
                    name: removeTarget?.name ?? '',
                })}
                busy={busy}
                onCancel={() => setRemoveTarget(null)}
                onConfirm={async () => {
                    if (!removeTarget) return;
                    setBusy(true);
                    try {
                        await removeBookSource(removeTarget.id);
                        setRemoveTarget(null);
                    } catch (err) {
                        pushToast(err instanceof Error ? err.message : 'Disconnect failed', 'error');
                    } finally {
                        setBusy(false);
                    }
                }}
            />

            <ConfirmDialog
                open={Boolean(revokeTokenTarget)}
                title={t('settings.tokenRevokeBtn')}
                message={t('settings.revokeSessionConfirm', {
                    device: revokeTokenTarget?.token.device_name ?? '',
                })}
                busy={tokenBusy}
                onCancel={() => setRevokeTokenTarget(null)}
                onConfirm={async () => {
                    if (!revokeTokenTarget) return;
                    const { sourceId, token } = revokeTokenTarget;
                    await handleRevokePersonalToken(sourceId, token.id);
                    setRevokeTokenTarget(null);
                }}
            />

            <Modal
                open={Boolean(pendingBackup)}
                onClose={() => {
                    if (!busy) setPendingBackup(null);
                }}
                busy={busy}
                title={t('settings.backupPreviewTitle')}
                testId="backup-preview-modal"
            >
                {pendingBackup ? (
                    <div className="flex flex-col gap-4">
                        <p className="text-sm text-[var(--text-secondary)] m-0 leading-relaxed">
                            {t('settings.backupPreviewSummary', {
                                time: pendingBackup.exportedAt
                                    ? new Date(pendingBackup.exportedAt).toLocaleString()
                                    : '—',
                                collections: pendingBackup.collections,
                                progress: pendingBackup.progress,
                                annotations: pendingBackup.annotations,
                                sessions: pendingBackup.sessions,
                            })}
                        </p>
                        <div className="flex flex-wrap items-center justify-end gap-2">
                            <Button
                                size="sm"
                                variant="ghost"
                                disabled={busy}
                                onClick={() => setPendingBackup(null)}
                            >
                                {t('common.cancel')}
                            </Button>
                            <Button
                                size="sm"
                                variant="danger"
                                disabled={busy}
                                data-testid="backup-confirm-force-btn"
                                onClick={() => void handleConfirmImportBackup(true)}
                            >
                                {t('settings.backupModeForce')}
                            </Button>
                            <Button
                                size="sm"
                                variant="primary"
                                disabled={busy}
                                data-testid="backup-confirm-merge-btn"
                                onClick={() => void handleConfirmImportBackup(false)}
                            >
                                {t('settings.backupModeMerge')}
                            </Button>
                        </div>
                    </div>
                ) : null}
            </Modal>

            <ConfirmDialog
                open={confirmClearCache}
                title={t('settings.clearCloudCache')}
                message={t('settings.clearCloudCacheConfirm', {
                    count: storageSummary?.evictableCloudBooks ?? 0,
                    size: formatBytes(storageSummary?.evictableCloudBytes ?? 0),
                })}
                busy={busy}
                onCancel={() => setConfirmClearCache(false)}
                onConfirm={handleClearCloudCaches}
            />
        </>
    );
}
