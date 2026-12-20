import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
    copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
    readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

const linux = process.platform === 'linux' ? test : test.skip;
const apk = 'OmniReader_v9.8.7_android_arm64.apk';
const web = 'omnireader-web-v9.8.7.tar.gz';
const portable = 'omnireader-v9.8.7-linux-x86_64.tar.gz';
const rpm = 'OmniReader-9.8.7-1.x86_64.rpm';
const deb = 'OmniReader_9.8.7_amd64.deb';
const image = 'OmniReader_9.8.7_amd64.AppImage';
const release = 'src-tauri/target/release';
const apkRoot = 'src-tauri/gen/android/app/build/outputs/apk';
const unsigned = apkRoot + '/universal/release/app-universal-release-unsigned.apk';

function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), 'packaging test '));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = name => join(root, name);
    const write = (name, content) => {
        mkdirSync(dirname(path(name)), { recursive: true });
        writeFileSync(path(name), content);
    };
    const read = name => readFileSync(path(name), 'utf8');
    const script = (name, body) => {
        mkdirSync(dirname(path(name)), { recursive: true });
        writeFileSync(path(name), '#!/bin/bash\nset -eu\n' + body, { mode: 0o755 });
    };
    mkdirSync(path('scripts'));
    copyFileSync(new URL('../scripts/package-local.sh', import.meta.url), path('scripts/package-local.sh'));
    write('package.json', '{"version":"9.8.7"}');
    write('src-tauri/icons/128x128.png', 'icon');
    write('dummy.jks', '');
    write('releases/OmniReader-1.0.0-1.x86_64.rpm', 'old release');
    write('releases/SHA256SUMS.txt', 'old checksums');
    write('releases/v1.0.0/demo.apk', 'keep');
    write('releases/notes.txt', 'keep');
    write(release + '/bundle/rpm/' + rpm, 'stale rpm');
    write(release + '/bundle/deb/OmniReader_1.0.0_amd64.deb', 'old deb');
    write(unsigned, 'stale apk');
    write(apkRoot + '/universal/debug/app-universal-debug.apk', 'old debug');
    mkdirSync(path('sdk/ndk/29'), { recursive: true });
    mkdirSync(path('bin'));
    symlinkSync(process.execPath, path('bin/node'));
    // Make bundler discovery independent of the host. No real npm, Tauri or SDK is in PATH.
    for (const tool of 'bash cat chmod cp dirname find flock grep gzip ls mkdir mktemp rm sort tail tar'.split(' ')) {
        symlinkSync('/usr/bin/' + tool, path('bin/' + tool));
    }
    script('bin/npm', `
        [[ "$*" == "run build" && "$FAIL" != web ]]
        mkdir -p dist
        echo site > dist/index.html
        echo headers > dist/_headers
        echo worker > dist/sw.js
    `);
    script('bin/npx', `
        if [[ "$2" == android ]]; then
            [[ "$*" == "tauri android build --apk --target aarch64" ]]
            mkdir -p "${apkRoot}/universal/release"
            if [[ "$FAIL" != noapk ]]; then echo fresh > "${unsigned}"; fi
            if [[ "$FAIL" == twoapk ]]; then cp "${unsigned}" "${apkRoot}/universal/release/extra-release-unsigned.apk"; fi
        else
            [[ "$2" == build && "$FAIL" != desktop ]]
            mkdir -p ${release}/bundle/{rpm,deb,appimage}
            echo linux > ${release}/omnireader
            chmod +x ${release}/omnireader
            if [[ "$3" == --bundles ]]; then
                if [[ "$FAIL" != missing ]]; then echo fresh > ${release}/bundle/rpm/${rpm}; fi
                echo fresh > ${release}/bundle/deb/${deb}
                echo fresh > ${release}/bundle/appimage/${image}
                echo helper > ${release}/bundle/appimage/tool.AppImage
                echo old > ${release}/bundle/rpm/OmniReader-1.0.0-1.x86_64.rpm
            fi
        fi
    `);
    const tools = 'sdk/build-tools/36/';
    script(tools + 'aapt', `
        version=9.8.7; abi=arm64-v8a
        if [[ "$FAIL" == version ]]; then version=1.0.0; fi
        if [[ "$FAIL" == abi ]]; then abi=x86_64; fi
        echo "package: name='com.crackrammer.omnireader' versionCode='9008007' versionName='$version'"
        echo "native-code: '$abi'"
        if [[ "$FAIL" == debug ]]; then echo application-debuggable; fi
    `);
    script(tools + 'zipalign', 'cp "$4" "$5"');
    script(tools + 'apksigner', `
        if [[ "$1" == sign ]]; then
            while [[ "$1" != --out ]]; do shift; done
            cp "$3" "$2"
        else
            [[ "$1" == verify && "$FAIL" != verify ]]
        fi
    `);
    script('bin/sha256sum', '[[ "$1" != -c || "$FAIL" != checksum ]]\nexec /usr/bin/sha256sum "$@"');
    script('bin/mv', '[[ "$FAIL" != publish || ( "$1" != --exchange && "$2" != */output ) ]]\nexec /usr/bin/mv "$@"');
    const run = (options = {}, expected = 0) => {
        const result = spawnSync('bash', ['scripts/package-local.sh'], {
            cwd: root, encoding: 'utf8',
            env: {
                PATH: path('bin'), HOME: root, JAVA_HOME: root,
                ANDROID_HOME: path('sdk'), ANDROID_KEYSTORE_PATH: path('dummy.jks'),
                ANDROID_KEYSTORE_PASSWORD: String(process.pid), ANDROID_KEY_ALIAS: 'dummy',
                TAURI_BUNDLES: 'rpm,deb,appimage', FAIL: '', ...options,
            },
        });
        assert.ifError(result.error);
        assert.equal(result.status === 0, expected === 0, result.stdout + result.stderr);
        assert.ok(!readdirSync(root).some(name => name.startsWith('.package-')));
    };
    const verify = (names, directory = 'releases') => {
        execFileSync('sha256sum', ['-c', 'SHA256SUMS.txt'], { cwd: path(directory) });
        const lines = read(directory + '/SHA256SUMS.txt').trim().split('\n');
        assert.deepEqual(lines.map(line => line.slice(66)).sort(), [...names].sort());
    };
    const priorIntact = () => {
        assert.equal(read('releases/OmniReader-1.0.0-1.x86_64.rpm'), 'old release');
        assert.equal(read('releases/SHA256SUMS.txt'), 'old checksums');
        assert.equal(read('releases/v1.0.0/demo.apk'), 'keep');
        assert.equal(read('releases/notes.txt'), 'keep');
    };
    return { path, read, run, verify, priorIntact };
}

