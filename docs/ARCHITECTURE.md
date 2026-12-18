# Architecture

This document explains how the pieces of this repo fit together: what each
directory is for, how a message actually travels from one client to another,
which files are hand-written source vs. generated build output, and where the
bug-prone hot spots are. It complements `CLAUDE.md` (build commands, deploy
steps, invariants established by past fixes) rather than replacing it — read
that file for "how do I build/deploy/debug X", read this one for "how is the
system put together and why".

## 1. The five things that get built

| Directory | What it is | Language | Built by |
|---|---|---|---|
| `server/src/main.rs` | The server: HTTP API, WebSocket hub, SQLite (~8000 lines; auth, contacts, servers/channels, messages/attachments) | Rust (Axum) | `cargo run` / `cargo check --manifest-path server/Cargo.toml -p zali_server` |
| `server/src/voice.rs` | Voice call signaling split out of `main.rs`: `VoiceRoom` state, join/leave/route/invite handling, the `voice_*` WebSocket message dispatcher | Rust | part of the `zali_server` binary |
| `server/src/devices.rs` | Device trust / E2E key envelope / cloud vault / history-ticket subsystem split out of `main.rs`: device registration/approval/revocation, `post_key_envelope`/`get_key_envelopes`, `post_vault_event`/`get_vault_events`, history tickets, transparency log | Rust | part of the `zali_server` binary |
| `apps/macos/` | The primary desktop client (SwiftUI + WKWebView shell) | Swift | `swift build --package-path apps/macos`, `./scripts/build_app.sh` |
| `apps/windows/src/native.rs` | The Windows client (WRY/TAO shell). Also builds as an **experimental, non-primary** macOS shell | Rust | `cargo run --manifest-path apps/windows/Cargo.toml`, `scripts/build_windows_app.ps1` |
| `core/` | Shared Rust core (crypto, .zali archive I/O, a tiny command bus) compiled to a static lib and linked into the Swift app via FFI | Rust → C ABI | `cargo build --release` inside `core/`, consumed by `apps/macos/Sources/CoreBridge` |
| `sdk/` | The `.zali` archive format itself. `Rust/` is used by the server and the Windows/Rust-shell client; `Swift/` (`ZaliArc.swift`) is a parallel hand-written mirror used by the Swift client | Rust + Swift | Part of `core`/`apps/windows` builds; `Swift/` compiles directly into the SwiftPM target |

All UI logic — for **every** client — lives in one place:

```
web/src/interface.js   (~13,800 lines, one class: ZaliInterface)
```

This runs unmodified inside a WKWebView (macOS) or WRY WebView2 (Windows). The
native layer on each platform is a thin bridge: it exposes a small set of
native calls (send HTTP request, read/write local storage, show a
notification, open a voice socket) and otherwise gets out of the way. **If
you're fixing a UI, chat, encryption-key, or notification-content bug, it is
almost always in `interface.js`, not in the Swift or Rust shell.**

## 2. Where a message actually goes

```
Sender's interface.js
  → builds a .zali archive (AES-256-GCM, chunked) client-side
  → postNativeMessage({ type: 'sendMessage', ... })
  → native shell POSTs multipart/form-data to /api/upload  (or /api/servers/:id/channels/:id/messages for a channel)
Server (src/main.rs, upload_message_with_context)
  → validates the "ZALIMSSG" archive magic header
  → writes the blob to uploads/<uuid>.zali, inserts a row in `messages`
  → deliver_to_user() pushes a small JSON pointer (id, client_id, sender,
    receiver — NOT the message content) over the recipient's live WebSocket
Recipient's native shell
  → receives the WS push, calls back into interface.js
  → interface.js calls downloadMessage → GET /api/download/:id
  → decrypts the archive locally using the conversation's E2E key
```

The WebSocket only ever carries a *pointer*; the encrypted bytes always travel
over the authenticated HTTP download endpoint. This is why `clientId` matters
so much throughout the outbox code (see §4) — it's the only reliable way to
match "the thing I just sent" against "the thing the server echoed back",
since two different messages can have identical visible text.

## 3. E2E key transfer ("передача ключей по облаку")

Two independent mechanisms move conversation keys between devices, and both
are load-bearing:

