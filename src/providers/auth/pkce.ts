import { sha256 } from '@noble/hashes/sha2.js';

function base64UrlEncode(bytes: Uint8Array): string {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
        bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const RESERVED_OAUTH_PARAMS = new Set([
    'response_type',
    'client_id',
    'redirect_uri',
    'scope',
    'state',
    'code_challenge',
    'code_challenge_method',
    'nonce',
]);

function randomBytes(length: number): Uint8Array {
    if (
        typeof globalThis.crypto === 'undefined' ||
        typeof globalThis.crypto.getRandomValues !== 'function'
    ) {
        throw new Error('Cryptographically secure RNG (crypto.getRandomValues) is unavailable');
    }
    const buf = new Uint8Array(length);
    globalThis.crypto.getRandomValues(buf);
    return buf;
}

export interface PkcePair {
    codeVerifier: string;
    codeChallenge: string;
    codeChallengeMethod: 'S256';
    state: string;
}

export async function generatePkcePair(): Promise<PkcePair> {
    const codeVerifier = base64UrlEncode(randomBytes(32));
    const state = base64UrlEncode(randomBytes(16));
    const digest = sha256(new TextEncoder().encode(codeVerifier));
    const codeChallenge = base64UrlEncode(digest);
    return {
        codeVerifier,
        codeChallenge,
        codeChallengeMethod: 'S256',
        state,
    };
}

export function buildOAuthAuthorizeUrl(params: {
    authorizeUrl: string;
    clientId: string;
    redirectUri: string;
    scopes: string[];
    state: string;
    codeChallenge: string;
    signup?: boolean;
    signupHintParam?: string;
    extraParams?: Record<string, string>;
}): string {
    const url = new URL(params.authorizeUrl);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', params.clientId);
    url.searchParams.set('redirect_uri', params.redirectUri);
    url.searchParams.set('scope', params.scopes.join(' '));
    url.searchParams.set('state', params.state);
    url.searchParams.set('code_challenge', params.codeChallenge);
    url.searchParams.set('code_challenge_method', 'S256');
    if (params.extraParams) {
        for (const [k, v] of Object.entries(params.extraParams)) {
            if (k && /^[a-zA-Z0-9_.-]{1,64}$/.test(k) && !RESERVED_OAUTH_PARAMS.has(k.toLowerCase())) {
                url.searchParams.set(k, v);
            }
        }
    }
    if (params.signup) {
        const hint = params.signupHintParam || 'screen_hint=signup';
        const eqIdx = hint.indexOf('=');
        const k = (eqIdx >= 0 ? hint.slice(0, eqIdx) : hint).trim();
        const v = (eqIdx >= 0 ? hint.slice(eqIdx + 1) : 'signup').trim();
        if (k && /^[a-zA-Z0-9_.-]{1,64}$/.test(k) && !RESERVED_OAUTH_PARAMS.has(k.toLowerCase())) {
            url.searchParams.set(k, v || 'signup');
        }
    }
    return url.toString();
}

export function parseOAuthCallbackUrl(rawUrl: string): {
    code: string | null;
    state: string | null;
    error: string | null;
    errorDescription: string | null;
} {
    const parsed = new URL(rawUrl);
    return {
        code: parsed.searchParams.get('code'),
        state: parsed.searchParams.get('state'),
        error: parsed.searchParams.get('error'),
        errorDescription: parsed.searchParams.get('error_description'),
    };
}
