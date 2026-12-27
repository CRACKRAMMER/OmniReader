import { deleteKv, getKv, setKv, updateKvIfUnchanged } from '../../storage/repositories.ts';
import { hydrateLocalLibrary } from '../../stores/libraryStore.ts';
import {
    flushPendingPreferences,
    flushPendingProgress,
    flushReadingSession,
    refreshReaderAnnotationsAndPrefs,
} from '../../stores/readerStore.ts';
import { hydrateReadingStats } from '../../stores/statsStore.ts';
import { refreshPendingCount } from '../../stores/syncStore.ts';
import type { SourceCredentialEntry } from '../../types/index.ts';
import {
    deleteSourceCredential,
    loadAllSourceCredentials,
    saveSourceCredential,
} from '../auth/credentialStore.ts';
import type {
    CloudSyncResult,
    GoogleDriveSyncConfig,
    WebDavSyncConfig,
} from './cloudSyncTypes.ts';
import {
    consumePendingWebGoogleDriveCallback,
    fetchGoogleDriveAccountInfo,
    getDefaultGoogleDriveClientId,
    startGoogleDriveAuth,
    syncWithGoogleDrive,
} from './googleDriveSync.ts';
import { syncWithWebDav, testWebDavConnection } from './webdavSync.ts';

const WEBDAV_CONFIG_KV = 'cloud_webdav_config_v1';
const GDRIVE_CONFIG_KV = 'cloud_gdrive_config_v1';
const WEBDAV_CRED_ID = '__cloud_webdav__';
const GDRIVE_CRED_ID = '__cloud_gdrive__';

// Serialize only the local read/check/write phase. A pending network request must
// never prevent the user from disconnecting or replacing their account.
let pendingAccountWrite = Promise.resolve();

async function withCloudAccountLock<T>(operation: () => Promise<T>): Promise<T> {
    if (typeof navigator !== 'undefined' && navigator.locks) {
        return await navigator.locks.request('omnireader-cloud-accounts', operation);
    }
    const result = pendingAccountWrite.then(operation);
    pendingAccountWrite = result.then(() => {}, () => {});
    return result;
}

function matchesWebDavAccount(
    config: Pick<WebDavSyncConfig, 'url' | 'username'>,
    credential: SourceCredentialEntry | null | undefined,
): credential is SourceCredentialEntry {
    if (!credential?.base_url || !credential.access_token) return false;
    try {
        return new URL(config.url).origin === new URL(credential.base_url).origin &&
            config.username === (credential.user_name ?? '');
    } catch {
        return false;
    }
}

export interface CloudSyncOverview {
    webdav: (WebDavSyncConfig & { hasPassword: boolean }) | null;
    gdrive: (GoogleDriveSyncConfig & { connected: boolean }) | null;
}

async function getCloudCredential(credId: string): Promise<SourceCredentialEntry | null> {
    const bundle = await loadAllSourceCredentials();
    return bundle.credentials.get(credId) ?? null;
}

export async function loadCloudSyncOverview(): Promise<CloudSyncOverview> {
    const [webdavCfg, gdriveCfg, credBundle] = await Promise.all([
        getKv<WebDavSyncConfig>(WEBDAV_CONFIG_KV),
        getKv<GoogleDriveSyncConfig>(GDRIVE_CONFIG_KV),
        loadAllSourceCredentials(),
    ]);

    const webdavCred = credBundle.credentials.get(WEBDAV_CRED_ID);
    const gdriveCred = credBundle.credentials.get(GDRIVE_CRED_ID);

    return {
        webdav: webdavCfg?.url
            ? {
                  ...webdavCfg,
                  hasPassword: matchesWebDavAccount(webdavCfg, webdavCred),
              }
            : null,
        gdrive: {
            clientId: gdriveCfg?.clientId || getDefaultGoogleDriveClientId(),
            email: gdriveCfg?.email,
            displayName: gdriveCfg?.displayName,
            syncBookFiles: Boolean(gdriveCfg?.syncBookFiles),
            lastSyncAt: gdriveCfg?.lastSyncAt ?? null,
            connected: Boolean(gdriveCred?.access_token),
        },
    };
}

