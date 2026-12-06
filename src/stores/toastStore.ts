import { createStore } from './createStore.ts';

export type ToastTone = 'info' | 'success' | 'error';

export interface ToastItem {
    id: string;
    message: string;
    tone: ToastTone;
}

interface ToastState {
    items: ToastItem[];
}

export const toastStore = createStore<ToastState>({ items: [] });

let toastSeq = 0;

export function pushToast(message: string, tone: ToastTone = 'info', durationMs = 3600): string {
    const id = `toast-${++toastSeq}`;
    toastStore.setState(prev => ({
        items: [...prev.items.slice(-4), { id, message, tone }],
    }));
    if (durationMs > 0 && typeof setTimeout !== 'undefined') {
        setTimeout(() => {
            dismissToast(id);
        }, durationMs);
    }
    return id;
}

export function dismissToast(id: string): void {
    toastStore.setState(prev => ({
        items: prev.items.filter(item => item.id !== id),
    }));
}
