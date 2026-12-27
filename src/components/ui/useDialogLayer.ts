import { useLayer } from '@crackrammer/prism-design-react';
import { useLayoutEffect, useRef } from 'react';

// Escape and Back use Prism's layer stack. Keep Tab inside the top custom
// surface without changing the DOM parent of a drawer or its Select portal.
const focusScopes: HTMLElement[] = [];

const FOCUSABLE_SELECTOR =
    'button, input, textarea, select, a[href], [tabindex], [contenteditable="true"]';

function isElementFocusable(el: HTMLElement): boolean {
    return (
        el.tabIndex >= 0 &&
        !el.matches(':disabled') &&
        !el.closest('[inert]') &&
        el.getClientRects().length > 0 &&
        getComputedStyle(el).visibility !== 'hidden'
    );
}

function findFirstFocusable(panel: HTMLElement): HTMLElement | null {
    const candidates = panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
    for (let i = 0; i < candidates.length; i++) {
        if (isElementFocusable(candidates[i])) return candidates[i];
    }
    return null;
}

function findLastFocusable(panel: HTMLElement): HTMLElement | null {
    const candidates = panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
    for (let i = candidates.length - 1; i >= 0; i--) {
        if (isElementFocusable(candidates[i])) return candidates[i];
    }
    return null;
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
        const focusFirst = () => (findFirstFocusable(el) ?? el).focus({ preventScroll: true });
        focusScopes.push(el);
        if (!el.contains(doc.activeElement)) focusFirst();

        const onFocus = (event: FocusEvent) => {
            const target = event.target;
            if (!top() || !(target instanceof Element) || el.contains(target)) return;
            if (target.closest('dialog[open], [role="listbox"], [data-select-sheet="true"]')) return;
            focusFirst();
        };
        const onTab = (event: KeyboardEvent) => {
            if (event.key !== 'Tab' || event.defaultPrevented || !top()) return;
            const active = doc.activeElement;
            if (active?.closest('dialog[open], [data-select-sheet="true"]')) return;
            const first = findFirstFocusable(el) ?? el;
            const last = findLastFocusable(el) ?? el;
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
