import { handleBack } from '@crackrammer/prism-design-react';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from './components/ui/Button.tsx';
import { ControlsProvider } from './components/ui/ControlsProvider.tsx';
import { consumeSelectBack } from './components/ui/selectBack.ts';
import { ToastViewport } from './components/ui/Toast.tsx';
import { AppShell } from './components/workspace/AppShell.tsx';
import { DeskView } from './components/workspace/DeskView.tsx';
import type { SettingsCategory } from './components/workspace/SettingsModal.tsx';
import { translate } from './i18n/index.ts';
import { providerRegistry } from './providers/registry.ts';
import { isAndroidRuntime, isTauriRuntime } from './providers/runtime.ts';
import { onDatabaseBlocked } from './storage/db.ts';
import { shallowEqual, useStore } from './stores/createStore.ts';
import {
    computeUnifiedBooks,
    hydrateLocalLibrary,
    libraryStore,
    refreshAllRemoteCatalogs,
    setActiveWorkspaceTab,
    setLibrarySourceFilter,
} from './stores/libraryStore.ts';
import {
    closeReader,
    hydrateReaderStore,
    openBookInReader,
    readerStore,
    startReadingLifecycle,
} from './stores/readerStore.ts';
import { hydrateReadingStats } from './stores/statsStore.ts';
import {
    completeWebOAuthCallbackIfPresent,
    hydrateSyncStore,
    startBackgroundSyncLifecycle,
    syncStore,
    syncNow,
} from './stores/syncStore.ts';
import { pushToast } from './stores/toastStore.ts';
import { syncAndroidSystemBars } from './services/deviceStatus.ts';
import type { CollectionRecord, UnifiedBookItem, WorkspaceTab } from './types/index.ts';
import { type AppRoute, parseAppHash, syncRouteToHistory } from './utils/appRouter.ts';
import { buildImportedFontFaceCss } from './utils/readerCss.ts';

function availableTab(tab: WorkspaceTab): WorkspaceTab {
    if (tab !== 'library') return tab;
    return syncStore.getState().sources.some(s => s.enabled && s.grantedCapabilities.includes('catalog.read'))
        ? 'library' : 'shelf';
}

type RouteReadiness = 'local' | 'sources' | 'catalog';

// Return false only while startup may still make this destination available.
function restoreHistoryRoute(route: AppRoute | null, ready: RouteReadiness): boolean {
    const current = readerStore.getState().activeBookId;
    if (route?.kind === 'tab' && route.tab === 'library' && ready === 'local') return false;
    if (route?.kind === 'read') {
        const exists = computeUnifiedBooks(libraryStore.getState()).some(
            book => book.id === route.bookId && (book.hasLocalPayload || book.hasRemoteCopy),
        );
        if (exists || current === route.bookId) {
            syncRouteToHistory(route, 'replace');
            if (current !== route.bookId) void openBookInReader(route.bookId);
            return true;
        }
        if (ready !== 'catalog') return false;
    }

    // Normalize inaccessible entries in place so Back can move past them.
    const tab = availableTab(route?.kind === 'tab' ? route.tab :
        route?.kind === 'read' ? libraryStore.getState().activeTab : 'desk');
    syncRouteToHistory({ kind: 'tab', tab }, 'replace');
    if (current) void closeReader();
    if (libraryStore.getState().activeTab !== tab) setActiveWorkspaceTab(tab);
    return true;
}

function recordNavigation(route: AppRoute) {
    // Native Android Back must dismiss the top layer before leaving the WebView.
    syncRouteToHistory(route, isTauriRuntime() && isAndroidRuntime() ? 'replace' : 'push');
}

function navigateToTab(tab: WorkspaceTab) {
    // Re-selecting the visible tab also cancels a still-pending remote link.
    recordNavigation({ kind: 'tab', tab });
    setActiveWorkspaceTab(tab);
}

const ReaderWorkspace = lazy(() =>
    import('./components/reader/ReaderWorkspace.tsx').then(m => ({ default: m.ReaderWorkspace })),
);
const ShelfView = lazy(() =>
    import('./components/workspace/ShelfView.tsx').then(m => ({ default: m.ShelfView })),
);
const LibraryCatalogView = lazy(() =>
    import('./components/workspace/LibraryCatalogView.tsx').then(m => ({
        default: m.LibraryCatalogView,
    })),
);
const NotesHubView = lazy(() =>
    import('./components/workspace/NotesHubView.tsx').then(m => ({ default: m.NotesHubView })),
);
const StatsView = lazy(() =>
    import('./components/workspace/StatsView.tsx').then(m => ({ default: m.StatsView })),
);
const SettingsModal = lazy(() =>
    import('./components/workspace/SettingsModal.tsx').then(m => ({ default: m.SettingsModal })),
);
const BookDetailDrawer = lazy(() =>
    import('./components/workspace/BookDetailDrawer.tsx').then(m => ({
        default: m.BookDetailDrawer,
    })),
);
const CollectionModal = lazy(() =>
    import('./components/workspace/CollectionModal.tsx').then(m => ({
        default: m.CollectionModal,
    })),
);

