<div align="center">
  <img src="public/icon-192.png" alt="OmniReader" width="80" height="80" />
  <h1>OmniReader</h1>
  <p><strong>本地优先、温润纸感书房风格的跨平台电子书阅读器（TXT / Markdown / EPUB / PDF）</strong></p>
  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong>
  </p>
  <p>
    <a href="https://github.com/CRACKRAMMER/OmniReader/releases"><img src="https://img.shields.io/github/v/release/CRACKRAMMER/OmniReader?style=flat-square&color=2b5f4c" alt="GitHub Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-6b655c?style=flat-square" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/平台-Web%20PWA%20%7C%20macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Android-2b5f4c?style=flat-square" alt="支持平台" />
    <img src="https://img.shields.io/badge/协议-OBLP%20v1-8b5e34?style=flat-square" alt="OBLP v1" />
  </p>
</div>

**OmniReader** 是基于 **React**、**TypeScript** 与 **Tauri 2** 构建的跨平台本地优先电子书阅读器，覆盖 **Web PWA**、**macOS**、**Windows**、**Linux** 与 **Android**。书籍保存在本地，支持离线阅读，亦可按需接入任意实现 **OBLP v1（开放书库协议）** 的自托管书库（例如 [OmniVault](https://github.com/CRACKRAMMER/OmniVault)）进行多端藏书浏览与进度同步。

## 界面预览

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/desktop-shelf-light.png" alt="OmniReader 桌面端温润纸感书架" />
      <br />
      <sub><strong>温润纸感书架</strong> — 封面墙、书单集合、格式筛选、多选与右键快捷菜单</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/desktop-reader-light.png" alt="OmniReader 全高侧滑目录抽屉" />
      <br />
      <sub><strong>全高滑出目录与检索面板</strong> — 章节关键词过滤、正倒序切换、书签与高亮联动</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/desktop-reader-dark.png" alt="OmniReader 墨夜深色护眼阅读模式" />
      <br />
      <sub><strong>深墨护眼暗色阅读</strong> — EPUB / TXT / Markdown / PDF 统一暗色纸感渲染，无白框刺眼</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/mobile-reader.png" alt="OmniReader 移动端深色 EPUB 自适应渲染" height="360" />
      <br />
      <sub><strong>移动端沉浸阅读</strong> — 移动端深色主题无缝融合、手势翻页与长按操作菜单</sub>
    </td>
  </tr>
</table>

## 安装方式

### macOS（Homebrew Cask）

```bash
brew tap crackrammer/tap
brew install --cask omnireader
```

> 开源版本未进行 Apple 公证；如首次打开被 Gatekeeper 拦截，可使用 `brew install --cask --no-quarantine crackrammer/tap/omnireader` 或执行 `xattr -dr com.apple.quarantine "/Applications/OmniReader.app"`。

### Arch Linux（Pacman 仓库）

在 `/etc/pacman.conf` 中加入 `[crackrammer]` 仓库：

```ini
[crackrammer]
SigLevel = Optional TrustAll
Server = https://crackrammer.github.io/arch-repo/arch/$arch
```

更新索引并安装（已附带桌面入口 `.desktop` 与电子书 MIME 类型关联）：

```bash
sudo pacman -Sy omnireader
```

### Windows / Linux / Android / Web PWA

前往 [GitHub Releases](https://github.com/CRACKRAMMER/OmniReader/releases) 下载对应平台预编译安装包及 `SHA256SUMS.txt` 校验文件：

| 平台 | 安装包 | 说明 |
| --- | --- | --- |
| **macOS (Apple Silicon & Intel)** | `*_aarch64.dmg` / `*_x64.dmg` | 独立双架构磁盘镜像（亦支持 Homebrew Cask） |
| **Windows (x64)** | `*.msi` / `*-setup.exe` | 原生桌面端安装程序 |
| **Linux (x64)** | `*.pkg.tar.zst` / `*.deb` / `*.rpm` / `*.AppImage` | Arch Pacman、Debian/Ubuntu、Fedora/RHEL 与便携包 |
| **Android (arm64)** | `OmniReader_v*_android_arm64.apk` | 正式签名的 arm64-v8a 安卓安装包 |
| **Web PWA** | `omnireader-web-v*.tar.gz` | 静态前端包，可直接部署至 Cloudflare Workers / Nginx / Caddy |

## 核心特性与格式支持

| 格式 | 核心渲染与能力 |
| --- | --- |
| **TXT** | 流式编码自动识别（`UTF-8`、`GB18030`、`UTF-16`、`Big5`、`Shift_JIS`）、智能章节切分与全文检索 |
| **Markdown** | GFM 渲染，严格 HAST 安全净化管线（`rehype-raw` → `rehype-sanitize` → `rehype-highlight`）与代码块感知目录 |
| **EPUB** | 沙箱 `<iframe sandbox="allow-same-origin">` + 严格 CSP + DOMPurify 净化，原生 `Blob` 资源与浅色/羊皮纸/深墨主题无缝同步 |
| **PDF** | 完全离线打包 PDF.js v6（内置 cMaps、标准字体与 WASM）、虚拟滚动与双页展阅、护眼主题适配与归一化批注框 |

- **100% 离线本地优先**：本地极速秒开与内存预算受控缓存、四色荧光划线、笔记中心（按筛选结果预览和导出 Markdown）、书单集合、阅读统计、自定义字体与 CSS、桌面端右键菜单 / 移动端长按菜单，以及上下滚动 / 单页 / 宽屏双栏多种排版模式。
- **开放书库协议（OBLP v1）**：按需挂载多个自托管书源（如 [OmniVault](https://github.com/CRACKRAMMER/OmniVault)），下载强制 SHA-256 完整性校验，支持按书库授权上传与跨设备进度/划线同步。默认发行版**不硬编码任何远程书库地址**。
- **可插拔认证与云备份**：原生支持 `oauth2_pkce`（Web `/auth/callback`、桌面端 `127.0.0.1:14290` 本地回环、Android `omnireader://auth/callback`）、`pairing_token`、`bearer_token`，并内置 WebDAV 与 Google Drive 同步。

## 系统架构

```mermaid
flowchart LR
    UI["OmniReader 客户端 (React + TypeScript + Tauri 2)"]
    IDB[("IndexedDB 本地存储<br/>书籍缓存 · 媒体资源 · 笔记 · 进度")]
    Render["四格式统一渲染引擎<br/>TXT · Markdown · 沙箱 EPUB · 离线 PDF.js"]
    Sync["同步与认证层<br/>OBLP v1 · OAuth2 PKCE · WebDAV · Drive"]
    Vault[("OmniVault / 第三方<br/>OBLP v1 服务端")]

    UI --> Render
    UI --> IDB
    UI --> Sync
    Sync <--> Vault
```

## 从源码构建

```bash
npm ci
npm run dev

# 构建 Web PWA 静态资源
npm run build

# 构建桌面端安装包 (Linux / Windows / macOS)
npm run tauri:build

# 构建 Android arm64 APK（需 Android SDK 36 + NDK 29）
npm run android:build
```

部署 Web PWA 至 Cloudflare Workers Static Assets、Nginx 或 Caddy 时，请开启 SPA 回退至 `/index.html`（用于承接 `/auth/callback` OAuth2 PKCE 回调）；如需在“添加书源”向导中预填默认提示地址，可在构建时指定 `VITE_DEFAULT_SOURCE_URL=https://library.example.com npm run build`。

请用 HTTPS 从站点根目录提供原始构建文件。首次使用 PWA 时须保持联网，等待服务工作线程缓存应用、四种阅读器及 PDF 字体。下载更新后，关闭旧版的全部标签页即可启用新版。清除站点数据会同时清除离线缓存和本地书籍。

Linux 下运行 `npm run package:local` 会把校验通过的包和清单写入 `releases/`。单独打包时，例如执行 `SKIP_WEB=1 SKIP_DESKTOP=1 npm run package:local`，产物写至 `releases/vX.Y.Z/`，上一次完整发行包会保留。脚本依赖 util-linux 的 `flock`。

## 相关文档

- [English README](README.md)
- [客户端架构说明 (ARCHITECTURE.md)](docs/ARCHITECTURE.md)
- [开放书库协议规范 (OBLP v1)](protocol/SPEC.md)
- [OpenAPI 3.1 接口契约](protocol/openapi.yaml)
- [安全政策 (SECURITY.md)](SECURITY.md)

## 开源协议

[MIT](LICENSE)
