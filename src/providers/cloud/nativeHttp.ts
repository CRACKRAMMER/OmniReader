import { isTauriRuntime } from '../runtime.ts';

export interface CloudHttpRequest {
    url: string;
    method: string;
    headers?: Record<string, string>;
    body?: Uint8Array | string | null;
    timeoutMs?: number;
}

export interface CloudHttpResponse {
    status: number;
    ok: boolean;
    headers: Record<string, string>;
    bytes: Uint8Array;
    text: () => string;
}

interface NativeHttpResponseWire {
    status: number;
    headers: Record<string, string>;
    body_base64: string;
}

export function bytesToBase64(bytes: Uint8Array): string {
    if (bytes.byteLength === 0) return '';
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
    }
    const chunkSize = 0x8000;
    const parts: string[] = [];
    for (let i = 0; i < bytes.byteLength; i += chunkSize) {
        const slice = bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize));
        let str = '';
        for (let j = 0; j < slice.length; j++) {
            str += String.fromCharCode(slice[j]);
        }
        parts.push(str);
    }
    return btoa(parts.join(''));
}

export function base64ToBytes(encoded: string): Uint8Array {
    if (!encoded) return new Uint8Array(0);
    if (typeof Buffer !== 'undefined') {
        const buf = Buffer.from(encoded, 'base64');
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const binary = atob(encoded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        out[i] = binary.charCodeAt(i);
    }
    return out;
}

export function utf8ToBytes(str: string): Uint8Array {
    return new TextEncoder().encode(str);
}

export function bytesToUtf8(bytes: Uint8Array): string {
    return new TextDecoder().decode(bytes);
}

export async function cloudHttpRequest(
    req: CloudHttpRequest,
    fetchImpl?: typeof fetch,
): Promise<CloudHttpResponse> {
    const bodyBytes =
        req.body == null
            ? null
            : typeof req.body === 'string'
              ? utf8ToBytes(req.body)
              : req.body;

    if (!fetchImpl && isTauriRuntime()) {
        const { invoke } = await import('@tauri-apps/api/core');
        const raw = await invoke<ArrayBuffer | Uint8Array | number[] | NativeHttpResponseWire>(
            'native_http_request',
            {
                req: {
                    url: req.url,
                    method: req.method,
                    headers: req.headers ?? {},
                    body_base64: bodyBytes ? bytesToBase64(bodyBytes) : null,
                    timeout_ms: req.timeoutMs ?? 60_000,
                },
            },
        );
        // Tauri's postMessage fallback can serialize the raw frame as a JSON byte array.
        if (raw instanceof ArrayBuffer || raw instanceof Uint8Array || Array.isArray(raw)) {
            const view = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
            if (view.byteLength < 4) {
                throw new Error('Truncated native HTTP response frame');
            }
            const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
            const headerLen = dv.getUint32(0, false);
            if (4 + headerLen > view.byteLength) {
                throw new Error('Malformed native HTTP response header frame');
            }
            const meta = JSON.parse(
                bytesToUtf8(view.subarray(4, 4 + headerLen)),
            ) as { status: number; headers?: Record<string, string> };
            const bytes = view.subarray(4 + headerLen);
            return {
                status: meta.status,
                ok: meta.status >= 200 && meta.status < 300,
                headers: meta.headers ?? {},
                bytes,
                text: () => bytesToUtf8(bytes),
            };
        }
        const bytes = base64ToBytes(raw.body_base64);
        return {
            status: raw.status,
            ok: raw.status >= 200 && raw.status < 300,
            headers: raw.headers ?? {},
            bytes,
            text: () => bytesToUtf8(bytes),
        };
    }

    const fetcher = fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer =
        controller && req.timeoutMs
            ? setTimeout(() => controller.abort(), req.timeoutMs)
            : null;

    try {
        let fetchBody: BodyInit | undefined;
        if (bodyBytes) {
            const copy = new Uint8Array(bodyBytes.byteLength);
            copy.set(bodyBytes);
            fetchBody = copy.buffer;
        }
        const res = await fetcher(req.url, {
            method: req.method,
            headers: req.headers,
            body: fetchBody,
            signal: controller?.signal,
            cache: 'no-store',
        });
        const MAX_CLOUD_HTTP_BYTES = 105 * 1024 * 1024;
        const cl = Number(res.headers.get('content-length') || '0');
        if (Number.isFinite(cl) && cl > MAX_CLOUD_HTTP_BYTES) {
            throw new Error('Cloud response exceeds 105 MiB safety limit');
        }
        let buf: Uint8Array;
        if (res.body && typeof res.body.getReader === 'function') {
            const reader = res.body.getReader();
            const chunks: Uint8Array[] = [];
            let total = 0;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value) continue;
                total += value.byteLength;
                if (total > MAX_CLOUD_HTTP_BYTES) {
                    await reader.cancel().catch(() => {});
                    throw new Error('Cloud response exceeds 105 MiB safety limit');
                }
                chunks.push(value);
            }
            buf = new Uint8Array(total);
            let offset = 0;
            for (const c of chunks) {
                buf.set(c, offset);
                offset += c.byteLength;
            }
        } else {
            buf = new Uint8Array(await res.arrayBuffer());
            if (buf.byteLength > MAX_CLOUD_HTTP_BYTES) {
                throw new Error('Cloud response exceeds 105 MiB safety limit');
            }
        }
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => {
            headers[k.toLowerCase()] = v;
        });
        return {
            status: res.status,
            ok: res.ok,
            headers,
            bytes: buf,
            text: () => bytesToUtf8(buf),
        };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

// Guard mutable snapshots and indexes. A second read is best effort on servers
// without strong validators, especially after uploading a batch of large files.
export async function snapshotWriteHeaders(
    original: CloudHttpResponse,
    reload: () => Promise<CloudHttpResponse>,
): Promise<Record<string, string>> {
    if (original.status === 404) return { 'If-None-Match': '*' };
    const etag = original.headers.etag;
    if (etag?.startsWith('"') && etag.endsWith('"')) return { 'If-Match': etag };
    await verifyCloudSnapshot(original.text(), reload);
    return {};
}

// A successful write response alone does not prove the server stored this snapshot.
export async function verifyCloudSnapshot(
    expected: string,
    reload: () => Promise<CloudHttpResponse>,
): Promise<void> {
    const current = await reload();
    if (!current.ok || current.text() !== expected) {
        throw new Error('Cloud data changed during sync. Retry to merge the latest changes.');
    }
}
