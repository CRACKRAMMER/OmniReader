type VoidCallback = () => void;

let syncScheduler: VoidCallback = () => {};
let pendingCounterRefresher: VoidCallback = () => {};

export function registerSyncBridge(
    onScheduleSync: VoidCallback,
    onRefreshPending: VoidCallback,
): void {
    syncScheduler = onScheduleSync;
    pendingCounterRefresher = onRefreshPending;
}

export function notifySyncNeeded(): void {
    syncScheduler();
}

export function notifyPendingChanged(): void {
    pendingCounterRefresher();
}