1. **Key envelopes** (`/api/key-envelopes`, table `conversation_key_envelopes`):
   point-to-point delivery, one conversation key, addressed to one specific
   recipient username. Used when you start talking to someone from a device
   that doesn't have the key yet. The server no longer requires device
   registration/approval to deliver an envelope — `recipientDeviceId` and
   `senderDeviceId` are optional on the wire and unvalidated server-side
   (stored as the literal string `"any"` when omitted, purely so the
   `ON CONFLICT` upsert still dedups correctly). **This does not mean the
   envelope content itself is unencrypted** — the client still must know the
   recipient device's real public key to run `encryptConversationKeyEnvelope`
   (ECDH), so per-device public keys (fetched via
   `/api/users/:username/devices`) are still load-bearing for the actual
   encryption; only the server-side "is this device pre-approved" gate was
   removed.
2. **Cloud vault** (`/api/vault/events`, table `account_vault_events`): a
   passphrase-encrypted bundle of *all* of a user's conversation keys,
   published so a brand-new device belonging to the same account can recover
   every key at once instead of waiting for per-conversation envelopes.
   `deviceId` here is intentionally optional (see the comment on
   `VaultEventPayload` in `main.rs`) — the client doesn't always know its own
   device id yet at the point it needs to publish.

`resolveConversationCryptoKey` in `interface.js` is the entry point that
decides, for a given conversation, whether to trust a locally-cached key, wait
for an incoming envelope, or pull the cloud vault snapshot. It's one of the
more subtle pieces of this codebase — see the inline comments there before
touching it, and `[[project_e2e_account_switch]]`-style history in
`CLAUDE.md`.

## 4. The outbox (why sending a message is not just "POST and done")

`interface.js` keeps a persisted queue (`pendingOutbox`) instead of sending
messages inline, because native shells can be killed, reloaded, or lose
network mid-send. The important invariants, all encoded in
`flushPendingOutbox` / `isPendingMessageAlreadyLoaded`:

- **Proof of delivery is `clientId` equality, not content equality.** Two
  messages with identical text and attachments are different messages; only
  a server echo carrying the same `clientId` proves *this specific* send
  succeeded.
- **Attachment bytes (`dataUrl`) are not persisted** across a restart
  (`localStorage` quota) — they live in an in-memory cache
  (`cachePendingOutboxAttachments`) for the current process lifetime only. If
  they're gone after a restart, the message fails loudly rather than sending
  silently without its files.
- **`inFlight` self-heals** after 45s of no response, so a lost native
  callback doesn't wedge a message in "sending" forever.

## 5. Live connections: WebSocket ping/reconnect

