# humanchat for iOS

Native SwiftUI build of the humanchat app for iPhone and iPad (arm64 device and simulator, iOS 17+).
It reuses the screens, copy, design tokens, state machine and network contract of the web app in
`/Users/stacc/Documents/Skydive/humanchat`. **That folder was only read; nothing in it was modified.**

The shell is native rather than `WKWebView` because the Worker is not deployed (`humanchat.fyi` does
not resolve yet), so a web view aimed at the site would open on an error page. The native UI carries
the same visual system and behavior, and talks to the Worker at `https://humanchat.fyi` exactly as the
browser UI does.

## Status

| Item | Result |
| --- | --- |
| Xcode project | `HumanChat.xcodeproj` — scheme `HumanChat`, bundle id `fyi.humanchat.app`, team `38DS45YWYM` |
| Xcode used | Xcode 27.3 (27C47), iOS SDK 27.3, deployment target iOS 17.0, Swift 5 language mode, no third-party packages |
| Unit tests | 132 passing (`HumanChatTests`) |
| UI tests | 13 passing (`HumanChatUITests`, driven against `Tools/mock-server.mjs`) |
| Device build | `build/device/HumanChat.app` — Release, arm64, unsigned |
| Simulator build | `build/simulator/HumanChat.app` — Release, arm64, ad-hoc signed |
| Archive | `build/HumanChat.xcarchive` — unsigned Release archive |
| TestFlight / App Store | **Not uploaded** — see `build/NOTE.txt` and [Signing and submission](#signing-and-submission) |

## What is in the app

| Web (`public/` + `docs/API.md`) | iOS (`HumanChat/`) |
| --- | --- |
| `/` landing — one line, one button | `Features/LandingView.swift` |
| `/v/<code>` invite + passkey registration | `Features/JoinView.swift` (plus `humanchat://v/<code>` deep link) |
| `/login` passkey sign-in | `Features/LoginView.swift` (adds a "Back" link because there is no browser Back button) |
| `/interview` 3 questions, 45 s ring, prover dots, retry | `Features/InterviewView.swift`, `Features/InterviewViewModel.swift` |
| `/dispute` re-check | `Features/DisputeView.swift` |
| `/chat` lounge, standing (ranking `#rank of players` when sent), power, presale, invite uses, rename, flag, advanced panel, sign out, reconnect | `Features/ChatView.swift`, `Features/ChatViewModel.swift` |
| `/feed` multi-MIME posts, replies, reposts, quotes | `Features/FeedView.swift`, `Features/FeedViewModel.swift`, `Core/MimeDecoder.swift`, `Features/PostPartView.swift` |
| access ended | `Features/GoneView.swift` |
| `app.js` routing (`boot`, `routeByStatus`), `msgFor` copy | `App/AppModel.swift`, `Core/APIError.swift` |
| `fetch` + `__Host-hc` cookie + `Origin` / `Sec-Fetch-Site` gate | `Core/APIClient.swift`, `Core/TokenStore.swift` |
| `new WebSocket("/ws?mode=…")` | `Core/RealtimeSocket.swift` |
| `navigator.credentials.create/get` | `Core/PasskeyClient.swift` (AuthenticationServices) |
| `diffOf` + streamed `edit` frames, paste/drop refusal | `Core/TextDiff.swift`, `Design/StreamTextView.swift` |
| `style.css` tokens and type scale | `Design/Theme.swift`, `Design/Components.swift` |
| `data-testid` ids (`docs/TESTIDS.md`) | attached as accessibility identifiers on the matching views |

Details worth knowing:

- **First screen:** the landing screen shows "Humans chat with humans. Every human here was vouched for.",
  the same proxy warning the website shows ("This website is a proxy, not ideal, convenience only. If you
  care, download the app." with "download the app" linking to the v1.0.0 release), the passkey note
  "A passkey proves a device and its owner's check, not a unique person.", the single primary
  button "Sign in with a passkey", and an empty status line. It contains none of chain, coin, wallet,
  mining, token (or the other prohibited terms). A UI test scans every label on the screen and checks
  that the warning text is present.
- **Streamed typing:** answers and chat messages are sent as `{type:"edit",at,del,ins}` frames computed on
  UTF-16 code units (same offsets as JavaScript `String`), and finalized with `final` / `send` frames.
  Paste and drop are refused in the text view, with the same on-screen copy as the web app.
- **Session handling:** the cookie value from `Set-Cookie: __Host-hc=…` is kept in the Keychain
  (`KeychainSessionTokenStore`) and sent back as `Cookie: __Host-hc=…` on HTTP and WebSocket requests.
  HTTP and WebSocket requests carry `Origin` (derived from the base URL) and `Sec-Fetch-Site: same-origin`,
  so the Worker's origin gate accepts them unchanged. The mock server enforces that gate in the UI tests.
- **Chat:** `ready` / `joined` / `message` / `error` frames, own-message confirmation clears the draft,
  history capped at 200, flagging for proven viewers, presale reserve/release, invite link with chosen
  uses (default 1, clamped 1...1,000,000), power and ranking in the header, collapsible Advanced panel
  (Fork, Balance, Vouches, Slashes), rename once, re-verify button when the 30-minute fresh window
  lapses, and reconnect with "Reconnecting..." after an unexpected close (close code 4000 / `replaced`
  does not reconnect). Standing, power and rank refresh from websocket frames and a 15 s `/api/me` poll.
- **Feed:** multi-MIME posts rendered by `MimeDecoder` (text/markdown, pretty JSON, base64/data-URL or
  URL images, AVPlayer audio/video, and readable text/hex previews for unknown MIME types), inline
  replies, reposts with embedded originals, quotes in a bordered card, and a 15 s refresh/poll while
  visible.
- **Interview:** 45-second countdown ring, auto-focus on each question, `Send answer` / `Finish`,
  scoring frame, three prover dots, busy/typing/timeout/score messages and the `Try again` flow.
- **Small native deviations:** `Back` on the login screen; network failures show
  "Could not connect. Try again." instead of "Passkey was cancelled."; a lost draft is cleared when a
  reconnected chat socket sends `ready`; passkey errors that are not a user cancel show
  "Could not open your passkey. Try again.".

## Signing and submission

`build/NOTE.txt` holds the one-line note. In short:

- No provisioning profile exists for `fyi.humanchat.app` (installed profiles are for other bundle ids),
  and Xcode's automatic signing refused the stored account's login when asked to create one.
- An App Store Connect API key file exists in `~/.private_keys` (key id `RP49S8526C`), but the issuer id
  needed to sign its JWT is not available anywhere on this machine, so `altool`/the API could not be
  used, and no app record exists for this bundle id.
- `humanchat.fyi` is not deployed (DNS does not resolve), so there is no live backend to submit against.

The project is configured for automatic signing (`DEVELOPMENT_TEAM = 38DS45YWYM`, bundle id
`fyi.humanchat.app`, `Config/HumanChat.entitlements`). To ship it later:

1. Deploy the Worker at `https://humanchat.fyi`.
2. Serve `https://humanchat.fyi/.well-known/apple-app-site-association` with
   `{"webcredentials":{"apps":["38DS45YWYM.fyi.humanchat.app"]}}` so native passkeys are associated
   with the domain (the entitlements file already requests `webcredentials:humanchat.fyi`).
3. Register the App ID with the Associated Domains capability, sign in to Xcode/App Store Connect, then
   archive, export and upload (`Config/ExportOptions.plist` is ready for `app-store-connect` export).

No secrets are stored in this folder and none were printed while building.

## Build and run

```sh
cd /Users/stacc/Documents/Skydive/humanchat-apps/ios

# Simulator (arm64)
xcodebuild -project HumanChat.xcodeproj -scheme HumanChat -configuration Release \
  -destination 'generic/platform=iOS Simulator' -derivedDataPath build/DerivedData build

# Device (arm64); add signing (remove CODE_SIGNING_ALLOWED=NO) once a profile exists
xcodebuild -project HumanChat.xcodeproj -scheme HumanChat -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath build/DerivedData build CODE_SIGNING_ALLOWED=NO

# Archive
xcodebuild -project HumanChat.xcodeproj -scheme HumanChat -configuration Release \
  -destination 'generic/platform=iOS' -derivedDataPath build/DerivedData \
  -archivePath build/HumanChat.xcarchive archive CODE_SIGNING_ALLOWED=NO
```

The prebuilt app bundles in `build/device` and `build/simulator` are Release arm64 builds. Install the
simulator build with `xcrun simctl install booted build/simulator/HumanChat.app`.

## Tests

```sh
# Unit tests (Core/helpers, diff/UTF-16, error copy, API client + headers + cookies, view models, routing)
xcodebuild -project HumanChat.xcodeproj -scheme HumanChat \
  -destination 'platform=iOS Simulator,name=iPhone 18 Pro' \
  -derivedDataPath build/DerivedData test -only-testing:HumanChatTests

# UI tests (landing, login, invite link, chat actions, stale session, probation gating, interview, busy/retry, dispute)
node Tools/mock-server.mjs &                       # listens on http://127.0.0.1:8791
xcodebuild -project HumanChat.xcodeproj -scheme HumanChat \
  -destination 'platform=iOS Simulator,name=iPhone 18 Pro' \
  -derivedDataPath build/DerivedData test -only-testing:HumanChatUITests
```

`Tools/mock-server.mjs` is a local-only stand-in for the Worker (`docs/API.md`) used by the UI tests
and manual QA. It enforces the `Origin` / `Sec-Fetch-Site` gate on HTTP and WebSocket requests, records
the headers it saw at `/__log`, and resets state at `POST /__reset`. It has no real secrets. Logs and
screenshots from the last run are in `build/` (`build/screenshots/`).

Development overrides (environment variables, read at launch):

| Variable | Used by | Purpose |
| --- | --- | --- |
| `HUMANCHAT_BASE_URL` | all builds | Point at another Worker origin (default `https://humanchat.fyi`) |
| `HUMANCHAT_RP_ID` | all builds | Passkey relying party id (default `humanchat.fyi`) |
| `HUMANCHAT_DEV_TOKEN` | **Debug builds only**, loopback URLs only | In-memory session token for the local mock; compiled out of Release |

## Layout

```
HumanChat.xcodeproj/          Xcode project + shared scheme
Config/                       Info.plist, HumanChat.entitlements, ExportOptions.plist
HumanChat/
  App/                        HumanChatApp, AppModel (routing), RootView
  Core/                       APIClient, PasskeyClient, RealtimeSocket, TokenStore, TextDiff, Base64URL, APIError, MimeDecoder
  Models/                     Human, ChatMessage, Post/PostPart/Embed, AdvancedInfo, WebAuthn option/response shapes, WebSocket frames
  Design/                     Theme (style.css tokens), Components, StreamTextView (paste-proof editor)
  Features/                   Landing, Join, Login, Interview(+ViewModel), Dispute, Chat(+ViewModel), Feed(+ViewModel), PostPartView, Doors, Gone
  Resources/Assets.xcassets/  AppIcon (generated by Tools/make_icon.swift), AccentColor, LaunchBackground
HumanChatTests/               132 unit tests
HumanChatUITests/             13 end-to-end UI tests
Tools/                        mock-server.mjs (UI test/local mock), make_icon.swift
build/                        device/, simulator/, HumanChat.xcarchive, screenshots/, logs, NOTE.txt
```
