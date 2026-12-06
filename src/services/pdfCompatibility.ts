// PDF.js 6 still calls these APIs in its legacy build; WebView 111 lacks them.
// Run in both the document and the PDF worker before PDF.js initializes.
type PromiseResolvers<T> = {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
};
type CompatiblePromise = PromiseConstructor & {
    withResolvers?: <T>(this: PromiseConstructor) => PromiseResolvers<T>;
};

export function installPdfCompatibility(constructor: PromiseConstructor = Promise) {
    if (typeof (constructor as CompatiblePromise).withResolvers !== 'function') Object.defineProperty(constructor, 'withResolvers', {
        configurable: true,
        writable: true,
        value: function withResolvers<T>(this: PromiseConstructor): PromiseResolvers<T> {
            let resolve: PromiseResolvers<T>['resolve'] | undefined;
            let reject: PromiseResolvers<T>['reject'] | undefined;
            const promise = new this<T>((resolvePromise, rejectPromise) => {
                if (resolve !== undefined || reject !== undefined) throw new TypeError('Promise executor called twice');
                resolve = resolvePromise;
                reject = rejectPromise;
            });
            if (typeof resolve !== 'function' || typeof reject !== 'function') throw new TypeError('Invalid Promise constructor');
            return { promise, resolve, reject };
        },
    });
    const prototype = ArrayBuffer.prototype as ArrayBuffer & { transferToFixedLength?: unknown };
    if (typeof prototype.transferToFixedLength !== 'function' && typeof structuredClone === 'function') {
        Object.defineProperty(prototype, 'transferToFixedLength', {
            configurable: true, writable: true, value: transferBufferToFixedLength,
        });
    }
}

export function transferBufferToFixedLength(this: ArrayBuffer, newLength?: number): ArrayBuffer {
    // The native getter validates the receiver, including cross-realm buffers.
    const length = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!.call(this) as number;
    new Uint8Array(this); // Refuse detached buffers before converting the length.
    const target = new ArrayBuffer(newLength === undefined ? length : newLength);
    const source = new Uint8Array(this); // Conversion can itself detach the source.
    new Uint8Array(target).set(source.subarray(0, target.byteLength));
    // Copying alone would leave old views alive; transfer must detach them.
    try { structuredClone(this, { transfer: [this] }); }
    catch { throw new TypeError('ArrayBuffer cannot be transferred'); }
    return target;
}

installPdfCompatibility();
