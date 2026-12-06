#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Generate or update the OmniReader Homebrew Cask manifest for CRACKRAMMER/homebrew-tap."""
from __future__ import annotations

import argparse
from pathlib import Path
import re

DEFAULT_REPO = 'CRACKRAMMER/OmniReader'
SHA256_RE = re.compile(r'^[0-9a-f]{64}$')


def normalize_version(raw: str) -> str:
    cleaned = raw.strip().lstrip('vV')
    if not re.fullmatch(r'[0-9A-Za-z._+-]+', cleaned):
        raise ValueError(f'Invalid release version: {raw!r}')
    return cleaned


def parse_checksums_file(path: Path) -> dict[str, str]:
    mapping: dict[str, str] = {}
    for line in path.read_text(encoding='utf-8').splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith('#'):
            continue
        parts = stripped.split(None, 1)
        if len(parts) != 2:
            continue
        digest = parts[0].strip().lower()
        name = parts[1].strip().lstrip('*')
        if SHA256_RE.fullmatch(digest):
            mapping[Path(name).name] = digest
    return mapping


def find_dmg_assets(sums: dict[str, str]) -> tuple[tuple[str, str] | None, tuple[str, str] | None]:
    arm_entry: tuple[str, str] | None = None
    intel_entry: tuple[str, str] | None = None
    for name, digest in sorted(sums.items()):
        lower = name.lower()
        if not lower.endswith('.dmg'):
            continue
        if 'aarch64' in lower or 'arm64' in lower:
            arm_entry = (name, digest)
        elif 'x64' in lower or 'x86_64' in lower or 'intel' in lower:
            intel_entry = (name, digest)
    return arm_entry, intel_entry


def render_cask(
    *,
    version: str,
    arm_asset: tuple[str, str] | None = None,
    intel_asset: tuple[str, str] | None = None,
    repo: str = DEFAULT_REPO,
) -> str:
    ver = normalize_version(version)
    if not arm_asset and not intel_asset:
        raise ValueError('At least one macOS DMG asset (arm64 or x64) is required')

    for entry in (arm_asset, intel_asset):
        if entry and not SHA256_RE.fullmatch(entry[1].strip().lower()):
            raise ValueError(f'Invalid SHA-256 for {entry[0]}: {entry[1]!r}')

    tap_slug = f'{repo.split("/", 1)[0]}/tap' if '/' in repo else 'CRACKRAMMER/tap'

    if arm_asset and intel_asset:
        arm_name, arm_sha = arm_asset[0], arm_asset[1].lower()
        intel_name, intel_sha = intel_asset[0], intel_asset[1].lower()
        # Derive template pattern if both follow standard Tauri naming: OmniReader_<ver>_<arch>.dmg
        arm_tmpl = arm_name.replace(ver, '#{version}')
        intel_tmpl = intel_name.replace(ver, '#{version}')
        if arm_tmpl.replace('aarch64', '#{arch}') == intel_tmpl.replace('x64', '#{arch}'):
            url_tmpl = arm_tmpl.replace('aarch64', '#{arch}')
            arch_block = (
                '  arch arm: "aarch64", intel: "x64"\n\n'
                f'  version "{ver}"\n'
                f'  sha256 arm:   "{arm_sha}",\n'
                f'         intel: "{intel_sha}"\n\n'
                f'  url "https://github.com/{repo}/releases/download/v#{{version}}/{url_tmpl}"'
            )
        else:
            arch_block = (
                f'  version "{ver}"\n\n'
                '  on_arm do\n'
                f'    sha256 "{arm_sha}"\n'
                f'    url "https://github.com/{repo}/releases/download/v#{{version}}/{arm_tmpl}"\n'
                '  end\n'
                '  on_intel do\n'
                f'    sha256 "{intel_sha}"\n'
                f'    url "https://github.com/{repo}/releases/download/v#{{version}}/{intel_tmpl}"\n'
                '  end'
            )
        arch_dep = ''
    else:
        only = arm_asset or intel_asset
        assert only is not None
        only_name, only_sha = only[0], only[1].lower()
        only_tmpl = only_name.replace(ver, '#{version}')
        arch_block = (
            f'  version "{ver}"\n'
            f'  sha256 "{only_sha}"\n\n'
            f'  url "https://github.com/{repo}/releases/download/v#{{version}}/{only_tmpl}"'
        )
        arch_dep = '\n  depends_on arch: :arm64' if arm_asset else '\n  depends_on arch: :x86_64'

    return f'''cask "omnireader" do
{arch_block}
  name "OmniReader"
  desc "Local-first Warm Paper Study cross-platform e-book reader (TXT, Markdown, EPUB, PDF)"
  homepage "https://github.com/{repo}"

  livecheck do
    url :url
    strategy :github_latest
  end
{arch_dep}
  depends_on macos: ">= :monterey"

  app "OmniReader.app"

  zap trash: [
    "~/Library/Application Support/com.crackrammer.omnireader",
    "~/Library/Application Support/OmniReader",
    "~/Library/Caches/com.crackrammer.omnireader",
    "~/Library/Preferences/com.crackrammer.omnireader.plist",
    "~/Library/Saved Application State/com.crackrammer.omnireader.savedState",
    "~/Library/WebKit/com.crackrammer.omnireader",
  ]

  caveats <<~EOS
    OmniReader is an open-source release without Apple Developer ID notarization.
    If macOS Gatekeeper blocks the first launch, run:
      xattr -dr com.apple.quarantine "/Applications/OmniReader.app"
    Or install directly with:
      brew install --cask --no-quarantine {tap_slug}/omnireader
  EOS
end
'''


def update_tap_cask(
    *,
    tap_dir: Path,
    version: str,
    arm_asset: tuple[str, str] | None,
    intel_asset: tuple[str, str] | None,
    repo: str = DEFAULT_REPO,
) -> Path:
    casks_dir = tap_dir / 'Casks'
    casks_dir.mkdir(parents=True, exist_ok=True)
    cask_path = casks_dir / 'omnireader.rb'
    cask_path.write_text(
        render_cask(version=version, arm_asset=arm_asset, intel_asset=intel_asset, repo=repo),
        encoding='utf-8',
    )
    return cask_path


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--tap-dir', type=Path, required=True, help='Root directory of homebrew-tap checkout')
    parser.add_argument('--version', required=True, help='Release version (e.g. 2.1.0 or v2.1.0)')
    parser.add_argument('--repo', default=DEFAULT_REPO, help='GitHub owner/repo hosting release DMGs')
    parser.add_argument('--checksums', type=Path, required=True, help='Path to SHA256SUMS.txt containing macOS DMGs')
    args = parser.parse_args(argv)

    sums = parse_checksums_file(args.checksums)
    arm_asset, intel_asset = find_dmg_assets(sums)
    if not arm_asset and not intel_asset:
        raise SystemExit('Missing macOS DMG entries in SHA256SUMS.txt')

    written = update_tap_cask(
        tap_dir=args.tap_dir,
        version=args.version,
        arm_asset=arm_asset,
        intel_asset=intel_asset,
        repo=args.repo,
    )
    print(written)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
