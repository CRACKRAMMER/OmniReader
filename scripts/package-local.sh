#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# Desktop and Android builders share output paths across all package targets.
exec 9<"$ROOT_DIR"
flock -n 9 || { echo "ERROR: Cannot acquire packaging lock" >&2; exit 1; }

APP_VERSION="$(node -p "require('./package.json').version")"
VERSION_TAG="v${APP_VERSION}"
DEST="$ROOT_DIR/releases"
SIGNING_DIR="$ROOT_DIR/.signing"
DEFAULT_KEYSTORE="$SIGNING_DIR/omnireader-release.jks"
KEYSTORE_PROPS="$SIGNING_DIR/keystore.properties"

SKIP_WEB="${SKIP_WEB:-0}"
SKIP_DESKTOP="${SKIP_DESKTOP:-0}"
SKIP_ANDROID="${SKIP_ANDROID:-0}"

log() {
    printf '\n==> %s\n' "$1"
}

# Partial builds have their own versioned manifest, separate from the last full release.
if [[ "$SKIP_WEB" == 1 && "$SKIP_DESKTOP" == 1 && "$SKIP_ANDROID" == 1 ]]; then
    echo "ERROR: All package targets were skipped" >&2
    exit 1
fi
if [[ -L "$DEST" ]]; then
    echo "ERROR: Expected a local releases directory" >&2
    exit 1
fi
if [[ "$SKIP_WEB" == 1 || "$SKIP_DESKTOP" == 1 || "$SKIP_ANDROID" == 1 ]]; then
    DEST="$DEST/$VERSION_TAG"
fi

# Keep the previous release in place until every requested target has passed verification.
WORK="$(mktemp -d "$ROOT_DIR/.package-XXXXXXXX.local")"
OUT_DIR="$WORK/output"
cleanup() {
    if [[ -d "$WORK/previous" && ! -e "$DEST" ]]; then
        mv -T "$WORK/previous" "$DEST" || return 1
    fi
    rm -rf -- "$WORK"
}
trap cleanup EXIT
mkdir "$OUT_DIR"
shopt -s nullglob

log "OmniReader Local Multi-Platform Packaging (${VERSION_TAG})"
if [ -n "${VITE_DEFAULT_SOURCE_URL:-}" ]; then
    echo "Using configured default source URL"
else
    echo "Building neutral distribution (no baked-in default source URL)"
fi