type LibraryStartup = 'opening' | 'blocked' | 'newer' | 'failed' | 'ready';

function LibraryNotice({ state }: { state: Exclude<LibraryStartup, 'ready'> }) {
    // The saved language can itself be inside the inaccessible database.
    const language = navigator.language.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
    const blocked = state === 'blocked';
    const linux = isTauriRuntime() && !isAndroidRuntime() && /Linux/i.test(navigator.userAgent);
    return (
        <main
            className="h-full flex overflow-auto bg-[var(--bg-canvas)] p-5 text-[var(--text-primary)]"
            lang={language}
            onDragOver={event => event.preventDefault()}
            onDrop={event => event.preventDefault()}
        >
            {state === 'opening' ? (
                <p role="status" className="m-auto text-sm text-[var(--text-muted)]">
                    {translate(language, 'startup.opening')}
                </p>
            ) : (
                <section
                    className="m-auto w-full max-w-md space-y-4 rounded-2xl bg-[var(--bg-surface)] p-6 text-sm leading-relaxed"
                    role={blocked ? 'status' : 'alert'}
                    data-testid={blocked ? 'library-open-blocked' : 'library-open-error'}
                >
                    <h1 className="text-lg font-semibold">
                        {translate(language, blocked ? 'startup.blocked' : 'startup.failed')}
                    </h1>
                    <p>{translate(language, blocked ? 'startup.closeOthers' :
                        state === 'newer' ? 'startup.newer' : 'startup.recover')}</p>
                    {!blocked && linux && <p>{translate(language, 'startup.linux')}</p>}
                    {!blocked && (
                        <Button variant="primary" onClick={() => window.location.reload()}>
                            {translate(language, 'common.retry')}
                        </Button>
                    )}
                </section>
            )}
        </main>
    );
}

function BookDetailDrawerHost({
    bookId,
    onClose,
    onOpenBook,
}: {
    bookId: string | null;
    onClose: () => void;
    onOpenBook: (bookId: string) => void;
}) {
    const [renderedId, setRenderedId] = useState<string | null>(bookId);
    if (bookId && renderedId !== bookId) {
        setRenderedId(bookId);
    }

    useEffect(() => {
        if (bookId || !renderedId) return;
        const timer = window.setTimeout(() => setRenderedId(null), 260);
        return () => window.clearTimeout(timer);
    }, [bookId, renderedId]);

    const lib = useStore(libraryStore);
    const detailBook = useMemo(
        () => (renderedId ? computeUnifiedBooks(lib).find(b => b.id === renderedId) ?? null : null),
        [renderedId, lib],
    );
    if (!renderedId || !detailBook) return null;
    return (
        <Suspense fallback={null}>
            <BookDetailDrawer
                open={Boolean(bookId)}
                book={detailBook}
                collections={lib.collections}
                onClose={onClose}
                onOpenBook={onOpenBook}
            />
        </Suspense>
    );
}

