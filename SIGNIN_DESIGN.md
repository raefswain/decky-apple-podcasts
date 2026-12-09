# Apple Podcasts Decky plugin v2 — sign-in / live-sync design

*Design only — no code was written, run, or installed for this document. Compiled by Muse (Muse Spark 1.3), 2026-12-08/09. Linear issue SEL-34.*

**Status.** v1 (no-sign-in build, `apple-podcasts-v1.0.0.zip`) is superseded and must NOT be installed. The user confirmed (Dec 8, 2026, 21:28 MST) he wants the plugin to sign in with his Apple Account and show his real Apple Podcasts subscriptions, staying in step with his phone. He then added (21:31–21:32 MST) the deciding UX requirement: **sign-in must happen inside the plugin/player UI, like the Apple Music plugin he already has — no separate desktop browser, no Playwright browser window.** This design takes the installed Apple Music plugin (decky-apple-music v1.0.22, repo `BrielleG116/decky-apple-music`) as the primary model, verified by reading its public source.

**Sources read for this design (read-only):** `BrielleG116/decky-apple-music` — `README.md`, `main.py` (1,547 lines), `player/main.js` (1,081 lines), `player/page/index.html`, `player/` layout; `feoh/applepodbar` — `docs/SPEC.md`, `src/applepodbar/{amp_client,login,credentials,tokens,positions,settings}.py`, PyPI page; the v1 plugin source in this folder (`main.py`, `src/index.tsx`, `src/types.ts`, `src/audioManager.ts`, `plugin.json`, `package.json`).

---

## 1. The requirement, in one paragraph

The plugin opens from the Quick Access Menu. The first time, it offers **Sign in**. Tapping it shows Apple's own sign-in page *inside the plugin's player window* — the user types his Apple ID and password there by hand, approves the 2FA prompt on his trusted device, or taps Apple's "Sign in with iPhone" option and scans the QR code with his iPhone. His credentials never go through the plugin's code and are never stored. After sign-in, the plugin's **My Shows** list is his real Apple Podcasts Library (followed shows), plus Up Next and Latest episodes, and playback position syncs both ways with his phone: pause on the Deck, resume on the phone at the same spot, and vice versa. Paid subscriber-only (FairPlay) episodes are listed but not playable — same limit as the Apple Music plugin's DRM boundary, and the same as applepodbar.

## 2. How the Apple Music plugin does it (the model)

Verified from its public source and README:

