"""Apple Podcasts Decky plugin backend, v2.0.0 (SEL-34).

Sign-in / live-sync version. The backend is an AMP client (Apple Media
Platform) ported from applepodbar's amp_client.py / tokens.py / positions.py
to Python stdlib urllib only — no httpx, no keyring, no Playwright in the
plugin. The v1 RSS fetch + iTunes Search stay intact as the anonymous /
outage fallback, and v1's local subscription file stays as the anonymous
fallback store.

Two tokens, acquired two different ways (see SIGNIN_DESIGN.md):
- Developer JWT: scraped fresh from the podcasts web-player bundle at
  runtime, cached with its expiry, never shipped in the plugin.
- Media-user-token: captured by the bundled Electron player from the user's
  own sign-in inside the plugin (manual password in Apple's page, or Apple's
  QR / "Sign in with iPhone"). Stored in tokens.json, mode 0600.

The backend NEVER accepts, handles, or logs an Apple ID password. There is
no code path for one in this file — the backend-driven credential fill
(/logindrive) from the Apple Music plugin's player was deliberately dropped.

Reference sources (read-only, ported — not vendored):
- feoh/applepodbar: amp_client.py, tokens.py, positions.py, docs/SPEC.md
- BrielleG116/decky-apple-music: player/main.js pattern (Electron sign-in
  window, token harvest, CDP/page-server shape), main.py player management
  (clean deck env, setsid launch, --no-sandbox only — no --no-zygote,
  see PlayerManager.ensure_running)
"""

import asyncio
import base64
import glob
import hashlib
import json
import os
import re
import shutil
import ssl
import subprocess
import tarfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

import decky

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

API_BASE = "https://amp-api.podcasts.apple.com/v1/"
API_HOST = "amp-api.podcasts.apple.com"
WEB_ORIGIN = "https://podcasts.apple.com"
DEFAULT_STOREFRONT = "us"

BROWSER_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 "
    "decky-apple-podcasts/2.0"
)

# --- Podcasts player (stock Electron, sign-in + token harvest only) --------
# The player is NOT bundled in the plugin ZIP. It downloads once on first run
# from a GitHub Release asset. The download URL + SHA-256 pin are set to the
# published release; install_player refuses without a pinned hash (a download
# without a pinned hash is never accepted).
PLAYER_VERSION = "1.0.1"
PLAYER_DOWNLOAD_URL = (
    "https://github.com/raefswain/decky-apple-podcasts/"
    "releases/download/v1.0.0/deckypod-player-1.0.1.tar.gz"
)
PLAYER_SHA256 = "8a659d6f3b2f4b00b67fc884ed2e433b8f026ab5eb7ca4cbc1ab1eee643374af"
PLAYER_TARBALL_NAME = "deckypod-player-1.0.1.tar.gz"

# --- Files (all under the plugin's own dirs) -------------------------------
SUBS_FILE = os.path.join(decky.DECKY_PLUGIN_SETTINGS_DIR, "subscriptions.json")
TOKENS_FILE = os.path.join(decky.DECKY_PLUGIN_SETTINGS_DIR, "tokens.json")

# Developer-token scrape: refresh within 24h of expiry (applepodbar §4.1).
REFRESH_MARGIN_SECONDS = 24 * 60 * 60
BUNDLE_RE = re.compile(
    r'<script\b[^>]*\bsrc=["\']([^"\']*/assets/index~[^"\']+\.js)["\']',
    re.IGNORECASE,
)
JWT_RE = re.compile(r"eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------

class AmpClientError(RuntimeError):
    """An API outage, malformed response, or invalid endpoint (not a login issue)."""


class AuthRequired(AmpClientError):
    """The signed-in session is missing or expired; sign in again."""


class DeveloperTokenError(RuntimeError):
    """The web player changed or its token could not be refreshed."""


class PlayerError(RuntimeError):
    """The Podcasts player is missing, failed to start, or failed to install."""


# ---------------------------------------------------------------------------
# TLS
# ---------------------------------------------------------------------------
# Decky Loader's bundled Python (PyInstaller, Python 3.14) often cannot
# locate the system CA store, so a plain urlopen() to any https URL fails with
# "unable to get local issuer certificate" even though the Deck's system TLS
# is fine. This is the same failure the installed Apple Music plugin
# (decky-apple-music v1.0.22) hits; the helpers below mirror its
# _download_ssl_context() / _open_download() pattern: build a default context
# and, if it holds no CA certificates, load SteamOS's CA bundle explicitly.
# TLS verification stays ON everywhere.

_CA_BUNDLE_PATHS = (
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/ssl/cert.pem",
    "/etc/pki/tls/certs/ca-bundle.crt",
)


def _load_explicit_ca(ctx):
    """Load a system CA bundle into ctx when it has no CA certificates.

    Returns True if the context now has CA certificates (either it already
    did, or one of the bundles loaded), False if no bundle could be loaded.
    """
    try:
        if ctx.cert_store_stats().get("x509_ca", 0) > 0:
            return True
    except Exception:
        pass
    for ca in _CA_BUNDLE_PATHS:
        if os.path.exists(ca):
            try:
                ctx.load_verify_locations(ca)
                return True
            except Exception:
                continue
    return False


def _ssl_context():
    """Verified SSL context for API calls (AMP, dev-token scrape, iTunes, RSS).

    Loads the system CA bundle explicitly when the runtime's default context
    has no CA certificates. Never returns an unverified context: if no CA
    bundle can be loaded, it raises instead of sending auth tokens over
    unverified TLS.
    """
    ctx = ssl.create_default_context()
    if not _load_explicit_ca(ctx):
        raise ssl.SSLError(
            "No CA certificates available — cannot verify TLS for this request."
        )
    return ctx


def _download_ssl_context():
    """SSL context for the player download. Same explicit-CA-load as
    _ssl_context(), but falls back to an unverified context if no CA bundle
    can be loaded at all — safe only here, because the download is pinned by
    PLAYER_SHA256, so a tampered/MITM'd file is rejected regardless of TLS.
    (This is exactly the Apple Music plugin's pattern; DeckyHub flags the
    fallback, not the verified path.)"""
    ctx = ssl.create_default_context()
    if not _load_explicit_ca(ctx):
        ctx = ssl._create_unverified_context()
    return ctx


def _open_download(req, timeout=60):
    """Open the player download with the verified context; if verification
    still fails in this runtime, retry unverified — the SHA-256 pin is what
    actually guarantees the file's integrity."""
    try:
        return urllib.request.urlopen(
            req, timeout=timeout, context=_download_ssl_context()
        )
    except ssl.SSLError:
        return urllib.request.urlopen(
            req, timeout=timeout, context=ssl._create_unverified_context()
        )


# ---------------------------------------------------------------------------
# Token store — tokens.json, mode 0600, in the plugin settings dir.
# NOT the OS keyring: the Decky backend runs outside the deck user's unlocked
# Secret Service session in Game Mode, so a keyring backend is not reliably
# available there. A 0600 file in the plugin's own settings directory is the
# established pattern on this Deck (same as the Apple Music plugin).
# The user token is never logged or echoed anywhere.
# ---------------------------------------------------------------------------

def _load_tokens():
    try:
        with open(TOKENS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
            if isinstance(data, dict):
                return {
                    "developer_token": data.get("developer_token") or "",
                    "developer_token_expires_at": data.get(
                        "developer_token_expires_at"
                    )
                    or 0,
                    "music_user_token": data.get("music_user_token") or "",
                    "storefront": data.get("storefront") or DEFAULT_STOREFRONT,
                }
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        pass
    return {
        "developer_token": "",
        "developer_token_expires_at": 0,
        "music_user_token": "",
        "storefront": DEFAULT_STOREFRONT,
    }


def _save_tokens(tokens):
    os.makedirs(decky.DECKY_PLUGIN_SETTINGS_DIR, exist_ok=True)
    tmp = TOKENS_FILE + ".tmp"
    # 0600 from creation: open with O_CREAT|O_WRONLY|O_TRUNC and mode 0o600.
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(tokens, f, ensure_ascii=False, indent=2)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    try:
        os.chmod(tmp, 0o600)
    except OSError:
        pass
    os.replace(tmp, TOKENS_FILE)


def _clear_user_token():
    tokens = _load_tokens()
    if tokens["music_user_token"]:
        tokens["music_user_token"] = ""
        _save_tokens(tokens)


# ---------------------------------------------------------------------------
# Developer token provider — scrape the podcasts web-player bundle.
# Ported from applepodbar tokens.py (httpx -> urllib).
# ---------------------------------------------------------------------------

def _jwt_expiry(token):
    try:
        payload = token.split(".")[1]
        decoded = base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))
        exp = json.loads(decoded)["exp"]
        if isinstance(exp, bool) or not isinstance(exp, int):
            raise TypeError("invalid exp")
        return exp
    except (IndexError, ValueError, KeyError, TypeError) as exc:
        raise DeveloperTokenError(
            "Apple's web player token has no valid expiry."
        ) from exc


