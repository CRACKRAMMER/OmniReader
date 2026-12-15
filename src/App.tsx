import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { ToastViewport } from './components/ui/Toast.tsx';
import { AppShell } from './components/workspace/AppShell.tsx';
import { BookDetailDrawer } from './components/workspace/BookDetailDrawer.tsx';
import { CollectionModal } from './components/workspace/CollectionModal.tsx';
import { DeskView } from './components/workspace/DeskView.tsx';
import { LibraryCatalogView } from './components/workspace/LibraryCatalogView.tsx';
import { NotesHubView } from './components/workspace/NotesHubView.tsx';
import { SettingsModal, type SettingsCategory } from './components/workspace/SettingsModal.tsx';
import { ShelfView } from './components/workspace/ShelfView.tsx';
import { StatsView } from './components/workspace/StatsView.tsx';
import { completeWebGoogleDriveCallbackIfPresent } from './providers/cloud/cloudSyncManager.ts';
import { providerRegistry } from './providers/registry.ts';
import { isAndroidRuntime, isTauriRuntime } from './providers/runtime.ts';
import { useStore } from './stores/createStore.ts';
import {
    computeUnifiedBooks,
    hydrateLocalLibrary,
    libraryStore,
    refreshAllRemoteCatalogs,
    setActiveWorkspaceTab,
    setLibrarySourceFilter,
} from './stores/libraryStore.ts';
import {
    flushPendingPreferences,
    flushPendingProgress,
    flushReadingSession,
    hydrateReaderStore,
    openBookInReader,
    readerStore,
} from './stores/readerStore.ts';
import { hydrateReadingStats } from './stores/statsStore.ts';
import {
    completeWebOAuthCallbackIfPresent,
    hydrateSyncStore,
    startBackgroundSyncLifecycle,
    syncNow,
} from './stores/syncStore.ts';
import { pushToast } from './stores/toastStore.ts';
import { syncAndroidSystemBars } from './services/deviceStatus.ts';
import type { CollectionRecord, UnifiedBookItem } from './types/index.ts';
import { buildImportedFontFaceCss } from './utils/readerCss.ts';

const ReaderWorkspace = lazy(() =>
    import('./components/reader/ReaderWorkspace.tsx').then(m => ({ default: m.ReaderWorkspace })),
);

