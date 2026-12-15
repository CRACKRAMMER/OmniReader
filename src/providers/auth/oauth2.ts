import type { BookSourceAuthScope, BookSourceConfig, ProtocolCapability } from '../../types/index.ts';
import { assertHttpUrl, parseHttpUrl } from '../../utils/urlSafety.ts';
import { isAndroidRuntime, isTauriRuntime } from '../runtime.ts';
import { ProtocolApiError } from '../types.ts';
import { buildOAuthAuthorizeUrl, generatePkcePair, parseOAuthCallbackUrl } from './pkce.ts';

const PENDING_WEB_OAUTH_KEY = 'omnireader_pending_oauth_v1';
const ANDROID_OAUTH_REDIRECT_URI = 'omnireader://auth/callback';
export const PENDING_OAUTH_TTL_MS = 10 * 60 * 1000; // 10 minutes

interface AndroidBridgeWindow extends Window {
    __OMNIREADER_PENDING_OAUTH_URI?: string | null;
    __OMNIREADER_OAUTH_CONSUMED?: boolean;
}

let activeNativeOAuthAbort: (() => void) | null = null;

export interface OAuthTokenResult {
    access_token: string;
    refresh_token: string | null;
    expires_at: number | null;
    token_type: string;
}

export interface PendingWebOAuthState {
    sourceId: string;
    sourceName: string;
    baseUrl: string;
    apiBaseUrl: string;
    adminConsoleUrl: string | null;
    capabilities: ProtocolCapability[];
    oauthConfig: NonNullable<BookSourceConfig['oauthConfig']>;
    authScope?: BookSourceAuthScope;
    persistWebSession: boolean;
    codeVerifier: string;
    state: string;
    redirectUri: string;
    createdAt: number;
}

function savePendingWebOAuth(pending: PendingWebOAuthState | null): void {
    try {
        if (typeof sessionStorage === 'undefined') return;
        if (!pending) {
            sessionStorage.removeItem(PENDING_WEB_OAUTH_KEY);
        } else {
            sessionStorage.setItem(PENDING_WEB_OAUTH_KEY, JSON.stringify(pending));
        }
    } catch {
        // Ignore restricted sessionStorage environments.
    }
}

export function loadPendingWebOAuth(): PendingWebOAuthState | null {
    try {
        if (typeof sessionStorage === 'undefined') return null;
        const raw = sessionStorage.getItem(PENDING_WEB_OAUTH_KEY);
        if (!raw) return null;
        return JSON.parse(raw) as PendingWebOAuthState;
    } catch {
        return null;
    }
}

export function consumeAndroidPendingOAuthUri(): string | null {
    if (typeof window === 'undefined') return null;
    const win = window as AndroidBridgeWindow;
    const uri = typeof win.__OMNIREADER_PENDING_OAUTH_URI === 'string'
        ? win.__OMNIREADER_PENDING_OAUTH_URI.trim()
        : '';
    if (!uri) return null;
    win.__OMNIREADER_PENDING_OAUTH_URI = null;
    win.__OMNIREADER_OAUTH_CONSUMED = true;
    return uri;
}

export async function exchangeOAuthCode(params: {
    tokenUrl: string;
    clientId: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
    fetchImpl?: typeof fetch;
}): Promise<OAuthTokenResult> {
    const safeTokenUrl = assertHttpUrl(params.tokenUrl, 'OAuth token_url');
    const fetcher = params.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    const body = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: params.clientId,
        code: params.code,
        redirect_uri: params.redirectUri,
        code_verifier: params.codeVerifier,
    });

    const res = await fetcher(safeTokenUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
        },
        body: body.toString(),
    });

    const rawText = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
        parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    } catch {
        // Non-JSON response body
    }

    if (!res.ok) {
        const msg =
            (typeof parsed.error_description === 'string' && parsed.error_description) ||
            (typeof parsed.error === 'string' && parsed.error) ||
            `OAuth token exchange failed (HTTP ${res.status})`;
        throw new ProtocolApiError(res.status, msg, 'unauthorized');
    }

    const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token : '';
    if (!accessToken) {
        throw new ProtocolApiError(502, 'OAuth server did not return access_token');
    }
    const refreshToken = typeof parsed.refresh_token === 'string' ? parsed.refresh_token : null;
    const expiresIn = typeof parsed.expires_in === 'number' ? parsed.expires_in : null;
    const tokenType = typeof parsed.token_type === 'string' ? parsed.token_type : 'Bearer';

    return {
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_at: expiresIn && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null,
        token_type: tokenType,
    };
}

