import { useSyncExternalStore } from 'react';

export interface StoreApi<T> {
    getState: () => T;
    setState: (updater: Partial<T> | ((prev: T) => Partial<T>)) => void;
    subscribe: (listener: () => void) => () => void;
}

export function createStore<T extends object>(initialState: T): StoreApi<T> {
    let state = initialState;
    const listeners = new Set<() => void>();

    const getState = () => state;

    const setState = (updater: Partial<T> | ((prev: T) => Partial<T>)) => {
        const patch = typeof updater === 'function' ? updater(state) : updater;
        const next = { ...state, ...patch };
        if (Object.is(next, state)) return;
        state = next;
        for (const listener of listeners) {
            listener();
        }
    };

    const subscribe = (listener: () => void) => {
        listeners.add(listener);
        return () => {
            listeners.delete(listener);
        };
    };

    return { getState, setState, subscribe };
}

export function useStore<T extends object>(store: StoreApi<T>): T {
    return useSyncExternalStore(store.subscribe, store.getState, store.getState);
}