export function App() {
    const lib = useStore(libraryStore);
    const { activeBookId, preferences, importedFonts } = useStore(readerStore);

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

    // Hydrate IndexedDB stores + book sources + optional OAuth callback + background sync on startup
    useEffect(() => {
        let cancelled = false;
        const boot = async () => {
            await Promise.all([hydrateLocalLibrary(), hydrateReaderStore()]);
            if (cancelled) return;
            await hydrateReadingStats();
            if (cancelled) return;
            await hydrateSyncStore();
            if (cancelled) return;

            try {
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
                    tasks.push(syncNow({ refreshCatalog: false }));
                }
                void Promise.allSettled(tasks);
            }
        };
        void boot();
        return () => {
            cancelled = true;
        };
    }, []);

    // Sync document theme, Android system bars & language
    useEffect(() => {
        document.documentElement.dataset.theme = preferences.theme;
        document.documentElement.lang = preferences.locale;
        syncAndroidSystemBars(preferences.theme);
    }, [preferences.theme, preferences.locale]);

    // Android MainActivity lifecycle bridges ('omnireader-back', 'omnireader-pause')
    useEffect(() => {
        const onAndroidBack = (e: Event) => {
            if (e.defaultPrevented) return;
            if (readerStore.getState().activeBookId) {
                return;
            }
            if (importOpen) {
                handleSetImportOpen(false);
                e.preventDefault();
                return;
            }
            if (settingsOpen) {
                setSettingsOpen(false);
                e.preventDefault();
                return;
            }
            if (collectionModal.open) {
                setCollectionModal({ open: false, editing: null });
                e.preventDefault();
                return;
            }
            if (detailBookId) {
                setDetailBookId(null);
                e.preventDefault();
                return;
            }
            if (libraryStore.getState().activeTab !== 'desk') {
                setActiveWorkspaceTab('desk');
                e.preventDefault();
            }
        };

        const onAndroidPause = () => {
            void flushPendingProgress();
            void flushPendingPreferences();
            void flushReadingSession(Date.now(), 1);
        };

        window.addEventListener('omnireader-back', onAndroidBack);
        window.addEventListener('omnireader-pause', onAndroidPause);
        return () => {
            window.removeEventListener('omnireader-back', onAndroidBack);
            window.removeEventListener('omnireader-pause', onAndroidPause);
        };
    }, [importOpen, settingsOpen, collectionModal.open, detailBookId]);

    const fontFaceCss = useMemo(
        () => buildImportedFontFaceCss(importedFonts),
        [importedFonts],
    );

    const unifiedBooks = useMemo(() => computeUnifiedBooks(lib), [lib]);
    const detailBook: UnifiedBookItem | null = useMemo(
        () => (detailBookId ? unifiedBooks.find(b => b.id === detailBookId) ?? null : null),
        [detailBookId, unifiedBooks],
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

    const activeBookTitle = useMemo(() => {
        if (!activeBookId) return null;
        return unifiedBooks.find(b => b.id === activeBookId)?.title ?? null;
    }, [activeBookId, unifiedBooks]);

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

    return (
        <>
            {fontFaceCss ? <style id="or-imported-fonts">{fontFaceCss}</style> : null}

            {activeBookId ? (
                <Suspense
                    fallback={
                        <div className="h-full flex items-center justify-center bg-[var(--bg-canvas)] text-sm text-[var(--text-muted)]">
                            …
                        </div>
                    }
                >
                    <ReaderWorkspace />
                </Suspense>
            ) : (
                <AppShell
                    onOpenSettings={() => openSettings('general')}
                    onOpenCollectionModal={handleOpenCollectionModal}
                    importOpen={importOpen}
                    setImportOpen={handleSetImportOpen}
                    importPreset={importPreset}
                >
                    {lib.activeTab === 'desk' ? (
                        <DeskView
                            onOpenBook={handleOpenBook}
                            onOpenDetail={handleOpenDetail}
                            onOpenImport={() => openImport()}
                            onOpenSettings={() => openSettings('sources')}
                            onSwitchTab={setActiveWorkspaceTab}
                        />
                    ) : lib.activeTab === 'shelf' ? (
                        <ShelfView
                            onOpenBook={handleOpenBook}
                            onOpenDetail={handleOpenDetail}
                            onOpenImport={() => openImport()}
                            onOpenCollectionModal={handleOpenCollectionModal}
                        />
                    ) : lib.activeTab === 'library' ? (
                        <LibraryCatalogView
                            onOpenBook={handleOpenBook}
                            onOpenDetail={handleOpenDetail}
                            onOpenSettings={() => openSettings('sources')}
                            onOpenImport={openImport}
                        />
                    ) : lib.activeTab === 'notes' ? (
                        <NotesHubView />
                    ) : (
                        <StatsView onOpenBook={handleOpenBook} />
                    )}
                </AppShell>
            )}

            <BookDetailDrawer
                book={detailBook}
                collections={lib.collections}
                onClose={() => setDetailBookId(null)}
                onOpenBook={handleOpenBook}
            />

            <CollectionModal
                open={collectionModal.open}
                editing={collectionModal.editing}
                onClose={() => setCollectionModal({ open: false, editing: null })}
            />

            <SettingsModal
                open={settingsOpen}
                initialCategory={settingsInitialCategory}
                onClose={() => setSettingsOpen(false)}
                onOpenLibrary={sourceId => {
                    setSettingsOpen(false);
                    setLibrarySourceFilter(sourceId || 'all');
                    setActiveWorkspaceTab('library');
                }}
            />

            <ToastViewport />
        </>
    );
}

export default App;
