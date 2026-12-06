import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { detectClientPlatform } from '../../providers/runtime.ts';

type ResizeDir =
    | 'North'
    | 'South'
    | 'East'
    | 'West'
    | 'NorthEast'
    | 'NorthWest'
    | 'SouthEast'
    | 'SouthWest';

const RESIZE_HANDLES: ReadonlyArray<{ dir: ResizeDir; className: string }> = [
    { dir: 'North', className: 'top-0 left-2 right-2 h-[5px] cursor-ns-resize' },
    { dir: 'South', className: 'bottom-0 left-2 right-2 h-[5px] cursor-ns-resize' },
    { dir: 'West', className: 'top-2 bottom-2 left-0 w-[5px] cursor-ew-resize' },
    { dir: 'East', className: 'top-2 bottom-2 right-0 w-[5px] cursor-ew-resize' },
    { dir: 'NorthWest', className: 'top-0 left-0 w-2.5 h-2.5 cursor-nwse-resize' },
    { dir: 'NorthEast', className: 'top-0 right-0 w-2.5 h-2.5 cursor-nesw-resize' },
    { dir: 'SouthWest', className: 'bottom-0 left-0 w-2.5 h-2.5 cursor-nesw-resize' },
    { dir: 'SouthEast', className: 'bottom-0 right-0 w-2.5 h-2.5 cursor-nwse-resize' },
];

function isLinuxTauriDesktop(): boolean {
    return detectClientPlatform() === 'tauri-linux';
}

