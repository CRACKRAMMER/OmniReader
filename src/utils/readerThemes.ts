import type {
    ReaderPreferences,
    ReaderThemePreset,
    ReaderToolActionId,
    ReaderToolbarPrefs,
    ThemeMode,
} from '../types/index.ts';

export interface ReaderPalette {
    id: ReaderThemePreset;
    workspaceTheme: ThemeMode;
    bg: string;
    surface: string;
    text: string;
    secondary: string;
    elevated: string;
    accent: string;
    accentSoft: string;
    border: string;
    hlAmber: string;
    hlAmberSolid: string;
    hlSage: string;
    hlSageSolid: string;
    hlRose: string;
    hlRoseSolid: string;
    hlSky: string;
    hlSkySolid: string;
}

export const READER_THEME_PRESETS: Record<ReaderThemePreset, ReaderPalette> = {
    paper: {
        id: 'paper',
        workspaceTheme: 'light',
        bg: '#f7f5f0',
        surface: '#fffefb',
        text: '#1f1e1b',
        secondary: '#5c5850',
        elevated: '#f0ece3',
        accent: '#2f5a4c',
        accentSoft: 'rgba(47, 90, 76, 0.12)',
        border: 'rgba(31, 30, 27, 0.12)',
        hlAmber: 'rgba(245, 196, 81, 0.36)',
        hlAmberSolid: '#d99b1e',
        hlSage: 'rgba(116, 178, 134, 0.34)',
        hlSageSolid: '#478a5d',
        hlRose: 'rgba(229, 132, 136, 0.34)',
        hlRoseSolid: '#c75b62',
        hlSky: 'rgba(116, 174, 224, 0.34)',
        hlSkySolid: '#4283b8',
    },
    sepia: {
        id: 'sepia',
        workspaceTheme: 'sepia',
        bg: '#f4ecd8',
        surface: '#faf4e4',
        text: '#2c241b',
        secondary: '#685846',
        elevated: '#ebe0c5',
        accent: '#8c5a2b',
        accentSoft: 'rgba(140, 90, 43, 0.14)',
        border: 'rgba(44, 36, 27, 0.12)',
        hlAmber: 'rgba(245, 196, 81, 0.36)',
        hlAmberSolid: '#d99b1e',
        hlSage: 'rgba(116, 178, 134, 0.34)',
        hlSageSolid: '#478a5d',
        hlRose: 'rgba(229, 132, 136, 0.34)',
        hlRoseSolid: '#c75b62',
        hlSky: 'rgba(116, 174, 224, 0.34)',
        hlSkySolid: '#4283b8',
    },
    sage: {
        id: 'sage',
        workspaceTheme: 'light',
        bg: '#e5efe4',
        surface: '#edf5ec',
        text: '#1c2b21',
        secondary: '#4b6153',
        elevated: '#d7e5d6',
        accent: '#285a43',
        accentSoft: 'rgba(40, 90, 67, 0.14)',
        border: 'rgba(28, 43, 33, 0.12)',
        hlAmber: 'rgba(245, 196, 81, 0.36)',
        hlAmberSolid: '#c98c16',
        hlSage: 'rgba(92, 165, 118, 0.32)',
        hlSageSolid: '#35784d',
        hlRose: 'rgba(229, 132, 136, 0.32)',
        hlRoseSolid: '#bf545b',
        hlSky: 'rgba(116, 174, 224, 0.32)',
        hlSkySolid: '#3d7cb0',
    },
    mist: {
        id: 'mist',
        workspaceTheme: 'light',
        bg: '#eceff2',
        surface: '#f5f7f9',
        text: '#1f2429',
        secondary: '#59626d',
        elevated: '#dfe4ea',
        accent: '#355c7d',
        accentSoft: 'rgba(53, 92, 125, 0.12)',
        border: 'rgba(31, 36, 41, 0.12)',
        hlAmber: 'rgba(245, 196, 81, 0.36)',
        hlAmberSolid: '#d99b1e',
        hlSage: 'rgba(116, 178, 134, 0.34)',
        hlSageSolid: '#478a5d',
        hlRose: 'rgba(229, 132, 136, 0.34)',
        hlRoseSolid: '#c75b62',
        hlSky: 'rgba(116, 174, 224, 0.34)',
        hlSkySolid: '#4283b8',
    },
    forest: {
        id: 'forest',
        workspaceTheme: 'dark',
        bg: '#141615',
        surface: '#1c1f1d',
        text: '#e6e4de',
        secondary: '#a09d95',
        elevated: '#252927',
        accent: '#8ab8a3',
        accentSoft: 'rgba(138, 184, 163, 0.16)',
        border: 'rgba(230, 228, 222, 0.12)',
        hlAmber: 'rgba(245, 196, 81, 0.28)',
        hlAmberSolid: '#d99b1e',
        hlSage: 'rgba(116, 178, 134, 0.28)',
        hlSageSolid: '#478a5d',
        hlRose: 'rgba(229, 132, 136, 0.28)',
        hlRoseSolid: '#c75b62',
        hlSky: 'rgba(116, 174, 224, 0.28)',
        hlSkySolid: '#4283b8',
    },
    oled: {
        id: 'oled',
        workspaceTheme: 'dark',
        bg: '#000000',
        surface: '#0e100f',
        text: '#d9d8d2',
        secondary: '#8c8a84',
        elevated: '#191c1a',
        accent: '#7ab39a',
        accentSoft: 'rgba(122, 179, 154, 0.18)',
        border: 'rgba(255, 255, 255, 0.12)',
        hlAmber: 'rgba(245, 196, 81, 0.25)',
        hlAmberSolid: '#d99b1e',
        hlSage: 'rgba(116, 178, 134, 0.25)',
        hlSageSolid: '#478a5d',
        hlRose: 'rgba(229, 132, 136, 0.25)',
        hlRoseSolid: '#c75b62',
        hlSky: 'rgba(116, 174, 224, 0.25)',
        hlSkySolid: '#4283b8',
    },
};

