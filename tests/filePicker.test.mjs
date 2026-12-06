import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { chooseFiles, getBookFileAccept } from '../src/utils/filePicker.ts';

function fixture(accept = '.txt,.pdf') {
  const dom = new JSDOM('<!doctype html><body></body>');
  const { window } = dom;
  const doc = window.document;
  let visibility = 'visible';
  Object.defineProperty(doc, 'visibilityState', { get: () => visibility });
  const setVisibility = value => {
    visibility = value;
    doc.dispatchEvent(new window.Event('visibilitychange'));
  };
  const picked = chooseFiles(accept, true, window, doc, { cancelGraceMs: 60 });
  return { dom, window, doc, picked, setVisibility, input: doc.querySelector('input') };
}

test('getBookFileAccept returns empty string on Android and book extensions on Web', () => {
  assert.equal(getBookFileAccept(true), '');
  const webAccept = getBookFileAccept(false);
  assert.match(webAccept, /\.epub/);
  assert.match(webAccept, /\.md/);
  assert.match(webAccept, /\.pdf/);
});

test('chooseFiles positions input offscreen instead of display:none and omits accept when empty', async () => {
  const f = fixture('');
  try {
    assert.ok(f.input);
    assert.notEqual(f.input.style.display, 'none');
    assert.equal(f.input.getAttribute('accept'), null);
    f.input.dispatchEvent(new f.window.Event('cancel'));
    assert.deepEqual(await f.picked, []);
  } finally {
    f.dom.window.close();
  }
});

test('legacy Android picker cancellation settles when the Activity returns without cancel', async () => {
  const f = fixture();
  try {
    f.setVisibility('hidden');
    f.setVisibility('visible');
    assert.deepEqual(await f.picked, []);
    assert.equal(f.doc.querySelector('input'), null);
  } finally {
    f.dom.window.close();
  }
});

test('file selection after Activity return wins over cancellation and retains all files', async () => {
  const f = fixture();
  try {
    f.setVisibility('hidden');
    f.setVisibility('visible');
    const files = [new f.window.File(['one'], 'one.txt'), new f.window.File(['two'], 'two.txt')];
    Object.defineProperty(f.input, 'files', { value: files });
    f.input.dispatchEvent(new f.window.Event('change'));
    assert.deepEqual(await f.picked, files);
    assert.equal(f.doc.querySelector('input'), null);
    f.setVisibility('hidden');
    f.setVisibility('visible');
  } finally {
    f.dom.window.close();
  }
});

test('modern picker cancellation removes its input without a lifecycle transition', async () => {
  const f = fixture();
  try {
    f.input.dispatchEvent(new f.window.Event('cancel'));
    assert.deepEqual(await f.picked, []);
    assert.equal(f.doc.querySelector('input'), null);
  } finally {
    f.dom.window.close();
  }
});
