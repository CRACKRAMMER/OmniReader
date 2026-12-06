#!/usr/bin/env node
/**
 * Generate bilingual (简体中文 + English) GitHub Release notes for OmniReader.
 *
 * Environment variables:
 *   RELEASE_TAG        Version tag being released (e.g. v2.1.0); falls back to GITHUB_REF_NAME or package.json.
 *   GITHUB_REPOSITORY  owner/repo slug (default: CRACKRAMMER/OmniReader).
 *   ASSETS_DIR         Optional directory containing packaged release assets (lists actual filenames & sizes).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const REPO = process.env.GITHUB_REPOSITORY || 'CRACKRAMMER/OmniReader';
const ASSETS_DIR = process.env.ASSETS_DIR || '';
const TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$/;

function git(args) {
    try {
        return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
        return '';
    }
}

function resolveTag() {
    const raw = (process.env.RELEASE_TAG || process.env.GITHUB_REF_NAME || '').trim();
    let candidate = '';
    if (raw) {
        candidate = raw.startsWith('v') ? raw : `v${raw}`;
    } else {
        try {
            const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
            if (pkg.version) candidate = `v${pkg.version}`;
        } catch { /* ignore */ }
    }
    if (!candidate) candidate = 'v0.0.0';
    if (!TAG_RE.test(candidate)) {
        throw new Error(`Invalid release tag format: ${candidate}`);
    }
    return candidate;
}

function findPreviousTag(currentTag) {
    const tags = git(['tag', '--list', 'v*', '--sort=-version:refname'])
        .split('\n')
        .map(s => s.trim())
        .filter(Boolean);
    const idx = tags.indexOf(currentTag);
    if (idx >= 0) {
        return tags[idx + 1] || '';
    }
    return tags[0] || '';
}

function sanitizeSubject(raw) {
    return raw
        .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .trim();
}

function listCommits(prevTag, currentTag) {
    const hasCurrent = Boolean(git(['rev-parse', '--verify', '--quiet', `refs/tags/${currentTag}`]));
    const headRef = hasCurrent ? currentTag : 'HEAD';
    const range = prevTag ? `${prevTag}..${headRef}` : `${headRef}`;
    const args = ['log', range, '--no-merges', '--pretty=format:%h\t%s'];
    if (!prevTag) args.push('-n', '30');
    const out = git(args);
    if (!out) return [];
    return out
        .split('\n')
        .map(line => {
            const idx = line.indexOf('\t');
            if (idx < 0) return null;
            return { hash: line.slice(0, idx), subject: sanitizeSubject(line.slice(idx + 1)) };
        })
        .filter(Boolean);
}

function loadCuratedNotes(tag) {
    const baseDir = path.resolve('.github', 'release-notes');
    const candidate = path.resolve(baseDir, `${tag}.md`);
    if (!candidate.startsWith(baseDir + path.sep)) {
        return '';
    }
    return existsSync(candidate) ? readFileSync(candidate, 'utf8').trim() : '';
}

function classifyCommits(commits) {
    const groups = {
        feat: [],
        security: [],
        fix: [],
        ui: [],
        other: [],
    };
    for (const c of commits) {
        const lower = c.subject.toLowerCase();
        if (/^sec(urity)?(\([^)]*\))?[:!]/.test(lower) || /\b(security|cve|xss|csrf|audit|harden)\b/.test(lower)) {
            groups.security.push(c);
        } else if (/^feat(\([^)]*\))?[:!]/.test(lower)) {
            groups.feat.push(c);
        } else if (/^fix(\([^)]*\))?[:!]/.test(lower) || /^perf(\([^)]*\))?[:!]/.test(lower)) {
            groups.fix.push(c);
        } else if (/^(docs|style|ui|ux|refactor|i18n)(\([^)]*\))?[:!]/.test(lower)) {
            groups.ui.push(c);
        } else {
            groups.other.push(c);
        }
    }
    return groups;
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function collectAssets() {
    if (!ASSETS_DIR || !existsSync(ASSETS_DIR)) return [];
    return readdirSync(ASSETS_DIR)
        .filter(name => name !== 'SHA256SUMS.txt' && !name.startsWith('.'))
        .sort()
        .map(name => {
            const st = statSync(path.join(ASSETS_DIR, name));
            return { name, size: formatBytes(st.size) };
        });
}

