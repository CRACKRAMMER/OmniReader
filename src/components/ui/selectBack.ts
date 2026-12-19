// Android dispatches Back directly on window. At the event target a capture
// listener may run after the page listener, so pages explicitly defer to Select.
type DismissSelect = (restoreFocus: boolean) => void;
let dismiss: DismissSelect | undefined;

export function registerSelectDismiss(close: DismissSelect) {
    // Another trigger may already have focus. Do not move it back to the old one.
    if (dismiss !== close) dismiss?.(false);
    dismiss = close;
    return () => {
        if (dismiss === close) dismiss = undefined;
    };
}

export function consumeSelectBack(event: Event): boolean {
    if (!dismiss) return false;
    event.preventDefault();
    dismiss(true);
    return true;
}
