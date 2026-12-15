# Stable `data-testid` attributes

Every screen has a `screen-*` root. These ids are kept stable; UI tests should select
by `data-testid`, never by CSS class or DOM position.

## Screens

| testid | Screen |
| --- | --- |
| `screen-loading` | Initial loading state |
| `screen-landing` | `/` landing |
| `screen-join` | `/v/<code>` invite join |
| `screen-login` | `/login` |
| `screen-interview` | `/interview` live interview |
| `screen-dispute` | `/dispute` re-check |
| `screen-chat` | `/chat` chat |
| `screen-feed` | `/feed` public feed |
| `screen-doors` | `/doors` humans-only doors |
| `screen-gone` | removed / access ended |

## Landing (`/`)

| testid | Element |
| --- | --- |
| `landing-line` | One-line headline + honest claim |
| `landing-login-btn` | Primary button (goes to `/login`) |
| `landing-msg` | Status message |

## Join (`/v/<code>`)

| testid | Element |
| --- | --- |
| `join-btn` | Primary "Create passkey" button |
| `join-msg` | Status / error message |

## Login (`/login`)

| testid | Element |
| --- | --- |
| `login-btn` | Primary "Continue with passkey" button |
| `login-msg` | Status / error message |

## Interview (`/interview`)

| testid | Element |
| --- | --- |
| `interview-step` | Question counter (`1 / 3`) |
| `interview-timer` | Seconds remaining in the 45 s ring timer |
| `interview-question` | Current question |
| `interview-answer` | Answer textarea (edits streamed) |
| `interview-send-btn` | Primary "Send answer" / "Finish" button |
| `interview-provers` | Container for the three prover dots |
| `prover-dot-0`, `prover-dot-1`, `prover-dot-2` | Prover state dots (classes `pending`, `green`, `red`) |
| `interview-status` | Live status / "Provers are busy, try again" |
| `interview-retry-btn` | Retry button shown after a failed/busy interview |

## Dispute (`/dispute`)

| testid | Element |
| --- | --- |
| `dispute-start-btn` | Primary "Start check" button (passkey + new interview) |
| `dispute-msg` | Status / error message |

## Chat (`/chat`)

| testid | Element |
| --- | --- |
| `chat-name` | Per-site pseudonym |
| `chat-room` | Current room (`lounge` by default) |
| `chat-standing` | Standing number (the only visible number) |
| `chat-reauth-btn` | "Verify again" after 30 min fresh window |
| `chat-presale-btn` | Hold/release presale spot |
| `chat-presale-state` | `No spot held` or `1 spot held` |
| `chat-vouch-btn` | Create invite link (proven only) |
| `chat-vouch-link` | Readonly invite link (shown once to issuer) |
| `chat-name-edit-btn` | Reveal pseudonym edit once |
| `chat-new-name` | New pseudonym input |
| `chat-save-name-btn` | Save new pseudonym |
| `chat-logout-btn` | Sign out |
| `chat-advanced-btn` | Hamburger button opening the advanced panel (chat screen only) |
| `chat-advanced` | Advanced panel with the signed-in human's own advanced data |
| `chat-messages` | Message log (`role="log"`, aria-live) |
| `chat-input` | Message textarea (edits streamed) |
| `chat-send-btn` | Primary "Send" button |
| `chat-msg` | Status / error message |
| `chat-message` | Each `<li>` message (also has `data-message-id`) |
| `chat-message-name` | Message author pseudonym |
| `chat-message-text` | Message text (rendered with `textContent`) |
| `chat-flag-btn-<messageId>` | Flag button on another human's message for proven viewers |
| `nav-doors` | Doors link in the chat actions, rendered only for proven humans |
| `nav-feed` | Feed button in the chat actions (opens `/feed` without replacing the lounge) |

## Feed (`/feed`)

| testid | Element |
| --- | --- |
| `feed-name` | Signed-in human's pseudonym |
| `feed-label` | Room label (`feed`) |
| `feed-standing` | Standing number (the only visible number) |
| `feed-back` | Back to lounge button |
| `feed-input` | Post textarea (max 280 characters) |
| `feed-post-btn` | Primary "Post" button |
| `feed-msg` | Feed status / error message |
| `feed-list` | Ranked post list (`role="log"`, aria-live) |
| `feed-post` | Each top-level post (also has `data-post-id`) |
| `feed-post-name` | Post author pseudonym |
| `feed-post-text` | Post text (rendered with `textContent`) |
| `feed-reply-btn` | Toggle reply form for that post |
| `feed-reply-input` | Reply textarea |
| `feed-reply-send-btn` | Send reply button |
| `feed-replies` | Replies list under a post |
| `feed-reply` | Each reply (also has `data-reply-id`) |
| `feed-reply-name`, `feed-reply-text` | Reply author and text |

## Doors (`/doors`)

| testid | Element |
| --- | --- |
| `doors` | Proven-only doors panel |
| `doors-denied` | Shown to non-proven humans instead of `doors` |
| `ticket-zoo` | Request a zoo pass |
| `ticket-lping` | Request an lping pass |
| `ticket-surebets` | Request a surebets pass |
| `ticket-hashfun-presale` | Request a presale pass |
| `ticket-output` | Returned pass string (shown after a button press) |
| `doors-error` | Doors status / error message |
| `presale-status` | `No spot held` or `1 spot held` |
| `presale-reserve` | Hold one presale spot |
| `presale-cancel` | Release the held spot |
| `doors-back`, `doors-denied-back` | Link back to `/chat` |

## Gone

| testid | Element |
| --- | --- |
| `gone-home-link` | Link back to `/` |
