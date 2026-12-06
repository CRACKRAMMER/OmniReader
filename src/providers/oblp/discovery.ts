import type {
    BookSourceAuthScope,
    DiscoveryAuthMethod,
    DiscoveryDocument,
} from '../../types/index.ts';

const VALID_AUTH_SCOPES = new Set<BookSourceAuthScope>([
    'public_catalog',
    'catalog',
    'sync',
    'legacy',
    'all',
]);

function sanitizeAuthScope(raw: unknown): BookSourceAuthScope | undefined {
    if (typeof raw === 'string' && VALID_AUTH_SCOPES.has(raw as BookSourceAuthScope)) {
        return raw as BookSourceAuthScope;
    }
    return undefined;
}
import { assertHttpUrl, parseHttpUrl } from '../../utils/urlSafety.ts';
import { normalizeServerUrl } from '../runtime.ts';
import { ProtocolApiError } from '../types.ts';

export interface DiscoveredServer {
    baseUrl: string;
    discoveryUrl: string;
    apiBaseUrl: string;
    adminConsoleUrl: string | null;
    document: DiscoveryDocument;
}

function resolveSafeHttpUrl(
    base: string,
    maybeRelative: string,
    label: string,
    requireSameOrigin = false,
): string {
    const resolved = assertHttpUrl(maybeRelative, label, base);
    const baseUrl = new URL(base);
    const resolvedUrl = new URL(resolved);
    if (baseUrl.protocol === 'https:' && resolvedUrl.protocol !== 'https:') {
        throw new Error(`Unsafe ${label}: HTTPS discovery cannot downgrade to HTTP`);
    }
    if (requireSameOrigin && resolvedUrl.origin !== baseUrl.origin) {
        throw new Error(`Unsafe ${label}: must match discovered server origin (${baseUrl.origin})`);
    }
    return resolved.replace(/\/+$/, '');
}

function resolveOptionalSafeHttpUrl(
    base: string,
    maybeRelative: string | null | undefined,
    requireSameOrigin = false,
): string | undefined {
    const parsed = parseHttpUrl(maybeRelative, base);
    if (!parsed) return undefined;
    const baseUrl = new URL(base);
    if (baseUrl.protocol === 'https:' && parsed.protocol !== 'https:') {
        return undefined;
    }
    if (requireSameOrigin && parsed.origin !== baseUrl.origin) {
        return undefined;
    }
    return parsed.toString();
}

function sanitizeDiscoveryAuthMethods(
    base: string,
    methods: DiscoveryAuthMethod[] | undefined,
): DiscoveryAuthMethod[] {
    if (!Array.isArray(methods)) return [];
    const sanitized: DiscoveryAuthMethod[] = [];
    for (const method of methods) {
        if (!method || typeof method !== 'object') continue;
        if (method.type === 'oauth2_pkce') {
            const authorizeUrl = resolveOptionalSafeHttpUrl(base, method.authorize_url);
            const tokenUrl = resolveOptionalSafeHttpUrl(base, method.token_url);
            if (!authorizeUrl || !tokenUrl || !method.client_id) {
                continue;
            }
            sanitized.push({
                ...method,
                scope: sanitizeAuthScope(method.scope),
                authorize_url: authorizeUrl,
                token_url: tokenUrl,
                logout_url: resolveOptionalSafeHttpUrl(base, method.logout_url),
                revoke_url: resolveOptionalSafeHttpUrl(base, method.revoke_url),
                pair_url: undefined,
            });
            continue;
        }
        sanitized.push({
            ...method,
            scope: sanitizeAuthScope(method.scope),
            pair_url: resolveOptionalSafeHttpUrl(base, method.pair_url, true),
            authorize_url: undefined,
            token_url: undefined,
            logout_url: undefined,
            revoke_url: undefined,
        });
    }
    return sanitized;
}

/**
 * Discover an OBLP v1 server following the subpath-first, root-origin fallback rule:
 * 1. Probe `${userUrl}/.well-known/omnireader`
 * 2. If 404 and `userUrl` has a non-root pathname, fall back to `${origin}/.well-known/omnireader`
 * 3. Resolve relative `api_base` and `admin_console_url` against the URL where discovery succeeded.
 */
export async function discoverOblpServer(
    rawUrl: string,
    fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args),
): Promise<DiscoveredServer> {
    const normalized = normalizeServerUrl(rawUrl);
    const parsed = parseHttpUrl(normalized);
    if (!parsed) {
        throw new ProtocolApiError(
            422,
            'Invalid server URL: only http:// and https:// URLs are allowed',
            'validation_failed',
        );
    }
    const hasSubpath = parsed.pathname !== '' && parsed.pathname !== '/';

    const candidates: Array<{ base: string; url: string }> = [
        { base: normalized, url: `${normalized}/.well-known/omnireader` },
    ];
    if (hasSubpath) {
        const rootOrigin = parsed.origin;
        candidates.push({
            base: rootOrigin,
            url: `${rootOrigin}/.well-known/omnireader`,
        });
    }

    let lastStatus = 0;
    let lastError = 'Server discovery failed';

    for (const candidate of candidates) {
        const res = await fetchImpl(candidate.url, {
            method: 'GET',
            headers: { Accept: 'application/json' },
        });
        if (res.status === 404) {
            lastStatus = 404;
            lastError = `OBLP discovery document not found at ${candidate.url}`;
            continue;
        }
        if (!res.ok) {
            throw new ProtocolApiError(
                res.status,
                `Discovery failed (HTTP ${res.status}) at ${candidate.url}`,
            );
        }
        const rawDoc = (await res.json()) as DiscoveryDocument;
        if (rawDoc.protocol !== 'omnireader-library' || rawDoc.protocol_version !== 1) {
            throw new ProtocolApiError(
                422,
                `Unsupported library protocol: ${String(rawDoc.protocol)} v${String(rawDoc.protocol_version)}`,
                'validation_failed',
            );
        }

        let apiBaseUrl: string;
        try {
            apiBaseUrl = resolveSafeHttpUrl(
                candidate.base,
                rawDoc.api_base || '/protocol/v1',
                'api_base',
                true,
            );
        } catch (err) {
            throw new ProtocolApiError(
                422,
                err instanceof Error ? err.message : 'Invalid api_base URL',
                'validation_failed',
            );
        }

        const adminConsoleUrl = resolveOptionalSafeHttpUrl(
            candidate.base,
            rawDoc.server?.admin_console_url,
        ) ?? null;

        const sanitizedDoc: DiscoveryDocument = {
            ...rawDoc,
            server: {
                ...rawDoc.server,
                admin_console_url: adminConsoleUrl,
            },
            auth: sanitizeDiscoveryAuthMethods(candidate.base, rawDoc.auth),
        };

        return {
            baseUrl: candidate.base,
            discoveryUrl: candidate.url,
            apiBaseUrl,
            adminConsoleUrl,
            document: sanitizedDoc,
        };
    }

    throw new ProtocolApiError(lastStatus || 404, lastError, 'not_found');
}
