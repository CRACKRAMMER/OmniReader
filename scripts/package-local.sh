#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

APP_VERSION="$(node -p "require('./package.json').version")"
VERSION_TAG="v${APP_VERSION}"
OUT_DIR="$ROOT_DIR/releases"
SIGNING_DIR="$ROOT_DIR/.signing"
DEFAULT_KEYSTORE="$SIGNING_DIR/omnireader-release.jks"
KEYSTORE_PROPS="$SIGNING_DIR/keystore.properties"

SKIP_WEB="${SKIP_WEB:-0}"
SKIP_DESKTOP="${SKIP_DESKTOP:-0}"
SKIP_ANDROID="${SKIP_ANDROID:-0}"

log() {
    printf '\n==> %s\n' "$1"
}

mkdir -p "$OUT_DIR"
rm -f "$OUT_DIR"/*.tar.gz "$OUT_DIR"/*.rpm "$OUT_DIR"/*.deb "$OUT_DIR"/*.AppImage "$OUT_DIR"/*.apk "$OUT_DIR"/*.idsig "$OUT_DIR"/SHA256SUMS.txt

log "OmniReader Local Multi-Platform Packaging (${VERSION_TAG})"
if [ -n "${VITE_DEFAULT_SOURCE_URL:-}" ]; then
    echo "Using VITE_DEFAULT_SOURCE_URL=${VITE_DEFAULT_SOURCE_URL}"
else
    echo "Building neutral distribution (no baked-in default source URL)"
fi

# ── 1. Web PWA Bundle ─────────────────────────────────────────────────────────
if [ "$SKIP_WEB" != "1" ]; then
    log "Building Web PWA bundle"
    npm run build
    test -f dist/index.html
    test -f dist/_headers
    test -f dist/sw.js

    WEB_TARBALL="$OUT_DIR/omnireader-web-${VERSION_TAG}.tar.gz"
    tar -czf "$WEB_TARBALL" -C dist .
    echo "Created: $WEB_TARBALL"
fi

# ── 2. Linux x86_64 Desktop ───────────────────────────────────────────────────
if [ "$SKIP_DESKTOP" != "1" ]; then
    log "Building Linux x86_64 Desktop release"
    TAURI_CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/tauri"
    if [ -n "${TAURI_BUNDLES:-}" ]; then
        BUNDLE_ARG="$TAURI_BUNDLES"
    else
        BUNDLES=()
        if command -v rpmbuild >/dev/null 2>&1; then
            BUNDLES+=("rpm")
        fi
        if command -v dpkg-deb >/dev/null 2>&1; then
            BUNDLES+=("deb")
        fi
        if (command -v appimagetool >/dev/null 2>&1 && command -v linuxdeploy >/dev/null 2>&1) \
            || [ -x "$TAURI_CACHE_DIR/linuxdeploy-x86_64.AppImage" ] \
            || [ -x "$TAURI_CACHE_DIR/linuxdeploy-aarch64.AppImage" ] \
            || [ "${FORCE_APPIMAGE:-0}" = "1" ]; then
            BUNDLES+=("appimage")
        fi
        BUNDLE_ARG="$(IFS=,; echo "${BUNDLES[*]}")"
    fi

    if [ -n "$BUNDLE_ARG" ]; then
        echo "Detected Linux bundlers: ${BUNDLE_ARG}"
        # Arch/newer glibc distros require NO_STRIP=true for linuxdeploy, and APPIMAGE_EXTRACT_AND_RUN=1 avoids FUSE failures
        NO_STRIP="${NO_STRIP:-true}" APPIMAGE_EXTRACT_AND_RUN="${APPIMAGE_EXTRACT_AND_RUN:-1}" \
            npx tauri build --bundles "$BUNDLE_ARG"
    else
        echo "No system desktop bundler detected; compiling standalone release binary"
        npx tauri build --no-bundle
    fi

    while IFS= read -r -d '' pkg_file; do
        cp -v "$pkg_file" "$OUT_DIR/"
    done < <(find src-tauri/target/release/bundle -type f \( -name "*.rpm" -o -name "*.deb" -o -name "*.AppImage" \) -print0 2>/dev/null || true)

    BIN_PATH="$ROOT_DIR/src-tauri/target/release/omnireader"
    test -x "$BIN_PATH"
    STAGE_LINUX="$(mktemp -d)"
    trap 'rm -rf "$STAGE_LINUX"' EXIT
    mkdir -p "$STAGE_LINUX/omnireader-${VERSION_TAG}-linux-x86_64/icons"
    cp "$BIN_PATH" "$STAGE_LINUX/omnireader-${VERSION_TAG}-linux-x86_64/omnireader"
    chmod 755 "$STAGE_LINUX/omnireader-${VERSION_TAG}-linux-x86_64/omnireader"
    cp "$ROOT_DIR/src-tauri/icons/128x128.png" "$STAGE_LINUX/omnireader-${VERSION_TAG}-linux-x86_64/icons/omnireader.png"
    cat > "$STAGE_LINUX/omnireader-${VERSION_TAG}-linux-x86_64/omnireader.desktop" <<EOF
[Desktop Entry]
Name=OmniReader
Comment=Local-first cross-platform e-book reader
Exec=omnireader
Icon=omnireader
Terminal=false
Type=Application
Categories=Office;Education;Utility;
EOF
    cat > "$STAGE_LINUX/omnireader-${VERSION_TAG}-linux-x86_64/README.txt" <<EOF
OmniReader ${VERSION_TAG} (Linux x86_64 portable release)

Run directly:
  ./omnireader

Runtime requirements:
  webkit2gtk-4.1, gtk3, librsvg, openssl
EOF

    LINUX_TARBALL="$OUT_DIR/omnireader-${VERSION_TAG}-linux-x86_64.tar.gz"
    tar -czf "$LINUX_TARBALL" -C "$STAGE_LINUX" "omnireader-${VERSION_TAG}-linux-x86_64"
    rm -rf "$STAGE_LINUX"
    trap - EXIT
    echo "Created: $LINUX_TARBALL"
fi

# ── 3. Android arm64-v8a Release APK (Persistent Keystore) ────────────────────
ensure_persistent_keystore() {
    mkdir -p "$SIGNING_DIR"
    chmod 700 "$SIGNING_DIR"

    if [ -n "${ANDROID_KEYSTORE_PATH:-}" ]; then
        KEYSTORE_FILE="$ANDROID_KEYSTORE_PATH"
        KEY_ALIAS="${ANDROID_KEY_ALIAS:?ANDROID_KEY_ALIAS must be set when ANDROID_KEYSTORE_PATH is used}"
        STORE_PASS="${ANDROID_KEYSTORE_PASSWORD:?ANDROID_KEYSTORE_PASSWORD must be set when ANDROID_KEYSTORE_PATH is used}"
        KEY_PASS="${ANDROID_KEY_PASSWORD:-$STORE_PASS}"
        test -f "$KEYSTORE_FILE"
        echo "Using external Android keystore: $KEYSTORE_FILE (alias: $KEY_ALIAS)"
        return
    fi

    KEYSTORE_FILE="$DEFAULT_KEYSTORE"
    if [ -f "$KEYSTORE_FILE" ] && [ -f "$KEYSTORE_PROPS" ]; then
        # Load preserved signing credentials from .signing/keystore.properties
        KEY_ALIAS="$(awk -F= '$1=="keyAlias"{print substr($0, index($0,$2))}' "$KEYSTORE_PROPS")"
        STORE_PASS="$(awk -F= '$1=="storePassword"{print substr($0, index($0,$2))}' "$KEYSTORE_PROPS")"
        KEY_PASS="$(awk -F= '$1=="keyPassword"{print substr($0, index($0,$2))}' "$KEYSTORE_PROPS")"
        echo "Reusing persistent Android release keystore: $KEYSTORE_FILE (alias: $KEY_ALIAS)"
    else
        if [ -f "$KEYSTORE_FILE" ] && [ ! -f "$KEYSTORE_PROPS" ]; then
            echo "ERROR: $KEYSTORE_FILE exists without $KEYSTORE_PROPS. Supply ANDROID_KEYSTORE_PATH / ANDROID_KEY_* env vars or restore keystore.properties." >&2
            exit 1
        fi
        KEY_ALIAS="omnireader-release"
        if command -v openssl >/dev/null 2>&1; then
            STORE_PASS="$(openssl rand -base64 32 | tr -dc 'A-Za-z0-9' | head -c 24)"
        else
            STORE_PASS="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 24)"
        fi
        KEY_PASS="$STORE_PASS"

        (
            umask 077
            export STORE_PASS KEY_PASS
            keytool -genkeypair -noprompt \
                -keystore "$KEYSTORE_FILE" \
                -storetype PKCS12 \
                -alias "$KEY_ALIAS" \
                -keyalg RSA \
                -keysize 2048 \
                -validity 10000 \
                -storepass:env STORE_PASS \
                -keypass:env KEY_PASS \
                -dname "CN=OmniReader Release, OU=Engineering, O=OmniReader, C=US"

            cat > "$KEYSTORE_PROPS" <<EOF
storeFile=omnireader-release.jks
keyAlias=${KEY_ALIAS}
storePassword=${STORE_PASS}
keyPassword=${KEY_PASS}
EOF
        )
        chmod 600 "$KEYSTORE_FILE" "$KEYSTORE_PROPS"
        echo "Generated persistent Android release keystore at: $KEYSTORE_FILE"
        echo "IMPORTANT: Keep ./.signing/ backed up safely (gitignored) so future APK updates install in-place!"
    fi

    FINGERPRINT="$(STORE_PASS="$STORE_PASS" keytool -list -v -keystore "$KEYSTORE_FILE" -storepass:env STORE_PASS -alias "$KEY_ALIAS" 2>/dev/null | grep -m1 'SHA256:' | sed 's/^[[:space:]]*//')"
    if [ -n "$FINGERPRINT" ]; then
        echo "Certificate ${FINGERPRINT}"
    fi
}

