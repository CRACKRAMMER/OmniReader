import { useRef, useSyncExternalStore } from 'react';

export interface StoreApi<T> {
    getState: () => T;
    setState: (updater: Partial<T> | ((prev: T) => Partial<T>)) => void;
    subscribe: (listener: () => void) => () => void;
}

export function shallowEqual<T>(a: T, b: T): boolean {
    if (Object.is(a, b)) return true;
    if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
        return false;
    }
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i++) {
        const key = keysA[i];
        if (
            !Object.prototype.hasOwnProperty.call(b, key) ||
            !Object.is(
                (a as Record<string, unknown>)[key],
                (b as Record<string, unknown>)[key],
            )
        ) {
            return false;
        }
    }
    return true;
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

export function useStore<T extends object>(store: StoreApi<T>): T;
export function useStore<T extends object, S>(
    store: StoreApi<T>,
    selector: (state: T) => S,
    equalityFn?: (a: S, b: S) => boolean,
): S;
export function useStore<T extends object, S = T>(
    store: StoreApi<T>,
    selector?: (state: T) => S,
    equalityFn: (a: S, b: S) => boolean = Object.is,
): S {
    const cacheRef = useRef<{
        has: boolean;
        state: T | undefined;
        selector: ((state: T) => S) | undefined;
        selected: S | undefined;
    }>({
        has: false,
        state: undefined,
        selector: undefined,
        selected: undefined,
    });

    const getSnapshot = (): S => {
        const state = store.getState();
        if (!selector) {
            return state as unknown as S;
        }
        const cache = cacheRef.current;
        if (cache.has && Object.is(cache.state, state) && Object.is(cache.selector, selector)) {
            return cache.selected as S;
        }
        const nextSelected = selector(state);
        if (cache.has && equalityFn(cache.selected as S, nextSelected)) {
            cache.state = state;
            cache.selector = selector;
            return cache.selected as S;
        }
        cache.has = true;
        cache.state = state;
        cache.selector = selector;
        cache.selected = nextSelected;
        return nextSelected;
    };

    return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
