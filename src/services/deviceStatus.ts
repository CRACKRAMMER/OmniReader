import type { ThemeMode } from '../types/index.ts';

export interface DeviceBatteryInfo {
    level: number; // 0..100 integer percentage
    charging: boolean;
}

interface AndroidNativeBridge {
    setSystemBarTheme?: (theme: string) => void;
    setReaderActive?: (active: boolean) => void;
    setVolumeKeyPaging?: (enabled: boolean) => void;
    setScreenBrightness?: (level: number) => void;
    setSystemStatusBarVisible?: (visible: boolean) => void;
    setSuppressSystemSelectionMenu?: (suppress: boolean) => void;
    getBatteryInfo?: () => string;
}

interface NavigatorBatteryManager {
    level: number;
    charging: boolean;
}

type WindowWithAndroidBridge = Window & {
    OmniReaderAndroid?: AndroidNativeBridge;
};

type NavigatorWithBattery = Navigator & {
    getBattery?: () => Promise<NavigatorBatteryManager>;
};

function getAndroidBridge(): AndroidNativeBridge | null {
    if (typeof window === 'undefined') return null;
    return (window as WindowWithAndroidBridge).OmniReaderAndroid ?? null;
}

export function hasAndroidNativeBridge(): boolean {
    return Boolean(getAndroidBridge());
}

export function syncAndroidSystemBars(themeOrColor: ThemeMode | string): void {
    const bridge = getAndroidBridge();
    if (!bridge) return;
    try {
        bridge.setSystemBarTheme?.(themeOrColor);
    } catch {
        // Ignore bridge teardown errors
    }
    const style = document.documentElement?.style;
    if (style) {
        // Native MainActivity already applies and consumes system bar + cutout insets.
        style.setProperty('--android-safe-top', '0px');
        style.setProperty('--android-safe-bottom', '0px');
        style.setProperty('--android-safe-left', '0px');
        style.setProperty('--android-safe-right', '0px');
    }
}

export function setNativeReaderActive(active: boolean): void {
    try {
        getAndroidBridge()?.setReaderActive?.(active);
    } catch {
        // Ignore bridge errors
    }
}

export function setNativeVolumeKeyPaging(enabled: boolean): void {
    try {
        getAndroidBridge()?.setVolumeKeyPaging?.(enabled);
    } catch {
        // Ignore bridge errors
    }
}

/**
 * Sets Android window screen brightness. Pass `null` (or negative) to follow system brightness.
 */
export function setNativeScreenBrightness(level: number | null): void {
    try {
        const value = level === null ? -1 : Math.min(1, Math.max(0.02, level));
        getAndroidBridge()?.setScreenBrightness?.(value);
    } catch {
        // Ignore bridge errors
    }
}

export function setNativeSystemStatusBarVisible(visible: boolean): void {
    try {
        getAndroidBridge()?.setSystemStatusBarVisible?.(visible);
    } catch {
        // Ignore bridge errors
    }
}

export function setNativeSuppressSelectionMenu(suppress: boolean): void {
    try {
        getAndroidBridge()?.setSuppressSystemSelectionMenu?.(suppress);
    } catch {
        // Ignore bridge errors
    }
}

export async function readDeviceBattery(): Promise<DeviceBatteryInfo | null> {
    const bridge = getAndroidBridge();
    if (bridge?.getBatteryInfo) {
        try {
            const raw = bridge.getBatteryInfo();
            if (raw) {
                const parsed = JSON.parse(raw) as { level?: unknown; charging?: unknown };
                if (
                    typeof parsed.level === 'number' &&
                    Number.isFinite(parsed.level) &&
                    parsed.level >= 0 &&
                    parsed.level <= 100
                ) {
                    return {
                        level: Math.round(parsed.level),
                        charging: Boolean(parsed.charging),
                    };
                }
            }
        } catch {
            // Fall through to Web Battery API
        }
    }

    if (typeof navigator !== 'undefined') {
        const nav = navigator as NavigatorWithBattery;
        if (typeof nav.getBattery === 'function') {
            try {
                const manager = await nav.getBattery();
                if (typeof manager.level === 'number' && Number.isFinite(manager.level)) {
                    return {
                        level: Math.max(0, Math.min(100, Math.round(manager.level * 100))),
                        charging: Boolean(manager.charging),
                    };
                }
            } catch {
                return null;
            }
        }
    }

    return null;
}

export function formatClockTime(date: Date = new Date()): string {
    const h = String(date.getHours()).padStart(2, '0');
    const m = String(date.getMinutes()).padStart(2, '0');
    return `${h}:${m}`;
}
