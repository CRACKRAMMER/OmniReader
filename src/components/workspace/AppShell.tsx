import { Button as IconButton, Form, Input } from '@crackrammer/prism-design-react';
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { isAndroidRuntime, isTauriRuntime } from '../../providers/runtime.ts';
import { useStore } from '../../stores/createStore.ts';
import {
    clearFinishedUploads,
    getWritableLibrariesForSource,
    importTauriPaths,
    importUrlToLibrary,
    importWebFiles,
    isLibraryQuotaFull,
    isMultiLibrarySource,
    isSourceClientWritable,
    libraryStore,
    setActiveWorkspaceTab,
    setLibraryFilters,
} from '../../stores/libraryStore.ts';
import { readerStore, updateReaderPreferences } from '../../stores/readerStore.ts';
import { syncStore } from '../../stores/syncStore.ts';
import { pushToast } from '../../stores/toastStore.ts';
import type {
    BookVisibility,
    CollectionRecord,
    ThemeMode,
    WorkspaceTab,
} from '../../types/index.ts';
import { chooseFiles, getBookFileAccept } from '../../utils/filePicker.ts';
import { formatLibraryQuotaParts } from '../../utils/format.ts';
import { Badge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import {
    IconBookOpen,
    IconChart,
    IconFolder,
    IconGlobe,
    IconHighlighter,
    IconLibrary,
    IconPlus,
    IconSettings,
    IconSunMoon,
    IconSync,
} from '../ui/Icons.tsx';
import { Modal } from '../ui/Modal.tsx';
import { Select } from '../ui/Select.tsx';

export function AppShell({
    children,
    onOpenSettings,
    onOpenCollectionModal,
    importOpen,
    setImportOpen,
    importPreset = null,
}: {
    children: ReactNode;
    onOpenSettings: () => void;
    onOpenCollectionModal: (editing: CollectionRecord | null) => void;
    importOpen: boolean;
    setImportOpen: (open: boolean) => void;
    importPreset?: { sourceId?: string; libraryId?: string } | null;
}) {
    const { t } = useI18n();
    const lib = useStore(libraryStore);
    const { activeTab, collections, uploadQueue, filters } = lib;
    const { preferences } = useStore(readerStore);
    const sync = useStore(syncStore);

    const writableSources = useMemo(
        () => sync.sources.filter(s => isSourceClientWritable(lib, s)),
        [sync.sources, lib],
    );

    const defaultUploadSourceId = useMemo(() => {
        if (
            importPreset?.sourceId &&
            writableSources.some(s => s.id === importPreset.sourceId)
        ) {
            return importPreset.sourceId;
        }
        if (
            sync.activeSyncSourceId &&
            writableSources.some(s => s.id === sync.activeSyncSourceId)
        ) {
            return sync.activeSyncSourceId;
        }
        return writableSources[0]?.id ?? '';
    }, [importPreset?.sourceId, sync.activeSyncSourceId, writableSources]);

    const [urlInput, setUrlInput] = useState('');
    const [selectedUploadSourceId, setSelectedUploadSourceId] = useState<string | null>(null);
    const [selectedUploadLibraryId, setSelectedUploadLibraryId] = useState<string | null>(null);
    const [uploadVisibility, setUploadVisibility] = useState<BookVisibility>('private');
    const [importing, setImporting] = useState(false);

    const closeImport = () => {
        setImportOpen(false);
        setUploadVisibility('private');
        setSelectedUploadSourceId(null);
        setSelectedUploadLibraryId(null);
    };

    const effectiveUploadSourceId =
        selectedUploadSourceId === null
            ? defaultUploadSourceId
            : selectedUploadSourceId === ''
              ? ''
              : writableSources.some(s => s.id === selectedUploadSourceId)
                ? selectedUploadSourceId
                : defaultUploadSourceId;

    const selectedUploadSource = writableSources.find(s => s.id === effectiveUploadSourceId);
    const isSelectedMultiLib = Boolean(
        selectedUploadSource && isMultiLibrarySource(selectedUploadSource),
    );
    const writableLibraries = useMemo(
        () =>
            selectedUploadSource && isSelectedMultiLib
                ? getWritableLibrariesForSource(lib, selectedUploadSource.id)
                : [],
        [lib, selectedUploadSource, isSelectedMultiLib],
    );
    const effectiveUploadLibraryId = useMemo(() => {
        if (!isSelectedMultiLib || writableLibraries.length === 0) return '';
        if (
            selectedUploadLibraryId &&
            writableLibraries.some(l => l.id === selectedUploadLibraryId)
        ) {
            return selectedUploadLibraryId;
        }
        if (
            importPreset?.libraryId &&
            writableLibraries.some(l => l.id === importPreset.libraryId)
        ) {
            return importPreset.libraryId;
        }
        return writableLibraries[0]?.id ?? '';
    }, [isSelectedMultiLib, writableLibraries, selectedUploadLibraryId, importPreset?.libraryId]);
    const selectedUploadLibrary =
        writableLibraries.find(l => l.id === effectiveUploadLibraryId) ?? null;

    const canUploadPublic = Boolean(
        !isSelectedMultiLib &&
            selectedUploadSource?.grantedCapabilities.includes('catalog.write.public'),
    );
    const effectiveVisibility: BookVisibility = canUploadPublic ? uploadVisibility : 'private';

    const hasConnectedSource = sync.sources.some(s => s.enabled && !s.sessionExpired);
    const hasExpiredSource = sync.sources.some(s => s.enabled && s.sessionExpired);

    const cycleTheme = () => {
        const order: ThemeMode[] = ['light', 'sepia', 'dark'];
        const next = order[(order.indexOf(preferences.theme) + 1) % order.length];
        void updateReaderPreferences({ theme: next });
    };

    const handlePickFiles = async () => {
        const android = isAndroidRuntime();
        const useDesktopNativeDialog = isTauriRuntime() && !android;
        const uploadOptions = {
            uploadSourceId: effectiveUploadSourceId || null,
            libraryId: isSelectedMultiLib ? effectiveUploadLibraryId || null : null,
            visibility: effectiveVisibility,
            onUploadError: (msg: string) => pushToast(msg, 'error'),
        };

        // Trigger the HTML file input synchronously inside the click gesture on Android/Web so
        // mobile WebViews never reject `input.click()` due to an expired user activation.
        const webPickPromise = useDesktopNativeDialog
            ? null
            : chooseFiles(getBookFileAccept(android), true);

        setImporting(true);
        try {
            if (useDesktopNativeDialog) {
                let pickedPaths: string[] | null = null;
                try {
                    const { open } = await import('@tauri-apps/plugin-dialog');
                    const picked = await open({
                        multiple: true,
                        filters: [
                            {
                                name: 'Books',
                                extensions: ['txt', 'md', 'markdown', 'epub', 'pdf'],
                            },
                        ],
                    });
                    pickedPaths = Array.isArray(picked) ? picked : picked ? [picked] : [];
                } catch {
                    // Fall back to standard web input picker when native path dialog is unsupported.
                    pickedPaths = null;
                }
                if (pickedPaths !== null) {
                    if (pickedPaths.length === 0) return;
                    if (pickedPaths.every(p => !p.startsWith('content://'))) {
                        const imported = await importTauriPaths(pickedPaths, uploadOptions);
                        pushToast(t('import.done', { count: imported.length }), 'success');
                        closeImport();
                        return;
                    }
                }
            }

            const files = await (webPickPromise ?? chooseFiles(getBookFileAccept(android), true));
            if (!files.length) return;
            const supported = files.filter(f => /\.(txt|md|markdown|epub|pdf)$/i.test(f.name));
            const unsupported = files.filter(f => !/\.(txt|md|markdown|epub|pdf)$/i.test(f.name));
            if (supported.length === 0) {
                throw new Error(
                    t('import.unsupportedFiles', {
                        names: unsupported.map(f => f.name).join(', '),
                    }),
                );
            }
            const imported = await importWebFiles(supported, uploadOptions);
            pushToast(t('import.done', { count: imported.length }), 'success');
            if (unsupported.length > 0) {
                pushToast(
                    t('import.unsupportedFiles', {
                        names: unsupported.map(f => f.name).join(', '),
                    }),
                    'error',
                );
            }
            closeImport();
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Import failed', 'error');
        } finally {
            setImporting(false);
        }
    };

    const handleImportUrl = async (e: FormEvent) => {
        e.preventDefault();
        if (!urlInput.trim()) return;
        setImporting(true);
        try {
            await importUrlToLibrary(urlInput, {
                uploadSourceId: effectiveUploadSourceId || null,
                libraryId: isSelectedMultiLib ? effectiveUploadLibraryId || null : null,
                visibility: effectiveVisibility,
                onUploadError: (msg: string) => pushToast(msg, 'error'),
            });
            setUrlInput('');
            pushToast(t('import.done', { count: 1 }), 'success');
            closeImport();
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'URL import failed', 'error');
        } finally {
            setImporting(false);
        }
    };

    const hasCatalogSources = sync.sources.some(
        s => s.enabled && s.grantedCapabilities.includes('catalog.read'),
    );

    useEffect(() => {
        if (activeTab === 'library' && !hasCatalogSources) {
            setActiveWorkspaceTab('shelf');
        }
    }, [activeTab, hasCatalogSources]);

    const navItems: Array<{
        id: WorkspaceTab;
        label: string;
        shortLabel: string;
        icon: ReactNode;
    }> = [
        { id: 'desk', label: t('nav.desk'), shortLabel: t('nav.desk'), icon: <IconBookOpen size={17} /> },
        { id: 'shelf', label: t('nav.shelf'), shortLabel: t('nav.shelf'), icon: <IconLibrary size={17} /> },
        ...(hasCatalogSources
            ? [
                  {
                      id: 'library' as WorkspaceTab,
                      label: t('nav.library'),
                      shortLabel: t('nav.library'),
                      icon: <IconGlobe size={17} />,
                  },
              ]
            : []),
        {
            id: 'notes',
            label: t('nav.notesFull'),
            shortLabel: t('nav.notes'),
            icon: <IconHighlighter size={17} />,
        },
        { id: 'stats', label: t('nav.stats'), shortLabel: t('nav.stats'), icon: <IconChart size={17} /> },
    ];

    return (
        <div className="min-h-screen flex flex-col md:flex-row bg-[var(--bg-canvas)] text-[var(--text-primary)]">
            {/* Desktop Left Rail */}
            <aside className="hidden md:flex md:w-64 md:shrink-0 md:flex-col md:sticky md:top-0 md:h-screen bg-[var(--bg-surface)] border-r border-[var(--border-subtle)] p-4 justify-between">
                <div className="flex flex-col gap-5 overflow-y-auto pr-0.5">
                    <div className="flex items-center justify-between gap-2 px-1">
                        <div className="flex items-center gap-2.5 min-w-0">
                            <img
                                src="/favicon.svg"
                                alt=""
                                aria-hidden="true"
                                className="w-8 h-8 rounded-lg shrink-0 shadow-xs"
                            />
                            <div className="min-w-0">
                                <div
                                    className="text-base font-bold tracking-tight text-[var(--text-primary)] truncate"
                                    style={{ fontFamily: 'var(--font-serif)' }}
                                >
                                    {t('app.brand')}
                                </div>
                                <div className="text-[11px] text-[var(--text-muted)] truncate">
                                    {t('app.subtitle')}
                                </div>
                            </div>
                        </div>
                        <IconButton
                            iconOnly
                            icon={<IconSunMoon size={16} />}
                            onClick={cycleTheme}
                            aria-label={t('typo.theme')}
                            data-testid="theme-cycle-btn"
                            className="p-2 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer shrink-0"
                        />
                    </div>

                    <Button
                        variant="primary"
                        onClick={() => setImportOpen(true)}
                        data-testid="open-import-btn"
                        className="w-full"
                    >
                        <IconPlus size={16} />
                        {t('nav.import')}
                    </Button>

                    <nav className="flex flex-col gap-1" aria-label="Workspace">
                        {navItems.map(item => {
                            const active = activeTab === item.id;
                            return (
                                <button
                                    key={item.id}
                                    type="button"
                                    onClick={() => setActiveWorkspaceTab(item.id)}
                                    data-testid={`nav-tab-${item.id}`}
                                    className={`flex items-center gap-2.5 px-3 py-2 rounded-xl text-sm font-medium transition-colors cursor-pointer ${
                                        active
                                            ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                                    }`}
                                >
                                    {item.icon}
                                    {item.label}
                                </button>
                            );
                        })}
                    </nav>

                    {/* Collections Quick Jump */}
                    <div className="flex flex-col gap-1.5 pt-2 border-t border-[var(--border-subtle)]">
                        <div className="flex items-center justify-between px-2">
                            <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                                {t('nav.collections')}
                            </span>
                            <IconButton
                                iconOnly
                                icon={<IconPlus size={13} />}
                                onClick={() => onOpenCollectionModal(null)}
                                aria-label={t('shelf.newCollection')}
                                className="p-1 rounded text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer"
                            />
                        </div>

                        {collections.map(col => (
                            <button
                                key={col.id}
                                type="button"
                                onClick={() => {
                                    setLibraryFilters({ collectionId: col.id });
                                    setActiveWorkspaceTab('shelf');
                                }}
                                className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs text-left truncate cursor-pointer ${
                                    activeTab === 'shelf' && filters.collectionId === col.id
                                        ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] font-medium'
                                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]'
                                }`}
                            >
                                <IconFolder size={13} className="shrink-0" />
                                <span className="truncate">{col.name}</span>
                            </button>
                        ))}
                    </div>
                </div>

                <div className="flex flex-col gap-2 pt-3 border-t border-[var(--border-subtle)]">
                    {uploadQueue.length > 0 ? (
                        <div className="rounded-xl bg-[var(--bg-elevated)] p-2.5 text-xs flex flex-col gap-1">
                            <div className="flex items-center justify-between font-medium">
                                <span>{t('import.uploading')}</span>
                                <Button
                                    variant="plain"
                                    onClick={clearFinishedUploads}
                                    className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                                >
                                    {t('common.clear')}
                                </Button>
                            </div>
                            {uploadQueue.slice(-2).map(task => (
                                <div key={task.id} className="truncate text-[11px] text-[var(--text-secondary)]">
                                    {task.filename}: {task.status === 'error' ? task.error : `${task.progress}%`}
                                </div>
                            ))}
                        </div>
                    ) : null}

                    <Button
                        variant="plain"
                        onClick={onOpenSettings}
                        data-testid="open-settings-btn"
                        className="flex items-center justify-between px-3 py-2 rounded-xl text-xs font-medium bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                        <span className="flex items-center gap-2">
                            <IconSettings size={15} />
                            {t('nav.settings')}
                        </span>
                        <span className="flex items-center gap-1">
                            <IconSync size={12} className={sync.syncing ? 'animate-spin' : ''} />
                            {hasExpiredSource ? (
                                <Badge tone="danger">!</Badge>
                            ) : hasConnectedSource ? (
                                <Badge tone="success">ON</Badge>
                            ) : null}
                        </span>
                    </Button>
                </div>
            </aside>

            {/* Mobile Top Header */}
            <header className="md:hidden sticky top-0 z-30 flex items-center justify-between gap-2 px-4 py-2.5 pt-[calc(0.625rem+var(--safe-top))] bg-[var(--bg-surface)]/95 backdrop-blur-sm border-b border-[var(--border-subtle)]">
                <div className="flex items-center gap-2 min-w-0">
                    <img
                        src="/favicon.svg"
                        alt=""
                        aria-hidden="true"
                        className="w-6 h-6 rounded-md shrink-0"
                    />
                    <div
                        className="text-base font-bold text-[var(--text-primary)] truncate"
                        style={{ fontFamily: 'var(--font-serif)' }}
                    >
                        {t('app.brand')}
                    </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                    <IconButton
                        iconOnly
                        icon={<IconPlus size={16} />}
                        onClick={() => setImportOpen(true)}
                        aria-label={t('nav.import')}
                        data-testid="mobile-import-btn"
                        className="p-2 rounded-lg bg-[var(--accent)] text-[var(--accent-fg)] cursor-pointer"
                    />
                    <IconButton
                        iconOnly
                        icon={<IconSunMoon size={16} />}
                        onClick={cycleTheme}
                        aria-label={t('typo.theme')}
                        className="p-2 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                    />
                    <IconButton
                        iconOnly
                        icon={<IconSettings size={16} />}
                        onClick={onOpenSettings}
                        aria-label={t('nav.settings')}
                        data-testid="mobile-settings-btn"
                        className="p-2 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                    />
                </div>
            </header>

            {/* Main Workspace Content */}
            <main className="flex-1 min-w-0 px-4 sm:px-7 py-6 pb-24 md:pb-8 max-w-7xl w-full mx-auto">
                {children}
            </main>

            {/* Mobile Bottom Navigation */}
            <nav
                aria-label="Mobile Navigation"
                className={`md:hidden fixed bottom-0 inset-x-0 z-30 bg-[var(--bg-surface)]/95 backdrop-blur-sm border-t border-[var(--border-subtle)] pb-[var(--safe-bottom)] grid ${
                    navItems.length === 5 ? 'grid-cols-5' : 'grid-cols-4'
                }`}
            >
                {navItems.map(item => {
                    const active = activeTab === item.id;
                    return (
                        <button
                            key={item.id}
                            type="button"
                            onClick={() => setActiveWorkspaceTab(item.id)}
                            data-testid={`mobile-nav-${item.id}`}
                            className={`flex flex-col items-center justify-center py-2 px-1 min-w-0 gap-0.5 text-[11px] font-medium cursor-pointer ${
                                active ? 'text-[var(--accent)]' : 'text-[var(--text-secondary)]'
                            }`}
                        >
                            {item.icon}
                            <span className="truncate max-w-full">{item.shortLabel}</span>
                        </button>
                    );
                })}
            </nav>

            {/* Shared Import Modal */}
            <Modal
                open={importOpen}
                onClose={closeImport}
                title={t('import.title')}
                testId="import-modal"
            >
                <div className="flex flex-col gap-5">
                    {writableSources.length > 0 ? (
                        <div className="flex flex-col gap-2.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3">
                            <div className="flex flex-col gap-1 text-xs">
                                <span className="font-medium text-[var(--text-secondary)]">
                                    {t('import.uploadTarget')}
                                </span>
                                <Select
                                    value={effectiveUploadSourceId}
                                    onChange={val => {
                                        setSelectedUploadSourceId(val);
                                        setUploadVisibility('private');
                                        setSelectedUploadLibraryId(null);
                                    }}
                                    ariaLabel={t('import.uploadTarget')}
                                    testId="import-upload-source"
                                    size="sm"
                                    className="w-full bg-[var(--bg-surface)]"
                                    options={[
                                        { value: '', label: t('import.localOnly') },
                                        ...writableSources.map(src => ({
                                            value: src.id,
                                            label: src.name,
                                        })),
                                    ]}
                                />
                            </div>

                            {effectiveUploadSourceId &&
                            isSelectedMultiLib &&
                            writableLibraries.length > 0 ? (
                                <div className="flex flex-col gap-1 text-xs">
                                    <span className="font-medium text-[var(--text-secondary)]">
                                        {t('import.targetLibrary')}
                                    </span>
                                    <Select
                                        value={effectiveUploadLibraryId}
                                        onChange={val => setSelectedUploadLibraryId(val)}
                                        ariaLabel={t('import.targetLibrary')}
                                        testId="import-target-library"
                                        size="sm"
                                        className="w-full bg-[var(--bg-surface)]"
                                        options={writableLibraries.map(l => {
                                            const visLabel =
                                                l.visibility === 'public'
                                                    ? t('library.publicBadge')
                                                    : t('library.privateBadge');
                                            const quota = formatLibraryQuotaParts(
                                                l,
                                                t('import.quotaUnlimited'),
                                            );
                                            return {
                                                value: l.id,
                                                label: `${l.name} (${visLabel})`,
                                                description: t('import.quotaUsage', quota),
                                            };
                                        })}
                                    />
                                    {selectedUploadLibrary ? (
                                        <div
                                            data-testid="import-target-quota"
                                            className="flex flex-col gap-0.5 text-[11px] text-[var(--text-muted)] px-0.5"
                                        >
                                            <span>
                                                {t(
                                                    'import.quotaUsage',
                                                    formatLibraryQuotaParts(
                                                        selectedUploadLibrary,
                                                        t('import.quotaUnlimited'),
                                                    ),
                                                )}
                                            </span>
                                            {isLibraryQuotaFull(selectedUploadLibrary) ? (
                                                <span
                                                    role="status"
                                                    className="text-[var(--danger)] font-medium"
                                                >
                                                    {t('import.quotaFullWarning')}
                                                </span>
                                            ) : null}
                                        </div>
                                    ) : null}
                                </div>
                            ) : effectiveUploadSourceId && canUploadPublic ? (
                                <div className="flex flex-col gap-1 text-xs">
                                    <span className="font-medium text-[var(--text-secondary)]">
                                        {t('import.visibility')}
                                    </span>
                                    <Select<BookVisibility>
                                        value={effectiveVisibility}
                                        onChange={val => setUploadVisibility(val)}
                                        ariaLabel={t('import.visibility')}
                                        testId="import-upload-visibility"
                                        size="sm"
                                        className="w-full bg-[var(--bg-surface)]"
                                        options={[
                                            { value: 'private', label: t('import.visPrivate') },
                                            { value: 'public', label: t('import.visPublic') },
                                        ]}
                                    />
                                </div>
                            ) : null}
                        </div>
                    ) : null}

                    <div className="rounded-xl bg-[var(--bg-canvas)] border border-dashed border-[var(--border-strong)] p-5 text-center flex flex-col items-center gap-2.5">
                        <Button
                            variant="primary"
                            onClick={() => void handlePickFiles()}
                            disabled={importing}
                            data-testid="import-choose-files-btn"
                        >
                            <IconPlus size={16} />
                            {t('import.filesBtn')}
                        </Button>
                        <p className="text-xs text-[var(--text-muted)] m-0">
                            {t('import.filesHint')}
                        </p>
                    </div>

                    <Form
                        onSubmit={e => void handleImportUrl(e)}
                        className="flex flex-col gap-2 pt-2 border-t border-[var(--border-subtle)]"
                    >
                        <label className="text-xs font-medium text-[var(--text-secondary)]">
                            {t('import.urlLabel')}
                        </label>
                        <div className="flex flex-wrap sm:flex-nowrap gap-2">
                            <Input
                                type="url"
                                value={urlInput}
                                onChange={e => setUrlInput(e.target.value)}
                                placeholder={t('import.urlPlaceholder')}
                                autoCorrect="off"
                                autoCapitalize="none"
                                spellCheck={false}
                                data-testid="import-url-input"
                                className="flex-1 min-w-[180px] h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                            />
                            <Button
                                type="submit"
                                variant="secondary"
                                disabled={importing || !urlInput.trim()}
                                data-testid="import-url-submit"
                                className="whitespace-nowrap"
                            >
                                {t('import.urlSubmit')}
                            </Button>
                        </div>
                    </Form>
                </div>
            </Modal>
        </div>
    );
}
