export function isTauriRuntime(): boolean {
    return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function isAndroidRuntime(): boolean {
    if (typeof navigator === 'undefined') return false;
    return /android/i.test(navigator.userAgent);
}

export function detectClientPlatform(): string {
    if (typeof navigator === 'undefined') return 'node';
    const ua = navigator.userAgent.toLowerCase();
    if (isTauriRuntime()) {
        if (ua.includes('android')) return 'tauri-android';
        if (ua.includes('mac')) return 'tauri-macos';
        if (ua.includes('win')) return 'tauri-windows';
        return 'tauri-linux';
    }
    if (ua.includes('android')) return 'web-android';
    if (ua.includes('iphone') || ua.includes('ipad')) return 'web-ios';
    return 'web';
}

export function normalizeServerUrl(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) {
        throw new Error('Server URL is required');
    }
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Server URL must start with http:// or https://');
    }
    return parsed.toString().replace(/\/+$/, '');
}