export function App() {
    const activeTab = useStore(libraryStore, s => s.activeTab);
    const { activeBookId, activeBookTitle, theme, locale, importedFonts } = useStore(
        readerStore,
        s => ({
            activeBookId: s.activeBookId,
            activeBookTitle: s.activeBook?.title ?? null,
            theme: s.preferences.theme,
            locale: s.preferences.locale,
            importedFonts: s.importedFonts,
        }),
        shallowEqual,
    );

    const [importOpen, setImportOpen] = useState(false);
    const [importPreset, setImportPreset] = useState<{
        sourceId?: string;
        libraryId?: string;
    } | null>(null);
    const openImport = (preset?: { sourceId?: string; libraryId?: string }) => {
        setImportPreset(preset ?? null);
        setImportOpen(true);
    };
    const handleSetImportOpen = (open: boolean) => {
        setImportOpen(open);
        if (!open) setImportPreset(null);
    };
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [settingsInitialCategory, setSettingsInitialCategory] =
        useState<SettingsCategory>('general');
    const openSettings = (category: SettingsCategory = 'general') => {
        setSettingsInitialCategory(category);
        setSettingsOpen(true);
    };
    const [collectionModal, setCollectionModal] = useState<{
        open: boolean;
        editing: CollectionRecord | null;
    }>({ open: false, editing: null });
    const [detailBookId, setDetailBookId] = useState<string | null>(null);
    const bootedRef = useRef(false);
    const [startup, setStartup] = useState<LibraryStartup>('opening');

    // Hydrate IndexedDB stores + book sources + optional OAuth callback + background sync on startup
    useEffect(() => {
        startReadingLifecycle();
        let cancelled = false;
        const unsubscribe = onDatabaseBlocked(() => setStartup('blocked'));
        let ready: RouteReadiness = 'local';
        let pending: { hash: string; tab: WorkspaceTab; bookId: string | null } | null = null;
        const followLocation = () => {
            const { hash } = window.location;
            pending = restoreHistoryRoute(parseAppHash(hash), ready) ? null : {
                hash,
                tab: libraryStore.getState().activeTab,
                bookId: readerStore.getState().activeBookId,
            };
        };
        const resumeNavigation = (stage: RouteReadiness) => {
            ready = stage;
            if (cancelled || !pending) return;
            if (pending.hash === window.location.hash &&
                pending.tab === libraryStore.getState().activeTab &&
                pending.bookId === readerStore.getState().activeBookId) {
                followLocation();
            } else {
                pending = null;
            }
        };
        const boot = async () => {
            try {
                await Promise.all([hydrateLocalLibrary(), hydrateReaderStore()]);
            } catch (error) {
                if (!cancelled) {
                    const newer = error instanceof DOMException && error.name === 'VersionError';
                    setStartup(newer ? 'newer' : 'failed');
                }
                return;
            } finally {
                unsubscribe();
            }
            if (cancelled) return;
            // A different tab can hold the source lock. Local navigation must not wait for it.
            bootedRef.current = true;
            window.addEventListener('popstate', followLocation);
            followLocation();
            setStartup('ready');

            await hydrateReadingStats();
            if (cancelled) return;
            await hydrateSyncStore();
            if (cancelled) return;
            resumeNavigation('sources');

            const searchParams =
                typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
            const hasOAuthReturnParams = Boolean(
                searchParams && (searchParams.has('code') || searchParams.has('error')) && searchParams.has('state'),
            );
            if (hasOAuthReturnParams) {
                try {
                    const { completeWebGoogleDriveCallbackIfPresent } = await import(
                        './providers/cloud/cloudSyncManager.ts'
                    );
                    const gdriveConnected = await completeWebGoogleDriveCallbackIfPresent();
                    if (gdriveConnected && !cancelled) {
                        pushToast(`Connected: ${gdriveConnected}`, 'success');
                    }
                } catch (err) {
                    if (!cancelled) {
                        pushToast(
                            err instanceof Error ? err.message : 'Google Drive sign-in failed',
                            'error',
                        );
                    }
                }
            }
            if (cancelled) return;
            try {
                const oauthConnected = await completeWebOAuthCallbackIfPresent();
                if (oauthConnected && !cancelled) {
                    pushToast(`Connected: ${oauthConnected.name}`, 'success');
                }
            } catch (err) {
                if (!cancelled) {
                    pushToast(
                        err instanceof Error ? err.message : 'OAuth sign-in failed',
                        'error',
                    );
                }
            }
            if (cancelled) return;

            startBackgroundSyncLifecycle();

            const activeProviders = providerRegistry.listActive();
            if (activeProviders.length > 0) {
                const tasks: Promise<unknown>[] = [refreshAllRemoteCatalogs()];
                if (providerRegistry.getActiveSyncProvider()) {
                    tasks.push(syncNow({ refreshCatalog: false, automatic: true }));
                }
                await Promise.allSettled(tasks);
            }
        };
        void boot().finally(() => resumeNavigation('catalog')).catch(() => {
            if (!cancelled) {
                pushToast(translate(readerStore.getState().preferences.locale, 'startup.incomplete'), 'error');
            }
        });
        return () => {
            cancelled = true;
            unsubscribe();
            window.removeEventListener('popstate', followLocation);
        };
    }, []);

    // Sync workspace tab / open book with browser History API
    useEffect(() => {
        if (!bootedRef.current) return;
        recordNavigation(
            activeBookId ? { kind: 'read', bookId: activeBookId } : { kind: 'tab', tab: activeTab },
        );
    }, [activeTab, activeBookId]);

    // Sync document theme, Android system bars & language
    useEffect(() => {
        document.documentElement.dataset.theme = theme;
        document.documentElement.lang = locale;
        syncAndroidSystemBars(theme);
    }, [theme, locale]);

    // Android MainActivity back navigation
    useEffect(() => {
        const onAndroidBack = (e: Event) => {
            if (e.defaultPrevented || consumeSelectBack(e)) return;
            if (readerStore.getState().activeBookId) {
                return;
            }
            if (handleBack()) {
                e.preventDefault();
                return;
            }
            if (libraryStore.getState().activeTab !== 'desk') {
                setActiveWorkspaceTab('desk');
                e.preventDefault();
            }
        };

        window.addEventListener('omnireader-back', onAndroidBack);
        return () => {
            window.removeEventListener('omnireader-back', onAndroidBack);
        };
    }, []);

    const fontFaceCss = useMemo(
        () => buildImportedFontFaceCss(importedFonts),
        [importedFonts],
    );

    const handleOpenBook = (bookId: string) => {
        setDetailBookId(null);
        void openBookInReader(bookId);
    };

    const handleOpenDetail = (book: UnifiedBookItem) => {
        setDetailBookId(book.id);
    };

    const handleOpenCollectionModal = (editing: CollectionRecord | null) => {
        setCollectionModal({ open: true, editing });
    };

    useEffect(() => {
        const nextTitle = activeBookTitle ? `${activeBookTitle} — OmniReader` : 'OmniReader';
        document.title = nextTitle;
        if (!isTauriRuntime() || isAndroidRuntime()) return;
        let cancelled = false;
        void import('@tauri-apps/api/window')
            .then(({ getCurrentWindow }) => {
                if (cancelled) return;
                return getCurrentWindow().setTitle(nextTitle);
            })
            .catch(() => {
                // Ignore window title sync errors on unsupported environments.
            });
        return () => {
            cancelled = true;
        };
    }, [activeBookTitle]);

    if (startup !== 'ready') {
        return (
            <ControlsProvider theme={theme} locale={locale}>
                <LibraryNotice state={startup} />
            </ControlsProvider>
        );
    }

    return (
        <ControlsProvider theme={theme} locale={locale}>
            {fontFaceCss ? <style id="or-imported-fonts">{fontFaceCss}</style> : null}

            {activeBookId ? (
                <Suspense
                    fallback={
                        <div className="h-full flex items-center justify-center bg-[var(--bg-canvas)] text-sm text-[var(--text-muted)]">
                            …
                        </div>
                    }
                >
                    <ReaderWorkspace key={activeBookId} />
                </Suspense>
            ) : (
                <AppShell
                    onSwitchTab={navigateToTab}
                    onOpenSettings={() => openSettings('general')}
                    onOpenCollectionModal={handleOpenCollectionModal}
                    importOpen={importOpen}
                    setImportOpen={handleSetImportOpen}
                    importPreset={importPreset}
                >
                    <Suspense
                        fallback={
                            <div className="py-12 flex items-center justify-center text-sm text-[var(--text-muted)]">
                                …
                            </div>
                        }
                    >
                        {activeTab === 'desk' ? (
                            <DeskView
                                onOpenBook={handleOpenBook}
                                onOpenDetail={handleOpenDetail}
                                onOpenImport={() => openImport()}
                                onOpenSettings={() => openSettings('sources')}
                                onSwitchTab={navigateToTab}
                            />
                        ) : activeTab === 'shelf' ? (
                            <ShelfView
                                onOpenBook={handleOpenBook}
                                onOpenDetail={handleOpenDetail}
                                onOpenImport={() => openImport()}
                                onOpenCollectionModal={handleOpenCollectionModal}
                            />
                        ) : activeTab === 'library' ? (
                            <LibraryCatalogView
                                onOpenBook={handleOpenBook}
                                onOpenDetail={handleOpenDetail}
                                onOpenSettings={() => openSettings('sources')}
                                onOpenImport={openImport}
                            />
                        ) : activeTab === 'notes' ? (
                            <NotesHubView />
                        ) : (
                            <StatsView onOpenBook={handleOpenBook} />
                        )}
                    </Suspense>
                </AppShell>
            )}

            <BookDetailDrawerHost
                bookId={detailBookId}
                onClose={() => setDetailBookId(null)}
                onOpenBook={handleOpenBook}
            />

            {collectionModal.open ? (
                <Suspense fallback={null}>
                    <CollectionModal
                        open={collectionModal.open}
                        editing={collectionModal.editing}
                        onClose={() => setCollectionModal({ open: false, editing: null })}
                    />
                </Suspense>
            ) : null}

            {settingsOpen ? (
                <Suspense fallback={null}>
                    <SettingsModal
                        open={settingsOpen}
                        initialCategory={settingsInitialCategory}
                        onClose={() => setSettingsOpen(false)}
                        onOpenLibrary={sourceId => {
                            setSettingsOpen(false);
                            setLibrarySourceFilter(sourceId || 'all');
                            navigateToTab('library');
                        }}
                    />
                </Suspense>
            ) : null}

            <ToastViewport />
        </ControlsProvider>
    );
}

export default App;