export function LinuxDesktopChrome({ bookTitle }: { bookTitle?: string | null }) {
    const enabled = isLinuxTauriDesktop();
    const { t } = useI18n();
    const [maximized, setMaximized] = useState(false);
    const [fullscreen, setFullscreen] = useState(false);
    const toolbarRef = useRef<HTMLDivElement | null>(null);

    const syncWindowState = useCallback(async () => {
        try {
            const { getCurrentWindow } = await import('@tauri-apps/api/window');
            const win = getCurrentWindow();
            const [isMax, isFull] = await Promise.all([win.isMaximized(), win.isFullscreen()]);
            setMaximized(isMax);
            setFullscreen(isFull);
        } catch {
            // Non-fatal if capability or window API is unavailable
        }
    }, []);

    useEffect(() => {
        if (!enabled) return;
        const root = document.documentElement;
        root.classList.add('or-linux-desktop');

        let unlisten: (() => void) | null = null;
        let disposed = false;

        void syncWindowState();
        void import('@tauri-apps/api/window')
            .then(async ({ getCurrentWindow }) => {
                if (disposed) return;
                const stop = await getCurrentWindow().onResized(() => {
                    void syncWindowState();
                });
                if (disposed) {
                    stop();
                } else {
                    unlisten = stop;
                }
            })
            .catch(() => {});

        return () => {
            disposed = true;
            unlisten?.();
            root.classList.remove(
                'or-linux-desktop',
                'or-window-maximized',
                'or-window-fullscreen',
            );
        };
    }, [enabled, syncWindowState]);

    useEffect(() => {
        if (!enabled) return;
        const root = document.documentElement;
        root.classList.toggle('or-window-maximized', maximized);
        root.classList.toggle('or-window-fullscreen', fullscreen);
    }, [enabled, maximized, fullscreen]);

    // Roving-tabindex keyboard fallback when native `focusgroup` is unsupported (e.g. WebKitGTK)
    useEffect(() => {
        if (!enabled || fullscreen) return;
        const bar = toolbarRef.current;
        if (!bar || 'focusGroup' in HTMLElement.prototype) return;

        const items = Array.from(bar.querySelectorAll<HTMLButtonElement>('button'));
        if (items.length === 0) return;
        items.forEach((btn, idx) => {
            btn.tabIndex = idx === 0 ? 0 : -1;
        });

        const onFocusIn = (ev: FocusEvent) => {
            const target = ev.target as HTMLButtonElement | null;
            if (!target || !items.includes(target)) return;
            items.forEach(btn => {
                btn.tabIndex = btn === target ? 0 : -1;
            });
        };

        const onKeyDown = (ev: KeyboardEvent) => {
            const target = ev.target as HTMLButtonElement | null;
            const currentIdx = target ? items.indexOf(target) : -1;
            if (currentIdx < 0) return;

            const rtl = getComputedStyle(bar).direction === 'rtl';
            let nextIdx = -1;
            if (ev.key === 'ArrowRight') {
                nextIdx = (currentIdx + (rtl ? -1 : 1) + items.length) % items.length;
            } else if (ev.key === 'ArrowLeft') {
                nextIdx = (currentIdx + (rtl ? 1 : -1) + items.length) % items.length;
            } else if (ev.key === 'Home') {
                nextIdx = 0;
            } else if (ev.key === 'End') {
                nextIdx = items.length - 1;
            }
            if (nextIdx >= 0) {
                ev.preventDefault();
                items[nextIdx]?.focus();
            }
        };

        bar.addEventListener('focusin', onFocusIn);
        bar.addEventListener('keydown', onKeyDown);
        return () => {
            bar.removeEventListener('focusin', onFocusIn);
            bar.removeEventListener('keydown', onKeyDown);
        };
    }, [enabled, fullscreen]);

    if (!enabled || fullscreen) {
        return null;
    }

    const handleStartDrag = (ev: React.MouseEvent<HTMLDivElement>) => {
        if (ev.button !== 0 || ev.detail >= 2) return;
        void import('@tauri-apps/api/window')
            .then(({ getCurrentWindow }) => getCurrentWindow().startDragging())
            .catch(() => {});
    };

    const handleToggleMaximize = () => {
        void import('@tauri-apps/api/window')
            .then(async ({ getCurrentWindow }) => {
                await getCurrentWindow().toggleMaximize();
                await syncWindowState();
            })
            .catch(() => {});
    };

    const handleMinimize = () => {
        void import('@tauri-apps/api/window')
            .then(({ getCurrentWindow }) => getCurrentWindow().minimize())
            .catch(() => {});
    };

    const handleClose = () => {
        void import('@tauri-apps/api/window')
            .then(({ getCurrentWindow }) => getCurrentWindow().close())
            .catch(() => {});
    };

    const handleResizeStart = (dir: ResizeDir) => (ev: React.MouseEvent<HTMLDivElement>) => {
        if (ev.button !== 0) return;
        ev.preventDefault();
        void import('@tauri-apps/api/window')
            .then(({ getCurrentWindow }) => getCurrentWindow().startResizeDragging(dir))
            .catch(() => {});
    };

    const maxLabel = maximized ? t('window.restore') : t('window.maximize');

    return (
        <>
            <div
                data-testid="linux-desktop-titlebar"
                className="or-linux-titlebar shrink-0 h-[34px] flex items-center justify-between bg-[var(--bg-surface)] border-b border-[var(--border-subtle)] select-none z-50"
            >
                <div
                    onMouseDown={handleStartDrag}
                    onDoubleClick={handleToggleMaximize}
                    className="flex-1 min-w-0 h-full flex items-center gap-2 pl-3 pr-2 cursor-default"
                >
                    <img
                        src="/favicon.svg"
                        alt=""
                        aria-hidden="true"
                        draggable={false}
                        className="w-4 h-4 rounded-sm shrink-0"
                    />
                    <span
                        className="text-xs font-semibold tracking-tight text-[var(--text-primary)] shrink-0"
                        style={{ fontFamily: 'var(--font-serif)' }}
                    >
                        {t('app.brand')}
                    </span>
                    {bookTitle ? (
                        <span className="text-xs text-[var(--text-muted)] truncate">
                            · {bookTitle}
                        </span>
                    ) : null}
                </div>

                <div
                    ref={toolbarRef}
                    role="toolbar"
                    aria-label={t('window.controls')}
                    className="flex items-center gap-0.5 pr-1.5 h-full shrink-0"
                    {...({ focusgroup: 'toolbar wrap' } as Record<string, string>)}
                >
                    <button
                        type="button"
                        onClick={handleMinimize}
                        aria-label={t('window.minimize')}
                        title={t('window.minimize')}
                        className="or-win-btn"
                    >
                        <svg
                            width="12"
                            height="12"
                            viewBox="0 0 12 12"
                            fill="none"
                            aria-hidden="true"
                        >
                            <path
                                d="M2.5 6.5H9.5"
                                stroke="currentColor"
                                strokeWidth="1.25"
                                strokeLinecap="round"
                            />
                        </svg>
                    </button>

                    <button
                        type="button"
                        onClick={handleToggleMaximize}
                        aria-label={maxLabel}
                        title={maxLabel}
                        className="or-win-btn"
                    >
                        {maximized ? (
                            <svg
                                width="12"
                                height="12"
                                viewBox="0 0 12 12"
                                fill="none"
                                aria-hidden="true"
                            >
                                <rect
                                    x="2.25"
                                    y="3.75"
                                    width="6"
                                    height="6"
                                    rx="1"
                                    stroke="currentColor"
                                    strokeWidth="1.2"
                                />
                                <path
                                    d="M4.25 3.75V2.75C4.25 2.47 4.47 2.25 4.75 2.25H9.25C9.53 2.25 9.75 2.47 9.75 2.75V7.25C9.75 7.53 9.53 7.75 9.25 7.75H8.25"
                                    stroke="currentColor"
                                    strokeWidth="1.2"
                                    strokeLinecap="round"
                                />
                            </svg>
                        ) : (
                            <svg
                                width="12"
                                height="12"
                                viewBox="0 0 12 12"
                                fill="none"
                                aria-hidden="true"
                            >
                                <rect
                                    x="2.5"
                                    y="2.5"
                                    width="7"
                                    height="7"
                                    rx="1.1"
                                    stroke="currentColor"
                                    strokeWidth="1.2"
                                />
                            </svg>
                        )}
                    </button>

                    <button
                        type="button"
                        onClick={handleClose}
                        aria-label={t('window.close')}
                        title={t('window.close')}
                        className="or-win-btn or-win-btn-close"
                    >
                        <svg
                            width="12"
                            height="12"
                            viewBox="0 0 12 12"
                            fill="none"
                            aria-hidden="true"
                        >
                            <path
                                d="M3 3L9 9M9 3L3 9"
                                stroke="currentColor"
                                strokeWidth="1.25"
                                strokeLinecap="round"
                            />
                        </svg>
                    </button>
                </div>
            </div>

            {!maximized ? (
                <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-[60]">
                    {RESIZE_HANDLES.map(handle => (
                        <div
                            key={handle.dir}
                            onMouseDown={handleResizeStart(handle.dir)}
                            className={`pointer-events-auto fixed ${handle.className}`}
                        />
                    ))}
                </div>
            ) : null}
        </>
    );
}