- **A hidden bundled Electron player ("deckyam-player", a castlabs Electron build with Widevine).** The plugin ZIP itself is tiny; on first run the QAM shows **Player setup → Install Player**, which downloads the ~120 MB player engine from GitHub Releases (SHA-256-checked in `main.py`: `PLAYER_SHA256`). It is *not* bundled in the plugin ZIP.
- **The player hosts MusicKit JS on a local page.** `player/main.js` starts an HTTP server on `127.0.0.1:9225` serving `player/page/index.html`, which loads `https://js-cdn.music.apple.com/musickit/v3/musickit.js`, fetches `/config` (developer token + user token + storefront), and calls `MusicKit.configure({ developerToken, app: { name: "DeckyAM", ... } })`. The player window itself is hidden during normal playback (`show: false` unless `--show`); audio goes out through PipeWire, so playback survives the QAM closing and games launching.
- **The Python backend drives the player over CDP.** The player exposes Chrome DevTools Protocol on port 9224. `main.py`'s `ChromeController` finds the player page's WebSocket debugger URL via `http://127.0.0.1:9224/json`, then controls everything by evaluating MusicKit JS (`mk.api.music(...)`, `mk.setQueue(...)`, `mk.play()` …) over CDP. It also proxies API calls through the player, because the player "carries the correct origin" — see the header rewrite below.
- **No developer token is shipped.** On startup the player *harvests* Apple's own web-player token at runtime: `harvestTokens()` briefly loads `music.apple.com` in a hidden window and reads `MusicKit.getInstance().developerToken` (and `musicUserToken`, if the session is already signed in). The token is cached in `harvested-tokens.json` as an offline fallback.
- **Origin binding is handled by header rewriting.** Apple's developer token is bound to the web-player origin: API calls return 401 unless they carry `Origin`/`Referer` of `music.apple.com`. The player installs a request-header rewrite for Apple hosts, and the playback page disables `webSecurity` so the `127.0.0.1` page can still read the responses.
- **Sign-in is a real, visible Electron window.** `openSignIn()` creates a fullscreen, always-on-top `BrowserWindow` (1280×800) loading `https://music.apple.com/us/browse`. Because gamescope only surfaces windows tagged as Steam apps, the player sets the `STEAM_GAME` X11 atom (`xprop … STEAM_GAME 769`) on the window, or it would stay invisible in Gaming Mode. The window polls every second (`captureSignInToken`) reading `MusicKit.getInstance().musicUserToken` — or the `musicUserToken` query parameter, because the full-page `authorize()` redirect ends at `authorize.music.apple.com` with the token in the URL. On capture it applies the token live to the playback page, writes the token cache, and destroys the window. A 15-minute safety cap prevents a leaked polling loop.
- **Two credential paths exist in the code.** (a) **Manual / QR (primary):** the user types his password by hand into Apple's form in the visible window, or uses Apple's own "Sign in with iPhone" QR option — credentials never touch the plugin. (b) **Backend-driven fill (secondary):** the QAM panel collects Apple ID / password / 2FA code and the backend fills Apple's `idmsa.apple.com` form invisibly via injected JS (`/logindrive` actions: `start`, `email`, `password`, `code`, `submit`, `probe`), with `webSecurity: false` so cross-origin iframe documents are readable. In that path credentials pass through backend memory transiently and are never stored. The README advertises (a); (b) is the fallback the code also supports.
- **Only the media-user-token is stored.** Plugin settings (`settings.json`) hold `developerToken`, `musicUserToken`, `storefront`; the player config (`player-config.json`, mode `0600`) mirrors them. Sign-out clears the token *and* wipes the Electron persistent session (`persist:deckyam` partition storage) so the Apple login does not come back on the next harvest — this is what makes account-switching work.
- **SteamOS launch quirks, hard-won.** The player must be launched with `--no-sandbox --no-zygote` as real argv, or Chromium's zygote breaks and the Widevine CDM fails ("decrypt error 3"). The backend builds a clean deck-user environment from scratch (`PATH`, `HOME=/home/deck`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`, `DISPLAY=:0`, `XAUTHORITY`) because Decky's PyInstaller runtime injects `LD_LIBRARY_PATH` entries that break child processes. The player is launched detached via `setsid` so it outlives the backend call.
- **Trust caveat, noted not judged:** DeckyHub's audit flags this plugin "Skips HTTPS checks" (its download path turns off certificate verification) and "Not fully scanned". The Podcasts build must not copy that: keep TLS verification on and keep the SHA-256 check on the player download.

## 3. Recommended architecture for Podcasts v2

Mirror the Apple Music shape, minus the DRM parts Podcasts does not need:

```
Steam QAM panel (React/TS, Steam CEF)          ← the UI Raef sees
        │  Decky callables (Python backend API)
        ▼
Python backend (main.py, stdlib urllib only)   ← AMP client + token store + RSS fallback
        │  CDP (port 9224) + local HTTP (port 9225: /signin, /logindrive, /status, /health, /config)
        ▼
Podcasts player (stock Electron, NO Widevine)   ← sign-in window + MusicKit JS host + token harvest
        │  MusicKit JS (Apple CDN) + header rewrite (Origin: podcasts.apple.com)
        ▼
Apple: amp-api.podcasts.apple.com / podcasts.apple.com / iTunes Search / publisher RSS
```

Components:

