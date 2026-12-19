// Use a clean portrait phone AVD (under 640 CSS pixels) and a Tauri debug APK.
// npm run android:build -- --debug --target x86_64
// ANDROID_SERIAL=emulator-5554 npm run test:android -- path/to/app-debug.apk
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const serial = process.env.ANDROID_SERIAL;
const apk = process.argv[2];
const pkg = 'com.crackrammer.omnireader';
assert.match(serial ?? '', /^emulator-\d+$/, 'Choose a dedicated emulator using ANDROID_SERIAL');
assert.match(apk ?? '', /debug\.apk$/, 'Pass an OmniReader debug APK');
const adb = (...args) => execFileSync('adb', ['-s', serial, ...args], {
    encoding: 'utf8', timeout: 90000,
}).trim();
const shell = (...args) => adb('shell', ...args);
const back = () => shell('input', 'keyevent', 'KEYCODE_BACK');
assert.equal(shell('getprop', 'ro.kernel.qemu'), '1');
assert.equal(shell('getprop', 'sys.boot_completed'), '1');
assert.ok(!shell('pm', 'list', 'packages', pkg).split(/\s+/).includes('package:' + pkg),
    'Refusing to replace existing reader data. Use an empty AVD.');

let browser;
let port;
assert.match(adb('install', apk), /Success/);
try {
    shell('am', 'start', '-W', '-n', pkg + '/.MainActivity');
    const pid = shell('pidof', '-s', pkg);
    assert.match(pid, /^\d+$/);
    port = adb('forward', 'tcp:0', 'localabstract:webview_devtools_remote_' + pid);
    const endpoint = 'http://127.0.0.1:' + port;
    for (let i = 0; i < 60; i++) {
        const pages = await fetch(endpoint + '/json/list', { signal: AbortSignal.timeout(1000) })
            .then(response => response.json()).catch(() => []);
        if (pages.some(item => item.type === 'page')) break;
        await delay(250);
    }
    browser = await chromium.connectOverCDP('ws://127.0.0.1:' + port + '/devtools/browser', {
        noDefaults: true, timeout: 15000,
    });
    const page = browser.contexts()[0].pages()[0];
    page.setDefaultTimeout(30000);
    const id = name => page.getByTestId(name);
    const capture = async name => {
        if (process.env.ANDROID_TEST_OUTPUT) {
            await page.screenshot({ path: process.env.ANDROID_TEST_OUTPUT + '/' + name + '.png' });
        }
    };
    const hidden = name => id(name).waitFor({ state: 'hidden' });
    await id('mobile-settings-btn').waitFor();
    const width = await page.evaluate(() => innerWidth);
    assert.ok(width < 640);
    assert.equal(await page.evaluate(() => typeof window.OmniReaderAndroid), 'object');
    console.log('Android', shell('getprop', 'ro.build.version.release'), 'WebView', browser.version(), width, 'CSS px');

    await id('mobile-settings-btn').click();
    await id('settings-tab-sync').click();
    const password = id('webdav-password-input');
    assert.equal(await password.getAttribute('type'), 'password');
    assert.equal(await password.getAttribute('data-pd-component'), 'Input');
    await password.fill('sample');
    const check = id('webdav-sync-books-checkbox');
    const wasChecked = await check.isChecked();
    await check.click();
    assert.equal(await check.isChecked(), !wasChecked);
    assert.equal(await password.inputValue(), 'sample');
    back();
    await hidden('settings-modal');
    console.log('PASS settings, masked input and checkbox');

    await id('mobile-import-btn').click();
    const [chooser] = await Promise.all([
        page.waitForEvent('filechooser'),
        id('import-choose-files-btn').click(),
    ]);
    await chooser.setFiles({
        name: 'android-local-book.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Chapter 1\n\n' + 'Reading on a phone.\n\n'.repeat(80)),
    });
    await hidden('import-modal');
    await id('mobile-nav-shelf').click();
    const format = id('shelf-format-filter');
    await format.click();
    const list = id('shelf-format-filter-listbox');
    await list.waitFor();
    assert.equal(await list.getByRole('option').count(), 5);
    assert.ok((await list.boundingBox()).width < width);
    await capture('shelf-dropdown');
    back();
    await hidden('shelf-format-filter-listbox');
    assert.ok(await id('shelf-view').isVisible());
    assert.ok(await format.evaluate(element => element === document.activeElement));
    console.log('PASS five-item dropdown, first Back only closes list, focus restored');

    await id('shelf-view').getByText('android-local-book').first().click();
    const reader = id('reader-workspace');
    await reader.waitFor();
    await id('reader-btn-settings').click();
    const drawer = id('typography-sheet');
    await drawer.getByRole('radiogroup').first().getByRole('radio').nth(2).click();
    const slot = id('slot-top-center');
    const sheet = id('slot-top-center-listbox');
    await slot.click();
    await sheet.waitFor();
    assert.equal(await sheet.getByRole('option').count(), 8);
    // A fractional device pixel ratio gives subpixel element bounds but integer innerWidth.
    const bounds = await sheet.boundingBox();
    assert.equal(bounds.x, 0);
    assert.equal(Math.round(bounds.width), width);
    await capture('reader-sheet');
    await sheet.getByRole('option').nth(3).click();
    await hidden('slot-top-center-listbox');
    assert.equal(await slot.getAttribute('data-select-value'), 'bookProgress');
    await slot.click();
    await sheet.waitFor();
    back();
    await hidden('slot-top-center-listbox');
    assert.ok(await drawer.isVisible());
    assert.ok(await slot.evaluate(element => element === document.activeElement));
    assert.equal(await slot.getAttribute('data-select-value'), 'bookProgress');
    back();
    await hidden('typography-sheet');
    assert.ok(await reader.isVisible());
    await capture('reader-back');
    assert.match(shell('dumpsys', 'activity', 'activities'), /ResumedActivity.*com\.crackrammer\.omnireader/);
    console.log('PASS eight-item bottom sheet, selection retained, two Back presses leave reader active');

    // Record both edges on the WebView clock used by the session store.
    await page.evaluate(() => {
        window.addEventListener('omnireader-pause', () => { window.pausedAt = Date.now(); }, { once: true });
        window.addEventListener('omnireader-resume', () => { window.resumedAt = Date.now(); }, { once: true, capture: true });
    });
    await delay(1500);
    shell('input', 'keyevent', 'KEYCODE_HOME');
    await delay(3000);
    shell('am', 'start', '-W', '-n', pkg + '/.MainActivity');
    await page.waitForFunction(() => window.resumedAt && document.visibilityState === 'visible');
    await delay(1500);
    await id('reader-exit-btn').click();
    await hidden('reader-workspace');
    const { pausedAt, resumedAt, sessions } = await page.evaluate(async () => {
        const rows = await new Promise((resolve, reject) => {
            const request = indexedDB.open('omnireader_v2');
            request.onerror = () => reject(request.error);
            request.onsuccess = () => {
                const db = request.result;
                const query = db.transaction('reading_sessions').objectStore('reading_sessions').getAll();
                query.onsuccess = () => resolve(query.result);
                query.onerror = () => reject(query.error);
                db.close();
            };
        });
        return { pausedAt: window.pausedAt, resumedAt: window.resumedAt, sessions: rows };
    });
    assert.ok(resumedAt - pausedAt >= 2000);
    assert.ok(sessions.some(row => row.endedAt <= pausedAt));
    assert.ok(sessions.some(row => row.startedAt >= resumedAt));
    assert.ok(sessions.every(row => row.endedAt <= pausedAt || row.startedAt >= resumedAt));
    console.log('PASS reading sessions exclude Home-to-resume gap', resumedAt - pausedAt, 'ms');
} finally {
    try {
        await browser?.close();
    } finally {
        try {
            if (port) adb('forward', '--remove', 'tcp:' + port);
        } finally {
            adb('uninstall', pkg);
        }
    }
}
