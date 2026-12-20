import {
    useCallback,
    useEffect,
    useRef,
    type CSSProperties,
    type MouseEvent as ReactMouseEvent,
    type TouchEvent as ReactTouchEvent,
} from 'react';
import type { UnifiedBookItem } from '../../types/index.ts';

export interface BookContextTarget {
    book: UnifiedBookItem;
    trigger: HTMLElement | null;
    mode: 'cursor' | 'sheet';
    x: number;
    y: number;
}

const LONG_PRESS_MS = 450;
const LONG_PRESS_MOVE_PX = 10;
const PHANTOM_CLICK_GUARD_MS = 550;

export interface BookTriggerProps {
    onContextMenu: (e: ReactMouseEvent<HTMLElement>) => void;
    onTouchStart: (e: ReactTouchEvent<HTMLElement>) => void;
    onTouchMove: (e: ReactTouchEvent<HTMLElement>) => void;
    onTouchEnd: (e: ReactTouchEvent<HTMLElement>) => void;
    onTouchCancel: () => void;
    onClickCapture: (e: ReactMouseEvent<HTMLElement>) => void;
    style: CSSProperties;
}

export function useBookContextTrigger(onOpen: (target: BookContextTarget) => void) {
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const startPointRef = useRef<{ x: number; y: number } | null>(null);
    const longPressActiveRef = useRef(false);
    const lastLongPressAtRef = useRef(0);
    const onOpenRef = useRef(onOpen);

    useEffect(() => {
        onOpenRef.current = onOpen;
    }, [onOpen]);

    const clearLongPress = useCallback(() => {
        if (timerRef.current !== null) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        startPointRef.current = null;
    }, []);

    useEffect(() => () => clearLongPress(), [clearLongPress]);

    const getTriggerProps = useCallback(
        (book: UnifiedBookItem, options?: { disabled?: boolean }): BookTriggerProps => ({
            onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
                if (options?.disabled) return;
                e.preventDefault();
                e.stopPropagation();
                clearLongPress();
                onOpenRef.current({
                    book,
                    trigger: e.currentTarget.querySelector('button'),
                    mode: 'cursor',
                    x: e.clientX,
                    y: e.clientY,
                });
            },
            onTouchStart: (e: ReactTouchEvent<HTMLElement>) => {
                if (options?.disabled || e.touches.length !== 1) {
                    clearLongPress();
                    return;
                }
                const trigger = e.currentTarget.querySelector('button');
                const touch = e.touches[0];
                const startX = touch.clientX;
                const startY = touch.clientY;
                clearLongPress();
                startPointRef.current = { x: startX, y: startY };
                timerRef.current = setTimeout(() => {
                    timerRef.current = null;
                    startPointRef.current = null;
                    longPressActiveRef.current = true;
                    lastLongPressAtRef.current = Date.now();
                    try {
                        navigator.vibrate?.(12);
                    } catch {
                        // Vibration API optional
                    }
                    onOpenRef.current({
                        book,
                        trigger,
                        mode: 'sheet',
                        x: startX,
                        y: startY,
                    });
                }, LONG_PRESS_MS);
            },
            onTouchMove: (e: ReactTouchEvent<HTMLElement>) => {
                const start = startPointRef.current;
                if (!start || e.touches.length !== 1) {
                    clearLongPress();
                    return;
                }
                const touch = e.touches[0];
                const dist = Math.hypot(touch.clientX - start.x, touch.clientY - start.y);
                if (dist > LONG_PRESS_MOVE_PX) {
                    clearLongPress();
                }
            },
            onTouchEnd: (e: ReactTouchEvent<HTMLElement>) => {
                clearLongPress();
                if (
                    longPressActiveRef.current ||
                    Date.now() - lastLongPressAtRef.current < PHANTOM_CLICK_GUARD_MS
                ) {
                    longPressActiveRef.current = false;
                    lastLongPressAtRef.current = Date.now();
                    e.preventDefault();
                }
            },
            onTouchCancel: () => {
                clearLongPress();
                if (longPressActiveRef.current) {
                    longPressActiveRef.current = false;
                    lastLongPressAtRef.current = Date.now();
                }
            },
            onClickCapture: (e: ReactMouseEvent<HTMLElement>) => {
                if (
                    longPressActiveRef.current ||
                    Date.now() - lastLongPressAtRef.current < PHANTOM_CLICK_GUARD_MS
                ) {
                    e.preventDefault();
                    e.stopPropagation();
                }
            },
            style: {
                WebkitTouchCallout: 'none',
                WebkitUserSelect: 'none',
                userSelect: 'none',
            },
        }),
        [clearLongPress],
    );

    return { getTriggerProps };
}
