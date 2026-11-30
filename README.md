<p align="center">
  <img src="docs/images/logo.svg" width="96" alt="Argus logo">
</p>

<h1 align="center">Argus</h1>

<p align="center">
  <b>Your screen, anywhere.</b><br>
  Peer-to-peer screen sharing in the browser, plus your phone as a microphone.<br>
  No installs, no accounts.
</p>

<p align="center">
  <a href="https://argus.arry8668.workers.dev"><b>Open Argus →</b></a>
</p>

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/watch-light.png">
  <img src="docs/images/watch.png" alt="Watching a shared screen in Argus">
</picture>

## What it does

- **Share a screen, window or tab** to up to 4 viewers: laptop, phone or TV browser.
- **Sub-second and private.** Video goes straight between browsers (WebRTC); the server
  only introduces them. When a network blocks direct connections, a TURN relay steps in.
- **Sound** with the picture (Chrome/Edge), or from a sound input like Stereo Mix in any browser.
- **Talk** both ways while sharing. Either side can switch their mic or the others' voices off.
- **Change screen** mid-share without anyone rejoining.
- **TV friendly**: the TV shows a code and a QR, you type it on the computer. No remote typing.
- **Private rooms**: viewers give a name and wait for you to let them in.
- **Phone as a mic** for a computer without one.
- **Drop**: send text, links and files (up to 25 MB) between any devices, encrypted, gone
  when time's up. Screen shares can start a chat built on it.
- Zoom, fit/fill, rotate (phones), picture-in-picture, volume boost to 300%, data saver,
  installable as an app.

<table>
  <tr>
    <td width="62%">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/share-light.png">
        <img src="docs/images/share.png" alt="Sharer view: preview, room code, viewers, talk and sound">
      </picture>
    </td>
    <td width="38%">
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/phone-light.png">
        <img src="docs/images/phone.png" alt="Watching on a phone">
      </picture>
    </td>
  </tr>
  <tr>
    <td>
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/tv-code-light.png">
        <img src="docs/images/tv-code.png" alt="TV showing a code to enter on the computer">
      </picture>
    </td>
    <td>
      <picture>
        <source media="(prefers-color-scheme: light)" srcset="docs/images/mic-light.png">
        <img src="docs/images/mic.png" alt="Phone used as a microphone">
      </picture>
    </td>
  </tr>
</table>

## Use it