function describeAsset(name, lang) {
    const lower = name.toLowerCase();
    if (lower.includes('omnireader-web')) {
        return lang === 'zh'
            ? ['Web PWA 静态资源包', '可部署至 Cloudflare Workers / Nginx / Caddy']
            : ['Web PWA Static Bundle', 'Ready for Cloudflare Workers / Nginx / Caddy'];
    }
    if (lower.endsWith('.apk')) {
        return lang === 'zh'
            ? ['Android (arm64-v8a)', '正式签名的原生安卓安装包']
            : ['Android (arm64-v8a)', 'Signed native Android installer package'];
    }
    if (lower.endsWith('.dmg')) {
        const arch = lower.includes('aarch64') || lower.includes('arm64') ? 'Apple Silicon (arm64)' : 'Intel (x64)';
        return lang === 'zh'
            ? [`macOS (${arch})`, '拖拽至 Applications 即可使用，或使用 Homebrew Cask 安装']
            : [`macOS (${arch})`, 'Drag OmniReader into Applications or install via Homebrew Cask'];
    }
    if (lower.endsWith('.msi') || lower.endsWith('-setup.exe')) {
        return lang === 'zh'
            ? ['Windows (x64)', lower.endsWith('.msi') ? 'Windows MSI 安装程序' : 'Windows NSIS 安装程序']
            : ['Windows (x64)', lower.endsWith('.msi') ? 'Windows MSI installer' : 'Windows NSIS setup installer'];
    }
    if (lower.endsWith('.pkg.tar.zst')) {
        return lang === 'zh'
            ? ['Arch Linux (x86_64)', 'Pacman 原生桌面端安装包（含 .desktop 与图标）']
            : ['Arch Linux (x86_64)', 'Native Pacman desktop package (with .desktop & icons)'];
    }
    if (lower.endsWith('.deb') || lower.endsWith('.rpm') || lower.endsWith('.appimage')) {
        const fmt = lower.endsWith('.deb') ? 'Debian / Ubuntu (.deb)' : lower.endsWith('.rpm') ? 'Fedora / RHEL (.rpm)' : '通用便携包 (.AppImage)';
        const fmtEn = lower.endsWith('.deb') ? 'Debian / Ubuntu (.deb)' : lower.endsWith('.rpm') ? 'Fedora / RHEL (.rpm)' : 'Portable Linux (.AppImage)';
        return lang === 'zh' ? ['Linux (x64)', fmt] : ['Linux (x64)', fmtEn];
    }
    return lang === 'zh' ? ['发行文件', '通用附件'] : ['Release Asset', 'Artifact'];
}

function renderCommitSection(groups, lang) {
    const sections = lang === 'zh'
        ? [
              ['feat', '#### ✨ 新特性与功能升级'],
              ['security', '#### 🛡️ 安全加固'],
              ['fix', '#### 🐛 问题修复与性能优化'],
              ['ui', '#### 🎨 界面、文档与体验打磨'],
              ['other', '#### 🔧 其他维护'],
          ]
        : [
              ['feat', '#### ✨ New Features'],
              ['security', '#### 🛡️ Security'],
              ['fix', '#### 🐛 Bug Fixes & Performance'],
              ['ui', '#### 🎨 UI, Docs & Polish'],
              ['other', '#### 🔧 Maintenance'],
          ];
    const parts = [];
    for (const [key, title] of sections) {
        const items = groups[key];
        if (!items.length) continue;
        parts.push(title);
        for (const item of items) {
            parts.push(`- ${item.subject} (\`${item.hash}\`)`);
        }
        parts.push('');
    }
    if (!parts.length) {
        parts.push(lang === 'zh' ? '- 常规构建与版本发布。' : '- Maintenance release.');
        parts.push('');
    }
    return parts.join('\n').trim();
}

