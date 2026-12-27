import { Form, Input, Segmented, Switch } from '@crackrammer/prism-design-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useI18n } from '../../i18n/index.ts';
import {
    clearWebDavConfig,
    connectGoogleDriveAccount,
    disconnectGoogleDriveAccount,
    loadCloudSyncOverview,
    runGoogleDriveSyncNow,
    runWebDavSyncNow,
    saveAndTestWebDavConfig,
    updateGoogleDriveSyncBooksOption,
    type CloudSyncOverview,
} from '../../providers/cloud/cloudSyncManager.ts';
import type { CloudSyncProviderKind } from '../../providers/cloud/cloudSyncTypes.ts';
import { isTauriRuntime } from '../../providers/runtime.ts';
import { pushToast } from '../../stores/toastStore.ts';
import { Badge } from '../ui/Badge.tsx';
import { Button } from '../ui/Button.tsx';
import { ConfirmDialog } from '../ui/ConfirmDialog.tsx';
import { IconCloud, IconSync, IconTrash } from '../ui/Icons.tsx';

export function CloudSyncSection() {
    const { t } = useI18n();
    const [activeKind, setActiveKind] = useState<CloudSyncProviderKind>('webdav');
    const [overview, setOverview] = useState<CloudSyncOverview | null>(null);
    const [busy, setBusy] = useState(false);
    const [confirmDisconnect, setConfirmDisconnect] = useState<'webdav' | 'gdrive' | null>(null);

    // WebDAV form
    const [davUrl, setDavUrl] = useState('');
    const [davUser, setDavUser] = useState('');
    const [davPass, setDavPass] = useState('');
    const [davSyncBooks, setDavSyncBooks] = useState(false);

    // Google Drive form
    const [gdriveClientId, setGdriveClientId] = useState('');
    const [gdriveSyncBooks, setGdriveSyncBooks] = useState(false);

    const refresh = useCallback(async () => {
        try {
            const loaded = await loadCloudSyncOverview();
            setOverview(loaded);
            if (loaded.webdav) {
                setDavUrl(loaded.webdav.url);
                setDavUser(loaded.webdav.username);
                setDavSyncBooks(loaded.webdav.syncBookFiles);
            }
            if (loaded.gdrive) {
                setGdriveClientId(loaded.gdrive.clientId);
                setGdriveSyncBooks(loaded.gdrive.syncBookFiles);
            }
        } catch {
            // Ignore transient storage errors
        }
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    const handleSaveWebDav = async (e: FormEvent) => {
        e.preventDefault();
        if (!davUrl.trim()) return;
        setBusy(true);
        try {
            await saveAndTestWebDavConfig({
                url: davUrl.trim(),
                username: davUser.trim(),
                password: davPass,
                syncBookFiles: davSyncBooks,
            });
            setDavPass('');
            await refresh();
            pushToast(t('settings.cloudConnected'), 'success');
        } catch (err) {
            pushToast(
                err instanceof Error ? err.message : typeof err === 'string' && err ? err : 'WebDAV connection failed',
                'error',
            );
        } finally {
            setBusy(false);
        }
    };

    const handleSyncWebDav = async () => {
        setBusy(true);
        try {
            const res = await runWebDavSyncNow(davSyncBooks);
            await refresh();
            pushToast(
                t('settings.cloudSyncSuccess', {
                    progress: res.progressMerged,
                    annotations: res.annotationsMerged,
                    uploaded: res.uploadedBooks,
                    downloaded: res.downloadedBooks,
                }),
                'success',
            );
        } catch (err) {
            pushToast(
                err instanceof Error ? err.message : typeof err === 'string' && err ? err : 'WebDAV sync failed',
                'error',
            );
        } finally {
            setBusy(false);
        }
    };

    const handleClearWebDav = async () => {
        setBusy(true);
        try {
            await clearWebDavConfig();
            setDavUrl('');
            setDavUser('');
            setDavPass('');
            setDavSyncBooks(false);
            await refresh();
            pushToast(t('settings.cloudDisconnected'), 'info');
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Disconnect failed', 'error');
        } finally {
            setBusy(false);
        }
    };

    const handleConnectGDrive = async () => {
        setBusy(true);
        try {
            const res = await connectGoogleDriveAccount({
                clientId: gdriveClientId.trim(),
                syncBookFiles: gdriveSyncBooks,
            });
            if (res.connected) {
                await refresh();
                pushToast(
                    res.email ? `Google Drive: ${res.email}` : t('settings.cloudConnected'),
                    'success',
                );
            }
        } catch (err) {
            pushToast(
                err instanceof Error
                    ? err.message
                    : typeof err === 'string' && err
                      ? err
                      : 'Google Drive connection failed',
                'error',
            );
        } finally {
            setBusy(false);
        }
    };

    const handleSyncGDrive = async () => {
        setBusy(true);
        try {
            const res = await runGoogleDriveSyncNow(gdriveSyncBooks);
            await refresh();
            pushToast(
                t('settings.cloudSyncSuccess', {
                    progress: res.progressMerged,
                    annotations: res.annotationsMerged,
                    uploaded: res.uploadedBooks,
                    downloaded: res.downloadedBooks,
                }),
                'success',
            );
        } catch (err) {
            pushToast(
                err instanceof Error
                    ? err.message
                    : typeof err === 'string' && err
                      ? err
                      : 'Google Drive sync failed',
                'error',
            );
        } finally {
            setBusy(false);
        }
    };

    const handleDisconnectGDrive = async () => {
        setBusy(true);
        try {
            await disconnectGoogleDriveAccount();
            await refresh();
            pushToast(t('settings.cloudDisconnected'), 'info');
        } catch (err) {
            pushToast(err instanceof Error ? err.message : 'Disconnect failed', 'error');
        } finally {
            setBusy(false);
        }
    };

    const webdavConnected = Boolean(overview?.webdav?.url);
    const gdriveConnected = Boolean(overview?.gdrive?.connected);

    return (
        <section data-testid="settings-cloud-sync-section" className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                    <IconCloud size={15} className="text-[var(--accent)]" />
                    <h3 className="text-sm font-semibold text-[var(--text-primary)] m-0">
                        {t('settings.cloudSyncTitle')}
                    </h3>
                </div>
                <div className="flex items-center gap-1.5">
                    {webdavConnected ? <Badge tone="success">WebDAV</Badge> : null}
                    {gdriveConnected ? <Badge tone="success">Google Drive</Badge> : null}
                </div>
            </div>

            <div className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-4 flex flex-col gap-3.5">
                <p className="text-xs text-[var(--text-secondary)] m-0 leading-relaxed">
                    {t('settings.cloudSyncDesc')}
                </p>

                <Segmented<CloudSyncProviderKind>
                    aria-label={t('settings.cloudSyncTitle')}
                    value={activeKind}
                    onChange={setActiveKind}
                    className="w-full"
                    options={[
                        { value: 'webdav', label: 'WebDAV' },
                        { value: 'gdrive', label: 'Google Drive' },
                    ]}
                />

                {activeKind === 'webdav' ? (
                    <Form
                        onSubmit={e => void handleSaveWebDav(e)}
                        data-testid="cloud-webdav-panel"
                        className="flex flex-col gap-3"
                    >
                        <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                                {t('settings.webdavTitle')}
                            </span>
                            <Badge tone={webdavConnected ? 'success' : 'neutral'}>
                                {webdavConnected
                                    ? t('settings.cloudConnected')
                                    : t('settings.cloudDisconnected')}
                            </Badge>
                        </div>

                        <label className="flex flex-col gap-1 text-xs">
                            <span className="font-medium text-[var(--text-secondary)]">
                                {t('settings.webdavUrl')}
                            </span>
                            <Input
                                type="url"
                                required
                                value={davUrl}
                                onChange={e => setDavUrl(e.target.value)}
                                placeholder={t('settings.webdavUrlPlaceholder')}
                                data-testid="webdav-url-input"
                                className="h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                            />
                        </label>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <label className="flex flex-col gap-1 text-xs">
                                <span className="font-medium text-[var(--text-secondary)]">
                                    {t('settings.webdavUsername')}
                                </span>
                                <Input
                                    type="text"
                                    value={davUser}
                                    onChange={e => setDavUser(e.target.value)}
                                    data-testid="webdav-username-input"
                                    className="h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                />
                            </label>

                            <label className="flex flex-col gap-1 text-xs">
                                <span className="font-medium text-[var(--text-secondary)]">
                                    {t('settings.webdavPassword')}
                                </span>
                                <Input
                                    type="password"
                                    visibilityToggle={false}
                                    value={davPass}
                                    onChange={e => setDavPass(e.target.value)}
                                    placeholder={
                                        overview?.webdav?.hasPassword ? '•••••••• (saved)' : ''
                                    }
                                    data-testid="webdav-password-input"
                                    className="h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                                />
                            </label>
                        </div>

                        <label className="flex items-center justify-between gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
                            <span>{t('settings.cloudSyncBooks')}</span>
                            <Switch
                                wrapLabel={false}
                                checked={davSyncBooks}
                                onChange={e => setDavSyncBooks(e.target.checked)}
                                data-testid="webdav-sync-books-checkbox"
                            />
                        </label>

                        {!isTauriRuntime() ? (
                            <p className="text-[11px] text-[var(--text-muted)] m-0 leading-relaxed">
                                {t('settings.webdavCorsNote')}
                            </p>
                        ) : null}

                        {overview?.webdav?.lastSyncAt ? (
                            <div className="text-[11px] text-[var(--text-muted)]">
                                {new Date(overview.webdav.lastSyncAt).toLocaleString()}
                            </div>
                        ) : null}

                        <div className="flex flex-wrap items-center gap-2">
                            <Button
                                type="submit"
                                size="sm"
                                variant="secondary"
                                disabled={busy || !davUrl.trim()}
                                data-testid="webdav-save-test-btn"
                            >
                                {t('settings.webdavSave')}
                            </Button>
                            {webdavConnected ? (
                                <>
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="primary"
                                        disabled={busy}
                                        onClick={() => void handleSyncWebDav()}
                                        data-testid="webdav-sync-now-btn"
                                    >
                                        <IconSync size={13} className={busy ? 'animate-spin' : ''} />
                                        {t('settings.cloudSyncNow')}
                                    </Button>
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="ghost"
                                        disabled={busy}
                                        onClick={() => setConfirmDisconnect('webdav')}
                                        data-testid="webdav-clear-btn"
                                    >
                                        <IconTrash size={13} />
                                        {t('settings.webdavClear')}
                                    </Button>
                                </>
                            ) : null}
                        </div>
                    </Form>
                ) : (
                    <div data-testid="cloud-gdrive-panel" className="flex flex-col gap-3">
                        <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-[var(--text-primary)]">
                                {t('settings.gdriveTitle')}
                            </span>
                            <Badge tone={gdriveConnected ? 'success' : 'neutral'}>
                                {gdriveConnected
                                    ? overview?.gdrive?.email || t('settings.cloudConnected')
                                    : t('settings.cloudDisconnected')}
                            </Badge>
                        </div>

                        <label className="flex flex-col gap-1 text-xs">
                            <span className="font-medium text-[var(--text-secondary)]">
                                {t('settings.gdriveClientId')}
                            </span>
                            <Input
                                type="text"
                                value={gdriveClientId}
                                onChange={e => setGdriveClientId(e.target.value)}
                                placeholder={t('settings.gdriveClientIdPlaceholder')}
                                data-testid="gdrive-client-id-input"
                                className="h-9 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                            />
                        </label>

                        <label className="flex items-center justify-between gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
                            <span>{t('settings.cloudSyncBooks')}</span>
                            <Switch
                                wrapLabel={false}
                                checked={gdriveSyncBooks}
                                onChange={e => {
                                    const next = e.target.checked;
                                    setGdriveSyncBooks(next);
                                    void updateGoogleDriveSyncBooksOption(next);
                                }}
                                data-testid="gdrive-sync-books-checkbox"
                            />
                        </label>

                        {overview?.gdrive?.lastSyncAt ? (
                            <div className="text-[11px] text-[var(--text-muted)]">
                                {new Date(overview.gdrive.lastSyncAt).toLocaleString()}
                            </div>
                        ) : null}

                        <div className="flex flex-wrap items-center gap-2">
                            {!gdriveConnected ? (
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="primary"
                                    disabled={busy || !gdriveClientId.trim()}
                                    onClick={() => void handleConnectGDrive()}
                                    data-testid="gdrive-connect-btn"
                                >
                                    <IconCloud size={14} />
                                    {t('settings.gdriveSignIn')}
                                </Button>
                            ) : (
                                <>
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="primary"
                                        disabled={busy}
                                        onClick={() => void handleSyncGDrive()}
                                        data-testid="gdrive-sync-now-btn"
                                    >
                                        <IconSync size={13} className={busy ? 'animate-spin' : ''} />
                                        {t('settings.cloudSyncNow')}
                                    </Button>
                                    <Button
                                        type="button"
                                        size="sm"
                                        variant="secondary"
                                        disabled={busy}
                                        onClick={() => setConfirmDisconnect('gdrive')}
                                        data-testid="gdrive-disconnect-btn"
                                    >
                                        {t('settings.gdriveDisconnect')}
                                    </Button>
                                </>
                            )}
                        </div>
                    </div>
                )}
            </div>

            <ConfirmDialog
                open={confirmDisconnect !== null}
                title={
                    confirmDisconnect === 'webdav'
                        ? t('settings.webdavClear')
                        : t('settings.gdriveDisconnect')
                }
                message={t('settings.cloudDisconnectConfirm', {
                    provider: confirmDisconnect === 'webdav' ? 'WebDAV' : 'Google Drive',
                })}
                busy={busy}
                onCancel={() => setConfirmDisconnect(null)}
                onConfirm={async () => {
                    const target = confirmDisconnect;
                    setConfirmDisconnect(null);
                    if (target === 'webdav') {
                        await handleClearWebDav();
                    } else if (target === 'gdrive') {
                        await handleDisconnectGDrive();
                    }
                }}
            />
        </section>
    );
}