linux('full packaging only publishes fresh installers and release APK', t => {
    const f = fixture(t);
    f.run();
    f.verify([web, portable, rpm, deb, image, apk]);
    assert.equal(f.read('releases/' + apk), 'fresh\n');
    assert.equal(f.read('releases/' + rpm), 'fresh\n');
    assert.equal(f.read('releases/v1.0.0/demo.apk'), 'keep');
    assert.equal(f.read('releases/notes.txt'), 'keep');
    assert.ok(!existsSync(f.path('releases/OmniReader-1.0.0-1.x86_64.rpm')));
});

linux('standalone desktop packaging never copies stale bundles', t => {
    const f = fixture(t);
    f.run({ TAURI_BUNDLES: '', SKIP_WEB: '1', SKIP_ANDROID: '1' });
    f.verify([portable], 'releases/v9.8.7');
    f.priorIntact();
});

linux('partial APK builds do not replace a prior full release', t => {
    const f = fixture(t);
    const options = { SKIP_WEB: '1', SKIP_DESKTOP: '1' };
    f.run(options);
    f.run({ ...options, FAIL: 'verify' }, 1);
    f.verify([apk], 'releases/v9.8.7');
    f.run({ SKIP_DESKTOP: '1', SKIP_ANDROID: '1' });
    f.verify([apk, web], 'releases/v9.8.7');
    f.priorIntact();
});

linux('missing targets, failed builds, checksums and failed promotion preserve the prior release', t => {
    const f = fixture(t);
    f.run({ SKIP_WEB: '1', SKIP_DESKTOP: '1', SKIP_ANDROID: '1' }, 1);
    for (const FAIL of ['web', 'desktop', 'missing', 'noapk', 'twoapk', 'version', 'abi', 'debug', 'verify', 'checksum', 'publish']) {
        f.run({ FAIL }, 1);
        f.priorIntact();
    }
});

linux('parallel packaging cannot replace the active build or the prior release', t => {
    const f = fixture(t);
    execFileSync('flock', [f.path('.'), 'bash', '-c', `
        if bash scripts/package-local.sh 2>failure; then exit 1; fi
        grep -q 'packaging lock' failure
    `], { cwd: f.path('.'), env: { PATH: f.path('bin') } });
    f.priorIntact();
});
