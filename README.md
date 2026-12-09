# Apple Podcasts — Decky plugin for Steam Deck

Search, subscribe to, and play Apple Podcasts from the Quick Access Menu.
Sign in with your Apple ID inside the plugin to use your actual Apple
Podcasts Library, Up Next and synced playback position — or browse
anonymously without signing in.

## How it works

- **Sign-in** happens in a real Apple page inside the plugin (password or
  "Sign in with iPhone" QR). Your Apple ID password never touches the
  plugin; only the media-user-token is stored (0600 file).
- **Library, Up Next, Latest** come from Apple's AMP web APIs with your
  user token. Follow/unfollow and save/unsave sync both ways, and playback
  position syncs (resume where you left off, past 30 s).
- **Anonymous mode** (not signed in) still works: search via Apple's public
  iTunes Search API, subscriptions stored locally on the Deck, episodes
  from each show's public RSS feed.
- **The player** is a small stock-Electron helper (sign-in window + token
  harvest only — no playback, no DRM). It downloads once on first run from
  a GitHub Release and is SHA-256-checked; no developer token is shipped.
- **Playback** is a module-level HTML5 audio element, so it keeps playing
  while a game is running even after the Quick Access Menu closes.
- **Paid (FairPlay) episodes** are listed but marked Subscriber-only and
  never play outside Apple clients.

## Features

- Sign in with Apple ID (in-plugin page, QR or password)
- Library / Up Next / Latest views when signed in
- Follow / unfollow shows, save / unsave episodes (syncs with Apple)
- Two-way playback-position sync with resume badges
- Anonymous search + local subscriptions + RSS fallback when signed out
- Episode lists (latest 100 per show) with dates and durations
- Play / pause / seek from a now-playing bar
- Playback continues in the background while gaming

## Building

```bash
pnpm install
pnpm run build
```

Package for Decky (install from ZIP in the Developer menu):

```
decky-apple-podcasts/
  dist/index.js
  main.py
  package.json
  plugin.json
  README.md
  LICENSE
```

The Podcasts player is built separately (see `player/`) and published as a
GitHub Release asset; the plugin downloads it on first run.

Built from the
[Decky plugin template](https://github.com/SteamDeckHomebrew/decky-plugin-template)
(BSD-3-Clause, license in LICENSE).