1. **Python backend** (evolved v1 `main.py`, still stdlib-only — no `httpx`, no `keyring`, no Playwright in the plugin):
   - AMP client ported from applepodbar's `amp_client.py` to `urllib`: `Authorization: Bearer <developer JWT>` + `media-user-token: <user token>` + `Origin: https://podcasts.apple.com` on every call; host/path validation before sending either token (applepodbar refuses to send credentials to any host other than `amp-api.podcasts.apple.com`); 401 → refresh developer token once and retry; 403 with code `40300` on a `/v1/me/` route → clear the user token and raise "sign in again".
   - Developer-token provider ported from applepodbar's `tokens.py`: scrape the podcasts web-player bundle at runtime (GET `https://podcasts.apple.com/us/home` → find `<script src="…/assets/index~<hash>.js">` → scan for an ES256 JWT, decode `exp`, cache to `tokens.json` mode `0600`, re-scrape within 24 h of expiry or on any 401). Never ship a token in the plugin.
   - User-token store: `settings.json` in the plugin settings dir (mode `0600`), holding `developerToken`, `musicUserToken`, `storefront` — same pattern as the Apple Music plugin. **Not the OS keyring:** the Decky backend runs outside the deck user's unlocked Secret Service session in Game Mode, so a keyring backend is not reliably available there; a 0600 file in the plugin's own settings directory is the established pattern on this Deck (and is what the Apple Music plugin does). Never log or echo the token.
   - Sign-in orchestration: `start_signin` (ensure player running → hit player `/signin` → open the visible window), `signin_status` (poll player `/status` + token presence), `sign_out` (clear token + ask player to wipe its persistent session), `drive_login(action, value)` only if the hidden-fill path is kept (see §5 — recommended: don't keep it).
   - RSS fallback kept intact: v1's `fetch_feed` + `search_itunes` stay as the anonymous/degraded backend, and the iTunes `collectionId` is the same id as the AMP catalog podcast id (verified by applepodbar), so shows can move between backends without re-identification.
2. **Podcasts player** (new, forked from the deckyam-player *pattern*, not its binary):
   - **Stock Electron, not castlabs.** Podcasts free episodes are plain MP3s — there is no Widevine/EME in the path at all, so the castlabs Widevine build buys nothing. A stock Electron Linux x64 build is also smaller than the ~120 MB Widevine engine. (If reusing the castlabs build is ever easier, it works too — it is a superset — but it is not needed.)
   - What it hosts: a local page (same shape as `player/page/index.html`) that loads MusicKit JS from Apple's CDN, fetches `/config`, configures MusicKit with the harvested developer token, and exposes boot state (`window.__DECKYPOD__ = { ready, error, attempts }`). No Widevine check, no EME, no `plugins: true` requirement for playback.
   - What it is *for*: (a) the visible sign-in window, (b) developer-token harvest, (c) user-token capture. **Not for playback.** Podcast audio stays in the Decky frontend's module-level `Audio` singleton (v1's proven design — it survives the QAM closing, which is exactly the background-playback requirement). The player process can stay stopped except during sign-in/harvest; that keeps it from burning RAM while a game runs.
   - Local HTTP endpoints on `127.0.0.1:9225`, mirroring deckyam-player: `/` (the MusicKit page), `/config` (tokens to the page), `/signin[?hidden=1]` (open the sign-in window), `/logindrive` (only if the hidden-fill path is kept), `/signout` (clear token + wipe session), `/status` (signed-in? dev token present? MusicKit ready?), `/health`.
   - CDP on 9224, same discovery pattern (`/json` scan for the page whose URL contains `127.0.0.1:9225` — never the transient `podcasts.apple.com` harvest window).
   - First-run download, same as Apple Music: the player binary is **not** bundled in the plugin ZIP. The QAM shows **Player setup → Install Player** on first run; the backend downloads the tarball from the project's GitHub Releases, verifies SHA-256, extracts to the plugin runtime data dir. Keep TLS verification on (do not repeat the Apple Music plugin's "skips HTTPS checks" flag).
3. **Frontend** (evolved v1 `src/index.tsx`): new **Library** view (followed shows from AMP), **Up Next** and **Latest** views, **Search** (AMP catalog first, iTunes fallback), episode lists (AMP first, RSS fallback), follow/unfollow, save/unsave, **Sign in / Sign out** UI, resume badges from position sync, "subscriber-only episode — not playable here" marking. The Now Playing bar and `audioManager` are unchanged except for position-sync hooks (see §7).

### What the Podcasts player does NOT need from deckyam-player

- Widevine CDM, EME/`plugins: true` playback path, MPRIS integration, auto-ducking (`ducker.py`), music-level trim, autoplay-similar — all music-specific. Podcasts need none of it.
- The `mk.api.music` CDP proxy for catalog calls: the Python backend can call AMP directly (it already does HTTPS to Apple in v1), so API traffic does not need to be routed through the player for origin reasons — the backend sets `Origin: https://podcasts.apple.com` itself. The player is needed only where a real browser session is required: sign-in and token harvest.

## 4. Sign-in flow, step by step (what Raef sees)

