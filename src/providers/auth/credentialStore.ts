import type { BookSourceConfig, SourceCredentialEntry } from '../../types/index.ts';
import { getKv, setKv } from '../../storage/repositories.ts';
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

export async function saveBookSources(sources: BookSourceConfig[]): Promise<void> {
    await setKv(SOURCES_KV_KEY, sources);
}

export async function loadActiveSyncSourceId(): Promise<string | null | undefined> {
    const saved = await getKv<string | null>(ACTIVE_SYNC_KV_KEY);
    if (saved === ACTIVE_SYNC_DISABLED_SENTINEL) return null;
    if (typeof saved === 'string' && saved.trim()) return saved;
    return undefined;
}

export async function saveActiveSyncSourceId(sourceId: string | null): Promise<void> {
    if (!sourceId) {
        await setKv(ACTIVE_SYNC_KV_KEY, ACTIVE_SYNC_DISABLED_SENTINEL);
    } else {
        await setKv(ACTIVE_SYNC_KV_KEY, sourceId);
    }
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
        } catch (err) {
            console.warn('[OmniReader] Native credential store read failed, falling back to IDB:', err);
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
        if (entry?.access_token) {
            map.set(id, entry);
        }
    }
    return { credentials: map, tauriActiveSyncSourceId: null };
}

export async function saveSourceCredential(
    entry: SourceCredentialEntry,
    options: { persistWebSession?: boolean; setActiveSync?: boolean } = {},
): Promise<void> {
    if (isTauriRuntime()) {
        try {
            await tauriInvoke<TauriCredentialsSnapshot>('save_source_credential', {
                entry,
                setActiveSync: options.setActiveSync ?? null,
            });
            return;
        } catch (err) {
            console.warn('[OmniReader] Native credential store write failed, falling back to IDB:', err);
            const persisted = {
                ...((await getKv<Record<string, SourceCredentialEntry>>(WEB_PERSISTED_CREDS_KV_KEY)) ?? {}),
            };
            persisted[entry.source_id] = entry;
            await setKv(WEB_PERSISTED_CREDS_KV_KEY, persisted);
            return;
        }
    }

    const persist = options.persistWebSession ?? true;
    const persisted = {
        ...((await getKv<Record<string, SourceCredentialEntry>>(WEB_PERSISTED_CREDS_KV_KEY)) ?? {}),
    };
    const ephemeral = readWebSessionMap();

    if (persist) {
        persisted[entry.source_id] = entry;
        delete ephemeral[entry.source_id];
    } else {
        ephemeral[entry.source_id] = entry;
        delete persisted[entry.source_id];
    }

    await setKv(WEB_PERSISTED_CREDS_KV_KEY, persisted);
    writeWebSessionMap(ephemeral);
}

export async function deleteSourceCredential(sourceId: string): Promise<void> {
    if (isTauriRuntime()) {
        try {
            await tauriInvoke<TauriCredentialsSnapshot>('remove_source_credential', {
                sourceId,
            });
        } catch (err) {
            console.warn('[OmniReader] Native credential store delete failed:', err);
        }
        const persisted = {
            ...((await getKv<Record<string, SourceCredentialEntry>>(WEB_PERSISTED_CREDS_KV_KEY)) ?? {}),
        };
        if (sourceId in persisted) {
            delete persisted[sourceId];
            await setKv(WEB_PERSISTED_CREDS_KV_KEY, persisted);
        }
        return;
    }

    const persisted = {
        ...((await getKv<Record<string, SourceCredentialEntry>>(WEB_PERSISTED_CREDS_KV_KEY)) ?? {}),
    };
    delete persisted[sourceId];
    await setKv(WEB_PERSISTED_CREDS_KV_KEY, persisted);

    const ephemeral = readWebSessionMap();
    delete ephemeral[sourceId];
    writeWebSessionMap(ephemeral);
}