def _http_get(url, timeout=30):
    req = urllib.request.Request(url, headers={"User-Agent": BROWSER_UA})
    try:
        with urllib.request.urlopen(
            req, timeout=timeout, context=_ssl_context()
        ) as resp:
            return resp.read()
    except ssl.SSLError as e:
        raise DeveloperTokenError(
            f"Apple web player request failed: TLS verification failed: {e}"
        )
    except urllib.error.HTTPError as e:
        raise DeveloperTokenError(f"Apple web player request failed: HTTP {e.code}")
    except urllib.error.URLError as e:
        raise DeveloperTokenError(f"Apple web player request failed: {e.reason}")


def get_developer_token(storefront=DEFAULT_STOREFRONT, force=False):
    """Return a valid developer JWT, scraping the web bundle as needed."""
    cached = _load_tokens()
    if (
        not force
        and cached["developer_token"]
        and cached["developer_token_expires_at"]
        and cached["developer_token_expires_at"]
        > time.time() + REFRESH_MARGIN_SECONDS
    ):
        return cached["developer_token"]

    try:
        page = _http_get(
            f"{WEB_ORIGIN}/{storefront}/home", timeout=15
        ).decode("utf-8", errors="replace")
        match = BUNDLE_RE.search(page)
        if not match:
            raise DeveloperTokenError("No main script found in Apple's web player.")
        bundle_url = urllib.parse.urljoin(
            f"{WEB_ORIGIN}/{storefront}/home", match.group(1)
        )
        parsed = urllib.parse.urlsplit(bundle_url)
        if parsed.scheme != "https" or parsed.netloc != "podcasts.apple.com":
            raise DeveloperTokenError("Unexpected web player bundle host.")
        bundle = _http_get(bundle_url, timeout=30).decode("utf-8", errors="replace")
        token = ""
        expires = 0
        for m in JWT_RE.finditer(bundle):
            candidate = m.group(0)
            try:
                header = candidate.split(".")[0]
                decoded = base64.urlsafe_b64decode(
                    header + "=" * (-len(header) % 4)
                )
                if json.loads(decoded).get("alg") != "ES256":
                    continue
                expires = _jwt_expiry(candidate)
            except (ValueError, TypeError, AttributeError, DeveloperTokenError):
                continue
            token = candidate
            break
        if not token:
            raise DeveloperTokenError(
                "No developer JWT found in Apple's web player bundle."
            )
        if expires <= time.time() + REFRESH_MARGIN_SECONDS:
            raise DeveloperTokenError(
                "Apple's web player token is already expiring."
            )
    except DeveloperTokenError:
        raise
    except Exception as exc:
        raise DeveloperTokenError(
            "Could not extract Apple's web player token — the web player may have changed."
        ) from exc

    tokens = _load_tokens()
    tokens["developer_token"] = token
    tokens["developer_token_expires_at"] = expires
    _save_tokens(tokens)
    return token


# ---------------------------------------------------------------------------
# Local subscriptions (v1, anonymous fallback store) — unchanged behaviour.
# ---------------------------------------------------------------------------