1. Raef opens Apple Podcasts in the QAM. First run: the panel shows **Player setup → Install Player** (one-time download, progress shown). After that, **Sign in**.
2. He taps **Sign in**. The backend ensures the player is running and opens the sign-in window: a real, fullscreen Apple page (`podcasts.apple.com`) on top of the Steam UI in Game Mode (surfaced via the `STEAM_GAME` X11 atom, exactly as deckyam-player does). The QAM stays open behind it; the panel shows "Sign in on the player window…".
3. He signs in **by hand in that window** — Apple ID + password, 2FA code from his trusted device — **or** taps Apple's own "Sign in with iPhone" option and scans the QR code with his iPhone. Either way his credentials are typed into Apple's page, in Apple's window. They never pass through the plugin's code and are never stored.
4. The player polls the window once a second for `MusicKit.getInstance().musicUserToken` (falling back to the `musicUserToken` URL parameter after the authorize redirect). The moment a token appears, it is written to the token cache (mode `0600`), applied to the live session, and the sign-in window closes itself.
5. The QAM panel flips to signed-in: **My Shows** now lists his followed podcasts from his Apple Library. `GET /v1/me/storefront` confirms the session and the storefront.
6. Sign-out (Settings in the panel) clears the token and wipes the player's persistent session (`persist:deckypodcasts` partition), so a later sign-in starts clean and account-switching works.

**What the user types, and where:** Apple ID and password are typed only into Apple's sign-in page inside the player window (or not typed at all, with the QR route). The plugin never asks for them in the QAM panel, never stores them, and no code path in the v2 design needs them. 2FA is Apple's normal flow on his trusted device.

## 5. Design decision: do NOT keep the backend-driven credential fill

deckyam-player also supports a hidden mode where the QAM collects the user's Apple ID/password/2FA code and the backend types them into Apple's `idmsa.apple.com` form via injected JS (`/logindrive`). For Podcasts v2, **recommend dropping that path**:

