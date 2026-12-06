import assert from 'node:assert/strict';
import test from 'node:test';
import { installPdfCompatibility, transferBufferToFixedLength } from '../src/services/pdfCompatibility.ts';

test('PDF fallback resolves and rejects using the requested Promise constructor', async () => {
  class OldPromise extends Promise {}
  Object.defineProperty(OldPromise, 'withResolvers', { value: undefined, configurable: true });
  installPdfCompatibility(OldPromise);
  const fulfilled = OldPromise.withResolvers();
  assert.ok(fulfilled.promise instanceof OldPromise);
  fulfilled.resolve(Promise.resolve('readable PDF'));
  assert.equal(await fulfilled.promise, 'readable PDF');
  const rejected = OldPromise.withResolvers();
  const failure = new Error('PDF failure');
  rejected.reject(failure);
  await assert.rejects(rejected.promise, error => error === failure);
  assert.equal(Object.getOwnPropertyDescriptor(OldPromise, 'withResolvers').enumerable, false);
  assert.throws(() => OldPromise.withResolvers.call({}), TypeError);
});

test('PDF compatibility preserves a native implementation', () => {
  const native = Promise.withResolvers;
  const transfer = ArrayBuffer.prototype.transferToFixedLength;
  installPdfCompatibility();
  assert.equal(Promise.withResolvers, native);
  assert.equal(ArrayBuffer.prototype.transferToFixedLength, transfer);
});

test('PDF transfer fallback preserves bytes, truncates or pads and detaches old views', () => {
  for (const [length, expected] of [[undefined, [1, 2, 3]], [2, [1, 2]], [5, [1, 2, 3, 0, 0]], [0, []]]) {
    const source = new Uint8Array([1, 2, 3]);
    const target = transferBufferToFixedLength.call(source.buffer, length);
    assert.deepEqual([...new Uint8Array(target)], expected);
    assert.equal(target.resizable, false);
    assert.equal(source.buffer.byteLength, 0);
    assert.throws(() => new Uint8Array(source.buffer), TypeError);
  }
});

test('PDF transfer fallback rejects invalid buffers and lengths without detaching valid input', () => {
  assert.throws(() => transferBufferToFixedLength.call({}), TypeError);
  assert.throws(() => transferBufferToFixedLength.call(new SharedArrayBuffer(3)), TypeError);
  const source = new Uint8Array([4, 5, 6]);
  for (const length of [-1, Infinity, 1n]) {
    assert.throws(() => transferBufferToFixedLength.call(source.buffer, length));
    assert.deepEqual([...source], [4, 5, 6]);
  }
  structuredClone(source.buffer, { transfer: [source.buffer] });
  assert.throws(() => transferBufferToFixedLength.call(source.buffer), TypeError);
});