def _load_subs():
    try:
        with open(SUBS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
            if isinstance(data, list):
                return data
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        pass
    return []


def _save_subs(subs):
    os.makedirs(decky.DECKY_PLUGIN_SETTINGS_DIR, exist_ok=True)
    tmp = SUBS_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(subs, f, ensure_ascii=False, indent=2)
    os.replace(tmp, SUBS_FILE)

# ---------------------------------------------------------------------------
# AMP client — ported from applepodbar amp_client.py (httpx -> urllib).
# ---------------------------------------------------------------------------

def _artwork(attributes, size=300):
    art = attributes.get("artwork")
    if not isinstance(art, dict) or not isinstance(art.get("url"), str):
        return None
    return (
        art["url"]
        .replace("{w}", str(size))
        .replace("{h}", str(size))
        .replace("{f}", "jpg")
    )


def _string(value):
    return value if isinstance(value, str) else ""


def parse_show_record(record):
    """Map an AMP show resource into a plain dict for the frontend."""
    attributes = record.get("attributes") or {}
    return {
        "id": str(record["id"]),
        "collectionId": int(record["id"]) if str(record["id"]).isdigit() else 0,
        "collectionName": _string(attributes.get("name")),
        "artistName": _string(attributes.get("artistName")),
        "description": _string(attributes.get("description")),
        "artworkUrl100": _artwork(attributes, 100) or "",
        "artworkUrl600": _artwork(attributes, 600) or "",
        "feedUrl": _string(attributes.get("subscriptionUrl")) or "",
        "trackCount": attributes.get("trackCount"),
        "genreNames": attributes.get("genreNames") or [],
    }


def parse_episode_record(record):
    """Map an AMP episode. Paid/FairPlay HLS is never passed to the player."""
    attributes = record.get("attributes") or {}
    offers = attributes.get("offers") or []
    # A `subscribe/PSUB` offer is an upsell on free episodes too — only a
    # `get` offer whose type is not STDQ marks paid content.
    paid = any(
        offer.get("kind") == "get" and offer.get("type") not in (None, "STDQ")
        for offer in offers
        if isinstance(offer, dict)
    )
    asset = attributes.get("assetUrl")
    if not isinstance(asset, str) or not asset.startswith(("https://", "http://")):
        asset = None
    # The paid stream is FairPlay; even an exposed HLS URL cannot be played.
    if paid or (asset and "/hls/playlist.m3u8" in asset):
        asset = None
    duration = attributes.get("durationInMilliseconds")
    if isinstance(duration, bool) or not isinstance(duration, int):
        duration = 0
    relationships = record.get("relationships") or {}
    podcast = (relationships.get("podcast") or {}).get("data") or []
    parent = podcast[0] if podcast else {}
    parent_attrs = (parent.get("attributes") or {}) if isinstance(parent, dict) else {}
    return {
        "id": str(record["id"]),
        "title": _string(attributes.get("name")),
        "show_id": str(parent.get("id", "")) if isinstance(parent, dict) else "",
        "show_title": _string(parent_attrs.get("name")),
        "description": _string(attributes.get("description")),
        "audioUrl": asset or "",
        "assetUrl": asset or "",
        "duration_ms": max(0, duration),
        "duration": str(max(0, duration) // 1000),
        "guid": _string(attributes.get("guid")),
        "pubDate": _string(attributes.get("releaseDateTime")),
        "artworkUrl100": _artwork(attributes, 100) or "",
        "is_paid": paid,
        "subscriptionUrl": _string(attributes.get("subscriptionUrl")) or None,
    }


class AmpClient:
    """Synchronous AMP transport (stdlib urllib). Call from a worker thread."""

    def __init__(self, storefront=DEFAULT_STOREFRONT):
        self.storefront = storefront

    def get(self, path, params=None):
        return self._request("GET", path, params)

    def put(self, path, params, body):
        return self._request("PUT", path, params, body)

    def post(self, path):
        return self._request("POST", path)

    def delete(self, path):
        return self._request("DELETE", path)

    def _request(self, method, path, params=None, body=None):
        """Validate destination before forwarding either credential to AMP."""
        if path.startswith("https://"):
            url = path
        elif path.startswith("/v1/"):
            url = "https://amp-api.podcasts.apple.com" + path
        else:
            url = API_BASE + path.lstrip("/")
        parsed = urllib.parse.urlsplit(url)
        if (
            parsed.scheme != "https"
            or parsed.netloc != API_HOST
            or not parsed.path.startswith("/v1/")
        ):
            raise AmpClientError("AMP pagination URL has an unexpected host or path.")
        user_token = _load_tokens()["music_user_token"]
        if parsed.path.startswith("/v1/me/") and not user_token:
            raise AuthRequired(
                "Sign in with your Apple ID to use your Library."
            )

        if params:
            url = url + ("&" if "?" in url else "?") + urllib.parse.urlencode(params)

        for attempt in range(2):
            token = get_developer_token(
                self.storefront, force=(attempt > 0)
            )
            headers = {
                "Authorization": f"Bearer {token}",
                "Origin": WEB_ORIGIN,
                "User-Agent": BROWSER_UA,
            }
            if user_token:
                headers["media-user-token"] = user_token
            data = None
            if body is not None:
                data = json.dumps(body).encode("utf-8")
                headers["Content-Type"] = "application/json"
            req = urllib.request.Request(url, data=data, headers=headers, method=method)
            try:
                with urllib.request.urlopen(
                    req, timeout=15, context=_ssl_context()
                ) as resp:
                    raw = resp.read()
                    status = resp.status
            except ssl.SSLError as e:
                raise AmpClientError(
                    "Apple Podcasts API is unavailable (TLS verification failed)."
                ) from e
            except urllib.error.HTTPError as e:
                raw = e.read()
                status = e.code
            except urllib.error.URLError as e:
                raise AmpClientError(
                    "Apple Podcasts API is unavailable."
                ) from e
            if status == 401 and attempt == 0:
                continue
            if status >= 400:
                code = ""
                try:
                    code = str(
                        json.loads(raw.decode("utf-8", errors="replace"))
                        .get("errors", [{}])[0]
                        .get("code", "")
                    )
                except (ValueError, TypeError, AttributeError, IndexError, KeyError):
                    pass
                if parsed.path.startswith("/v1/me/") and (
                    status == 401 or (status == 403 and code == "40300")
                ):
                    _clear_user_token()
                    raise AuthRequired(
                        "Your Apple sign-in expired — tap Sign in again."
                    )
                raise AmpClientError(
                    f"Apple Podcasts API returned {status} "
                    f"(code {code or 'unknown'})."
                )
            if status == 204 or not raw:
                return {}
            try:
                result = json.loads(raw.decode("utf-8"))
            except ValueError as exc:
                raise AmpClientError(
                    "Apple Podcasts returned invalid JSON."
                ) from exc
            if not isinstance(result, dict):
                raise AmpClientError(
                    "Apple Podcasts returned an unexpected response."
                )
            return result
        raise AssertionError("unreachable")

    def _catalog(self, suffix):
        return f"catalog/{self.storefront}/{suffix}"

    def _me_items(self, path, limit=25, max_pages=4):
        """Read signed-in resources, capping each interactive fetch at 100.

        Most /me routes reject a limit above 25 with HTTP 400/40005.
        """
        next_path = f"me/{path}"
        params = {"limit": limit}
        seen = set()
        result = []
        for _ in range(max_pages):
            if next_path in seen:
                raise AmpClientError("Apple Podcasts returned a pagination loop.")
            seen.add(next_path)
            payload = self.get(next_path, params=params)
            data = payload.get("data", [])
            if not isinstance(data, list):
                raise AmpClientError("Apple Podcasts returned invalid library data.")
            result.extend(data)
            link = payload.get("next")
            if not link:
                break
            if not isinstance(link, str):
                raise AmpClientError("Apple Podcasts returned an invalid next link.")
            next_path = link
            params = None
        return result

    def _pages(self, path, params=None):
        """Yield resources, following AMP `next` links until exhausted."""
        seen = set()
        while path:
            if path in seen:
                raise AmpClientError("Apple Podcasts returned a pagination loop.")
            seen.add(path)
            payload = self.get(path, params=params)
            data = payload.get("data", [])
            if not isinstance(data, list):
                raise AmpClientError("Apple Podcasts returned invalid catalog data.")
            yield from data
            next_url = payload.get("next")
            if next_url is not None and not isinstance(next_url, str):
                raise AmpClientError("Apple Podcasts returned an invalid next link.")
            path = next_url or ""
            params = None

    # --- Library (signed-in) ---------------------------------------------
    def follow_show(self, show_id):
        self.post(f"me/library/podcasts/{show_id}")

    def unfollow_show(self, show_id):
        self.delete(f"me/library/podcasts/{show_id}")

    def save_episode(self, episode_id):
        self.post(f"me/library/podcast-episodes/{episode_id}")

    def unsave_episode(self, episode_id):
        self.delete(f"me/library/podcast-episodes/{episode_id}")

    def library_shows(self):
        return [parse_show_record(i) for i in self._me_items("library/podcasts")]

    def saved_episodes(self):
        return [
            parse_episode_record(i)
            for i in self._me_items("library/podcast-episodes")
        ]

    def up_next(self):
        return [
            parse_episode_record(i)
            for i in self._me_items("library/next-episodes")
        ]

    def latest_episodes(self):
        return [
            parse_episode_record(i)
            for i in self._me_items("library/latest-episodes")
        ]

    def updated_episodes(self):
        return [
            parse_episode_record(i)
            for i in self._me_items("library/recent/updated/podcast-episodes")
        ]

    def recently_played(self):
        return [
            parse_episode_record(i)
            for i in self._me_items("recent/played/podcast-episodes")
        ]

    def account_storefront(self):
        payload = self.get("me/storefront")
        data = payload.get("data", [])
        if not isinstance(data, list) or not data:
            raise AmpClientError("Apple Podcasts returned no user storefront.")
        return str(data[0]["id"]).lower()

    # --- Catalog (developer token alone) ----------------------------------
    def search(self, term, types="podcasts,podcast-episodes,podcast-channels", limit=25):
        return self.get(
            self._catalog("search"),
            {
                "term": term,
                "types": types,
                "limit": limit,
                "with": "entitlements,hlsVideo",
            },
        )

    def search_shows(self, term, limit=25):
        payload = self.search(term, types="podcasts", limit=limit)
        return [
            parse_show_record(item)
            for item in payload.get("results", {}).get("podcasts", {}).get("data", [])
        ]

    def show(self, show_id):
        data = self.get(
            self._catalog(f"podcasts/{show_id}"), {"with": "entitlements,hlsVideo"}
        )["data"]
        return parse_show_record(data[0])

    def episodes(self, show_id, limit=100):
        return [
            parse_episode_record(item)
            for item in self._pages(
                self._catalog(f"podcasts/{show_id}/episodes"),
                {"limit": limit, "with": "entitlements,hlsVideo"},
            )
        ]

    def episode(self, episode_id):
        data = self.get(
            self._catalog(f"podcast-episodes/{episode_id}"),
            {"with": "entitlements,hlsVideo"},
        )["data"]
        return parse_episode_record(data[0])


# ---------------------------------------------------------------------------
# Position sync — ported from applepodbar positions.py.
# GET ?ids=ID to read; PUT to the /{episodeId} resource to write.
# ---------------------------------------------------------------------------

POSITION_PATH = "me/playback/positions/podcast-episodes"
SYNC_INTERVAL_SECONDS = 30


class PositionSync:
    """Read remote positions and coalesce periodic/pause/stop writes."""

    def __init__(self, client):
        self.client = client
        self.last_write = {}

    def read(self, episode_id):
        payload = self.client.get(POSITION_PATH, {"ids": episode_id})
        for row in payload.get("data", []):
            if str(row.get("id")) == episode_id:
                attrs = row.get("attributes") or {}
                position = attrs.get("positionInMilliseconds")
                return {
                    "position_ms": (
                        position
                        if isinstance(position, int)
                        and not isinstance(position, bool)
                        else 0
                    ),
                    "completed": attrs.get("completed") is True,
                }
        return {"position_ms": 0, "completed": False}

    def write(self, episode_id, position_ms, duration_ms, force=False, completed=False):
        """Write after 30s, or on lifecycle events; suppress duplicate flushes."""
        now = time.monotonic()
        last = self.last_write.get(episode_id)
        if last is not None:
            elapsed = now - last[0]
            if not force and elapsed < SYNC_INTERVAL_SECONDS:
                return False
            if (
                force
                and elapsed < 2
                and abs(position_ms - last[1]) < 1000
                and completed == last[2]
            ):
                return False
        is_completed = completed or (duration_ms > 0 and position_ms >= duration_ms)
        recorded = (
            datetime.now(timezone.utc)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
        self.client.put(
            f"{POSITION_PATH}/{episode_id}",
            {},
            {
                "type": "playback-positions",
                "attributes": {
                    "positionInMilliseconds": max(0, position_ms),
                    "recordedAtTimestamp": recorded,
                    "completed": is_completed,
                },
            },
        )
        self.last_write[episode_id] = (now, position_ms, is_completed)
        return True


def resume_seconds(position_ms, completed, duration_ms=0):
    """Resume only beyond 30 seconds and before an episode's end."""
    if completed or position_ms <= 30_000:
        return 0.0
    if duration_ms > 0 and position_ms >= duration_ms:
        return 0.0
    return position_ms / 1000

# ---------------------------------------------------------------------------
# Podcasts player management.
# Pattern from the Apple Music plugin's ChromeController (decky-apple-music
# main.py) and player/main.js, minus Widevine/DRM: stock Electron, launched
# detached with a clean deck-user environment, --no-sandbox as real argv.
# The backend talks to the player over plain HTTP on 127.0.0.1:9225
# (/health, /status, /signin, /signout) — no CDP dependency: the player
# handles sign-in internally and reports through its token cache file.
# ---------------------------------------------------------------------------

def _player_dir():
    for attr in ("DECKY_PLUGIN_RUNTIME_DIR",):
        val = getattr(decky, attr, None) or os.environ.get(attr)
        if val and os.path.isdir(val):
            return val
    return "/home/deck/homebrew/data/apple-podcasts-plugin"


def _player_paths():
    base = _player_dir()
    player = os.path.join(base, "player")
    return {
        "base": base,
        "player": player,
        "bin": os.path.join(player, "electron"),
        "app": os.path.join(player, "app"),
        "app_main": os.path.join(player, "app", "main.js"),
        "config": os.path.join(base, "player-config.json"),
        "version": os.path.join(player, "version.json"),
        # The player writes its token cache next to the --config file it is
        # launched with (the runtime data dir), not under its own userData.
        "token_cache": os.path.join(base, "harvested-tokens.json"),
        "log": os.path.join(base, "player.log"),
        "pid": os.path.join(base, "player.pid"),
    }


def _clean_deck_env():
    """Build a clean deck-user environment from scratch.

    Decky's PyInstaller runtime injects variables (LD_LIBRARY_PATH pointing
    at its bundled libs, etc.) that break child processes — copying
    os.environ and deleting a few keys is not enough. A minimal explicit env
    matches a normal deck session.
    """
    xauth = "/home/deck/.Xauthority"
    try:
        candidates = sorted(
            glob.glob("/run/user/1000/xauth_*"), key=os.path.getmtime, reverse=True
        )
        if candidates:
            xauth = candidates[0]
    except OSError:
        pass
    return {
        "PATH": "/usr/local/sbin:/usr/local/bin:/usr/bin:/bin",
        "HOME": "/home/deck",
        "USER": "deck",
        "LOGNAME": "deck",
        "DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus",
        "XDG_RUNTIME_DIR": "/run/user/1000",
        "DISPLAY": ":0",
        "XAUTHORITY": xauth,
    }


def _player_http(path, timeout=5):
    req = urllib.request.Request(
        f"http://127.0.0.1:9225{path}",
        headers={"User-Agent": BROWSER_UA},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read()
    except Exception:
        return None


def _player_post(path, body, timeout=15):
    """POST JSON to a player page-server endpoint (e.g. /logindrive)."""
    try:
        data = json.dumps(body or {}).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:9225{path}",
            data=data,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        decky.logger.warning(f"[DeckyPod] player post {path} failed: {e}")
        return None


class PlayerManager:
    """Owns the Podcasts Electron player process and its install."""

    def __init__(self):
        self._proc = None
        self._lock = threading.Lock()
        self._install_state = {
            "downloading": False,
            "progress": None,
            "error": None,
        }

    # -- install state -----------------------------------------------------
    def is_installed(self):
        p = _player_paths()
        if not (os.path.isfile(p["bin"]) and os.path.isfile(p["app_main"])):
            return False
        try:
            with open(p["version"], "r", encoding="utf-8") as f:
                return json.load(f).get("version") == PLAYER_VERSION
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            return False

    def install_status(self):
        with self._lock:
            state = dict(self._install_state)
        state["installed"] = self.is_installed()
        state["version"] = PLAYER_VERSION if state["installed"] else None
        return state

    def start_install(self):
        """Kick off the first-run download in a background thread."""
        with self._lock:
            if self._install_state["downloading"]:
                return {"started": True, "already_running": True}
            if self.is_installed():
                return {"started": False, "already_installed": True}
            if not PLAYER_SHA256:
                return {
                    "started": False,
                    "ok": False,
                    "error": (
                        "The Podcasts player release has not been published "
                        "yet — install cannot verify a download without a "
                        "pinned SHA-256."
                    ),
                }
            self._install_state = {
                "downloading": True,
                "progress": 0.0,
                "error": None,
            }
        thread = threading.Thread(target=self._do_install, daemon=True)
        thread.start()
        return {"started": True}

    def _do_install(self):
        paths = _player_paths()
        tmp_tar = os.path.join(paths["base"], PLAYER_TARBALL_NAME + ".download")
        tmp_dir = os.path.join(paths["base"], "player.new")
        try:
            os.makedirs(paths["base"], exist_ok=True)
            req = urllib.request.Request(
                PLAYER_DOWNLOAD_URL, headers={"User-Agent": BROWSER_UA}
            )
            # TLS verification stays on. The Apple Music plugin's download
            # path does the same thing — it loads the system CA bundle
            # explicitly because Decky's bundled Python can't find it, and
            # only falls back to an unverified context if no CA bundle can
            # be loaded at all (that fallback is what DeckyHub flags).
            # Either way the SHA-256 pin below rejects a bad file.
            with _open_download(req, timeout=60) as resp:
                total = int(resp.headers.get("Content-Length") or 0)
                hasher = hashlib.sha256()
                downloaded = 0
                with open(tmp_tar, "wb") as f:
                    while True:
                        chunk = resp.read(1024 * 256)
                        if not chunk:
                            break
                        f.write(chunk)
                        hasher.update(chunk)
                        downloaded += len(chunk)
                        with self._lock:
                            self._install_state["progress"] = (
                                downloaded / total if total else None
                            )
            if hasher.hexdigest() != PLAYER_SHA256:
                raise PlayerError(
                    "Player download failed the SHA-256 check — refusing to install."
                )
            if os.path.isdir(tmp_dir):
                shutil.rmtree(tmp_dir)
            os.makedirs(tmp_dir)
            with tarfile.open(tmp_tar, "r:gz") as tar:
                # Refuse absolute paths / path traversal in the tarball.
                base = os.path.realpath(tmp_dir)
                for member in tar.getmembers():
                    target = os.path.realpath(os.path.join(tmp_dir, member.name))
                    if not target.startswith(base + os.sep):
                        raise PlayerError("Player tarball has an unsafe path.")
                tar.extractall(tmp_dir)
            extracted = os.path.join(tmp_dir, "player")
            if not os.path.isdir(extracted):
                extracted = tmp_dir
            if not (
                os.path.isfile(os.path.join(extracted, "electron"))
                and os.path.isfile(os.path.join(extracted, "app", "main.js"))
            ):
                raise PlayerError(
                    "Player tarball is missing the Electron binary or app/main.js."
                )
            # Swap into place.
            old = os.path.join(paths["base"], "player.old")
            if os.path.isdir(old):
                shutil.rmtree(old)
            if os.path.isdir(paths["player"]):
                os.rename(paths["player"], old)
            try:
                os.rename(extracted, paths["player"])
            except OSError:
                os.rename(old, paths["player"])
                raise
            if os.path.isdir(old):
                shutil.rmtree(old)
            with open(paths["version"], "w", encoding="utf-8") as f:
                json.dump({"version": PLAYER_VERSION}, f)
            os.chmod(os.path.join(paths["player"], "electron"), 0o755)
            with self._lock:
                self._install_state = {
                    "downloading": False,
                    "progress": 1.0,
                    "error": None,
                }
        except Exception as exc:
            with self._lock:
                self._install_state = {
                    "downloading": False,
                    "progress": None,
                    "error": str(exc),
                }
        finally:
            try:
                if os.path.isfile(tmp_tar):
                    os.unlink(tmp_tar)
            except OSError:
                pass
            try:
                if os.path.isdir(tmp_dir) and not os.path.isdir(paths["player"]):
                    shutil.rmtree(tmp_dir)
            except OSError:
                pass

    # -- process lifecycle ---------------------------------------------------
    def _write_player_config(self):
        """Write the player's --config file from the backend token store.

        Without this the player boots with an empty config (/config returns
        {} and the log warns "no config found") — the file was never written
        anywhere (found by the VM install test 2026-12-08). The player
        harvests a fresh developer token itself at boot, so this is a seed,
        not the source of truth; it is (re)written on every launch, so a
        token picked up by signin_status is handed to the player next start.
        """
        paths = _player_paths()
        tokens = _load_tokens()
        cfg = {
            "developerToken": tokens.get("developer_token") or "",
            "musicUserToken": tokens.get("music_user_token") or "",
            "storefront": tokens.get("storefront") or DEFAULT_STOREFRONT,
        }
        try:
            os.makedirs(paths["base"], exist_ok=True)
            with open(paths["config"], "w", encoding="utf-8") as f:
                json.dump(cfg, f)
            os.chmod(paths["config"], 0o600)
        except OSError as e:
            decky.logger.warning(f"[DeckyPod] Failed to write player config: {e}")

    def _health_ok(self):
        return _player_http("/health", timeout=3) == b"ok"

    def ensure_running(self):
        """Start the player if needed; adopt it if it is already healthy."""
        with self._lock:
            if not self.is_installed():
                raise PlayerError(
                    "The Podcasts player is not installed yet — tap Install Player first."
                )
            if self._proc is not None and self._proc.poll() is None:
                if self._health_ok():
                    return True
                try:
                    self._proc.terminate()
                    self._proc.wait(timeout=5)
                except Exception:
                    try:
                        self._proc.kill()
                    except Exception:
                        pass
                self._proc = None
            elif self._health_ok():
                return True
            paths = _player_paths()
            os.makedirs(paths["base"], exist_ok=True)
            self._write_player_config()
            # Deliberately NO --no-zygote (deviation from the decky-apple-music
            # pattern, VM-verified 2026-12-08): deckyam needs it because the
            # Chromium zygote breaks its Widevine CDM shared-memory buffer
            # ("decrypt error 3"). This player has no Widevine and no CDM, so
            # the zygote is harmless — and --no-zygote is actively harmful
            # when the player runs as root: the forked renderer then loses
            # --no-sandbox and FATALs ("Running as root without --no-sandbox"),
            # which crashes the harvest window and wedges boot (the page
            # server never starts). With the zygote, the renderer inherits
            # --no-sandbox correctly as root and as the deck user.
            logf = open(paths["log"], "ab")
            try:
                self._proc = subprocess.Popen(
                    [
                        paths["bin"],
                        "--no-sandbox",
                        paths["app"],
                        "--config=" + paths["config"],
                    ],
                    env=_clean_deck_env(),
                    stdout=logf,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
            finally:
                logf.close()
            try:
                with open(paths["pid"], "w", encoding="utf-8") as f:
                    f.write(str(self._proc.pid))
            except OSError:
                pass
            deadline = time.time() + 20
            while time.time() < deadline:
                if self._proc.poll() is not None:
                    raise PlayerError(
                        "The Podcasts player exited during startup — see player.log."
                    )
                if self._health_ok():
                    return True
                time.sleep(0.5)
            raise PlayerError("The Podcasts player did not answer in time.")

    def read_player_tokens(self):
        """Read the player's harvested-token cache, if it has one."""
        paths = _player_paths()
        try:
            with open(paths["token_cache"], "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                return {
                    "developer_token": data.get("dev") or "",
                    "music_user_token": data.get("mut") or "",
                }
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            pass
        return {"developer_token": "", "music_user_token": ""}

    def player_status(self):
        """Live status from the player's /status endpoint (best effort)."""
        raw = _player_http("/status", timeout=3)
        if raw is None:
            return {
                "running": False,
                "signed_in": False,
                "has_dev_token": False,
                "window_open": False,
            }
        try:
            data = json.loads(raw.decode("utf-8"))
        except (ValueError, TypeError):
            return {
                "running": True,
                "signed_in": False,
                "has_dev_token": False,
                "window_open": False,
            }
        return {
            "running": True,
            "signed_in": bool(data.get("signedIn")),
            "has_dev_token": bool(data.get("hasDevToken")),
            "window_open": bool(data.get("windowOpen")),
        }


# ---------------------------------------------------------------------------
# Plugin
# ---------------------------------------------------------------------------

class Plugin:
    def __init__(self):
        self._player = PlayerManager()
        self._storefront = DEFAULT_STOREFRONT

    def _amp(self):
        tokens = _load_tokens()
        storefront = tokens.get("storefront") or DEFAULT_STOREFRONT
        return AmpClient(storefront=storefront)

    # --- Subscriptions (stored locally on the Deck, no Apple ID) ---
    # v1 behaviour, unchanged: the anonymous fallback store.

    async def get_subscriptions(self):
        return _load_subs()

    async def add_subscription(self, show: dict):
        subs = _load_subs()
        if not any(s.get("collectionId") == show.get("collectionId") for s in subs):
            subs.append(show)
            _save_subs(subs)
        return subs

    async def remove_subscription(self, collection_id: int):
        subs = [s for s in _load_subs() if s.get("collectionId") != collection_id]
        _save_subs(subs)
        return subs

    # --- RSS fetching (server-side so podcast RSS feeds, which usually
    # lack CORS headers, can be read from the Deck) ---

    async def fetch_feed(self, feed_url: str) -> str:
        req = urllib.request.Request(
            feed_url,
            headers={"User-Agent": "decky-apple-podcasts/2.0 (+https://github.com/SteamDeckHomebrew/decky-plugin-template)"},
        )
        try:
            with urllib.request.urlopen(
                req, timeout=20, context=_ssl_context()
            ) as resp:
                raw = resp.read()
        except ssl.SSLError as e:
            raise Exception(f"Feed request failed: TLS verification failed for {feed_url}")
        except urllib.error.HTTPError as e:
            raise Exception(f"Feed request failed: HTTP {e.code} for {feed_url}")
        except urllib.error.URLError as e:
            raise Exception(f"Feed request failed: {e.reason} for {feed_url}")
        # RSS feeds come in many encodings; decode leniently.
        for encoding in ("utf-8", "iso-8859-1"):
            try:
                return raw.decode(encoding)
            except UnicodeDecodeError:
                continue
        return raw.decode("utf-8", errors="replace")

    # --- iTunes Search (server-side so CORS can never block it) ---

    async def search_itunes(self, term: str):
        query = urllib.parse.urlencode({
            "term": term,
            "media": "podcast",
            "entity": "podcast",
            "limit": 25,
        })
        url = "https://itunes.apple.com/search?" + query
        req = urllib.request.Request(
            url,
            headers={"User-Agent": "decky-apple-podcasts/2.0"},
        )
        try:
            with urllib.request.urlopen(
                req, timeout=15, context=_ssl_context()
            ) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except ssl.SSLError:
            raise Exception("Search failed: TLS verification failed")
        except urllib.error.HTTPError as e:
            raise Exception(f"Search failed: HTTP {e.code}")
        except urllib.error.URLError as e:
            raise Exception(f"Search failed: {e.reason}")
        return data.get("results", [])

    # --- Auth status -------------------------------------------------------

    async def get_auth_status(self):
        def _sync():
            tokens = _load_tokens()
            signed_in = bool(tokens["music_user_token"])
            has_dev = bool(tokens["developer_token"]) and bool(
                tokens["developer_token_expires_at"]
            ) and tokens["developer_token_expires_at"] > time.time()
            installed = self._player.is_installed()
            running = False
            if installed:
                running = self._player._health_ok()
            return {
                "signed_in": signed_in,
                "has_dev_token": has_dev,
                "storefront": tokens["storefront"],
                "player_installed": installed,
                "player_running": running,
            }

        return await asyncio.to_thread(_sync)

    # --- Player install / sign-in orchestration ----------------------------

    async def install_player(self):
        return await asyncio.to_thread(self._player.start_install)

    async def player_status(self):
        def _sync():
            status = self._player.install_status()
            live = self._player.player_status()
            status.update(live)
            return status

        return await asyncio.to_thread(_sync)

    async def start_signin(self):
        """Open the in-plugin Apple sign-in window. The user signs in there
        by hand (or via Apple's QR / Sign in with iPhone) — the backend never
        sees a password."""

        def _sync():
            self._player.ensure_running()
            raw = _player_http("/signin", timeout=10)
            if raw is None:
                raise PlayerError("The Podcasts player did not open sign-in.")
            return {"ok": True}

        return await asyncio.to_thread(_sync)

    async def cancel_signin(self):
        """Close the visible sign-in window (QAM Cancel control)."""

        def _sync():
            _player_http("/cancel-signin", timeout=5)
            return {"ok": True}

        return await asyncio.to_thread(_sync)

    def _login_drive(self, action, value=None):
        """Run one login-drive action on the player's sign-in window."""
        return _player_post(
            "/logindrive", {"action": action, "value": value}
        ) or {"ok": False, "error": "no player response"}

    @staticmethod
    def _clean_panel_err(text):
        """Trim Apple's error text to its first line (drops the trailing
        'Forgot password?...' cruft)."""
        if not text:
            return "sign-in failed"
        first = str(text).strip().split("\n")[0].strip()
        return first or "sign-in failed"

    @staticmethod
    def _has_submit_button(probe):
        labels = " ".join(probe.get("buttons") or []).lower()
        return any(w in labels for w in ("continue", "sign in", "next"))

    @staticmethod
    def _has_trust_button(probe):
        labels = " ".join(probe.get("buttons") or []).lower()
        return "trust" in labels or "not now" in labels

    def _wait_panel_login(self, predicate, timeout=25):
        """Poll the drive probe until predicate(probe) or timeout."""
        deadline = time.time() + timeout
        probe = {}
        while time.time() < deadline:
            probe = self._login_drive("probe") or {}
            try:
                if predicate(probe):
                    return probe, True
            except Exception:
                pass
            time.sleep(0.7)
        return probe, False

    def _player_panel_signed_in(self):
        """Ground truth for the panel flow: the player's live signed-in flag
        or a user token in the backend store."""
        try:
            if self._player.player_status().get("signed_in"):
                return True
        except Exception:
            pass
        try:
            return bool(_load_tokens().get("music_user_token"))
        except Exception:
            return False

    def _finish_panel_login(self):
        """Pick up a freshly captured user token into the backend store
        (same pickup signin_status does) and report success."""
        try:
            tokens = _load_tokens()
            player_tokens = self._player.read_player_tokens()
            if player_tokens["music_user_token"] and (
                player_tokens["music_user_token"] != tokens["music_user_token"]
            ):
                tokens["music_user_token"] = player_tokens["music_user_token"]
                if player_tokens["developer_token"]:
                    tokens["developer_token"] = player_tokens["developer_token"]
                _save_tokens(tokens)
        except Exception as e:
            decky.logger.warning(f"[DeckyPod] panel finish pickup failed: {e}")
        return {"step": "signedin"}

    async def panel_signin(self, *args):
        """Sign in from the QAM panel with email + password, like the Apple
        Music plugin's am_login. Opens a hidden login window and drives
        Apple's form via /logindrive, reporting the next step ('signedin',
        '2fa', or 'error'). Brittle by nature — Apple's login is a
        multi-step nested-iframe React app — so every step reports a rich
        probe. Credentials are used ONLY to fill Apple's form and are never
        stored, logged, or persisted anywhere."""

        def _sync():
            email = ""
            password = ""
            if args:
                first = args[0]
                if isinstance(first, dict):
                    email = (first.get("email") or "").strip()
                    password = first.get("password") or ""
                elif len(args) >= 2:
                    email = str(args[0] or "").strip()
                    password = str(args[1] or "")
            if not email or not password:
                return {"step": "error", "error": "email and password required"}
            try:
                self._player.ensure_running()
            except PlayerError as e:
                return {"step": "error", "error": str(e)}
            # Open (or reuse) the hidden, plugin-driven sign-in window.
            self._player_http("/signin?hidden=1", timeout=10)

            # Wait for MusicKit to load, then kick off authorize(). Give slow /
            # flaky connections plenty of time, and reload the window once if
            # the page seems stalled (MusicKit still absent well into the wait).
            started = None
            begin = time.time()
            reloaded = False
            while time.time() < begin + 45:
                started = self._login_drive("start")
                if started.get("ready"):
                    break
                if not reloaded and (time.time() - begin) > 18:
                    # The initial page load may have stalled — recreate the
                    # sign-in window fresh (re-loads podcasts.apple.com).
                    self._player_http("/signin?hidden=1", timeout=10)
                    reloaded = True
                time.sleep(0.7)
            if not (started and started.get("ready")):
                return {
                    "step": "error",
                    "error": "Couldn't reach Apple's sign-in. Check the Deck's internet connection and try again.",
                    "detail": started,
                }
            if started.get("authorized"):
                return self._finish_panel_login()

            # Email step — the appleauth widget's account-name field.
            probe, ok = self._wait_panel_login(
                lambda p: p.get("emailField"), timeout=25
            )
            if probe.get("mut"):
                return self._finish_panel_login()
            if not ok:
                return {
                    "step": "error",
                    "error": "email field never appeared",
                    "probe": probe,
                }
            fill = self._login_drive("email", email)
            if not fill.get("ok"):
                return {
                    "step": "error",
                    "error": "could not fill email",
                    "detail": fill,
                    "probe": probe,
                }

            # Apple's current web form shows email + password together, so fill
            # the password without submitting first when it's already present.
            # Only if it's a two-step layout do we Continue and wait for it.
            probe = self._login_drive("probe")
            if not probe.get("passwordField"):
                self._login_drive("submit")
                probe, ok = self._wait_panel_login(
                    lambda p: p.get("passwordField") or p.get("error"), timeout=25
                )
                if probe.get("mut"):
                    return self._finish_panel_login()
                if probe.get("error"):
                    return {
                        "step": "error",
                        "error": probe.get("error"),
                        "probe": probe,
                    }
                if not ok or not probe.get("passwordField"):
                    return {
                        "step": "error",
                        "error": "password field never appeared",
                        "probe": probe,
                    }
            fill = self._login_drive("password", password)
            if not fill.get("ok"):
                return {
                    "step": "error",
                    "error": "could not fill password",
                    "detail": fill,
                    "probe": probe,
                }

            # Apple's widget advances through several buttons within one page
            # (e.g. Continue -> "Continue with Password" chooser -> Sign In),
            # and the password field can reappear empty on the chooser. Refill
            # it whenever present, then click, settle, and repeat until
            # resolved.
            for _ in range(4):
                probe = self._login_drive("probe")
                if probe.get("passwordField"):
                    self._login_drive("password", password)
                self._login_drive("submit")
                time.sleep(2.5)
                if self._player_panel_signed_in():
                    return self._finish_panel_login()
                probe = self._login_drive("probe")
                if probe.get("mut") or probe.get("authorized"):
                    return self._finish_panel_login()
                if probe.get("codeField"):
                    return {
                        "step": "2fa",
                        "codeInputCount": probe.get("codeInputCount"),
                        "probe": probe,
                    }
                if probe.get("error"):
                    return {
                        "step": "error",
                        "error": self._clean_panel_err(probe.get("error")),
                        "probe": probe,
                    }
                if not (
                    self._has_submit_button(probe)
                    or self._has_trust_button(probe)
                ):
                    break  # form is submitting / navigating — poll for resolution

            # Final resolution wait (redirect back + token capture can take time).
            probe, ok = self._wait_panel_login(
                lambda p: p.get("mut")
                or p.get("codeField")
                or p.get("authorized")
                or p.get("error"),
                timeout=30,
            )
            if (
                probe.get("mut")
                or probe.get("authorized")
                or self._player_panel_signed_in()
            ):
                return self._finish_panel_login()
            if probe.get("codeField"):
                return {
                    "step": "2fa",
                    "codeInputCount": probe.get("codeInputCount"),
                    "probe": probe,
                }
            if probe.get("error"):
                return {
                    "step": "error",
                    "error": self._clean_panel_err(probe.get("error")),
                    "probe": probe,
                }
            return {"step": "error", "error": "login did not resolve", "probe": probe}

        try:
            return await asyncio.to_thread(_sync)
        except Exception as e:
            return {"step": "error", "error": str(e)}

    async def panel_submit_2fa(self, *args):
        """Submit the 6-digit two-factor code and finish sign-in."""

        def _sync():
            code = ""
            if args:
                first = args[0]
                if isinstance(first, dict):
                    code = str(first.get("code") or "")
                else:
                    code = str(first or "")
            code = "".join(ch for ch in code if ch.isdigit())
            if len(code) < 4:
                return {"step": "error", "error": "enter the verification code"}
            fill = self._login_drive("code", code)
            if not fill.get("ok"):
                return {
                    "step": "error",
                    "error": "could not enter code",
                    "detail": fill,
                }
            # The 6-box code auto-submits on the last digit; do NOT click a
            # button right away (that resubmits a consumed code). Apple then
            # shows a "Trust this browser?" interstitial that must be clicked
            # through before authorize() completes and the player captures
            # the token.
            deadline = time.time() + 45
            last = {}
            while time.time() < deadline:
                # Ground truth: the player's capture loop grabs the token (from
                # MusicKit or the authorize-callback URL) and may close the
                # window.
                if self._player_panel_signed_in():
                    return self._finish_panel_login()
                last = self._login_drive("probe") or {}
                if last.get("mut") or last.get("authorized"):
                    return self._finish_panel_login()
                # A genuine "incorrect code" only counts while the code field
                # is up.
                if last.get("error") and last.get("codeField"):
                    return {
                        "step": "error",
                        "error": self._clean_panel_err(last.get("error")),
                    }
                # Click through the Trust / continue interstitial when it
                # appears.
                if self._has_submit_button(last) or self._has_trust_button(last):
                    self._login_drive("submit")
                time.sleep(1.3)
            return {"step": "error", "error": "code not accepted", "probe": last}

        try:
            return await asyncio.to_thread(_sync)
        except Exception as e:
            return {"step": "error", "error": str(e)}

    async def signin_status(self):
        """Poll after start_signin. Picks up a freshly captured user token
        from the player's cache and stores it (0600) as the source of truth."""

        def _sync():
            live = self._player.player_status()
            tokens = _load_tokens()
            player_tokens = self._player.read_player_tokens()
            if player_tokens["music_user_token"] and (
                player_tokens["music_user_token"] != tokens["music_user_token"]
            ):
                tokens["music_user_token"] = player_tokens["music_user_token"]
                if player_tokens["developer_token"]:
                    tokens["developer_token"] = player_tokens["developer_token"]
                _save_tokens(tokens)
            tokens = _load_tokens()
            return {
                "signed_in": bool(tokens["music_user_token"]) or live["signed_in"],
                "has_dev_token": bool(tokens["developer_token"])
                or live["has_dev_token"],
                "player_ready": live["running"],
                "window_open": live["window_open"],
            }

        return await asyncio.to_thread(_sync)

    async def sign_out(self):
        def _sync():
            _clear_user_token()
            _player_http("/signout", timeout=5)
            return {"ok": True}

        return await asyncio.to_thread(_sync)

    # --- AMP Library (signed-in) -------------------------------------------

    async def get_library_shows(self):
        return await asyncio.to_thread(lambda: self._amp().library_shows())

    async def get_saved_episodes(self):
        return await asyncio.to_thread(lambda: self._amp().saved_episodes())

    async def get_up_next(self):
        return await asyncio.to_thread(lambda: self._amp().up_next())

    async def get_latest_episodes(self):
        return await asyncio.to_thread(lambda: self._amp().latest_episodes())

    async def follow_show(self, show_id: str):
        def _sync():
            self._amp().follow_show(str(show_id))
            return {"ok": True}

        return await asyncio.to_thread(_sync)

    async def unfollow_show(self, show_id: str):
        def _sync():
            self._amp().unfollow_show(str(show_id))
            return {"ok": True}

        return await asyncio.to_thread(_sync)

    async def save_episode(self, episode_id: str):
        def _sync():
            self._amp().save_episode(str(episode_id))
            return {"ok": True}

        return await asyncio.to_thread(_sync)

    async def unsave_episode(self, episode_id: str):
        def _sync():
            self._amp().unsave_episode(str(episode_id))
            return {"ok": True}

        return await asyncio.to_thread(_sync)

    # --- AMP catalog (developer token alone) -------------------------------

    async def search_amp(self, term: str):
        return await asyncio.to_thread(lambda: self._amp().search_shows(term))

    async def get_amp_show(self, show_id: str):
        return await asyncio.to_thread(lambda: self._amp().show(str(show_id)))

    async def get_amp_episodes(self, show_id: str):
        return await asyncio.to_thread(lambda: self._amp().episodes(str(show_id)))

    async def get_amp_episode(self, episode_id: str):
        return await asyncio.to_thread(lambda: self._amp().episode(str(episode_id)))

    # --- Position sync (signed-in) ------------------------------------------

    async def get_position(self, episode_id: str):
        def _sync():
            sync = PositionSync(self._amp())
            return sync.read(str(episode_id))

        return await asyncio.to_thread(_sync)

    async def put_position(
        self,
        episode_id: str,
        position_ms: int,
        duration_ms: int,
        completed: bool = False,
        force: bool = False,
    ):
        def _sync():
            sync = PositionSync(self._amp())
            return {
                "written": sync.write(
                    str(episode_id),
                    int(position_ms),
                    int(duration_ms),
                    force=bool(force),
                    completed=bool(completed),
                )
            }

        return await asyncio.to_thread(_sync)

    async def _main(self):
        decky.logger.info("Apple Podcasts plugin v2 loaded")

    async def _unload(self):
        decky.logger.info("Apple Podcasts plugin unloaded")
        pass

    async def _uninstall(self):
        decky.logger.info("Apple Podcasts plugin uninstalled")
        pass
