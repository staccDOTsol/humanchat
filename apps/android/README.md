# humanchat Android

Thin WebView shell around the humanchat web UI (`../../humanchat/public`, copied
unmodified into `app/src/main/assets/public/`).

- App ID: `fyi.humanchat.app` · version `1.0.0` (1) · minSdk 26 · targetSdk 36
- ABI support: `arm64-v8a` and `x86_64`. The app is pure Java + WebView with no
  native libraries, so the single universal APK runs on both ABIs.
- Output: `dist/humanchat.apk` (release-signed with the local keystore in `.signing/`).

## How it works

The bundled web UI is served to the WebView at `https://humanchat.fyi` by
`MainActivity` (`shouldInterceptRequest`), so cookies, same-origin `fetch`,
WebSocket upgrades, and WebAuthn (RP ID `humanchat.fyi`) behave as on the web.
`/api/*`, `/ws`, `/forks.json`, and `/.well-known/*` are never intercepted and go
to the live backend. If the backend is unreachable, the app still renders the
bundled landing screen ("Humans chat with humans. Every human here was vouched
for." / "Sign in with a passkey"). Cleartext traffic is disabled; the only
permission is `INTERNET`.

## Build

Requires the Android SDK (platform `android-36`, build-tools `36.0.0`) and a JDK
(17+; JDK 27 was used). No Gradle or network access is needed.

```sh
./sync-assets.sh   # refresh bundled UI from ../../humanchat/public (read-only on the web app)
./build.sh         # compiles, dexes, aligns, signs, verifies -> dist/humanchat.apk
```

The first build generates a local release keystore at `.signing/humanchat-release.p12`
and its password at `.signing/password` (both git-ignored; the password is never
printed). Keep them safe for future updates signed with the same key.

## Verified

- `dist/humanchat.apk` built, zipaligned, and verified with `apksigner` (v2/v3).
- Installed and launched on an Android 16 (API 36) `arm64-v8a` emulator: first
  screen shows the bundled landing UI with none of the prohibited terms, the
  passkey sign-in screen opens, and Back returns to the landing screen.
- `humanchat.fyi` did not resolve from the build environment, so live backend
  sign-in/chat could not be exercised end-to-end here.
- Not submitted to Google Play: no Play service-account credentials were present.
  See `PLAY_SUBMISSION.txt`.