export async function saveAndTestWebDavConfig(input: {
    url: string;
    username: string;
    password: string;
    syncBookFiles: boolean;
}): Promise<{ entriesCount: number }> {
    const existingCred = await getCloudCredential(WEBDAV_CRED_ID);
    const trimmedUrl = input.url.trim();
    const trimmedUser = input.username.trim();
    const canReusePassword = matchesWebDavAccount({ url: trimmedUrl, username: trimmedUser }, existingCred);
    const effectivePassword = input.password || (canReusePassword ? existingCred?.access_token : '') || '';
    const testRes = await testWebDavConnection(
        { url: trimmedUrl, username: trimmedUser },
        effectivePassword,
    );

    await withCloudAccountLock(async () => {
        const current = await getCloudCredential(WEBDAV_CRED_ID);
        if (current?.updated_at !== existingCred?.updated_at || current?.access_token !== existingCred?.access_token) {
            throw new Error('WebDAV connection changed. Test the current settings again.');
        }
        const prevCfg = await getKv<WebDavSyncConfig>(WEBDAV_CONFIG_KV);
        const cfg: WebDavSyncConfig = {
            url: trimmedUrl,
            username: trimmedUser,
            syncBookFiles: input.syncBookFiles,
            lastSyncAt: prevCfg?.url === trimmedUrl && prevCfg.username === trimmedUser
                ? prevCfg.lastSyncAt ?? null : null,
        };
        if (effectivePassword) {
            await saveSourceCredential(
                {
                    source_id: WEBDAV_CRED_ID,
                    base_url: cfg.url,
                    auth_type: 'bearer_token',
                    access_token: effectivePassword,
                    refresh_token: null,
                    expires_at: null,
                    session_id: null,
                    user_name: cfg.username,
                    updated_at: Date.now(),
                },
                { persistWebSession: true, setActiveSync: false },
            );
        } else if (existingCred) {
            await deleteSourceCredential(WEBDAV_CRED_ID);
        }
        await setKv(WEBDAV_CONFIG_KV, cfg);
    });
    return { entriesCount: testRes.entriesCount };
}

export async function clearWebDavConfig(): Promise<void> {
    await withCloudAccountLock(async () => {
        await deleteSourceCredential(WEBDAV_CRED_ID);
        await deleteKv(WEBDAV_CONFIG_KV);
    });
}

export async function runWebDavSyncNow(syncBookFilesOverride?: boolean): Promise<CloudSyncResult> {
    await flushPendingPreferences();
    await flushPendingProgress();
    await flushReadingSession(Date.now(), 5);
    const [cfg, cred] = await withCloudAccountLock(() => Promise.all([
        getKv<WebDavSyncConfig>(WEBDAV_CONFIG_KV),
        getCloudCredential(WEBDAV_CRED_ID),
    ]));
    if (!cfg?.url) {
        throw new Error('WebDAV is not configured');
    }
    const nextCfg: WebDavSyncConfig = {
        ...cfg,
        syncBookFiles: syncBookFilesOverride ?? cfg.syncBookFiles,
    };

    const result = await syncWithWebDav({
        config: nextCfg,
        password: matchesWebDavAccount(cfg, cred) ? cred.access_token : '',
        assertConnected: () => withCloudAccountLock(async () => {
            const [current, saved] = await Promise.all([
                getKv<WebDavSyncConfig>(WEBDAV_CONFIG_KV), getCloudCredential(WEBDAV_CRED_ID),
            ]);
            if (current?.url !== cfg.url || current.username !== cfg.username ||
                cred?.updated_at !== saved?.updated_at || cred?.access_token !== saved?.access_token) {
                throw new Error('WebDAV connection changed. Restart sync with the current account.');
            }
        }),
    }).finally(hydrateAllAfterCloudSync);
    await updateKvIfUnchanged(WEBDAV_CONFIG_KV, cfg, { ...nextCfg, lastSyncAt: result.syncedAt });
    return result;
}

