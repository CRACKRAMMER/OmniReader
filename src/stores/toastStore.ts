import { createStore } from './createStore.ts';

export type ToastTone = 'info' | 'success' | 'error';

export interface ToastAction {
    label: string;
    onClick: () => void | Promise<void>;
}

export interface ToastItem {
    id: string;
    message: string;
    tone: ToastTone;
    action?: ToastAction;
}

interface ToastState {
    items: ToastItem[];
}

export const toastStore = createStore<ToastState>({ items: [] });

let toastSeq = 0;

export function pushToast(
    message: string,
    tone: ToastTone = 'info',
    durationMs = 3600,
    action?: ToastAction,
): string {
    const id = `toast-${++toastSeq}`;
    toastStore.setState(prev => ({
        items: [...prev.items.slice(-4), { id, message, tone, action }],
    }));
    const effectiveDuration = action && durationMs > 0 ? Math.max(durationMs, 5200) : durationMs;
    if (effectiveDuration > 0 && typeof setTimeout !== 'undefined') {
        setTimeout(() => {
            dismissToast(id);
        }, effectiveDuration);
    }
    return id;
}

export function dismissToast(id: string): void {
    toastStore.setState(prev => ({
        items: prev.items.filter(item => item.id !== id),
    }));
}