- For: it lets the user type in the QAM instead of the fullscreen window (nicer with a controller? No — the QAM has the same virtual keyboard either way, and the fullscreen window is actually *easier* to read).
- Against: credentials pass through the plugin backend's memory (even if never stored); it depends on Apple's login-form DOM (field ids, iframe nesting, the `appleauth/auth` widget) which Apple changes without notice; it needs `webSecurity: false` on the sign-in window; and the manual/QR path already covers every sign-in case. The QR route is strictly safer and is the one the user already understands from the Apple Music plugin.
- Verdict: ship manual-in-window + QR only. If manual sign-in ever proves unusable in Game Mode (e.g. the window won't surface), revisit — the drive-fill code is a known pattern to borrow, not something to invent.

## 6. AMP endpoints needed (from applepodbar SPEC §3, verified live 2026-10-16)

Base: `https://amp-api.podcasts.apple.com/v1/`. Every call sends `Authorization: Bearer <developer JWT>`, and signed-in calls also send `media-user-token: <user token>` and `Origin: https://podcasts.apple.com`. Storefront defaults to `us`, refreshed from `/v1/me/storefront` once signed in.

| Purpose | Method + path | Returns |
|---|---|---|
| Followed shows (the Library) | `GET /v1/me/library/podcasts` | show resources (`attributes`: `name`, `artistName`, `artwork`, `description`, `genreNames`, `trackCount`, `subscriptionUrl`, `url`) |
| Saved episodes | `GET /v1/me/library/podcast-episodes` | episode resources |
| Up Next queue | `GET /v1/me/library/next-episodes` | episode resources |
| Latest from followed shows | `GET /v1/me/library/latest-episodes` | episode resources |
| Recently updated episodes | `GET /v1/me/library/recent/updated/podcast-episodes` | episode resources |
| Recently played | `GET /v1/me/recent/played/podcast-episodes` | episode resources |
| Subscribed paid channels | `GET /v1/me/library/podcast-channels` | channel resources (tells which channels he is entitled to) |
| Stations | `GET /v1/me/library/podcast-stations` | station resources |
| User's storefront | `GET /v1/me/storefront` | country code (`data[0].id`) |
| Follow a show | `POST /v1/me/library/podcasts/{showId}` (no body) | HTTP 202 |
| Unfollow a show | `DELETE /v1/me/library/podcasts/{showId}` | HTTP 204 |
| Save an episode | `POST /v1/me/library/podcast-episodes/{episodeId}` (no body) | HTTP 202 |
| Unsave an episode | `DELETE /v1/me/library/podcast-episodes/{episodeId}` | HTTP 204 |
| Read playback position | `GET /v1/me/playback/positions/podcast-episodes?ids={episodeId}` | `positionInMilliseconds`, `completed` |
| Write playback position | `PUT /v1/me/playback/positions/podcast-episodes/{episodeId}` | HTTP 204 (see §7 for the body) |
| Catalog search (signed-in or not) | `GET /v1/catalog/{storefront}/search?term=…&types=podcasts,podcast-episodes,podcast-channels&limit=25&with=entitlements,hlsVideo` | grouped results |
| Show detail | `GET /v1/catalog/{storefront}/podcasts/{id}?with=entitlements,hlsVideo` | show resource |
| Show episodes | `GET /v1/catalog/{storefront}/podcasts/{id}/episodes?limit=…&with=entitlements,hlsVideo` | episode resources, paginated via `next` |
| Single episode | `GET /v1/catalog/{storefront}/podcast-episodes/{id}?with=entitlements,hlsVideo` | episode resource |
| Charts / genres / editorial | `GET /v1/catalog/{storefront}/charts`, `…/genres`, `GET /v1/editorial/{storefront}/groupings?platform=web&name=podcasts` | catalog browsing (optional; Home view) |

Pagination rules (from applepodbar — these bite): most `/me` list routes reject `limit` above 25 with HTTP 400 (`40005`); cap interactive fetches at 4 pages (100 items). `next` is a relative URL starting `/v1/me/` with an `offset` query. Treat `403`/`40300` as "sign in again" and `400`/`40008` ("unknown library resource type") as a bug in our code, never as a login prompt.

Episode fields that matter: `assetUrl` (plain MP3 for free episodes — a tracking-redirect chain, supports HTTP range requests, so seeking works), `durationInMilliseconds`, `guid`, `releaseDateTime`, `artwork`, and `offers` (`{kind, type}` with `type` in `STDQ, PLUS, PSUB, PRMO`). **Paid detection:** an episode is paid iff it has a `get` offer whose type is not `STDQ`. A `subscribe/PSUB` offer is an upsell and appears on free episodes too — do not use it to mark episodes paid. If the asset is paid, or its URL contains `/hls/playlist.m3u8`, never hand it to the audio element.

## 7. Backend / frontend changes, v1 → v2

### Backend (`main.py`) — the big change

- **Keep:** `fetch_feed` (RSS), `search_itunes`, the JSON subscription file *only as the anonymous fallback store* (renamed conceptually: local follows in RSS mode).
- **Add — token module** (port of applepodbar `tokens.py` + `settings.py`, stdlib only): `get_developer_token()` (cached, scrape-on-demand, 24 h refresh margin, clear error "could not extract Apple's web player token — the web player may have changed"), `load/save_tokens()` (0600 JSON), `clear_user_token()`.
- **Add — AMP client** (port of applepodbar `amp_client.py` to `urllib`): `amp_get/put/post/delete` with the header rules and the 401-retry-once / 40300-clear-token rules; host/path validation before any credential is sent; the endpoint table in §6 as methods (`get_library_shows`, `get_up_next`, `get_latest_episodes`, `follow_show`, `unfollow_show`, `save_episode`, `unsave_episode`, `get_position`, `put_position`, `search_amp`, `get_show`, `get_episodes`, `get_storefront`).
- **Add — sign-in orchestration:** `start_signin`, `signin_status`, `sign_out`, `install_player`, `player_status`. Player process management copied from deckyam-player's hard-won lessons: clean deck-user env (scrub Decky's `LD_LIBRARY_PATH`), `setsid` detached launch, `--no-sandbox --no-zygote` as real argv, CDP discovery via `http://127.0.0.1:9224/json`, launch lock so overlapping callers don't spawn duplicates, stale-instance cleanup.
- **Add — position sync** (port of applepodbar `positions.py`): `read_position(episode_id)` on episode load; `write_position(episode_id, position_ms, duration_ms)` on pause, stop, episode end, app exit, and a 30 s tick while playing, coalesced so a pause right after a tick doesn't double-write; resume only if stored position is > 30 s in and not `completed`; "mark played" = write with `positionInMilliseconds = duration` and `completed: true`. PUT body: `{ "type": "playback-positions", "attributes": { "positionInMilliseconds": N, "recordedAtTimestamp": "<ISO-8601 UTC>", "completed": false } }`. Never PUT to the collection URL with `ids[]` (that returns 405) — the PUT targets the `/{episodeId}` resource; the GET uses `?ids={episodeId}`.
- **Add — auth state:** `get_auth_status()` returning `{ signed_in, has_dev_token, storefront, player_ready }` so the frontend can show the right view (Library/Up Next vs. "sign in" prompt) without branching on auth for data access — the catalog layer decides per call whether to use AMP or RSS, like applepodbar's `catalog.py` facade.
- **Keep the v1 rule:** the backend never sees the Apple ID password. In the recommended design there is no code path that accepts one at all.