export async function refreshOAuthToken(params: {
    tokenUrl: string;
    clientId: string;
    refreshToken: string;
    fetchImpl?: typeof fetch;
}): Promise<OAuthTokenResult> {
    const safeTokenUrl = assertHttpUrl(params.tokenUrl, 'OAuth token_url');
    const fetcher = params.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: params.clientId,
        refresh_token: params.refreshToken,
    });

    const res = await fetcher(safeTokenUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
        },
        body: body.toString(),
    });

    const rawText = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
        parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
    } catch {
        // Non-JSON response
    }

    if (!res.ok) {
        const msg =
            (typeof parsed.error_description === 'string' && parsed.error_description) ||
            (typeof parsed.error === 'string' && parsed.error) ||
            `OAuth token refresh failed (HTTP ${res.status})`;
        throw new ProtocolApiError(res.status, msg, 'unauthorized');
    }

    const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token : '';
    if (!accessToken) {
        throw new ProtocolApiError(502, 'OAuth refresh response missing access_token');
    }
    const nextRefresh =
        typeof parsed.refresh_token === 'string' ? parsed.refresh_token : params.refreshToken;
    const expiresIn = typeof parsed.expires_in === 'number' ? parsed.expires_in : null;
    const tokenType = typeof parsed.token_type === 'string' ? parsed.token_type : 'Bearer';

    return {
        access_token: accessToken,
        refresh_token: nextRefresh,
        expires_at: expiresIn && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null,
        token_type: tokenType,
    };
}

/**
 * RFC 7009 OAuth2 Token Revocation (best-effort; never throws on network error if caller swallows).
 */
export async function revokeOAuthToken(params: {
    revokeUrl: string;
    clientId: string;
    token: string;
    tokenTypeHint?: 'refresh_token' | 'access_token';
    fetchImpl?: typeof fetch;
}): Promise<void> {
    const safeUrl = parseHttpUrl(params.revokeUrl);
    if (!safeUrl || !params.token) return;
    const fetcher = params.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    const body = new URLSearchParams({
        token: params.token,
        client_id: params.clientId,
    });
    if (params.tokenTypeHint) {
        body.set('token_type_hint', params.tokenTypeHint);
    }
    await fetcher(safeUrl.toString(), {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
        },
        body: body.toString(),
    });
}

export async function startWebOAuthRedirect(params: {
    sourceId: string;
    sourceName: string;
    baseUrl: string;
    apiBaseUrl: string;
    adminConsoleUrl: string | null;
    capabilities: ProtocolCapability[];
    oauthConfig: NonNullable<BookSourceConfig['oauthConfig']>;
    authScope?: BookSourceAuthScope;
    persistWebSession: boolean;
    signup?: boolean;
    extraAuthorizeParams?: Record<string, string>;
}): Promise<string> {
    const safeAuthorizeBase = assertHttpUrl(params.oauthConfig.authorizeUrl, 'OAuth authorize_url');
    assertHttpUrl(params.oauthConfig.tokenUrl, 'OAuth token_url');

    const pkce = await generatePkcePair();
    const redirectUri = `${window.location.origin}/auth/callback`;
    const authorizeUrl = buildOAuthAuthorizeUrl({
        authorizeUrl: safeAuthorizeBase,
        clientId: params.oauthConfig.clientId,
        redirectUri,
        scopes: params.oauthConfig.scopes,
        state: pkce.state,
        codeChallenge: pkce.codeChallenge,
        signup: params.signup,
        signupHintParam: params.oauthConfig.signupHintParam,
        extraParams: params.extraAuthorizeParams,
    });

    savePendingWebOAuth({
        sourceId: params.sourceId,
        sourceName: params.sourceName,
        baseUrl: params.baseUrl,
        apiBaseUrl: params.apiBaseUrl,
        adminConsoleUrl: params.adminConsoleUrl,
        capabilities: params.capabilities,
        oauthConfig: params.oauthConfig,
        authScope: params.authScope,
        persistWebSession: params.persistWebSession,
        codeVerifier: pkce.codeVerifier,
        state: pkce.state,
        redirectUri,
        createdAt: Date.now(),
    });

    window.location.assign(authorizeUrl);
    return authorizeUrl;
}