# ── 1. Web PWA Bundle ─────────────────────────────────────────────────────────
if [ "$SKIP_WEB" != "1" ]; then
    log "Building Web PWA bundle"
    rm -f dist/index.html dist/_headers dist/sw.js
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

    BUNDLE_DIR="$ROOT_DIR/src-tauri/target/release/bundle"
    BIN_PATH="$ROOT_DIR/src-tauri/target/release/omnireader"
    rm -rf -- "$BUNDLE_DIR"
    rm -f -- "$BIN_PATH"
    if [ -n "$BUNDLE_ARG" ]; then
        echo "Detected Linux bundlers: ${BUNDLE_ARG}"
        # Arch/newer glibc distros require NO_STRIP=true for linuxdeploy, and APPIMAGE_EXTRACT_AND_RUN=1 avoids FUSE failures
        NO_STRIP="${NO_STRIP:-true}" APPIMAGE_EXTRACT_AND_RUN="${APPIMAGE_EXTRACT_AND_RUN:-1}" \
            npx tauri build --bundles "$BUNDLE_ARG"
    else
        echo "No system desktop bundler detected; compiling standalone release binary"
        npx tauri build --no-bundle
    fi

    # Never collect helper binaries or installers for another version from the bundle tree.
    if [[ "$BUNDLE_ARG" == all ]]; then BUNDLE_ARG=rpm,deb,appimage; fi
    IFS=, read -ra REQUESTED <<< "$BUNDLE_ARG"
    for kind in "${REQUESTED[@]}"; do
        case "$kind" in
            rpm) file="OmniReader-${APP_VERSION}-1.x86_64.rpm" ;;
            deb) file="OmniReader_${APP_VERSION}_amd64.deb" ;;
            appimage) file="OmniReader_${APP_VERSION}_amd64.AppImage" ;;
            *) echo "ERROR: Unsupported Linux bundle: $kind" >&2; exit 1 ;;
        esac
        test -s "$BUNDLE_DIR/$kind/$file" || { echo "ERROR: Missing $file" >&2; exit 1; }
        cp "$BUNDLE_DIR/$kind/$file" "$OUT_DIR/"
    done

    test -s "$BIN_PATH"
    test -x "$BIN_PATH"
    STAGE_LINUX="$WORK/linux"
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
        echo "Using external Android keystore"
        return
    fi

    KEYSTORE_FILE="$DEFAULT_KEYSTORE"
    if [ -f "$KEYSTORE_FILE" ] && [ -f "$KEYSTORE_PROPS" ]; then
        # Load preserved signing credentials from .signing/keystore.properties
        KEY_ALIAS="$(awk -F= '$1=="keyAlias"{print substr($0, index($0,$2))}' "$KEYSTORE_PROPS")"
        STORE_PASS="$(awk -F= '$1=="storePassword"{print substr($0, index($0,$2))}' "$KEYSTORE_PROPS")"
        KEY_PASS="$(awk -F= '$1=="keyPassword"{print substr($0, index($0,$2))}' "$KEYSTORE_PROPS")"
        echo "Reusing persistent Android release keystore"
    else
        if [ -f "$KEYSTORE_FILE" ] && [ ! -f "$KEYSTORE_PROPS" ]; then
            echo "ERROR: $KEYSTORE_FILE exists without $KEYSTORE_PROPS. Supply ANDROID_KEYSTORE_PATH / ANDROID_KEY_* env vars or restore keystore.properties." >&2
            exit 1
        fi
        if [[ -e "$KEYSTORE_PROPS" || -L "$KEYSTORE_PROPS" || -L "$KEYSTORE_FILE" ]]; then
            echo "ERROR: Incomplete signing configuration. Restore the original keystore and properties." >&2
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

    APK_DIR="$ROOT_DIR/src-tauri/gen/android/app/build/outputs/apk"
    rm -f -- "$APK_DIR"/*/release/*.apk "$APK_DIR"/release/*.apk
    npx tauri android build --apk --target aarch64

    APKS=( "$APK_DIR"/*/release/*-release-unsigned.apk "$APK_DIR"/release/*-release-unsigned.apk )
    if [[ ${#APKS[@]} != 1 ]]; then
        echo "ERROR: Expected exactly one new unsigned release APK" >&2
        exit 1
    fi
    UNSIGNED_APK="${APKS[0]}"
    "$BUILD_TOOLS_DIR/aapt" dump badging "$UNSIGNED_APK" > "$WORK/badging"
    if ! grep -Fq "package: name='com.crackrammer.omnireader'" "$WORK/badging" ||
        ! grep -Fq "versionName='$APP_VERSION'" "$WORK/badging" ||
        ! grep -Eq "^native-code: 'arm64-v8a'[[:space:]]*$" "$WORK/badging" ||
        grep -q '^application-debuggable' "$WORK/badging"; then
        echo "ERROR: Expected a non-debug arm64-v8a APK at version $APP_VERSION" >&2
        exit 1
    fi

    ALIGNED_APK="$WORK/aligned.apk"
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
# A subsequent partial build can retain verified outputs from other targets of the same version.
if [[ -d "$DEST" && "$DEST" != "$ROOT_DIR/releases" ]]; then
    (
        cd "$DEST"
        keep=()
        if [[ "$SKIP_WEB" == 1 ]]; then keep+=("omnireader-web-${VERSION_TAG}.tar.gz"); fi
        if [[ "$SKIP_ANDROID" == 1 ]]; then keep+=("OmniReader_${VERSION_TAG}_android_arm64.apk"); fi
        if [[ "$SKIP_DESKTOP" == 1 ]]; then
            keep+=("omnireader-${VERSION_TAG}-linux-x86_64.tar.gz" "OmniReader-${APP_VERSION}-1.x86_64.rpm"
                   "OmniReader_${APP_VERSION}_amd64.deb" "OmniReader_${APP_VERSION}_amd64.AppImage")
        fi
        for file in "${keep[@]}"; do
            [[ -f "$file" ]] || continue
            digest="$(sha256sum "$file")"
            grep -Fxq "$digest" SHA256SUMS.txt || { echo "ERROR: Cannot verify $file" >&2; exit 1; }
            cp "$file" "$OUT_DIR/"
        done
    )
fi

log "Generating SHA256SUMS.txt"
(
    cd "$OUT_DIR"
    ARTIFACTS=( *.tar.gz *.rpm *.deb *.AppImage *.apk )
    if [ "${#ARTIFACTS[@]}" -eq 0 ]; then
        echo "ERROR: No release artifacts found in $OUT_DIR" >&2
        exit 1
    fi
    sha256sum "${ARTIFACTS[@]}" > SHA256SUMS.txt
    sha256sum -c SHA256SUMS.txt
)

# Preserve user files and versioned test builds. Only replace our release artifacts.
if [[ -e "$DEST" ]]; then
    [[ -d "$DEST" && ! -L "$DEST" ]] || { echo "ERROR: Invalid release directory" >&2; exit 1; }
    shopt -s dotglob
    for prior in "$DEST"/*; do
        case "${prior##*/}" in
            omnireader-web-v*.tar.gz|omnireader-v*-linux-x86_64.tar.gz|OmniReader-*.rpm|\
            OmniReader_*.deb|OmniReader_*.AppImage|OmniReader_v*_android_arm64.apk|\
            OmniReader_v*_android_arm64.apk.idsig|SHA256SUMS.txt) continue ;;
        esac
        cp -a -- "$prior" "$OUT_DIR/"
    done
    chmod --reference="$DEST" "$OUT_DIR"
    # Use a single rename where available. The EXIT trap rolls back the portable fallback.
    if ! mv --exchange -T "$OUT_DIR" "$DEST" 2>/dev/null; then
        mv -T "$DEST" "$WORK/previous"
        mv -T "$OUT_DIR" "$DEST"
    fi
else
    mkdir -p "${DEST%/*}"
    mv -T "$OUT_DIR" "$DEST"
fi
log "Local release artifacts ready in $DEST/"
ls -lh "$DEST"