### Frontend (`src/index.tsx`, `src/types.ts`) — medium change

- **Views:** `My Shows` becomes the AMP Library (followed shows) when signed in, with the v1 local list as the anonymous fallback; add **Up Next** and **Latest** views (both AMP-only; show a "sign in" prompt when anonymous). Search stays, but uses AMP catalog search when signed in (richer results: episodes + channels) and iTunes Search when anonymous.
- **Show type:** `PodcastShow` gains AMP fields — `id` (string; note the AMP podcast id equals the iTunes `collectionId`, so the same show keeps one identity across backends), `isPaid`-relevant flags are per-episode not per-show. `Episode` gains `ampId`, `assetUrl` (preferred over RSS enclosure when present), `durationMs`, `isPaid`, `subscriptionUrl`.
- **Episode lists:** prefer AMP `episodes()` (carries `ampId` + `isPaid` + `assetUrl`, which is what position sync and save/unsave need); fall back to RSS `fetch_feed` + `parseFeed` when anonymous or when AMP fails. Cap at 100, as v1 does.
- **Follow/unfollow:** the Subscribe button now calls AMP `follow_show`/`unfollow_show` when signed in (a real follow in his Apple Library, visible on his phone) and the local add/remove when anonymous. Same for save/unsave on episodes.
- **Now Playing / `audioManager.ts`:** unchanged for playback itself (module-level `Audio` singleton — still the right call, and it is what keeps audio going while a game runs). Add position-sync hooks: on `play`, read the remote position and seek past 30 s if present; on pause/ended and on a 30 s interval while playing, report current time to the backend for the PUT. On `error`, if the episode is paid, show "subscriber-only episode — listen in Apple Podcasts" instead of the generic error.
- **Sign-in UI:** a **Sign in** button + status line ("Signed in as …" — the storefront/account display name if the API exposes it; at minimum "Signed in"), **Sign out** in Settings, and a first-run **Install Player** button with progress. No password field anywhere in the QAM panel (by design — see §5).
- **`plugin.json`:** version 2.0.0, description updated to "Apple Podcasts with Apple ID sign-in — your Library, Up Next and playback position stay in sync".

### What stays RSS-based

- **Anonymous mode entirely:** search (iTunes), episode lists (RSS), local follows, local resume positions — v1 as-is. The plugin must never be *less* useful signed-out than v1 is.
- **Episode audio fallback:** if AMP returns no `assetUrl` for a free episode, the RSS enclosure URL is the fallback (same episode, same audio).
- **Outage fallback:** if AMP is down or the API changes, the plugin degrades to v1 behavior with a visible "signed-in features unavailable" note, rather than failing outright. This is the single most important resilience property in the design, and it is exactly applepodbar's §3.6.

## 8. Alternatives considered (and why the Electron-player model wins)