**Share a screen**
1. On the computer, open [`/share`](https://argus.arry8668.workers.dev/share) → **Share screen**.
2. Send the code or link to whoever's watching. They open it and the picture appears.

**Watch on a TV**
1. On the TV browser, open [`/view`](https://argus.arry8668.workers.dev/view) → **Show a code on this screen**.
2. On the computer: `/share` → **Have a code from a TV?** → type it in.

**Sound**
- Chrome or Edge: pick **Entire screen** (Windows) or a **tab**, and tick *Share audio*.
  Window shares never carry sound.
- Firefox and Safari can't share sound. Use **Use a sound input** on the share page with
  Stereo Mix (Windows) or a virtual cable like BlackHole (Mac).

**Phone as a mic**
1. Computer: [`/listen`](https://argus.arry8668.workers.dev/listen) → Start listening.
2. Phone: [`/mic`](https://argus.arry8668.workers.dev/mic) → enter the code → Start mic.
3. For games and call apps, the computer needs a free virtual cable once (VB-Cable on
   Windows, BlackHole on Mac). The [`/setup`](https://argus.arry8668.workers.dev/setup)
   page walks through it.

**Drop text and files**
1. Open [`/drop`](https://argus.arry8668.workers.dev/drop), pick how long it lasts (10 min,
   1 hour, 24 hours) and who can open it, then **Start drop**.
2. On the other device, open the link or scan the QR. Type, paste, or drag files in.

| Who can open it | How others join | Notes |
| --- | --- | --- |
| **Link** (default) | Link or QR | The key is in the link's `#` part, which browsers never send to a server. |
| **Passcode** | Code + passcode | The key is derived from the passcode (PBKDF2, 200,000 rounds). |
| **Open** | Code only | Anyone who has the code can read it. Fine for sending a link to yourself. |

While sharing a screen, **Start chat** opens the same thing as a chat for the sharer and
everyone let in. By default it ends, and is deleted, when the share stops; *Customize*
makes it last 10 minutes, an hour or a day instead, so viewers can still grab files after.

> Items are encrypted in your browser and held on Cloudflare until the session ends, then
> deleted. The server cannot read them. Open (code-only) sessions and stream chat are
> weaker: the code or the stream's signaling is enough to read them.

Something off? Open **Connection details → Report a problem** on either side. It sends
the connection log (never video, audio or IP addresses) and shows a report ID.

**Stuck on "Couldn't connect" behind a VPN?**
Turn off the VPN's WebRTC protection (often called *"Prevent WebRTC from revealing your
IP"*) for Argus, or for as long as you share. Privacy add-ons like uBlock Origin have a similar
setting.

<details>
<summary>Why this is needed, and is it safe?</summary>

- **What the setting does.** It forces WebRTC to go only through the VPN's proxy, so
  websites can't read your real IP address.
- **Why that breaks Argus.** A proxy can only carry a call through a relay server on
  port 443, the normal web port, which is how Google Meet gets through. Argus is free, and
  the free relay it uses runs on port 3478, which those proxies block. The relays that run
  on 443 all need a paid plan or a card, so the browser finds no way to connect.
- **Is it safe?** Mostly, yes. With the protection off, the people in your room can see
  your real IP address, because a direct connection needs one, just as in any
  peer-to-peer call. Argus's server never sees the video or audio and doesn't store IP
  addresses. Other sites you visit while it's off could read your IP too. So, where the
  add-on allows it, exclude only this site, or turn the protection back on when you're
  done.

</details>

## How it works

```mermaid
flowchart LR
  S["Sharer browser<br/>/share"] -- "offer / answer / ICE<br/>(WebSocket)" --> R["Cloudflare Worker<br/>+ Durable Object per room"]
  R -- "relayed" --> V["Viewer browser<br/>/view"]
  S == "video + audio (WebRTC, peer to peer)" ==> V
  S -. "only if direct fails" .-> T["TURN relay"] -.-> V
```

- A **Cloudflare Worker** serves the app. Each room code maps to one **Durable Object**
  that relays the WebRTC handshake between the sharer and viewers over WebSockets. It never
  sees the media.
- Browsers then connect directly, using **STUN** to find their public addresses. On
  networks where that fails (symmetric NAT, blocked UDP), media goes through a **TURN**
  relay instead. Diagnostics show which path won: `host` (same network), `srflx`
  (direct over the internet) or `relay`.
- The sharer sends one stream per viewer (a mesh), hence the 4-viewer cap.
- Codecs: H.264 by default so TVs and phones decode in hardware; VP8 whenever Firefox is
  on either side.
- Shared sound is tuned for music, not voice. Chrome's call clean-up (echo cancelling,
  noise suppression, auto gain) is switched off for it, and Opus is raised from its
  voice default (mono, ~32 kbps) to stereo at 128 kbps by rewriting the viewer's answer
  (`opusForMusic` in `web/src/lib/peer.ts`). Voice chat keeps the voice settings. Trade-off:
  on Chrome older than 141, viewers' voices can leak into the shared sound, so use
  headphones there.
- Links survive network blips: the room connection reconnects on its own, and a live call
  isn't dropped while it does.

- **Drop** is store-and-forward, not peer to peer: one Durable Object per session keeps
  the encrypted items in its SQLite storage (text over a WebSocket, files over HTTP in
  1 MB chunks) and deletes everything when the session ends. Browsers encrypt with
  AES-GCM; the key never leaves them (a hash of a separate access token is all the server
  holds). A ledger object keeps all sessions together under 4 GB so the free plan's 5 GB
  can't fill up. Caps: 25 MB per file, 100 MB and 200 items per session, 10 devices.

Everything runs on free tiers (Cloudflare Workers, Durable Objects, ExpressTURN).

## Develop

```sh
cd web
npm install
npm run dev            # Vite + local Worker and Durable Objects
npm run build          # typecheck + build
npm run lint
npm run deploy         # build + wrangler deploy
npm run check:relay    # signaling checks against the live Worker
node scripts/relay-check.mjs localhost:5173   # same, against npm run dev
npm run reports        # list problem reports (R-XXXXXX to read one)
```

Drop checks run against a local Worker with test-only switches (short lifetimes, a small
storage budget); see the top of `scripts/drop-check.mjs`:

```sh
npm run build
npx wrangler dev --port 8799 --persist-to /tmp/drop-check --var DROP_TEST:1 --var DROP_BUDGET_BYTES:115343360
npm run check:drop
```

Needs Node 20+ and a Cloudflare account (`npx wrangler login`).

**Secrets** (`npx wrangler secret put NAME`; for local dev put them in `web/.dev.vars`):

| Name | What |
| --- | --- |
| `TURN_URLS` | Comma-separated `turn:` URLs. Optional: without TURN it's STUN only. |
| `TURN_USERNAME`, `TURN_CREDENTIAL` | TURN credentials. |
| `REPORTS_TOKEN` | Lets `npm run reports` read problem reports. |

Live logs: `npx wrangler tail argus`. After editing `wrangler.jsonc`, run `npm run cf-typegen`.

<details>
<summary>Project layout</summary>

```
web/
├── worker/
│   ├── index.ts        Routes: /api/health, /api/ice, /api/room/:code/ws, /api/report(s)
│   ├── room.ts         RoomDO: per-room signaling relay (up to 4 viewers) + logs
│   ├── drop.ts         DropDO: one Drop session (encrypted items, files in chunks, expiry)
│   ├── drop-ledger.ts  DropLedgerDO: keeps all Drop sessions under the storage budget
│   └── reports.ts      ReportsDO: problem reports in SQLite, kept 30 days
├── src/
│   ├── pages/          Home, Share, View, Drop, Mic, Listen, Setup
│   ├── components/     Player, RoomCard, ViewerList, SoundInput, TvCode, QrCode, Details…
│   └── lib/
│       ├── session.ts  Sender (one call per viewer) and Receiver
│       ├── call.ts     One RTCPeerConnection: ICE, stats, diagnostics
│       ├── signaling.ts  WebSocket client with auto-reconnect
│       ├── capture.ts  Screen, camera and sound-input capture
│       ├── drop/       Drop: limits, crypto (WebCrypto), client, React hook
│       └── …           voice chat, audio boost, auto-tuning, data saver, prefs
├── public/             Logo, app icons, manifest
├── scripts/            relay-check.mjs, drop-check.mjs, reports.mjs
└── wrangler.jsonc      Worker, assets, Durable Objects
```

</details>

The first version (FFmpeg + HLS + localtunnel) lives in git history before `f7aefeb`.

## License

ISC