if [ "$SKIP_ANDROID" != "1" ]; then
    log "Building & signing Android arm64-v8a Release APK"
    # Gradle 8.x requires JDK 17-24; auto-select JDK 21 or 17 if default java is newer (e.g. JDK 25/27)
    if [ -z "${JAVA_HOME:-}" ]; then
        JAVA_MAJOR="$(java -version 2>&1 | sed -n 's/.*version "\([0-9]*\).*/\1/p' | head -n1)"
        if [ -z "$JAVA_MAJOR" ] || [ "$JAVA_MAJOR" -gt 24 ] || [ "$JAVA_MAJOR" -lt 17 ]; then
            for candidate in \
                /usr/lib/jvm/java-21-openjdk \
                /usr/lib/jvm/java-17-openjdk \
                /usr/lib/jvm/temurin-21-jdk \
                /usr/lib/jvm/temurin-17-jdk; do
                if [ -x "$candidate/bin/java" ]; then
                    export JAVA_HOME="$candidate"
                    export PATH="$JAVA_HOME/bin:$PATH"
                    echo "Selected Gradle-compatible JAVA_HOME=$JAVA_HOME"
                    break
                fi
            done
        fi
    else
        export PATH="$JAVA_HOME/bin:$PATH"
    fi

    ANDROID_HOME="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
    if [ ! -d "$ANDROID_HOME" ]; then
        echo "ERROR: Android SDK not found at $ANDROID_HOME. Set ANDROID_HOME or run with SKIP_ANDROID=1." >&2
        exit 1
    fi

    NDK_DIR="${NDK_HOME:-${ANDROID_NDK_HOME:-$(find "$ANDROID_HOME/ndk" -maxdepth 1 -mindepth 1 -type d 2>/dev/null | sort -V | tail -n1)}}"
    BUILD_TOOLS_DIR="$(find "$ANDROID_HOME/build-tools" -maxdepth 1 -mindepth 1 -type d 2>/dev/null | sort -V | tail -n1)"
    test -d "$NDK_DIR" || { echo "ERROR: Android NDK not found under $ANDROID_HOME/ndk" >&2; exit 1; }
    test -x "$BUILD_TOOLS_DIR/zipalign" || { echo "ERROR: zipalign not found under $BUILD_TOOLS_DIR" >&2; exit 1; }
    test -x "$BUILD_TOOLS_DIR/apksigner" || { echo "ERROR: apksigner not found under $BUILD_TOOLS_DIR" >&2; exit 1; }

    export ANDROID_HOME
    export ANDROID_SDK_ROOT="$ANDROID_HOME"
    export NDK_HOME="$NDK_DIR"
    export ANDROID_NDK_HOME="$NDK_DIR"

    echo "Using ANDROID_HOME=$ANDROID_HOME"
    echo "Using NDK_HOME=$NDK_HOME"
    echo "Using build-tools=$BUILD_TOOLS_DIR"

    ensure_persistent_keystore

    npx tauri android build --apk --target aarch64

    UNSIGNED_APK="$(find src-tauri/gen/android/app/build/outputs/apk -type f -name '*-unsigned.apk' | head -n1)"
    if [ -z "$UNSIGNED_APK" ]; then
        UNSIGNED_APK="$(find src-tauri/gen/android/app/build/outputs/apk -type f -name '*.apk' | head -n1)"
    fi
    test -f "$UNSIGNED_APK"

    ALIGNED_APK="$(mktemp --suffix=.apk)"
    "$BUILD_TOOLS_DIR/zipalign" -p -f 4 "$UNSIGNED_APK" "$ALIGNED_APK"

    SIGNED_APK="$OUT_DIR/OmniReader_${VERSION_TAG}_android_arm64.apk"
    STORE_PASS="$STORE_PASS" KEY_PASS="$KEY_PASS" "$BUILD_TOOLS_DIR/apksigner" sign \
        --v4-signing-enabled false \
        --ks "$KEYSTORE_FILE" \
        --ks-key-alias "$KEY_ALIAS" \
        --ks-pass "env:STORE_PASS" \
        --key-pass "env:KEY_PASS" \
        --out "$SIGNED_APK" \
        "$ALIGNED_APK"
    rm -f "$ALIGNED_APK"

    "$BUILD_TOOLS_DIR/apksigner" verify --print-certs "$SIGNED_APK"
    echo "Created & verified: $SIGNED_APK"
fi

# ── 4. Generate & Verify SHA256SUMS.txt ───────────────────────────────────────
log "Generating SHA256SUMS.txt"
(
    cd "$OUT_DIR"
    shopt -s nullglob
    ARTIFACTS=( *.tar.gz *.rpm *.deb *.AppImage *.apk )
    if [ "${#ARTIFACTS[@]}" -eq 0 ]; then
        echo "ERROR: No release artifacts found in $OUT_DIR" >&2
        exit 1
    fi
    sha256sum "${ARTIFACTS[@]}" > SHA256SUMS.txt
    sha256sum -c SHA256SUMS.txt
)

log "All local release artifacts ready in ./releases/"
ls -lh "$OUT_DIR"
