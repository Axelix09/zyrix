# Real-world testing (manual, real WhatsApp account)

Everything in `tests/` runs offline with fixtures and mocked transports. That proves the
code does what the tests say; it does **not** prove that WhatsApp's current servers accept
it. This document is the missing evidence.

Use a disposable account and a disposable device. Never use a primary number.

## Prerequisites

- Node >= 20.19 and a clean clone (`npm ci`).
- A phone with WhatsApp and a number you can lose.
- A session directory outside the repository, for example `/tmp/zyrix-smoke`.
- A second account (or a group with a trusted contact) to exercise inbound events.

## Harness

`scripts/smoke-real.mjs` connects, waits for `open`, sends one text message to the account
itself and exits. It refuses to run unless you opt in:

```bash
ZYRIX_SMOKE=1 \
ZYRIX_SMOKE_SESSION=/tmp/zyrix-smoke \
ZYRIX_SMOKE_PHONE=5491100000000 \
node scripts/smoke-real.mjs
```

`ZYRIX_SMOKE_PHONE` is optional: without it the launcher prints a QR code. The script is a
harness, not a test suite; a successful run only proves connect + self-send + server ack.
Everything else is manual.

## Production evidence (2026-12)

Before the harness, Zyrix 0.21.x (installed from GitHub `main`) has been exercised
continuously in production by two real deployments:

- **ZenBot** and **Zyrix-Bot**: multi-device bots with games, economy, downloads, media,
  stickers, groups moderation and sub-bot sockets.
- Environments: Termux on Android and a 24/7 Linux hosting; Node 22.x.
- Accounts: WhatsApp stable and WhatsApp Business, linked by pairing code.
- The checklist below was filled from that production usage, not from the disposable
  harness. Items marked `PENDIENTE` have no evidence yet; the smoke script itself has
  not been run.

## Checklist

Record date, Zyrix version, Node version, phone model and WhatsApp version for each run.
Mark `PASS`, `FAIL` or `PENDIENTE`; a failure needs the `errorCode`, the step and relevant
logs with secrets removed.

| # | Check | How | Result |
| --- | --- | --- | --- |
| 1 | Pairing by QR | Fresh session, scan from the phone, reach `open` | PENDIENTE (production pairs by code) |
| 2 | Pairing by code | Fresh session with `phoneNumber`, enter the 8-digit code | PASS (0.21.2; required the `companion_reg_refresh` fix) |
| 3 | Session persistence | Restart the process with the same session directory, no new pairing | PASS |
| 4 | Encrypted session | Repeat 3 with `sessionEncryptionKey`; a wrong key must fail | PENDIENTE |
| 5 | Self-send and server ack | `sendMessage(me.id, '...')` with `waitAck: true` | PASS (every production send waits for ack; `unconfirmed` handled) |
| 6 | Inbound text | Second account sends a message; `messages.upsert` and receipt | PASS (drives both bots) |
| 7 | Reply, mention, reaction, edit, delete | Exercise each builder against the second account | PASS (reply, mention, reaction, delete in production); edit PENDIENTE |
| 8 | Media upload | Image, document and voice note (`ptt`) arrive and play | PASS (images, documents, audio, video, audio stickers, sticker packs) |
| 9 | Media download | `downloadMedia` and `downloadMediaToFile` on received media | PASS |
| 10 | Group send/receive | Group text, participant add/remove, sender-key distribution | PASS (economy, games and moderation are group-first) |
| 11 | Group metadata and invite | `groupMetadata`, `groupInviteCode`, join from the phone | PASS |
| 12 | Receipts and read state | Delivery/read receipts, `readMessages` | PASS |
| 13 | Retry/decryption path | Force a missing session (new device) and verify retry recovery | PENDIENTE |
| 14 | Reconnect | Kill the network, restore it, reconnect without losing the session | PASS (network drops on Termux and hosting recover without re-pairing) |
| 15 | Offline queue | Receive messages while offline; they arrive with `offline: true` | PASS |
| 16 | Buttons/list/native flow | Send, tap, and verify `extractInteractiveId` | PASS in groups; in private WhatsApp rejects native buttons on non-business accounts, text fallback covers |
| 17 | Polls and votes | Create a poll, vote from the phone, receive `poll.vote` | PENDIENTE |
| 18 | `ask()` | Reply within the timeout; also test the timeout path | PENDIENTE |
| 19 | Identity change | Reinstall WhatsApp on the second account; audit `identity.changed` | PENDIENTE |
| 20 | Communities and channels | Create/follow/metadata if the account has the capability | PENDIENTE |
| 21 | App-state patch | Pin/mute/archive from Zyrix and verify on the phone | PENDIENTE |
| 22 | Long run | 24-72 h with keep-alive, memory and reconnect stability | PASS (24/7 hosting and Termux runs over multiple days) |

## Reporting results

Add the completed table (with secrets removed) to the release notes or a GitHub issue.
Documentation may now state that real-world interoperability has been exercised in
production bots, but the cryptography still has **not** been independently reviewed, and
new deployments should still start with a disposable account. If a check fails, open an
issue with the step number; do not mark the release stable while `PENDIENTE` items remain.
