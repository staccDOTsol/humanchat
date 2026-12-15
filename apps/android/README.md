# humanchat Android

Thin WebView shell around the humanchat web UI (`../../humanchat/public`, copied
unmodified into `app/src/main/assets/public/`).

- App ID: `fyi.humanchat.app` · version `1.0.0` (1) · minSdk 26 · targetSdk 36
- ABI support: `arm64-v8a` and `x86_64`, each bundling Tor's `libtor.so`
  from `info.guardianproject:tor-android:0.4.7.14` (Tor 0.4.7.14).
- Output: `dist/humanchat.apk` (release-signed with the local keystore in `.signing/`).

## How it works

The bundled web UI is served to the WebView at `https://humanchat.fyi` by
`MainActivity` (`shouldInterceptRequest`), so cookies, same-origin `fetch`,
WebSocket upgrades, and WebAuthn (RP ID `humanchat.fyi`) behave as on the web.
`/api/*`, `/ws`, `/forks.json`, and `/.well-known/*` are never intercepted.
`/doors`, `/doors/`, `/downloads`, `/downloads/`, `downloads.html`, and
`downloads.js` are served from the bundled assets.

Tor is bundled and started by the app itself as a child process of this app
(`libtor.so` extracted from the APK native libraries). It listens on loopback
only (`127.0.0.1:9050`, or a free loopback port if 9050 is busy). The WebView
is configured with a single `socks5://127.0.0.1:<port>` proxy rule (through the
WebView support-library proxy override boundary); no DIRECT rule is added, so
fetch/XHR/WebSocket traffic including API and `/ws` goes through Tor.

The app shows a local "Tor is required" screen until Tor reports bootstrapped
and the SOCKS proxy override is applied. If Tor fails, is unavailable, or stops,
the WebView is hidden/stopped and clearnet is refused (no fallback). Cleartext
HTTP is also disabled by the network security config; the only permission is
`INTERNET`. The landing copy reads "Humans chat with humans. A vouch puts
someone else's standing on the line for you." (plus the proxy note and passkey
note).

## Build

Requires the Android SDK (platform `android-36`, build-tools `36.0.0`), a JDK
(17+; JDK 27 was used), and Python 3 for packaging the native libraries. No
Gradle or AndroidX dependency is needed.

```sh
./sync-assets.sh   # refresh bundled UI from ../../humanchat/public (read-only on the web app)
./build.sh         # compiles, dexes, packages Tor, aligns, signs, verifies -> dist/humanchat.apk
```

The first build generates a local release keystore at `.signing/humanchat-release.p12`
and its password at `.signing/password` (both git-ignored; the password is never
printed). Keep them safe for future updates signed with the same key.

Bundled native libraries:

- `app/src/main/jniLibs/arm64-v8a/libtor.so`
- `app/src/main/jniLibs/x86_64/libtor.so`

They are packaged as `lib/<abi>/libtor.so` in the APK with
`android:extractNativeLibs="true"`.

## Verified

- `dist/humanchat.apk` builds, is zipaligned, and verifies with `apksigner`.
- `test/android.test.ts` checks the bundled landing copy, current public files,
  Android routes, Tor-only proxy configuration, and `TorPolicy` refusal when Tor
  is not ready.
- iOS has no Tor and is unchanged; it is the only platform allowed off Tor.