export async function consumeWebOAuthCallbackIfPresent(
    fetchImpl?: typeof fetch,
): Promise<{ pending: PendingWebOAuthState; token: OAuthTokenResult } | null> {
    if (typeof window === 'undefined' || isTauriRuntime()) return null;

    const currentUrl = new URL(window.location.href);
    const hasCallbackParams =
        currentUrl.searchParams.has('code') || currentUrl.searchParams.has('error');
    const isCallbackPath =
        currentUrl.pathname === '/auth/callback' ||
        currentUrl.pathname.endsWith('/auth/callback');
    if (!isCallbackPath && !hasCallbackParams) return null;

    const pending = loadPendingWebOAuth();
    if (!pending) return null;

    const parsed = parseOAuthCallbackUrl(currentUrl.toString());
    // If another OAuth flow (e.g. Google Drive) owns this callback state, leave URL untouched for it.
    if (parsed.state && parsed.state !== pending.state) {
        if (
            !Number.isFinite(pending.createdAt) ||
            Date.now() - pending.createdAt > PENDING_OAUTH_TTL_MS
        ) {
            savePendingWebOAuth(null);
        }
        return null;
    }

    savePendingWebOAuth(null);

    // Strip OAuth code & state from the browser history immediately.
    try {
        window.history.replaceState({}, document.title, '/');
    } catch {
        // Ignore history restrictions.
    }

    if (
        !Number.isFinite(pending.createdAt) ||
        Date.now() - pending.createdAt > PENDING_OAUTH_TTL_MS
    ) {
        throw new ProtocolApiError(
            401,
            'OAuth sign-in session expired (exceeded 10 minutes). Please try again.',
            'unauthorized',
        );
    }

    if (parsed.error) {
        throw new ProtocolApiError(
            401,
            parsed.errorDescription || `OAuth authorization failed: ${parsed.error}`,
            'unauthorized',
        );
    }
    if (!parsed.code || !parsed.state || parsed.state !== pending.state) {
        throw new ProtocolApiError(401, 'Invalid OAuth callback state or missing code', 'unauthorized');
    }

    const token = await exchangeOAuthCode({
        tokenUrl: pending.oauthConfig.tokenUrl,
        clientId: pending.oauthConfig.clientId,
        code: parsed.code,
        redirectUri: pending.redirectUri,
        codeVerifier: pending.codeVerifier,
        fetchImpl,
    });

    return { pending, token };
}

export async function cancelNativeOAuthFlow(): Promise<void> {
    activeNativeOAuthAbort?.();
    activeNativeOAuthAbort = null;
    if (isTauriRuntime() && !isAndroidRuntime()) {
        try {
            const { invoke } = await import('@tauri-apps/api/core');
            await invoke<void>('cancel_oauth_loopback');
        } catch {
            // Ignore when no loopback listener is active.
        }
    }
}

