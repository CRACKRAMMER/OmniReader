import { Button as IconButton } from '@crackrammer/prism-design-react';
import { useEffect, useRef, useState, type ReactNode, type TouchEvent } from 'react';
import { IconClose } from './Icons.tsx';

const DRAWER_EXIT_MS = 240;

function prefersReducedMotion(): boolean {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function Drawer({
    open,
    onClose,
    title,
    headerSubtitle,
    pinnedTop,
    side = 'right',
    variant = 'docked',
    widthClass = 'w-full sm:w-[400px]',
    swipeToDismiss = false,
    children,
    testId,
}: {
    open: boolean;
    onClose: () => void;
    title: string;
    headerSubtitle?: ReactNode;
    pinnedTop?: ReactNode;
    side?: 'left' | 'right';
    variant?: 'docked' | 'floating';
    widthClass?: string;
    swipeToDismiss?: boolean;
    children: ReactNode;
    testId?: string;
}) {
    const [rendered, setRendered] = useState(open);
    const [entered, setEntered] = useState(false);
    const [dragState, setDragState] = useState<{ offsetPx: number; widthPx: number } | null>(null);
    const panelRef = useRef<HTMLDivElement | null>(null);
    const swipeRef = useRef<{
        startX: number;
        startY: number;
        startTime: number;
        lastX: number;
        lastTime: number;
        locked: 'horizontal' | 'vertical' | null;
    } | null>(null);

    if (open && !rendered) {
        setRendered(true);
    }

    useEffect(() => {
        if (!rendered) return;
        if (open) {
            let raf2 = 0;
            const raf1 = requestAnimationFrame(() => {
                raf2 = requestAnimationFrame(() => {
                    setEntered(true);
                });
            });
            return () => {
                cancelAnimationFrame(raf1);
                if (raf2) cancelAnimationFrame(raf2);
            };
        }
        const delay = prefersReducedMotion() ? 0 : DRAWER_EXIT_MS;
        const timer = window.setTimeout(() => {
            setRendered(false);
            setEntered(false);
            setDragState(null);
        }, delay);
        return () => window.clearTimeout(timer);
    }, [open, rendered]);

    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                onClose();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [open, onClose]);

    if (!rendered) return null;

    const isOpenState = open && entered;
    const isDragging = dragState !== null;
    const isFloating = variant === 'floating';
    const alignClass = isFloating
        ? side === 'left'
            ? 'mr-auto ml-2.5 sm:ml-4'
            : 'ml-auto mr-2.5 sm:mr-4'
        : side === 'left'
          ? 'mr-auto border-r rounded-r-2xl'
          : 'ml-auto border-l';

    const handleTouchStart = (e: TouchEvent<HTMLDivElement>) => {
        if (!swipeToDismiss || !open || e.touches.length !== 1) return;
        const t = e.touches[0];
        const now = performance.now();
        swipeRef.current = {
            startX: t.clientX,
            startY: t.clientY,
            startTime: now,
            lastX: t.clientX,
            lastTime: now,
            locked: null,
        };
    };

    const handleTouchMove = (e: TouchEvent<HTMLDivElement>) => {
        const st = swipeRef.current;
        if (!swipeToDismiss || !st || e.touches.length !== 1) return;
        const t = e.touches[0];
        const dx = t.clientX - st.startX;
        const dy = t.clientY - st.startY;
        const towardsDismiss = side === 'left' ? dx < 0 : dx > 0;

        if (st.locked === null) {
            if (Math.abs(dy) > 10 && Math.abs(dy) >= Math.abs(dx)) {
                st.locked = 'vertical';
                return;
            }
            if (towardsDismiss && Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.2) {
                st.locked = 'horizontal';
            } else {
                return;
            }
        }

        if (st.locked !== 'horizontal') return;
        st.lastX = t.clientX;
        st.lastTime = performance.now();
        const clamped = side === 'left' ? Math.min(0, dx) : Math.max(0, dx);
        const widthPx = Math.max(200, panelRef.current?.offsetWidth ?? 300);
        setDragState({ offsetPx: clamped, widthPx });
    };

    const handleTouchEnd = () => {
        const st = swipeRef.current;
        swipeRef.current = null;
        if (!st || st.locked !== 'horizontal' || !dragState) {
            setDragState(null);
            return;
        }
        const panelWidth = dragState.widthPx;
        const dt = Math.max(16, performance.now() - st.startTime);
        const velocity = (st.lastX - st.startX) / dt; // px/ms
        const movedDismissDist = side === 'left' ? -dragState.offsetPx : dragState.offsetPx;
        const flickedDismiss = side === 'left' ? velocity < -0.35 : velocity > 0.35;

        setDragState(null);
        if (movedDismissDist > panelWidth * 0.28 || flickedDismiss) {
            onClose();
        }
    };

    const backdropOpacityStyle = dragState
        ? {
              opacity: Math.max(
                  0,
                  Math.min(1, 1 - Math.abs(dragState.offsetPx) / dragState.widthPx),
              ),
          }
        : undefined;

    const panelDragStyle = dragState
        ? {
              transform: `translate3d(${dragState.offsetPx}px, 0, 0)`,
          }
        : undefined;

    return (
        <div
            className={`fixed inset-0 z-50 flex overflow-hidden ${open ? '' : 'pointer-events-none'}`}
            role="dialog"
            aria-modal="true"
            aria-label={title}
            data-testid={testId}
            data-drawer-variant={variant}
            data-drawer-side={side}
            data-state={isOpenState ? 'open' : 'closed'}
        >
            {/* Dedicated backdrop layer strictly behind the panel to avoid Android WebView nested backdrop-filter hit-test bugs */}
            <div
                aria-hidden="true"
                data-testid={testId ? `${testId}-backdrop` : undefined}
                data-state={isOpenState ? 'open' : 'closed'}
                data-dragging={isDragging ? 'true' : undefined}
                style={backdropOpacityStyle}
                onClick={onClose}
                className={`or-drawer-backdrop absolute inset-0 z-0 ${
                    isFloating || side === 'left'
                        ? 'bg-[var(--bg-overlay)] backdrop-blur-sm'
                        : 'bg-[var(--bg-overlay)] backdrop-blur-[1px]'
                }`}
            />

            <div
                ref={panelRef}
                data-testid={testId ? `${testId}-panel` : undefined}
                data-side={side}
                data-state={isOpenState ? 'open' : 'closed'}
                data-dragging={isDragging ? 'true' : undefined}
                onTouchStart={handleTouchStart}
                onTouchMove={handleTouchMove}
                onTouchEnd={handleTouchEnd}
                onTouchCancel={handleTouchEnd}
                style={{
                    ...(isFloating
                        ? {
                              marginTop: 'calc(0.75rem + var(--overlay-safe-top))',
                              marginBottom: 'calc(0.75rem + var(--overlay-safe-bottom))',
                          }
                        : undefined),
                    ...panelDragStyle,
                }}
                className={
                    isFloating
                        ? `or-drawer-panel relative z-10 ${alignClass} w-[min(80vw,340px)] flex flex-col rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-strong)] shadow-[var(--shadow-float)] overflow-hidden`
                        : `or-drawer-panel relative z-10 ${alignClass} h-full ${widthClass} flex flex-col bg-[var(--bg-surface)] border-[var(--border-subtle)] shadow-[var(--shadow-float)] pt-[var(--overlay-safe-top)] pb-[var(--overlay-safe-bottom)] overflow-hidden`
                }
            >
                <div className="flex items-center justify-between gap-2 px-4 sm:px-5 py-3 border-b border-[var(--border-subtle)] shrink-0">
                    <div className="min-w-0 flex-1">
                        <h2 className="text-base font-semibold text-[var(--text-primary)] truncate m-0 leading-snug">
                            {title}
                        </h2>
                        {headerSubtitle ? (
                            <div className="text-[11px] text-[var(--text-muted)] truncate mt-0.5 tabular-nums">
                                {headerSubtitle}
                            </div>
                        ) : null}
                    </div>
                    <IconButton
                        iconOnly
                        icon={<IconClose size={18} />}
                        onClick={onClose}
                        aria-label="Close drawer"
                        data-testid="drawer-close-btn"
                        className="p-1.5 rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                    />
                </div>
                {pinnedTop ? (
                    <div
                        data-testid={testId ? `${testId}-pinned-top` : undefined}
                        className="shrink-0 px-4 sm:px-5 pt-3 pb-2.5 border-b border-[var(--border-subtle)]/70 bg-[var(--bg-surface)] flex flex-col gap-2.5"
                    >
                        {pinnedTop}
                    </div>
                ) : null}
                <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain touch-pan-y px-4 sm:px-5 py-3 sm:py-3.5">
                    {children}
                </div>
            </div>
        </div>
    );
}