There are **two** separate WebSocket connections per session: one for
messages/presence (`run_message_transport` / `NetworkService`'s main socket)
and one for voice signaling (`run_voice_transport` / the voice-specific
socket). Both need their own heartbeat because a TCP connection can go
silently dark (sleep/wake, NAT idle timeout) without a close frame ever
arriving — `reader.next()` just never resolves. Both now ping every 25s on
every platform (Swift, Rust/Windows, Rust/macOS-shell) and treat a failed
ping the same as a closed socket. **If you add a third long-lived socket,
give it the same heartbeat — this is not automatic.**

The "Подключено"/connected badge is driven exclusively by real socket
state (connect/disconnect events), not by "did we set a session" — it used to
be forced `true` on login regardless of whether a socket existed at all.

## 5a. Links to a server and a profile

One public format, built by `web/src/interface/deep_links.js` and `server/src/servers.rs`
(`server_link`, `link_token`):

- `https://msg.zalikus.org/server/<token>` — `<token>` is an invite code (any server) or
  the id of a public server. Joining by id is refused for private servers (403);
  an invite is the only way into those.
- `https://msg.zalikus.org/profile/<username>` — opens that person's profile.
- `https://msg.zalikus.org/g/<handle>` — public group by its address (`server_link` for groups).
- `https://msg.zalikus.org/c/@<handle>` — public channel by its address (`/c/@…` for channels).

The base is `ZALI_PUBLIC_WEB_URL` on the server (default above); the client keeps the
same constant. Old `zali://server/<id>` and `zali://invite/<code>` are still accepted
on input but never produced. There is no way to add a member directly: managers can
only change a member's role or remove them, people come in by invite or public link.
The standalone web host must serve `index.html` for `/server/*`, `/profile/*`, `/c/*` and `/g/*`
(`index.html` sets `<base href="/">` for such paths so assets still load).

## 5b. Map: location sharing (`server/src/geo.rs`)

Circles (`personal` = one per pair, `group` ≤ 50) with explicit consent: an invited member
gets nothing until they accept. The server never sees coordinates: every point, 24 h trail
and mark arrives as a `recipient → ciphertext` map, encrypted per recipient on the device.
Plaintext is only what delivery needs — membership, who shares, `until`, whether the trail
is on (the sharer's own switch), a mark's `expiresAt`. Stopping, expiry, leaving or being
removed deletes that person's points and trail immediately; a minute sweep catches the rest
(`until`, a week of silence for open-ended sharing, 24 h trails, expired marks). WS:
`geo_position` (ciphertext inline), `geo_track`, `geo_changed` (re-read `GET /api/geo/state`).
The basemap is vector by default: OpenFreeMap (`ZALI_VECTOR_UPSTREAM`, `off` to disable) proxied as `/api/geo/vt/:z/:x/:y.pbf`, `/api/geo/glyphs/:stack/:range`, `/api/geo/sprite/:name` (same disk cache) — a separate router with `Access-Control-Allow-Origin: *` and no credentials, so MapLibre's worker fetches them directly (bearer token in the header) from any shell page, drawn by MapLibre (vendored, lazy group of `web/src/manifest.json`, styles from `scripts/build_geo_styles.py`) under our own camera, markers and trails; no WebGL or no vector upstream → raster. Raster tiles go through `/api/geo/tiles/:z/:x/:y` (auth only, disk cache, 2 upstream
connections, per-user miss budget) so the tile provider sees our server, not the user.
Client: `web/src/modules/geo_map.js` (own slippy map, tiles via `apiFetch` → blob URLs so it works
the same in all four shells; a frame of panning/zooming only rewrites the `transform` of a few layers —
tile level, marker overlay, trail canvas — and tiles are fetched through a bounded priority queue), `interface/geo.js` (AES-GCM key = HKDF of the derived DM send key with
info `zali-geo-v1`, AAD `zali-geo-v1|kind|circle|from|to`), `interface/geo_view.js` (the «Карта» tab), `interface/geo_marks.js` (marks: own copy under
HKDF(account DEK, `zali-geo-self-v1`), shared copies under the geo DM key; local reminders).
Heavy map math is Rust: `geo/wasm` (raw wasm32 exports, embedded as `web/src/modules/geo_wasm.js` by
`scripts/build_geo_wasm.py`, wrapper `modules/geo_core.js`) — trail simplification, dwell points,
track codec v1, polyline projection — so all four shells run the same code with no bridge changes.
Position source in shells (capability `nativeGeo`): bridge message `GEO_WATCH {active, background}`,
fixes come back via `window.receiveNativeGeo` — Android `GeoLocation.kt` (LocationManager + a
`location` foreground service while sharing, while-in-use permission only), macOS
`Services/GeoLocationService.swift` (CoreLocation), Windows `native/geo.rs` (Geolocator).

## 6. Known risk areas / where bugs cluster

- **`web/src/interface.js` (~13,800 lines) and `server/src/main.rs` (~8,000 lines,
  down from ~9,700 after the `voice.rs`/`devices.rs` extractions — see §7)**
  are both single-file monoliths. There is a parallel, unfinished
  modularization experiment under `web/src/modules/` + `web/src/bus.js` /
  `loader.js` / `styler.js` / `bootstrap.js` (bundled by `scripts/bundle_web.py`
  alongside `interface.js` itself). It is **not a replacement** for
  `interface.js` — it's additional infrastructure that gets concatenated
  *with* it into the final bundle. Don't assume logic has moved there; check
  `scripts/bundle_web.py`'s `js_files` list for the true build order.
- **Two independent `.zali` archive implementations** (`sdk/Rust`
  and `sdk/Swift/ZaliArc.swift`) must stay bit-for-bit compatible
  (same nonce-counter scheme, same PBKDF2 iteration count). A fix made in one
  needs to be checked against the other.
- **`scripts/bundle_web.py` fans one source file out to five locations**:
  `apps/macos/Sources/ZaliMessenger/Assets.swift` (the one that's actually loaded
  at runtime via `WebAssets.html`), `apps/macos/Sources/ZaliMessenger/Resources/Web/{index.html,app.js,style.css,bridge_protocol.json,native_types.js}`
  (bundled as SwiftPM resources, but only `bridge_protocol.json` is read from
  there at runtime — the rest are dead weight kept only because
  `Package.swift` copies the whole `Resources/Web` directory), and
  `web/app.js` (explicitly for opening `web/index.html` directly in a browser
  during debugging). **If you edit JS and don't see the change, you forgot to
  run `python3 scripts/bundle_web.py`.** None of these generated outputs is
  committed (see `.gitignore`): a fresh clone has to run the bundler once, and
  every build script does it first.
- **The root `.zip` files** (`zali-messenger-*.zip`, `zali-windows-*.zip`) are
  not build output or stray clutter — they are deliberate point-in-time
  snapshots of the working tree, kept after a real incident where
  `git checkout -f` + `git pull --ff-only` deleted untracked-but-load-bearing
  files (see `CLAUDE.md`'s "Git Safety" section). Do not delete them as part
  of a cleanup pass without checking that section first.

## 7. Modularizing the monoliths: what's been done, what's left

`server/src/main.rs` has had two subsystems pulled out so far:
- `server/src/voice.rs` — `VoiceRoom` state, join/leave/route/invite, the `voice_*`
  WS dispatcher (~780 lines).
- `server/src/sfu.rs` — selective forwarding unit for call video (str0m, sans-IO, its
  own OS thread; UDP socket plus ICE-TCP on the same port as a fallback for networks that block UDP). Camera/screen go to the server once (simulcast q/h/f)
  and each viewer gets the layer that fits its own bandwidth estimate; mic audio and data
  channels stay peer-to-peer. Enabled by `SFU_UDP_PORT`; the room's mode (`videoTransport`
  in `voice_room_state`) is `sfu` only when every participant supports it. Client side:
  `web/src/interface/voice_sfu.js`. In the native shells the screen share skips the WebView:
  the shell encodes the simulcast layers itself (macOS VideoToolbox, Windows Media Foundation,
  Android MediaCodec fed through an OpenGL fan-out) and a str0m publisher in the Rust core
  (`core/src/sfu_publisher.rs`, feature `sfu`; C ABI, direct Rust, JNI) sends them to the SFU,
  signalled by the page as a second publisher (`slot: "native"`).
  The server builds against a patched str0m kept in its own repository
  ([`zalikuska/str0m-zali`](https://github.com/zalikuska/str0m-zali), pinned by `rev` in
  `[patch.crates-io]` of `server/Cargo.toml`): larger NACK window, faster NACKs and a shorter
  pacer queue for 1080p+ screen share; the patch list is `PATCHES.md` there.
- `server/src/devices.rs` — device trust (register/approve/revoke), E2E key envelope
  delivery, cloud vault events, history tickets, transparency log
  (~1125 lines).

Both were pure code motion (no logic changes), verified by `cargo check`/
`cargo build` being clean and the full E2E test suite passing unchanged
before and after. This is the template for extracting anything else the same
way:

1. Find the self-contained cluster (a struct + the functions that only touch
   it), grep every call site to confirm nothing outside the cluster reaches
   into its private internals directly.
2. Move it verbatim into `server/src/<name>.rs`, add `mod <name>;` + `use
   <name>::{...the symbols the rest of main.rs still calls...};` in
   `main.rs`. Rust's privacy rule (private items are visible to the defining
   module *and its descendants*) means submodules of the crate root can see
   `main.rs`'s private helpers without any visibility changes — only the
   symbols moving *into* the new module need `pub(crate)`.
3. `cargo check` finds every missed reference immediately (it's a compile
   error, not a runtime surprise) — this is why doing this in Rust/Swift is
   safe in a way it fundamentally isn't in `interface.js`, which has no
   compiler to catch a missed call site.

Next candidate in `main.rs`: servers/channels (create/update/delete server,
channels, roles, members, invites, avatars/banners — the largest remaining
cluster, several thousand lines). Message upload/download/history and the
top-level auth/contacts endpoints are more entangled with shared helpers
(`deliver_to_user`, `resolve_history_access` from `devices.rs`, reaction
state loading) and would need more careful call-site auditing before
extraction.

`web/src/interface.js` (~13,800 lines, one class) does **not** have this
safety net — there's no compiler to catch a dropped call site, only runtime
behavior. Splitting it needs either an incremental extraction verified by
manually driving every affected feature in a live app each step, or adopting
TypeScript/JSDoc type-checking first so mistakes surface before runtime. That
is a dedicated, carefully-tested project of its own, not something to fold
into a single cleanup pass — especially given this repo's documented history
of losing work to over-eager bulk changes. The unfinished `web/src/modules/`
split (`bus.js`, `loader.js`, `styler.js`, `bootstrap.js` — see §6) is a
reasonable skeleton to build on if that work is picked up.