function renderAssetTable(assets, tag, lang) {
    if (assets.length > 0) {
        const header = lang === 'zh'
            ? '| 平台 | 文件名 | 大小 | 说明 |\n| --- | --- | --- | --- |'
            : '| Platform | File | Size | Notes |\n| --- | --- | --- | --- |';
        const rows = assets.map(a => {
            const [platform, notes] = describeAsset(a.name, lang);
            return `| **${platform}** | \`${a.name}\` | ${a.size} | ${notes} |`;
        });
        return [header, ...rows].join('\n');
    }
    return lang === 'zh'
        ? [
              '| 平台 | 产物匹配 | 说明 |',
              '| --- | --- | --- |',
              `| **Web PWA** | \`omnireader-web-${tag}.tar.gz\` | 静态托管包（支持 Cloudflare Workers / Nginx / Caddy） |`,
              '| **Windows (x64)** | `*.msi` / `*-setup.exe` | 原生桌面端安装程序 |',
              '| **macOS** | `*_aarch64.dmg` / `*_x64.dmg` | Apple Silicon 与 Intel 独立磁盘镜像 |',
              '| **Linux (x64)** | `*.deb` / `*.rpm` / `*.AppImage` | WebKitGTK 4.1 桌面端安装包 |',
              `| **Android (arm64)** | \`OmniReader_${tag}_android_arm64.apk\` | 正式签名 arm64-v8a 安卓安装包 |`,
          ].join('\n')
        : [
              '| Platform | Artifact | Notes |',
              '| --- | --- | --- |',
              `| **Web PWA** | \`omnireader-web-${tag}.tar.gz\` | Static bundle for Cloudflare Workers / Nginx / Caddy |`,
              '| **Windows (x64)** | `*.msi` / `*-setup.exe` | Native Tauri 2 installer |',
              '| **macOS** | `*_aarch64.dmg` / `*_x64.dmg` | Apple Silicon & Intel disk images |',
              '| **Linux (x64)** | `*.deb` / `*.rpm` / `*.AppImage` | WebKitGTK 4.1 desktop packages |',
              `| **Android (arm64)** | \`OmniReader_${tag}_android_arm64.apk\` | Signed arm64-v8a APK |`,
          ].join('\n');
}

function main() {
    const tag = resolveTag();
    const prevTag = findPreviousTag(tag);
    const commits = listCommits(prevTag, tag);
    const groups = classifyCommits(commits);
    const assets = collectAssets();
    const curated = loadCuratedNotes(tag);
    const compareUrl = prevTag
        ? `https://github.com/${REPO}/compare/${prevTag}...${tag}`
        : `https://github.com/${REPO}/commits/${tag}`;

    if (curated) {
        const rendered = curated
            .replaceAll('{{TAG}}', tag)
            .replaceAll('{{ASSETS_ZH}}', renderAssetTable(assets, tag, 'zh'))
            .replaceAll('{{ASSETS_EN}}', renderAssetTable(assets, tag, 'en'))
            .replaceAll('{{COMPARE_URL}}', compareUrl);
        process.stdout.write(`${rendered}\n`);
        return;
    }

    const out = [
        `> 🌐 **语言切换 / Language**: [🇨🇳 简体中文](#简体中文) · [🇬🇧 English](#english)`,
        '',
        `## 简体中文`,
        '',
        `**OmniReader ${tag}** 已发布！OmniReader 是一款本地优先、温润纸感书房风格的跨平台电子书阅读器（支持 \`TXT\` / \`Markdown\` / \`EPUB\` / \`PDF\`），开箱即支持离线阅读，并可通过 **OBLP v1** 协议按需接入自托管 [OmniVault](https://github.com/CRACKRAMMER/OmniVault) 书库。`,
        '',
        `### 📦 各平台安装包说明`,
        '',
        renderAssetTable(assets, tag, 'zh'),
        '',
        `> 💡 **包管理器与校验**：macOS 可用 \`brew install --cask crackrammer/tap/omnireader\`，Arch Linux 可用 \`sudo pacman -Sy omnireader\`；下载安装包后可执行：`,
        '```bash',
        'sha256sum -c SHA256SUMS.txt --ignore-missing',
        '```',
        '',
        `### 📝 变更记录${prevTag ? `（自 \`${prevTag}\` 起）` : ''}`,
        '',
        renderCommitSection(groups, 'zh'),
        '',
        `完整提交对比：[${prevTag ? `${prevTag}...${tag}` : tag}](${compareUrl})`,
        '',
        '---',
        '',
        `## English`,
        '',
        `**OmniReader ${tag}** is out! OmniReader is a local-first, Warm Paper Study cross-platform e-book reader (\`TXT\` / \`Markdown\` / \`EPUB\` / \`PDF\`) that works 100% offline and optionally pairs with any **OBLP v1** server such as [OmniVault](https://github.com/CRACKRAMMER/OmniVault).`,
        '',
        `### 📦 Platform Artifacts`,
        '',
        renderAssetTable(assets, tag, 'en'),
        '',
        `> 💡 **Package Managers & Checksum**: Install on macOS via \`brew install --cask crackrammer/tap/omnireader\`, on Arch Linux via \`sudo pacman -Sy omnireader\`, or verify checksums:`,
        '```bash',
        'sha256sum -c SHA256SUMS.txt --ignore-missing',
        '```',
        '',
        `### 📝 Changelog${prevTag ? ` (since \`${prevTag}\`)` : ''}`,
        '',
        renderCommitSection(groups, 'en'),
        '',
        `Full Changelog: [${prevTag ? `${prevTag}...${tag}` : tag}](${compareUrl})`,
        '',
    ];

    process.stdout.write(out.join('\n'));
}

main();
