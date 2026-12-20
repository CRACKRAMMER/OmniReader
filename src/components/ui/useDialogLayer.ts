import { useLayer } from '@crackrammer/prism-design-react';
import { useLayoutEffect, useRef } from 'react';

// Escape and Back use Prism's layer stack. Keep Tab inside the top custom
// surface without changing the DOM parent of a drawer or its Select portal.
const focusScopes: HTMLElement[] = [];

function focusable(panel: HTMLElement): HTMLElement[] {
    return Array.from(panel.querySelectorAll<HTMLElement>(
        'button, input, textarea, select, a[href], [tabindex], [contenteditable="true"]',
    )).filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[inert]') &&
        el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
}

export function useDialogLayer(open: boolean, onClose: () => void, trigger?: HTMLElement | null) {
    const panel = useRef<HTMLDivElement>(null);
    useLayer({ open, panel, modal: true, onDismiss: onClose });
    useLayoutEffect(() => {
        const el = panel.current;
        if (!open || !el) return;
        const doc = el.ownerDocument;
        const previous = trigger ?? doc.activeElement;
        const top = () => focusScopes.at(-1) === el;
        const focusFirst = () => (focusable(el)[0] ?? el).focus({ preventScroll: true });
        focusScopes.push(el);
        if (!el.contains(doc.activeElement)) focusFirst();

        const onFocus = (event: FocusEvent) => {
            const target = event.target;
            if (!top() || !(target instanceof Element) || el.contains(target)) return;
            if (target.closest('dialog[open], [role="listbox"]')) return;
            focusFirst();
        };
        const onTab = (event: KeyboardEvent) => {
            if (event.key !== 'Tab' || event.defaultPrevented || !top()) return;
            const active = doc.activeElement;
            if (active?.closest('dialog[open]')) return;
            const items = focusable(el);
            const first = items[0] ?? el;
            const last = items.at(-1) ?? el;
            if (!el.contains(active) || active === el || active === (event.shiftKey ? first : last)) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus();
            }
        };
        doc.addEventListener('focusin', onFocus);
        doc.addEventListener('keydown', onTab);
        return () => {
            doc.removeEventListener('focusin', onFocus);
            doc.removeEventListener('keydown', onTab);
            const restore = top();
            focusScopes.splice(focusScopes.indexOf(el), 1);
            if (restore && previous instanceof HTMLElement && previous.isConnected && !el.contains(previous)) {
                previous.focus({ preventScroll: true });
            }
        };
    }, [open, trigger]);
    return panel;
}