export const READER_THEME_ORDER: ReaderThemePreset[] = [
    'paper',
    'sepia',
    'sage',
    'mist',
    'forest',
    'oled',
];

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

export function isValidHexColor(value: string | undefined | null): boolean {
    return Boolean(value && HEX_COLOR_RE.test(value.trim()));
}

export function normalizeHexColor(value: string, fallback = '#f7f5f0'): string {
    const trimmed = (value ?? '').trim();
    if (!HEX_COLOR_RE.test(trimmed)) return fallback;
    if (trimmed.length === 4) {
        const [, r, g, b] = trimmed;
        return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
    }
    return trimmed.toLowerCase();
}

export function hexToRgb(hex: string): { r: number; g: number; b: number } {
    const norm = normalizeHexColor(hex, '#000000').slice(1);
    return {
        r: parseInt(norm.slice(0, 2), 16),
        g: parseInt(norm.slice(2, 4), 16),
        b: parseInt(norm.slice(4, 6), 16),
    };
}

export function rgbToHex(r: number, g: number, b: number): string {
    const clamp = (n: number) =>
        Math.max(0, Math.min(255, Math.round(Number.isFinite(n) ? n : 0)))
            .toString(16)
            .padStart(2, '0');
    return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

export function rgbToHsv(r: number, g: number, b: number): { h: number; s: number; v: number } {
    const rn = Math.max(0, Math.min(255, r)) / 255;
    const gn = Math.max(0, Math.min(255, g)) / 255;
    const bn = Math.max(0, Math.min(255, b)) / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const d = max - min;
    let h = 0;
    if (d > 1e-6) {
        if (max === rn) h = ((gn - bn) / d) % 6;
        else if (max === gn) h = (bn - rn) / d + 2;
        else h = (rn - gn) / d + 4;
        h *= 60;
        if (h < 0) h += 360;
    }
    const s = max <= 1e-6 ? 0 : d / max;
    return { h, s, v: max };
}

export function hsvToRgb(h: number, s: number, v: number): { r: number; g: number; b: number } {
    const hn = ((h % 360) + 360) % 360;
    const sn = Math.max(0, Math.min(1, s));
    const vn = Math.max(0, Math.min(1, v));
    const c = vn * sn;
    const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
    const m = vn - c;
    let r1 = 0;
    let g1 = 0;
    let b1 = 0;
    if (hn < 60) [r1, g1, b1] = [c, x, 0];
    else if (hn < 120) [r1, g1, b1] = [x, c, 0];
    else if (hn < 180) [r1, g1, b1] = [0, c, x];
    else if (hn < 240) [r1, g1, b1] = [0, x, c];
    else if (hn < 300) [r1, g1, b1] = [x, 0, c];
    else [r1, g1, b1] = [c, 0, x];
    return {
        r: Math.round((r1 + m) * 255),
        g: Math.round((g1 + m) * 255),
        b: Math.round((b1 + m) * 255),
    };
}

function linearizeChannel(c255: number): number {
    const c = c255 / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function computeContrastRatio(hexA: string, hexB: string): number {
    const a = hexToRgb(hexA);
    const b = hexToRgb(hexB);
    const la =
        0.2126 * linearizeChannel(a.r) +
        0.7152 * linearizeChannel(a.g) +
        0.0722 * linearizeChannel(a.b);
    const lb =
        0.2126 * linearizeChannel(b.r) +
        0.7152 * linearizeChannel(b.g) +
        0.0722 * linearizeChannel(b.b);
    const hi = Math.max(la, lb);
    const lo = Math.min(la, lb);
    return Math.round(((hi + 0.05) / (lo + 0.05)) * 10) / 10;
}

export function mapPresetToWorkspaceTheme(preset: ReaderThemePreset): ThemeMode {
    return READER_THEME_PRESETS[preset]?.workspaceTheme ?? 'light';
}

export function mapWorkspaceThemeToDefaultPreset(theme: ThemeMode): ReaderThemePreset {
    if (theme === 'dark') return 'forest';
    if (theme === 'sepia') return 'sepia';
    return 'paper';
}

export interface ResolvedReaderPalette extends ReaderPalette {
    isDark: boolean;
}

export function isColorDark(hex: string): boolean {
    const { r, g, b } = hexToRgb(hex);
    const luminance =
        0.2126 * linearizeChannel(r) +
        0.7152 * linearizeChannel(g) +
        0.0722 * linearizeChannel(b);
    return luminance < 0.22;
}

export function resolveReaderPalette(
    prefs: Pick<ReaderPreferences, 'theme' | 'readerTheme' | 'customBgColor' | 'customTextColor'> & {
        useCustomColors?: boolean;
    },
): ResolvedReaderPalette {
    const presetKey: ReaderThemePreset =
        prefs.readerTheme && READER_THEME_PRESETS[prefs.readerTheme]
            ? prefs.readerTheme
            : mapWorkspaceThemeToDefaultPreset(prefs.theme);
    const base = READER_THEME_PRESETS[presetKey];
    const customActive =
        prefs.useCustomColors === undefined
            ? isValidHexColor(prefs.customBgColor) || isValidHexColor(prefs.customTextColor)
            : prefs.useCustomColors;
    const resolved = !customActive
        ? base
        : {
              ...base,
              bg: isValidHexColor(prefs.customBgColor) ? prefs.customBgColor.trim() : base.bg,
              text: isValidHexColor(prefs.customTextColor)
                  ? prefs.customTextColor.trim()
                  : base.text,
          };
    return {
        ...resolved,
        isDark: isColorDark(resolved.bg),
    };
}

export const MANDATORY_TOOLBAR_ACTION: ReaderToolActionId = 'settings';

export const ALL_READER_TOOL_ACTIONS: ReaderToolActionId[] = [
    'bookmark',
    'search',
    'toc',
    'notes',
    'tts',
    'settings',
    'layout',
    'theme',
    'brightness',
    'eyeCare',
    'pageMode',
    'toolbar',
    'shortcuts',
];

export const DEFAULT_READER_TOOLBAR_CONFIG: ReaderToolbarPrefs = {
    top: ['bookmark', 'search', 'shortcuts'],
    bottom: ['toc', 'notes', 'tts', 'theme', 'settings'],
    showProgressBar: true,
};

const VALID_ACTION_SET = new Set<string>(ALL_READER_TOOL_ACTIONS);

function migrateLegacyToolAction(raw: string): ReaderToolActionId | null {
    if (raw === 'typography') return 'settings';
    return VALID_ACTION_SET.has(raw) ? (raw as ReaderToolActionId) : null;
}

export function normalizeToolbarConfig(
    input?: Partial<ReaderToolbarPrefs> | null,
): ReaderToolbarPrefs {
    if (!input) {
        return {
            top: [...DEFAULT_READER_TOOLBAR_CONFIG.top],
            bottom: [...DEFAULT_READER_TOOLBAR_CONFIG.bottom],
            showProgressBar: true,
        };
    }
    const seen = new Set<ReaderToolActionId>();
    const cleanList = (arr: unknown): ReaderToolActionId[] => {
        if (!Array.isArray(arr)) return [];
        const out: ReaderToolActionId[] = [];
        for (const item of arr) {
            if (typeof item === 'string') {
                const typed = migrateLegacyToolAction(item);
                if (typed && !seen.has(typed)) {
                    seen.add(typed);
                    out.push(typed);
                }
            }
        }
        return out;
    };
    const top = Array.isArray(input.top)
        ? cleanList(input.top)
        : cleanList(DEFAULT_READER_TOOLBAR_CONFIG.top);
    const bottom = Array.isArray(input.bottom)
        ? cleanList(input.bottom)
        : cleanList(DEFAULT_READER_TOOLBAR_CONFIG.bottom);

    // Guarantee at least one Settings entry always stays visible so the user can never lock themselves out.
    if (!seen.has(MANDATORY_TOOLBAR_ACTION)) {
        bottom.push(MANDATORY_TOOLBAR_ACTION);
    }

    return {
        top,
        bottom,
        showProgressBar: input.showProgressBar !== false,
    };
}

export function reorderToolbarItem(
    config: ReaderToolbarPrefs,
    zone: 'top' | 'bottom',
    action: ReaderToolActionId,
    direction: -1 | 1,
): ReaderToolbarPrefs {
    const list = [...config[zone]];
    const idx = list.indexOf(action);
    if (idx < 0) return config;
    const nextIdx = idx + direction;
    if (nextIdx < 0 || nextIdx >= list.length) return config;
    const [item] = list.splice(idx, 1);
    list.splice(nextIdx, 0, item);
    return { ...config, [zone]: list };
}

export function setToolbarActionPlacement(
    config: ReaderToolbarPrefs,
    action: ReaderToolActionId,
    placement: 'top' | 'bottom' | 'hidden',
): ReaderToolbarPrefs {
    if (action === MANDATORY_TOOLBAR_ACTION && placement === 'hidden') {
        return config;
    }
    const top = config.top.filter(a => a !== action);
    const bottom = config.bottom.filter(a => a !== action);
    if (placement === 'top') top.push(action);
    else if (placement === 'bottom') bottom.push(action);
    return {
        top,
        bottom,
        showProgressBar: config.showProgressBar !== false,
    };
}

export interface PdfPageThemeStyle {
    containerBg: string;
    placeholderBg: string;
    canvasFilter?: string;
    canvasBlendMode?: 'multiply' | 'normal';
    highlightBlendMode: 'multiply' | 'screen';
}

/**
 * Compute seamless PDF page styling matching the active reader palette:
 * - Original mode (`followTheme = false`): classic pure white paper
 * - Light / Paper / Sepia / Sage / Mist themes: multiply blend over palette background so white PDF paper adopts exact theme paper tint
 * - Dark / Forest / OLED themes: hue-preserving inversion filter so white pages become comfortable dark pages
 */
export function resolvePdfPageThemeStyle(
    palette: Pick<ResolvedReaderPalette, 'bg' | 'surface' | 'isDark'>,
    followTheme: boolean,
): PdfPageThemeStyle {
    if (!followTheme) {
        return {
            containerBg: '#ffffff',
            placeholderBg: '#ffffff',
            canvasBlendMode: 'normal',
            highlightBlendMode: 'multiply',
        };
    }
    if (palette.isDark) {
        const isPureBlack = palette.bg.toLowerCase() === '#000000';
        return {
            containerBg: palette.bg,
            placeholderBg: palette.surface,
            canvasFilter: isPureBlack
                ? 'invert(1) hue-rotate(180deg) brightness(0.92) contrast(0.95)'
                : 'invert(0.88) hue-rotate(180deg) contrast(0.96)',
            canvasBlendMode: 'normal',
            highlightBlendMode: 'screen',
        };
    }
    return {
        containerBg: palette.bg,
        placeholderBg: palette.surface,
        canvasBlendMode: 'multiply',
        highlightBlendMode: 'multiply',
    };
}
