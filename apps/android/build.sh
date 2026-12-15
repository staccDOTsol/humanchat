#!/usr/bin/env bash
# Build the humanchat Android APK using only the Android SDK build-tools and a JDK.
# No network access, Gradle, or AndroidX dependency is required.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ID="fyi.humanchat.app"
VERSION_CODE="1"
VERSION_NAME="1.0.0"

if [ -z "${ANDROID_HOME:-}" ]; then
  for candidate in "$HOME/Library/Android/sdk" "$HOME/Android/Sdk" "/opt/android-sdk"; do
    if [ -d "$candidate/platforms" ]; then ANDROID_HOME="$candidate"; break; fi
  done
fi
if [ -z "${ANDROID_HOME:-}" ] || [ ! -d "$ANDROID_HOME" ]; then
  echo "Android SDK not found. Set ANDROID_HOME." >&2
  exit 1
fi

if [ -z "${JAVA_HOME:-}" ]; then
  if [ -x /opt/homebrew/opt/openjdk/bin/javac ]; then
    JAVA_HOME="/opt/homebrew/opt/openjdk"
  elif [ -x /usr/libexec/java_home ] && /usr/libexec/java_home >/dev/null 2>&1; then
    JAVA_HOME="$(/usr/libexec/java_home)"
  fi
fi
if [ -z "${JAVA_HOME:-}" ] || [ ! -x "$JAVA_HOME/bin/javac" ]; then
  echo "JDK not found. Set JAVA_HOME." >&2
  exit 1
fi
export JAVA_HOME
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$PATH"

PLATFORM_DIR="$ANDROID_HOME/platforms/android-36"
ANDROID_JAR="$PLATFORM_DIR/android.jar"
if [ ! -f "$ANDROID_JAR" ]; then
  PLATFORM_DIR="$(ls -d "$ANDROID_HOME"/platforms/android-* 2>/dev/null | sort -V | tail -1)"
  ANDROID_JAR="$PLATFORM_DIR/android.jar"
fi
BUILD_TOOLS="$(ls -d "$ANDROID_HOME"/build-tools/* 2>/dev/null | sort -V | tail -1)"
AAPT2="$BUILD_TOOLS/aapt2"
D8="$BUILD_TOOLS/d8"
ZIPALIGN="$BUILD_TOOLS/zipalign"
APKSIGNER="$BUILD_TOOLS/apksigner"
for tool in "$AAPT2" "$D8" "$ZIPALIGN" "$APKSIGNER"; do
  if [ ! -x "$tool" ]; then echo "Missing build tool: $tool" >&2; exit 1; fi
done

BUILD="$ROOT/build"
GEN="$BUILD/gen"
CLASSES="$BUILD/classes"
DEX="$BUILD/dex"
COMPILED_RES="$BUILD/res.zip"
UNSIGNED="$BUILD/humanchat-unsigned.apk"
ALIGNED="$BUILD/humanchat-aligned.apk"
OUT_DIR="$ROOT/dist"
OUT_APK="$OUT_DIR/humanchat.apk"

rm -rf "$BUILD"
mkdir -p "$GEN" "$CLASSES" "$DEX" "$OUT_DIR"

echo "Compiling resources..."
"$AAPT2" compile --dir "$ROOT/app/src/main/res" -o "$COMPILED_RES"

echo "Linking resources and assets..."
"$AAPT2" link \
  -o "$UNSIGNED" \
  -I "$ANDROID_JAR" \
  --manifest "$ROOT/app/src/main/AndroidManifest.xml" \
  -R "$COMPILED_RES" \
  -A "$ROOT/app/src/main/assets" \
  --java "$GEN" \
  --auto-add-overlay \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION_NAME"

echo "Compiling Java..."
mapfile_sources=()
while IFS= read -r -d '' f; do mapfile_sources+=("$f"); done < <(find "$ROOT/app/src/main/java" "$GEN" -name '*.java' -print0)
"$JAVA_HOME/bin/javac" --release 11 -Xlint:-options -classpath "$ANDROID_JAR" -d "$CLASSES" "${mapfile_sources[@]}"

echo "Dexing..."
class_files=()
while IFS= read -r -d '' f; do class_files+=("$f"); done < <(find "$CLASSES" -name '*.class' -print0)
"$D8" --release --lib "$ANDROID_JAR" --min-api 26 --output "$DEX" "${class_files[@]}"

echo "Packaging..."
(cd "$DEX" && zip -q -X "$UNSIGNED" classes.dex)
JNI_LIBS="$ROOT/app/src/main/jniLibs"
for abi in arm64-v8a x86_64; do
  if [ ! -f "$JNI_LIBS/$abi/libtor.so" ]; then
    echo "Missing bundled Tor binary for $abi: $JNI_LIBS/$abi/libtor.so" >&2
    exit 1
  fi
done
# Android expects native libraries under lib/<abi>/ in the APK.
python3 - "$UNSIGNED" "$JNI_LIBS" <<'PY'
import sys, zipfile
apk, jni = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(apk, "a", compression=zipfile.ZIP_DEFLATED) as z:
    for abi in ("arm64-v8a", "x86_64"):
        arc = "lib/" + abi + "/libtor.so"
        if arc not in z.namelist():
            z.write(jni + "/" + abi + "/libtor.so", arc)
PY
"$ZIPALIGN" -f -p 4 "$UNSIGNED" "$ALIGNED"

SIGNING_DIR="$ROOT/.signing"
KEYSTORE="$SIGNING_DIR/humanchat-release.p12"
PASSFILE="$SIGNING_DIR/password"
if [ ! -f "$KEYSTORE" ]; then
  echo "Creating local release keystore (kept in .signing/, never printed)..."
  mkdir -p "$SIGNING_DIR"
  chmod 700 "$SIGNING_DIR"
  if [ ! -f "$PASSFILE" ]; then
    (umask 077 && openssl rand -hex 32 > "$PASSFILE" && printf '\n' >> "$PASSFILE")
  fi
  chmod 600 "$PASSFILE"
  "$JAVA_HOME/bin/keytool" -genkeypair \
    -keystore "$KEYSTORE" \
    -storetype PKCS12 \
    -alias humanchat \
    -keyalg RSA \
    -keysize 3072 \
    -validity 10000 \
    -dname "CN=humanchat, O=humanchat, C=US" \
    -storepass:file "$PASSFILE" \
    -keypass:file "$PASSFILE" >/dev/null 2>&1
  chmod 600 "$KEYSTORE"
fi

echo "Signing..."
rm -f "$OUT_APK" "$OUT_APK.idsig"
HC_KS_PASS="$(tr -d '\r\n' < "$PASSFILE")"
export HC_KS_PASS
"$APKSIGNER" sign \
  --ks "$KEYSTORE" \
  --ks-type PKCS12 \
  --ks-key-alias humanchat \
  --ks-pass env:HC_KS_PASS \
  --key-pass env:HC_KS_PASS \
  --out "$OUT_APK" \
  "$ALIGNED"
unset HC_KS_PASS
rm -f "$OUT_APK.idsig"

echo "Verifying..."
"$APKSIGNER" verify "$OUT_APK"
"$ZIPALIGN" -c 4 "$OUT_APK"
echo "Built $OUT_APK"
