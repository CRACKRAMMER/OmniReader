import type { BookSourceConfig, SourceCredentialEntry } from '../../types/index.ts';
import { reqToPromise, runTx, STORES } from '../../storage/db.ts';
import { assertSourceRevision, getKv, SOURCE_REVISION_KEY } from '../../storage/repositories.ts';
import { isTauriRuntime } from '../runtime.ts';

const SOURCES_KV_KEY = 'book_sources_v1';
const ACTIVE_SYNC_KV_KEY = 'active_sync_source_id_v1';
export const ACTIVE_SYNC_DISABLED_SENTINEL = '__none__';
const WEB_PERSISTED_CREDS_KV_KEY = 'source_credentials_v1';
const WEB_SESSION_CREDS_KEY = 'omnireader_source_tokens_v1';

export interface TauriCredentialsSnapshot {
    active_sync_source_id: string | null;
    credentials: SourceCredentialEntry[];
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<T>(cmd, args);
}

function readWebSessionMap(): Record<string, SourceCredentialEntry> {
    try {
        if (typeof sessionStorage === 'undefined') return {};
        const raw = sessionStorage.getItem(WEB_SESSION_CREDS_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Record<string, SourceCredentialEntry>;
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function writeWebSessionMap(map: Record<string, SourceCredentialEntry>): void {
    try {
        if (typeof sessionStorage === 'undefined') return;
        const keys = Object.keys(map);
        if (keys.length === 0) {
            sessionStorage.removeItem(WEB_SESSION_CREDS_KEY);
        } else {
            sessionStorage.setItem(WEB_SESSION_CREDS_KEY, JSON.stringify(map));
        }
    } catch {
        // Ignore restricted sessionStorage environments.
    }
}

export async function loadBookSources(): Promise<BookSourceConfig[]> {
    const saved = await getKv<BookSourceConfig[]>(SOURCES_KV_KEY);
    return Array.isArray(saved) ? saved : [];
}

export async function saveBookSources(sources: BookSourceConfig[], expectedRevision: string | null): Promise<void> {
    await runTx([STORES.KV_SETTINGS], 'readwrite', async stores => {
        const store = stores[STORES.KV_SETTINGS];
        await assertSourceRevision(expectedRevision, store);
        await reqToPromise(store.put({ key: SOURCES_KV_KEY, value: sources }));
    });
}

export async function loadActiveSyncSourceId(): Promise<string | null | undefined> {
    const saved = await getKv<string | null>(ACTIVE_SYNC_KV_KEY);
    if (saved === ACTIVE_SYNC_DISABLED_SENTINEL) return null;
    if (typeof saved === 'string' && saved.trim()) return saved;
    return undefined;
}

async function setNativeActiveSource(sourceId: string | null): Promise<void> {
    if (isTauriRuntime()) {
        try {
            await tauriInvoke<TauriCredentialsSnapshot>('set_active_sync_source', {
                sourceId: sourceId ?? null,
            });
        } catch {
            // Older/mock runtimes without the command still persist via IndexedDB sentinel
        }
    }
}

export async function loadAllSourceCredentials(): Promise<{
    credentials: Map<string, SourceCredentialEntry>;
    tauriActiveSyncSourceId: string | null;
}> {
    const map = new Map<string, SourceCredentialEntry>();
    let tauriActiveSyncSourceId: string | null = null;
    if (isTauriRuntime()) {
        try {
            const snap = await tauriInvoke<TauriCredentialsSnapshot>('get_source_credentials');
            for (const entry of snap?.credentials ?? []) {
                if (entry.source_id && entry.access_token) {
                    map.set(entry.source_id, entry);
                }
            }
            tauriActiveSyncSourceId = snap?.active_sync_source_id ?? null;
        } catch {
            // A read failure cannot establish whether a legacy web credential is still valid.
            return { credentials: new Map(), tauriActiveSyncSourceId: null };
        }
        // Merge any IndexedDB fallback entries not present in native store
        const fallback = (await getKv<Record<string, SourceCredentialEntry>>(WEB_PERSISTED_CREDS_KV_KEY)) ?? {};
        for (const [id, entry] of Object.entries(fallback)) {
            if (entry?.access_token && !map.has(id)) {
                map.set(id, entry);
            }
        }
        return {
            credentials: map,
            tauriActiveSyncSourceId,
        };
    }

    const persisted = (await getKv<Record<string, SourceCredentialEntry>>(WEB_PERSISTED_CREDS_KV_KEY)) ?? {};
    for (const [id, entry] of Object.entries(persisted)) {
        if (entry?.access_token) {
            map.set(id, entry);
        }
    }
    const ephemeral = readWebSessionMap();
    for (const [id, entry] of Object.entries(ephemeral)) {
        // A session-only credential in this tab may predate a persistent login in another tab.
        if (entry?.access_token && !map.has(id)) {
            map.set(id, entry);
        }
    }
    return { credentials: map, tauriActiveSyncSourceId: null };
}

/** Atomically update `WEB_PERSISTED_CREDS_KV_KEY` in a single IDB `readwrite` transaction. */
async function mutatePersistedWebCreds(
    mutator: (map: Record<string, SourceCredentialEntry>) => boolean,
    expectedRevision?: string | null,
): Promise<void> {
    await runTx([STORES.KV_SETTINGS], 'readwrite', async stores => {
        const store = stores[STORES.KV_SETTINGS];
        if (expectedRevision !== undefined) await assertSourceRevision(expectedRevision, store);
        await updateWebCredentials(store, mutator);
    });
}

async function updateWebCredentials(
    store: IDBObjectStore,
    mutator: (map: Record<string, SourceCredentialEntry>) => boolean,
): Promise<void> {
    const row = await reqToPromise<{ value: Record<string, SourceCredentialEntry> } | undefined>(
        store.get(WEB_PERSISTED_CREDS_KV_KEY),
    );
    const map = { ...(row?.value ?? {}) };
    if (mutator(map)) {
        await reqToPromise(store.put({ key: WEB_PERSISTED_CREDS_KV_KEY, value: map }));
    }
}

interface SourceChange {
    expectedRevision: string | null;
    nextRevision: string;
    sources: BookSourceConfig[];
    active: string | null;
    resetId?: string;
    credential?: { sourceId: string; entry: SourceCredentialEntry | null; persist: boolean };
}

/** Publish configuration, active account, web credentials and cursor as one visible change. */
export async function commitSourceChange(change: SourceChange): Promise<void> {
    const { active, credential, sources, resetId, expectedRevision, nextRevision } = change;
    const native = isTauriRuntime();
    if (native && credential) {
        await assertSourceRevision(expectedRevision);
        if (credential.entry) {
            await tauriInvoke('save_source_credential', { entry: credential.entry, setActiveSync: false });
        } else {
            await tauriInvoke('remove_source_credential', { sourceId: credential.sourceId });
        }
    }

    await runTx([STORES.KV_SETTINGS], 'readwrite', async stores => {
        const store = stores[STORES.KV_SETTINGS];
        await assertSourceRevision(expectedRevision, store);
        if (credential) {
            await updateWebCredentials(store, map => {
                if (!native && credential.persist && credential.entry) {
                    map[credential.sourceId] = credential.entry;
                } else {
                    delete map[credential.sourceId];
                }
                return true;
            });
        }
        if (resetId) {
            await reqToPromise(store.delete('sync_cursor:' + resetId));
            await reqToPromise(store.delete('catalog_version:' + resetId));
        }
        await reqToPromise(store.put({ key: SOURCES_KV_KEY, value: sources }));
        await reqToPromise(store.put({ key: ACTIVE_SYNC_KV_KEY, value: active ?? ACTIVE_SYNC_DISABLED_SENTINEL }));
        await reqToPromise(store.put({ key: SOURCE_REVISION_KEY, value: nextRevision }));
    });
    if (!native && credential) {
        mutateWebSessionCreds(map => {
            if (!credential.persist && credential.entry) map[credential.sourceId] = credential.entry;
            else delete map[credential.sourceId];
        });
    }
    if (native) await setNativeActiveSource(active);
}

function mutateWebSessionCreds(
    mutator: (map: Record<string, SourceCredentialEntry>) => void,
): void {
    const map = readWebSessionMap();
    mutator(map);
    writeWebSessionMap(map);
}

export async function saveSourceCredential(
    entry: SourceCredentialEntry,
    options: { persistWebSession?: boolean; setActiveSync?: boolean; expectedRevision?: string | null } = {},
): Promise<void> {
    if (isTauriRuntime()) {
        await tauriInvoke<TauriCredentialsSnapshot>('save_source_credential', {
            entry,
            setActiveSync: options.setActiveSync ?? null,
        });
        await removeLegacyCredential(entry.source_id);
        return;
    }

    const persist = options.persistWebSession ?? true;
    await mutatePersistedWebCreds(map => {
        if (persist) {
            map[entry.source_id] = entry;
            return true;
        }
        if (entry.source_id in map) {
            delete map[entry.source_id];
            return true;
        }
        return false;
    }, options.expectedRevision);
    mutateWebSessionCreds(map => {
        if (persist) {
            delete map[entry.source_id];
        } else {
            map[entry.source_id] = entry;
        }
    });
}

async function removeLegacyCredential(sourceId: string): Promise<void> {
    await mutatePersistedWebCreds(map => {
        if (!Object.hasOwn(map, sourceId)) return false;
        delete map[sourceId];
        return true;
    });
}

export async function deleteSourceCredential(sourceId: string): Promise<void> {
    await removeLegacyCredential(sourceId);
    if (isTauriRuntime()) {
        await tauriInvoke<TauriCredentialsSnapshot>('remove_source_credential', { sourceId });
        return;
    }
    mutateWebSessionCreds(map => {
        delete map[sourceId];
    });
}