export async function connectGoogleDriveAccount(input: {
    clientId: string;
    syncBookFiles: boolean;
}): Promise<{ connected: boolean; email?: string }> {
    const clientId = input.clientId.trim() || getDefaultGoogleDriveClientId();
    await withCloudAccountLock(async () => {
        const prevCfg = await getKv<GoogleDriveSyncConfig>(GDRIVE_CONFIG_KV);
        await setKv(GDRIVE_CONFIG_KV, {
            ...prevCfg,
            clientId,
            syncBookFiles: input.syncBookFiles,
        } satisfies GoogleDriveSyncConfig);
    });

    const token = await startGoogleDriveAuth(clientId);
    if (!token) {
        // Web redirect flow in progress
        return { connected: false };
    }

    const info = await fetchGoogleDriveAccountInfo(token.access_token).catch(() => ({
        email: undefined,
        displayName: undefined,
    }));
    await withCloudAccountLock(async () => {
        const latestCfg = await getKv<GoogleDriveSyncConfig>(GDRIVE_CONFIG_KV);
        const sameAccount = Boolean(info.email && latestCfg?.email && info.email === latestCfg.email);
        await saveSourceCredential(
            {
                source_id: GDRIVE_CRED_ID,
                base_url: 'https://www.googleapis.com/drive/v3',
                auth_type: 'oauth2_pkce',
                access_token: token.access_token,
                refresh_token: token.refresh_token,
                expires_at: token.expires_at,
                session_id: null,
                user_email: info.email,
                user_name: info.displayName,
                updated_at: Date.now(),
            },
            { persistWebSession: true, setActiveSync: false },
        );
        await setKv(GDRIVE_CONFIG_KV, {
            clientId,
            email: info.email,
            displayName: info.displayName,
            syncBookFiles: input.syncBookFiles,
            lastSyncAt: sameAccount ? (latestCfg?.lastSyncAt ?? null) : null,
        } satisfies GoogleDriveSyncConfig);
    });
    return { connected: true, email: info.email };
}

export async function completeWebGoogleDriveCallbackIfPresent(): Promise<string | null> {
    const res = await consumePendingWebGoogleDriveCallback();
    if (!res) return null;
    const info = await fetchGoogleDriveAccountInfo(res.token.access_token).catch(() => ({
        email: undefined,
        displayName: undefined,
    }));
    await withCloudAccountLock(async () => {
        const latestCfg = await getKv<GoogleDriveSyncConfig>(GDRIVE_CONFIG_KV);
        const sameAccount = Boolean(info.email && latestCfg?.email && info.email === latestCfg.email);
        await saveSourceCredential(
            {
                source_id: GDRIVE_CRED_ID,
                base_url: 'https://www.googleapis.com/drive/v3',
                auth_type: 'oauth2_pkce',
                access_token: res.token.access_token,
                refresh_token: res.token.refresh_token,
                expires_at: res.token.expires_at,
                session_id: null,
                user_email: info.email,
                user_name: info.displayName,
                updated_at: Date.now(),
            },
            { persistWebSession: true, setActiveSync: false },
        );
        await setKv(GDRIVE_CONFIG_KV, {
            clientId: res.clientId,
            email: info.email,
            displayName: info.displayName,
            syncBookFiles: latestCfg?.syncBookFiles ?? false,
            lastSyncAt: sameAccount ? (latestCfg?.lastSyncAt ?? null) : null,
        } satisfies GoogleDriveSyncConfig);
    });
    return info.email || 'Google Drive';
}

