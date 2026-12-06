import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function Svg({ size = 18, children, ...rest }: IconProps) {
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.8}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            {...rest}
        >
            {children}
        </svg>
    );
}

export function IconBookOpen(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M2 4.5A2.5 2.5 0 0 1 4.5 2H11v18H4.5A2.5 2.5 0 0 0 2 22V4.5z" />
            <path d="M22 4.5A2.5 2.5 0 0 0 19.5 2H13v18h6.5a2.5 2.5 0 0 1 2.5 2V4.5z" />
        </Svg>
    );
}

export function IconLibrary(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M4 19V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z" />
            <path d="M9 19V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1z" />
            <path d="m14.5 6.2 4.2-1.1a1 1 0 0 1 1.2.7l2.9 11.8a1 1 0 0 1-.7 1.2l-3 .7" />
        </Svg>
    );
}

export function IconHighlighter(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="m9 11-6 6v3h9l3-3" />
            <path d="m22 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4" />
        </Svg>
    );
}

export function IconChart(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M3 3v18h18" />
            <rect x="7" y="10" width="3" height="7" rx="1" />
            <rect x="12" y="6" width="3" height="11" rx="1" />
            <rect x="17" y="13" width="3" height="4" rx="1" />
        </Svg>
    );
}

export function IconSettings(props: IconProps) {
    return (
        <Svg {...props}>
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.79 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </Svg>
    );
}

export function IconPlus(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M12 5v14M5 12h14" />
        </Svg>
    );
}

export function IconSearch(props: IconProps) {
    return (
        <Svg {...props}>
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
        </Svg>
    );
}

export function IconSunMoon(props: IconProps) {
    return (
        <Svg {...props}>
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
        </Svg>
    );
}

export function IconSync(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M21 12a9 9 0 0 0-15.5-6.3L3 8" />
            <path d="M3 3v5h5" />
            <path d="M3 12a9 9 0 0 0 15.5 6.3L21 16" />
            <path d="M16 16h5v5" />
        </Svg>
    );
}

export function IconBookmark(props: IconProps & { filled?: boolean }) {
    const { filled, ...rest } = props;
    return (
        <Svg {...rest}>
            <path
                d="M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z"
                fill={filled ? 'currentColor' : 'none'}
            />
        </Svg>
    );
}

export function IconChevronLeft(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="m15 18-6-6 6-6" />
        </Svg>
    );
}

export function IconChevronRight(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="m9 18 6-6-6-6" />
        </Svg>
    );
}

export function IconClose(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M18 6 6 18M6 6l12 12" />
        </Svg>
    );
}

export function IconList(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
        </Svg>
    );
}

export function IconGrid(props: IconProps) {
    return (
        <Svg {...props}>
            <rect x="3" y="3" width="7" height="7" rx="1.5" />
            <rect x="14" y="3" width="7" height="7" rx="1.5" />
            <rect x="3" y="14" width="7" height="7" rx="1.5" />
            <rect x="14" y="14" width="7" height="7" rx="1.5" />
        </Svg>
    );
}

export function IconTrash(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
        </Svg>
    );
}

export function IconDownload(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
        </Svg>
    );
}

export function IconType(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M4 7V4h16v3M9 20h6M12 4v16" />
        </Svg>
    );
}

export function IconFolder(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6z" />
        </Svg>
    );
}

export function IconCheck(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="m5 12 5 5L20 7" />
        </Svg>
    );
}

export function IconExpand(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M8 3H5a2 2 0 0 0-2 2v3" />
            <path d="M21 8V5a2 2 0 0 0-2-2h-3" />
            <path d="M3 16v3a2 2 0 0 0 2 2h3" />
            <path d="M16 21h3a2 2 0 0 0 2-2v-3" />
        </Svg>
    );
}

export function IconUpload(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M12 15V3m0 0-4 4m4-4 4 4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
        </Svg>
    );
}

export function IconVolume(props: IconProps) {
    return (
        <Svg {...props}>
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
            <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
            <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
        </Svg>
    );
}

export function IconPlay(props: IconProps) {
    return (
        <Svg {...props}>
            <polygon points="6 4 20 12 6 20 6 4" fill="currentColor" stroke="none" />
        </Svg>
    );
}

export function IconPause(props: IconProps) {
    return (
        <Svg {...props}>
            <rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none" />
            <rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none" />
        </Svg>
    );
}

export function IconStop(props: IconProps) {
    return (
        <Svg {...props}>
            <rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" stroke="none" />
        </Svg>
    );
}

export function IconKeyboard(props: IconProps) {
    return (
        <Svg {...props}>
            <rect x="2" y="5" width="20" height="14" rx="2" />
            <path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M18 13h.01M9 13h6" />
        </Svg>
    );
}

export function IconImage(props: IconProps) {
    return (
        <Svg {...props}>
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <circle cx="8.5" cy="9.5" r="1.5" />
            <path d="m21 15-5-5L5 20" />
        </Svg>
    );
}

export function IconChevronDown(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="m6 9 6 6 6-6" />
        </Svg>
    );
}

export function IconArrowUp(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="m18 15-6-6-6 6" />
        </Svg>
    );
}

export function IconArrowDown(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="m6 9 6 6 6-6" />
        </Svg>
    );
}

export function IconCloud(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
        </Svg>
    );
}

export function IconGlobe(props: IconProps) {
    return (
        <Svg {...props}>
            <circle cx="12" cy="12" r="9" />
            <path d="M3.6 9h16.8M3.6 15h16.8M12 3a14.5 14.5 0 0 0 0 18M12 3a14.5 14.5 0 0 1 0 18" />
        </Svg>
    );
}

export function IconEye(props: IconProps) {
    return (
        <Svg {...props}>
            <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
            <circle cx="12" cy="12" r="3" />
        </Svg>
    );
}

export function IconSliders(props: IconProps) {
    return (
        <Svg {...props}>
            <line x1="4" y1="6" x2="20" y2="6" />
            <line x1="4" y1="12" x2="20" y2="12" />
            <line x1="4" y1="18" x2="20" y2="18" />
            <circle cx="9" cy="6" r="2" fill="var(--bg-surface)" />
            <circle cx="15" cy="12" r="2" fill="var(--bg-surface)" />
            <circle cx="10" cy="18" r="2" fill="var(--bg-surface)" />
        </Svg>
    );
}

export function IconLayers(props: IconProps) {
    return (
        <Svg {...props}>
            <polygon points="12 2 2 7 12 12 22 7 12 2" />
            <polyline points="2 12 12 17 22 12" />
            <polyline points="2 17 12 22 22 17" />
        </Svg>
    );
}

export function IconServer(props: IconProps) {
    return (
        <Svg {...props}>
            <rect x="2" y="3" width="20" height="8" rx="2" />
            <rect x="2" y="13" width="20" height="8" rx="2" />
            <line x1="6" y1="7" x2="6.01" y2="7" />
            <line x1="6" y1="17" x2="6.01" y2="17" />
        </Svg>
    );
}