| Route | How sign-in happens | Verdict |
|---|---|---|
| **A. Embedded Electron player (recommended)** | Real fullscreen Apple page inside the player's own window, in Game Mode; QR or hand-typed password | **Primary.** Proven on this Deck by the Apple Music plugin; full browser environment so `authorize()` popups/iframes work; token harvest via MusicKit instance; no DRM needed for Podcasts, so stock Electron suffices. |
| **B. MusicKit JS directly in the Decky frontend (QAM panel)** | Load `musickit.js` in the panel, `configure()` + `authorize()` there, read `musicUserToken` from JS and hand it to the backend | Tempting (no second process at all), but unverified and risky: `authorize()` opens a popup Apple-sign-in flow whose behavior inside Steam's CEF QAM is unknown; the 360 px panel is cramped for Apple's form; the dev token is origin-bound, so catalog calls would still need the backend proxy. **Spike this first in the build** — it is cheap to test and would delete the Electron dependency if it works — but do not bet the design on it. |
| **C. Playwright login in a desktop browser (applepodbar's route)** | `applepodbar login` in a real Chromium window on the Deck's desktop, or on another machine with the token file copied over | Works (proven by applepodbar), but **rejected by the user's explicit requirement**: no separate browser. Keep as the fallback if the embedded route fails, and note the token-file-transfer variant (login on his laptop, copy the 0600 token file to the Deck) as the lowest-effort rescue path — it needs verifying that a token captured on another machine works on the Deck. |
| **D. Reuse the Apple Music plugin's player process** | Drive the already-installed deckyam-player from the Podcasts plugin | Rejected. The player holds one config and one MusicKit session; two plugins sharing it would fight over tokens and storefront, and uninstalling Apple Music would break Podcasts. Also the dev token it harvests is the *music* web player's, origin-bound to `music.apple.com`, while Podcasts needs the podcasts web player's token and `Origin: podcasts.apple.com`. Build a separate podcasts player (same pattern, own process, own partition). |
| **E. Open podcasts.apple.com in Steam's built-in browser** | User signs in there; plugin somehow reads the session | Rejected. There is no supported way for a Decky plugin to read tokens out of Steam's browser, and it is not "inside the plugin" anyway. |

## 9. Failure modes

- **Session expiry / revocation.** A `403`/`40300` on any `/v1/me/` route means the user token is dead. The backend clears it, the frontend shows "Your Apple sign-in expired — tap Sign in", and re-sign-in is the same one-tap flow. MusicKit user tokens are long-lived (months), not per-session, so this should be rare — but the path must exist and be painless.
- **2FA friction.** 2FA is Apple's flow on his trusted device; the plugin never touches the code. The "Trust this browser" step (deckyam-player prefers it when driving the form) stores a trusted-device cookie in the player's persistent partition, so repeat sign-ins skip 2FA. With the manual/QR path, trusting is the user's tap on Apple's page.
- **Apple changes the web player / AMP API.** The developer-token scrape breaks on a web deploy (bundle URL or JWT shape changes) — the backend must surface "Apple's web player changed" rather than a generic error, and the plugin must keep working in RSS mode. The user token capture breaks if Apple's sign-in page flow changes (the MusicKit-instance read is the stable path; the URL-param fallback is the brittle one). The AMP `/me` paths are extracted from Apple's own bundle, not guessed — but they are undocumented and can move; the RSS fallback is the mitigation.
- **FairPlay paid episodes.** Listed, clearly marked, never played. The UI must not pretend otherwise and must never hand an `hls/playlist.m3u8` URL to the audio element. The free ad-supported version of the same show still plays — same as applepodbar's §7.
- **Player download / launch failures.** First-run download needs network + ~120 MB (stock Electron will be less — verify the actual size at build time) + disk space in the plugin data dir. Launch needs the SteamOS quirks (`--no-sandbox --no-zygote`, clean env, `setsid`). If the player won't start, sign-in is impossible but anonymous/RSS mode still works.
- **Sign-in window not surfacing in Game Mode.** The `STEAM_GAME` atom trick is proven by deckyam-player, but it is the single most Game-Mode-specific assumption in the design. If the window stays invisible, sign-in is blocked until it is fixed — there is no QAM-only fallback in the recommended design (that is what Option B's spike is for).
- **Token storage scope.** The user token is a bearer credential for his Apple account's podcast library. It lives in a 0600 file only the Deck can read, never in logs, never in Linear, never in the work doc. If the Deck is ever shared or sold, sign out first (which also wipes the player's session).
- **Rate limits / ToS.** The design mimics the web player's own headers and request rate and does no bulk crawling. Using the undocumented AMP API is, as applepodbar's README puts it, at Apple's discretion to change or withdraw — the user should know the sync feature depends on Apple's tolerance, and the RSS fallback is what keeps the plugin useful if that changes.

## 10. What the user needs to do

1. Tap **Install Player** once (one-time download; needs the Deck online and a few minutes).
2. Tap **Sign in**, then sign in on the player window — type his password by hand, or scan the QR with his iPhone. Approve the 2FA prompt on his trusted device if asked.
3. Nothing else. Library, Up Next, and position sync then work. If sign-in ever expires, tap Sign in again.
4. He does **not** need to: send anyone his password, use a desktop browser, install anything on his laptop, or export OPML.

## 11. What needs verifying on the Deck (build phase)

- [ ] A token harvested from **podcasts.apple.com** authorizes `amp-api.podcasts.apple.com` `/v1/me/` calls (expected yes — applepodbar verified this on desktop Linux; re-verify on the Deck). Also test whether a token harvested from `music.apple.com` works for podcasts calls, and pick the harvest origin accordingly (prefer podcasts).
- [ ] The stock-Electron player launches on SteamOS with `--no-sandbox --no-zygote`, and its sign-in window surfaces in Game Mode with the `STEAM_GAME` atom (deckyam-player proves the trick for its binary; re-prove it for the new one).
- [ ] The Decky backend can launch the player with the clean deck-user env (the `LD_LIBRARY_PATH` scrub lesson) and drive it over CDP from the plugin backend context.
- [ ] Actual first-run download size for the stock Electron build, and that the SHA-256 check + TLS verification hold.
- [ ] MusicKit JS on the podcasts web player exposes `musicUserToken` the same way (applepodbar's login captures the `media-user-token` header from podcasts AMP traffic, which is strong evidence, but read it from the MusicKit instance in the player window to be sure).
- [ ] Position sync round-trips: write a position from the Deck, see it on the phone (and vice versa); confirm the 30 s tick + pause/stop writes don't double-write or spam.
- [ ] Background playback: episode keeps playing while a game runs and the QAM is closed, with the player process *stopped* (it should be — playback is the frontend `Audio` singleton, not the player).
- [ ] `mk.isRestricted` / explicit-content behavior for podcasts (the music plugin has an explicit-content toggle because MusicKit restricts explicit songs by default in some storefronts; check whether podcast episodes hit the same restriction).
- [ ] Option B spike: load MusicKit JS in the QAM panel and call `authorize()` — if a usable sign-in popup appears, the Electron dependency may be droppable in a later version.
- [ ] Sign-out fully clears the session (token file + player partition), and re-sign-in works after it.

## 12. Feasibility verdict and effort

**Verdict: feasible, and the lowest-risk signed-in design available.** The two hard parts are both proven elsewhere: the embedded in-plugin sign-in + token harvest is proven on this exact Deck by the Apple Music plugin, and the signed-in AMP API surface (Library, Up Next, follows, position sync) is proven on Linux by applepodbar, with live-verified endpoints and wire formats. Podcasts is strictly simpler than the music case — no Widevine, no DRM playback path, no MPRIS/ducking, plain-MP3 audio the frontend already plays. The residual risks are Apple-side change (mitigated by the RSS fallback) and the Game Mode window-surfacing step (a known trick, but it must be re-proven for a new binary).

**Rough effort estimate** (focused work, one person, including Deck testing; not a promise):

| Piece | Estimate |
|---|---|
| Podcasts Electron player (fork the deckyam-player pattern, strip Widevine/DRM, retarget `podcasts.apple.com`, header rewrite for podcasts hosts, `/signin` + `/status` + `/signout` endpoints) | 1–2 days |
| Python backend: AMP client + dev-token scrape/cache + user-token store + sign-in orchestration + position sync + RSS fallback wiring | 1–2 days |
| Frontend: Library / Up Next / Latest views, sign-in + Install Player UI, follow/save, resume badges, paid-episode marking | 1–2 days |
| Deck verification (sign-in flows incl. QR, token round-trip, background playback, expiry/re-sign-in, sign-out) | 1 day |
| **Total** | **~4–7 days** |

This assumes the Option B spike is a half-day experiment, not a second implementation. If Apple changes the web player mid-build, add time for re-probing (applepodbar's SPEC is the recipe for that).

## 13. Open questions for the user

1. **Player download:** the first-run player engine is a one-time download (Apple Music's is ~120 MB; the stock-Electron podcasts one should be smaller — exact size to confirm at build time). OK to download it on first run, or would you rather it be bundled in the plugin ZIP (bigger install, no second download)?
2. **Sign-in method:** the design offers hand-typed password in the player window *or* Apple's QR / "Sign in with iPhone" option. Is QR-only acceptable as the default recommendation (credentials never touch the plugin at all), with hand-typed password as the alternative?
3. **Position sync both ways:** the design writes playback positions back to Apple, so your phone resumes where the Deck stopped. Is that what you want, or should the Deck only *read* positions (resume where the phone stopped) and never write?
4. **Up Next / Latest:** the design adds Up Next and Latest-episodes views alongside Library. Do you want those, or is Library alone enough?
5. **Explicit content:** Apple restricts explicit content by default in some storefronts until you opt in. If your library hits that, the plugin would need a one-time "allow explicit" toggle (the music plugin has one). Fine to add if needed?
6. **If the embedded sign-in window can't be made to surface in Game Mode,** the fallback is the Playwright/desktop-browser login (against your stated preference) or the QAM-panel MusicKit spike. Which fallback would you rather I try first?

## 14. What this design deliberately does not do

- No Playwright, no desktop browser, no token-file copying — per the user's requirement (kept only as fallbacks in §8).
- No backend-driven credential fill (see §5).
- No FairPlay playback, no DRM circumvention of any kind.
- No developer token shipped in the plugin; no Apple ID password handled, stored, or logged anywhere.
- No v1 install: the v1 ZIP stays a superseded artifact on the VM only.