export async function disconnectGoogleDriveAccount(): Promise<void> {
    const tokenToRevoke = await withCloudAccountLock(async () => {
        const existingCred = await getCloudCredential(GDRIVE_CRED_ID);
        const prevCfg = await getKv<GoogleDriveSyncConfig>(GDRIVE_CONFIG_KV);
        if (prevCfg) {
            await setKv(GDRIVE_CONFIG_KV, {
                clientId: prevCfg.clientId,
                syncBookFiles: prevCfg.syncBookFiles,
                lastSyncAt: null,
            } satisfies GoogleDriveSyncConfig);
        }
        await deleteSourceCredential(GDRIVE_CRED_ID);
        return existingCred?.refresh_token || existingCred?.access_token;
    });
    if (tokenToRevoke) {
        const body = new URLSearchParams({ token: tokenToRevoke }).toString();
        await globalThis
            .fetch('https://oauth2.googleapis.com/revoke', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body,
            })
            .catch(() => {});
    }
}

export async function updateGoogleDriveSyncBooksOption(syncBookFiles: boolean): Promise<void> {
    await withCloudAccountLock(async () => {
        const prevCfg = await getKv<GoogleDriveSyncConfig>(GDRIVE_CONFIG_KV);
        await setKv(GDRIVE_CONFIG_KV, {
            clientId: prevCfg?.clientId || getDefaultGoogleDriveClientId(),
            email: prevCfg?.email,
            displayName: prevCfg?.displayName,
            syncBookFiles,
            lastSyncAt: prevCfg?.lastSyncAt ?? null,
        } satisfies GoogleDriveSyncConfig);
    });
}

export async function runGoogleDriveSyncNow(
    syncBookFilesOverride?: boolean,
): Promise<CloudSyncResult> {
    await flushPendingPreferences();
    await flushPendingProgress();
    await flushReadingSession(Date.now(), 5);
    const [cfg, cred] = await withCloudAccountLock(() => Promise.all([
        getKv<GoogleDriveSyncConfig>(GDRIVE_CONFIG_KV),
        getCloudCredential(GDRIVE_CRED_ID),
    ]));
    if (!cfg?.clientId || !cred?.access_token) {
        throw new Error('Google Drive is not connected');
    }
    const nextCfg: GoogleDriveSyncConfig = {
        ...cfg,
        syncBookFiles: syncBookFilesOverride ?? cfg.syncBookFiles,
    };

    let activeCred = cred;
    const checkDriveConnection = async () => {
        const [settings, current] = await Promise.all([
            getKv<GoogleDriveSyncConfig>(GDRIVE_CONFIG_KV), getCloudCredential(GDRIVE_CRED_ID),
        ]);
        if (settings?.clientId !== cfg.clientId || settings.email !== cfg.email ||
            !current || current.updated_at !== activeCred.updated_at ||
            current.access_token !== activeCred.access_token || current.refresh_token !== activeCred.refresh_token) {
            throw new Error('Google Drive connection changed. Restart sync with the current account.');
        }
    };
    const result = await syncWithGoogleDrive({
        config: nextCfg,
        credential: cred,
        assertConnected: () => withCloudAccountLock(checkDriveConnection),
        onTokenUpdated: nextCred => withCloudAccountLock(async () => {
            await checkDriveConnection();
            await saveSourceCredential(nextCred, {
                persistWebSession: true,
                setActiveSync: false,
            });
            activeCred = nextCred;
        }),
    }).finally(hydrateAllAfterCloudSync);
    await updateKvIfUnchanged(GDRIVE_CONFIG_KV, cfg, { ...nextCfg, lastSyncAt: result.syncedAt });
    return result;
}

async function hydrateAllAfterCloudSync(): Promise<void> {
    await Promise.all([
        hydrateLocalLibrary(),
        refreshReaderAnnotationsAndPrefs(),
        hydrateReadingStats(),
        refreshPendingCount(),
    ]);
}