export async function runNativeOAuthFlow(params: {
    oauthConfig: NonNullable<BookSourceConfig['oauthConfig']>;
    signup?: boolean;
    extraAuthorizeParams?: Record<string, string>;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
}): Promise<OAuthTokenResult> {
    const safeAuthorizeBase = assertHttpUrl(params.oauthConfig.authorizeUrl, 'OAuth authorize_url');
    assertHttpUrl(params.oauthConfig.tokenUrl, 'OAuth token_url');

    const pkce = await generatePkcePair();
    const { invoke } = await import('@tauri-apps/api/core');
    const openExternal = (url: string) => invoke<void>('open_external_url', { url });

    let redirectUri: string;
    const isAndroid = isAndroidRuntime();

    if (isAndroid) {
        redirectUri = ANDROID_OAUTH_REDIRECT_URI;
        // Clear any stale pre-existing callback before opening the browser
        consumeAndroidPendingOAuthUri();
        if (typeof window !== 'undefined') {
            (window as AndroidBridgeWindow).__OMNIREADER_OAUTH_CONSUMED = false;
        }
    } else {
        try {
            redirectUri = await invoke<string>('start_oauth_loopback', {
                expectedState: pkce.state,
            });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(msg);
        }
    }

    const authorizeUrl = buildOAuthAuthorizeUrl({
        authorizeUrl: safeAuthorizeBase,
        clientId: params.oauthConfig.clientId,
        redirectUri,
        scopes: params.oauthConfig.scopes,
        state: pkce.state,
        codeChallenge: pkce.codeChallenge,
        signup: params.signup,
        signupHintParam: params.oauthConfig.signupHintParam,
        extraParams: params.extraAuthorizeParams,
    });

    const timeoutMs = params.timeoutMs ?? 180_000;

    const callbackUrl = await new Promise<string>((resolve, reject) => {
        let settled = false;
        let unlistenTauri: (() => void) | null = null;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const cleanup = () => {
            if (timer) clearTimeout(timer);
            window.removeEventListener('omnireader-oauth-callback', onWindowCallback);
            unlistenTauri?.();
            if (activeNativeOAuthAbort === abortThisFlow) {
                activeNativeOAuthAbort = null;
            }
        };

        const finish = (cbUrl: string) => {
            if (settled) return;
            settled = true;
            if (typeof window !== 'undefined') {
                const win = window as AndroidBridgeWindow;
                win.__OMNIREADER_PENDING_OAUTH_URI = null;
                win.__OMNIREADER_OAUTH_CONSUMED = true;
            }
            cleanup();
            resolve(cbUrl);
        };

        const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            if (!isAndroid) {
                void invoke<void>('cancel_oauth_loopback').catch(() => {});
            }
            cleanup();
            reject(err);
        };

        const abortThisFlow = () => {
            fail(new Error('OAuth sign-in canceled'));
        };
        activeNativeOAuthAbort = abortThisFlow;

        const matchesExpectedState = (rawUrl: string): boolean => {
            try {
                const parsed = new URL(rawUrl);
                return parsed.searchParams.get('state') === pkce.state;
            } catch {
                return false;
            }
        };

        const onWindowCallback = (evt: Event) => {
            const detail = (evt as CustomEvent<string>).detail;
            if (typeof detail === 'string' && detail.length > 0 && matchesExpectedState(detail)) {
                finish(detail);
            }
        };

        timer = setTimeout(() => {
            if (!isAndroid) {
                void invoke<void>('cancel_oauth_loopback').catch(() => {});
            }
            fail(new Error('OAuth sign-in timed out. Please try again.'));
        }, timeoutMs);

        if (isAndroid) {
            window.addEventListener('omnireader-oauth-callback', onWindowCallback);
            // If an intent arrived synchronously right as the listener mounted, consume it if state matches
            const buffered = consumeAndroidPendingOAuthUri();
            if (buffered && matchesExpectedState(buffered)) {
                finish(buffered);
                return;
            }
            void openExternal(authorizeUrl).catch((err: unknown) =>
                fail(err instanceof Error ? err : new Error(String(err))),
            );
        } else {
            void import('@tauri-apps/api/event')
                .then(({ listen }) =>
                    listen<string>('omnireader-oauth-callback', event => {
                        if (typeof event.payload === 'string' && event.payload.length > 0) {
                            finish(event.payload);
                        }
                    }),
                )
                .then(unlisten => {
                    unlistenTauri = unlisten;
                    if (settled) {
                        unlisten();
                        return;
                    }
                    return openExternal(authorizeUrl);
                })
                .catch((err: unknown) => fail(err instanceof Error ? err : new Error(String(err))));
        }
    });

    const parsed = parseOAuthCallbackUrl(callbackUrl);
    if (parsed.error) {
        throw new ProtocolApiError(
            401,
            parsed.errorDescription || `OAuth authorization failed: ${parsed.error}`,
            'unauthorized',
        );
    }
    if (!parsed.code || !parsed.state || parsed.state !== pkce.state) {
        throw new ProtocolApiError(401, 'OAuth callback state mismatch', 'unauthorized');
    }

    return exchangeOAuthCode({
        tokenUrl: params.oauthConfig.tokenUrl,
        clientId: params.oauthConfig.clientId,
        code: parsed.code,
        redirectUri,
        codeVerifier: pkce.codeVerifier,
        fetchImpl: params.fetchImpl,
    });
}
