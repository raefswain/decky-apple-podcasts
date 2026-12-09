// DeckyPodcasts player daemon — stock Electron window for Apple Podcasts
// sign-in and token harvest. Forked from the deckyam-player *pattern*
// (BrielleG116/decky-apple-music player/main.js), minus everything
// music/DRM-specific: no Widevine, no EME, no plugins, no playback.
// The player is used for sign-in + token capture ONLY; podcast audio plays
// in the Decky frontend's Audio element, not here.
//
// Controlled by the plugin backend over plain HTTP on 127.0.0.1:9225
// (/health, /config, /signin, /signout, /status). CDP on 9224 is enabled
// for debugging; the backend does not depend on it.
//
// Sign-in flow: /signin opens a real windowed podcasts.apple.com window
// (surfaced in Game Mode via the STEAM_GAME X11 atom). The user signs in
// by hand in Apple's own page, or uses Apple's "Sign in with iPhone" QR
// option. Credentials never touch this code in the visible flow; the
// in-panel flow drives Apple's form over /logindrive and drops the
// credentials immediately after use (never stored or logged).
// resulting media-user-token, three ways (first hit wins):
//   1. the `media-user-token` request header on AMP API calls, observed via
//      webRequest (same technique as applepodbar's Playwright login);
//   2. MusicKit.getInstance().musicUserToken in the sign-in window;
//   3. the `musicUserToken` URL parameter after the authorize() redirect.
// The token is written to harvested-tokens.json (mode 0600) next to the
// player config, where the backend picks it up. The window then closes.
//
// There is deliberately NO backend-driven credential fill here: no
// /logindrive endpoint, no DOM driving of Apple's login form.
const { app, BrowserWindow, ipcMain, session } = require("electron");
const http = require("http");
const fs = require("fs");
const path = require("path");

const CDP_PORT = 9224;
const PAGE_PORT = 9225;
const PARTITION = "persist:deckypodcasts";
const SIGNIN_URL = "https://podcasts.apple.com/us/home";

function parseArgs() {
  const args = { show: false, config: null };
  for (const a of process.argv.slice(1)) {
    if (a === "--show") args.show = true;
    else if (a.startsWith("--config=")) args.config = a.slice("--config=".length);
  }
  return args;
}
const cli = parseArgs();

let logStream = null;
function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(" ")}`;
  console.log(line);
  try {
    if (!logStream) {
      logStream = fs.createWriteStream(path.join(app.getPath("userData"), "player.log"), { flags: "a" });
    }
    logStream.write(line + "\n");
  } catch (_) {}
}

function readConfig() {
  const candidates = [
    cli.config,
    path.join(app.getPath("userData"), "config.json"),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
        log("Loaded config from", p);
        return cfg;
      }
    } catch (e) {
      log("Bad config at", p, String(e));
    }
  }
  log("WARNING: no config found; MusicKit will not authenticate");
  return {};
}

// Flags must be set before app ready.
app.commandLine.appendSwitch("remote-debugging-port", String(CDP_PORT));
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
// NOTE: --no-sandbox is passed on the command line by the launcher (see
// plugin backend), not here. It is essential on SteamOS: passing it as real
// argv (rather than appendSwitch) is required for Chromium's early
// sandbox check to see it. --no-zygote is deliberately NOT passed: deckyam
// needs it only for its Widevine CDM, and it breaks renderer spawn when
// running as root (VM-verified 2026-12-08) — see backend ensure_running.
// Plausible Chrome UA so Apple's CDN/API treats us like a normal browser.
app.userAgentFallback =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

if (!app.requestSingleInstanceLock()) {
  console.log("Another instance is already running; exiting.");
  app.exit(0);
}

let win = null;                 // local MusicKit page window (hidden)
let currentConfig = {};         // live config (tokens), updated by sign-in
let signInWindow = null;
let loginPopup = null;          // popup child window, if authorize() opens one
let headerCapture = null;       // token captured by observing AMP requests
let headerListenerInstalled = false;

// Where the backend looks for the last-harvested Apple tokens. The player
// writes next to its --config file (the plugin runtime data dir), NOT only
// under userData, so the backend can read it without knowing Electron paths.
function tokenCachePath() {
  if (cli.config) {
    try {
      return path.join(path.dirname(cli.config), "harvested-tokens.json");
    } catch (_) {}
  }
  return path.join(app.getPath("userData"), "harvested-tokens.json");
}
function readTokenCache() {
  try { return JSON.parse(fs.readFileSync(tokenCachePath(), "utf8")); } catch (_) { return {}; }
}
function writeTokenCache(t) {
  try {
    fs.writeFileSync(tokenCachePath(), JSON.stringify(t));
    try { fs.chmodSync(tokenCachePath(), 0o600); } catch (_) {}
  } catch (e) { log("token cache write failed:", String(e)); }
}

// Observe the media-user-token header on AMP API calls in the sign-in
// session. This is the most robust capture path: it does not depend on
// MusicKit being loaded in the sign-in window.
//
// NOTE: onSendHeaders is notification-only in Electron — it takes NO
// callback (unlike onBeforeSendHeaders). An earlier version declared
// (details, cb) and called cb(): that wedged every navigation in the
// session (VM-verified 2026-12-08: loadURL hung forever, UI thread
// blocked, no heartbeat) because the network service waits on a callback
// this event never supplies. Do NOT add a callback here.
function installHeaderCapture() {
  if (headerListenerInstalled) return;
  headerListenerInstalled = true;
  const ses = session.fromPartition(PARTITION);
  ses.webRequest.onSendHeaders((details) => {
    try {
      const host = new URL(details.url).host;
      if (host === "amp-api.podcasts.apple.com") {
        const tok = details.requestHeaders["media-user-token"];
        if (tok && !headerCapture) {
          headerCapture = tok;
          log("Captured user token from AMP request header");
        }
      }
    } catch (_) {}
  });
}

// Close the sign-in window (and any authorize popup it opened). Called by
// Escape, the injected Close button, the /cancel-signin endpoint, and the
// plugin frontend's Cancel control.
function closeSignIn() {
  try { if (loginPopup && !loginPopup.isDestroyed()) loginPopup.destroy(); } catch (_) {}
  loginPopup = null;
  try { if (signInWindow && !signInWindow.isDestroyed()) signInWindow.destroy(); } catch (_) {}
  signInWindow = null;
  log("Sign-in window closed");
}

// Inject a visible Close button into the sign-in page. Gamescope draws no
// window decorations in Game Mode, so a title-bar close button cannot be
// relied on — this in-page button is the visible way out. Re-injected on
// every navigation (Apple's flow moves between podcasts.apple.com and
// idmsa.apple.com); guarded by element id so it is never added twice.
function injectCloseButton(target) {
  if (!target || target.isDestroyed()) return;
  evalWithTimeout(target.webContents, `(() => {
    try {
      if (document.getElementById("deckypod-close-signin")) return "exists";
      const b = document.createElement("button");
      b.id = "deckypod-close-signin";
      b.textContent = "✕ Close sign-in";
      b.setAttribute("type", "button");
      b.style.cssText = "position:fixed;top:12px;right:12px;z-index:2147483647;padding:10px 16px;font-size:15px;font-weight:600;color:#fff;background:rgba(20,20,24,0.85);border:1px solid rgba(255,255,255,0.35);border-radius:10px;cursor:pointer;";
      b.addEventListener("click", () => {
        try {
          if (window.deckypod && window.deckypod.closeSignIn) { window.deckypod.closeSignIn(); return; }
        } catch (e) {}
        try { fetch("http://127.0.0.1:9225/cancel-signin").catch(() => {}); } catch (e) {}
      });
      (document.body || document.documentElement).appendChild(b);
      return "injected";
    } catch (e) { return "error:" + String(e); }
  })()`).catch(() => {});
}

// Guards every sign-in window (main window and authorize popups): Escape
// closes it, and the Close button is re-injected on every navigation.
// before-input-event fires before the page sees the key, so Apple's page
// cannot swallow Escape.
function attachSignInGuards(target) {
  try {
    target.webContents.on("before-input-event", (_event, input) => {
      if (input && input.type === "keyDown" && input.key === "Escape") {
        log("Escape pressed in sign-in window; closing");
        closeSignIn();
      }
    });
  } catch (_) {}
  const reinject = () => { injectCloseButton(target); };
  try {
    target.webContents.on("did-finish-load", reinject);
    target.webContents.on("did-navigate", reinject);
  } catch (_) {}
}

// Interactive "Sign in to Apple Podcasts": a real podcasts.apple.com window
// the user logs into by hand (or via Apple's "Sign in with iPhone" QR
// option). Once a media-user-token appears we apply it + cache and close
// the window.
//
// Two modes:
//   visible (default) — a WINDOWED 1280x800 window, not fullscreen. The
//     Dec 8 fullscreen window trapped Raef: no on-screen keyboard, no
//     close button, no way out (the Deck had to reboot). Windowed + normal
//     always-on-top keeps Steam's overlay (keyboard, Steam button)
//     reachable, and Escape / the injected Close button / the QAM Cancel
//     control all exit it. QR is the primary route here: Raef scans the
//     code with his iPhone and approves there, including 2FA — nothing is
//     typed on the Deck.
//   hidden — an offscreen window the plugin drives over /logindrive for the
//     in-panel email/password + 2FA flow. No STEAM_GAME atom, no surfacing.
function openSignIn(opts = {}) {
  const hidden = !!opts.hidden;
  installHeaderCapture();
  if (signInWindow && !signInWindow.isDestroyed()) {
    if (hidden) {
      // A hidden, plugin-driven login always starts clean: a previous
      // attempt may have stranded the window on Apple's error/2FA page
      // (no MusicKit), which would hang the next authorize(). Tear it
      // down and recreate.
      try { signInWindow.destroy(); } catch (_) {}
      signInWindow = null; loginPopup = null;
    } else {
      try { signInWindow.show(); signInWindow.focus(); } catch (_) {}
      return;
    }
  }
  const w = new BrowserWindow({
    width: 1280, height: 800,
    show: !hidden, center: true,
    // Windowed, NOT fullscreen (see above). alwaysOnTop stays on at the
    // NORMAL level so the window surfaces above the game; the old
    // "screen-saver" level put it above Steam's own UI, which is what hid
    // the keyboard. Hidden (driven) windows get neither.
    alwaysOnTop: !hidden, fullscreen: false, focusable: true,
    title: "Sign in to Apple Podcasts",
    // webSecurity:false lets the token poll read the MusicKit instance on
    // Apple's page from the top frame, and lets the drive code read Apple's
    // cross-origin login iframe (idmsa). No login-form driving happens
    // here in the visible flow; the driven flow uses /logindrive.
    webPreferences: {
      partition: PARTITION,
      webSecurity: false,
      backgroundThrottling: false,
      preload: path.join(__dirname, "preload.js"),
    },
  });
  signInWindow = w;
  loginPopup = null;
  // If authorize() opens a popup (window.open) instead of an in-page flow,
  // keep a handle to it so token capture (and the drive code) can read it too.
  try {
    w.webContents.setWindowOpenHandler(() => ({ action: "allow" }));
    w.webContents.on("did-create-window", (child) => {
      loginPopup = child;
      attachSignInGuards(child);
      child.on("closed", () => { if (loginPopup === child) loginPopup = null; });
    });
  } catch (_) {}
  attachSignInGuards(w);
  w.on("closed", () => {
    if (signInWindow === w) signInWindow = null;
    // Don't leave a stray authorize popup behind when the main window goes.
    try { if (loginPopup && !loginPopup.isDestroyed()) loginPopup.destroy(); } catch (_) {}
    loginPopup = null;
  });
  if (!hidden) {
    w.once("ready-to-show", () => {
      try { w.show(); w.focus(); w.moveTop(); } catch (_) {}
      // gamescope only surfaces windows tagged as Steam apps; without this the
      // sign-in window stays invisible in Gaming Mode.
      try {
        const xid = w.getNativeWindowHandle().readUInt32LE(0);
        require("child_process").execFile(
          "xprop", ["-id", "0x" + xid.toString(16), "-f", "STEAM_GAME", "32c", "-set", "STEAM_GAME", "769"],
          () => {}
        );
      } catch (e) { log("STEAM_GAME atom set failed:", String(e)); }
    });
  }
  // Load podcasts.apple.com, retrying transient failures — a first run can
  // hit flaky network, and a single silent load failure would otherwise
  // leave sign-in broken.
  let signInLoadAttempts = 0;
  const loadSignIn = () => {
    signInLoadAttempts++;
    w.loadURL(SIGNIN_URL).catch((e) => log("signin load attempt", signInLoadAttempts, "failed:", String(e)));
  };
  w.webContents.on("did-fail-load", (_e, errorCode, errorDesc, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return; // -3 = ERR_ABORTED (superseded nav)
    log("signin did-fail-load:", errorCode, errorDesc, validatedURL);
    if (signInLoadAttempts < 6 && !w.isDestroyed()) {
      setTimeout(() => { if (!w.isDestroyed()) loadSignIn(); }, 2000);
    }
  });
  loadSignIn();

  // Poll for a captured media-user-token for as long as the window is open.
  // A 15-minute safety cap prevents a leaked forever-loop.
  const safetyCap = Date.now() + 15 * 60 * 1000;
  (async () => {
    while (!w.isDestroyed() && Date.now() < safetyCap) {
      const mut = await captureSignInToken(w);
      if (mut) { if (!w.isDestroyed()) w.destroy(); return; }
      await new Promise((r) => setTimeout(r, 1000));
    }
  })();
}

// Read the media-user-token from the sign-in window (top frame, popup, or
// the observed AMP request header) and, if present, apply it + cache.
// Returns the token or null.
async function captureSignInToken(w) {
  if (headerCapture) {
    applyUserToken(headerCapture, null);
    return headerCapture;
  }
  const targets = [w];
  if (loginPopup && !loginPopup.isDestroyed()) targets.push(loginPopup);
  for (const t of targets) {
    if (!t || t.isDestroyed()) continue;
    const tok = await evalWithTimeout(t.webContents, `(() => {
      try {
        let dev = null, mut = null;
        const mk = window.MusicKit && MusicKit.getInstance();
        if (mk) { dev = mk.developerToken || null; mut = mk.musicUserToken || null; }
        // The full-page authorize() redirect ends at
        // authorize.music.apple.com with the token in the query string, on a
        // page that has no MusicKit instance — so also read it from the URL.
        if (!mut) {
          try { mut = new URL(location.href).searchParams.get('musicUserToken') || null; } catch (e) {}
        }
        return { dev, mut };
      } catch (e) { return null; }
    })()`);
    if (tok && tok.mut) {
      applyUserToken(tok.mut, tok.dev);
      return tok.mut;
    }
  }
  return null;
}

function applyUserToken(mut, dev) {
  currentConfig.musicUserToken = mut;
  if (dev) currentConfig.developerToken = dev;
  writeTokenCache({ dev: currentConfig.developerToken, mut });
  log("Sign-in captured user token");
}

// --- In-panel sign-in: drive Apple's login form in a hidden window --------
//
// The QAM panel collects email + password and the backend drives Apple's
// form invisibly over POST /logindrive, mirroring the Apple Music plugin's
// am_login flow. Credentials are used ONLY to fill the form and are never
// logged or stored anywhere — the drive endpoint never logs its values.
// Apple's login is a multi-step nested-iframe React app (idmsa.apple.com),
// so every step reports a rich probe and the backend sequences on it.
//
// The window the login form lives in — a popup if authorize() opened one,
// otherwise the main sign-in window (in-page iframe flow).
function loginTarget() {
  if (loginPopup && !loginPopup.isDestroyed()) return loginPopup;
  if (signInWindow && !signInWindow.isDestroyed()) return signInWindow;
  return null;
}

// Injected DOM helpers (as a string prepended to every drive action). Walks
// into Apple's login document — which may be this page itself (popup
// navigated to idmsa), or nested iframes (podcasts.apple.com -> idmsa).
// webSecurity is off so cross-origin contentDocument is readable.
const LOGIN_DRIVE_HELPERS = `
  function _podIdmsaDoc() {
    // The real credential/2FA form is the appleauth/auth widget, which on the
    // OAuth full-page flow is a same-origin iframe nested inside the
    // idmsa.apple.com/IDMSWebAuth/auth page (NOT that top page itself).
    const isForm = (u) => /appleauth\\/auth/i.test(u || '');
    try { if (isForm(location.href)) return document; } catch (e) {}
    const scan = (root, depth) => {
      if (!root || depth > 5) return null;
      let frames = [];
      try { frames = Array.from(root.querySelectorAll('iframe')); } catch (e) { return null; }
      for (const f of frames) {
        try { if (isForm(f.src) && f.contentDocument) return f.contentDocument; } catch (e) {}
      }
      for (const f of frames) {
        try { if (f.contentDocument) { const r = scan(f.contentDocument, depth + 1); if (r) return r; } } catch (e) {}
      }
      return null;
    };
    return scan(document, 0);
  }
  function _podSet(el, val) {
    try {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, val);
    } catch (e) { el.value = val; }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function _podVisible(el) { return !!(el && el.offsetParent !== null && !el.disabled); }
  function _podClickContinue(doc) {
    const btns = Array.from(doc.querySelectorAll('button, [role="button"], input[type="submit"]')).filter(_podVisible);
    const txt = (x) => (x.textContent || x.value || '').trim();
    const norm = (x) => txt(x).toLowerCase();
    // Never take the passwordless "Sign in with iPhone"/passkey path (it hangs
    // in this embedded browser), the resend/help links, or "Don't Trust".
    const banned = /iphone|passkey|another device|can.?t get|resend|forgot|don.?t trust/;
    const cands = btns.filter(x => !banned.test(norm(x)));
    // Priority order; "Trust" (this browser) is preferred over "Not Now" so the
    // trusted-device cookie is stored and future sign-ins skip 2FA.
    const prefs = ['continue with password', 'trust', 'sign in', 'continue', 'verify', 'next', 'not now'];
    for (const p of prefs) {
      const b = cands.find(x => norm(x) === p) || cands.find(x => norm(x).includes(p));
      if (b) { b.click(); return txt(b); }
    }
    return null;
  }
  function _podError(doc) {
    const sel = '.form-message--error, .form-message, [role="alert"], .error, .fieldError, .signin-error';
    for (const e of Array.from(doc.querySelectorAll(sel))) {
      if (_podVisible(e) && (e.textContent || '').trim()) return (e.textContent || '').trim();
    }
    return null;
  }
`;

// Build the JS for one drive action. Runs in the login window's top frame.
function loginDriveScript(action, value) {
  const V = JSON.stringify(value == null ? "" : value);
  const body = {
    // Kick off MusicKit's authorize() flow. userGesture is passed at call time.
    start: `
      try {
        const mk = window.MusicKit && MusicKit.getInstance();
        if (!mk) return { ok: false, ready: false, reason: 'no MusicKit yet',
          hasWindowMK: !!window.MusicKit, url: location.href, readyState: document.readyState };
        if (mk.isAuthorized) return { ok: true, ready: true, authorized: true };
        if (!window.__podAuth) {
          window.__podAuth = true;
          window.__podMut = null; window.__podErr = null;
          Promise.resolve(mk.authorize())
            .then((tok) => { window.__podMut = tok || (mk.musicUserToken || ''); })
            .catch((e) => { window.__podErr = String((e && e.message) || e); });
        }
        return { ok: true, ready: true, started: true };
      } catch (e) { return { ok: false, reason: String(e) }; }
    `,
    email: `
      const doc = _podIdmsaDoc();
      if (!doc) return { ok: false, reason: 'no login doc' };
      const el = doc.querySelector('#account_name_text_field, input[autocomplete*="username"], input[name="accountName"], input[type="email"], input[type="text"]');
      if (!el || !_podVisible(el)) return { ok: false, reason: 'no email field' };
      el.focus(); _podSet(el, ${V});
      return { ok: true };
    `,
    password: `
      const doc = _podIdmsaDoc();
      if (!doc) return { ok: false, reason: 'no login doc' };
      const el = doc.querySelector('#password_text_field, input[type="password"], input[autocomplete*="current-password"]');
      if (!el || !_podVisible(el)) return { ok: false, reason: 'no password field' };
      el.focus(); _podSet(el, ${V});
      return { ok: true };
    `,
    code: `
      const doc = _podIdmsaDoc();
      if (!doc) return { ok: false, reason: 'no login doc' };
      const digits = String(${V}).replace(/\\D/g, '').split('');
      // Apple's web 2FA is N single-digit boxes (class form-security-code-input,
      // type=tel, no id/maxLength). They auto-advance and auto-submit on the last
      // digit. Fill each with the native setter + a real InputEvent so the React
      // component registers each keystroke.
      let cells = Array.from(doc.querySelectorAll('input.form-security-code-input'));
      if (cells.length < digits.length) {
        cells = Array.from(doc.querySelectorAll('input')).filter(i =>
          _podVisible(i) && (i.type === 'tel' || i.type === 'number' ||
            (i.type === 'text' && (i.maxLength === 1 || i.inputMode === 'numeric'))));
      }
      cells = cells.filter(_podVisible);
      if (cells.length >= digits.length && cells.length >= 4) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        for (let k = 0; k < digits.length; k++) {
          const el = cells[k];
          el.focus();
          setter.call(el, digits[k]);
          el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: digits[k] }));
        }
        return { ok: true, mode: 'multi', cells: cells.length };
      }
      // Fallback: a single combined code field.
      const single = doc.querySelector('input[inputmode="numeric"], input[type="tel"], input.form-textbox-input');
      if (single && _podVisible(single)) { single.focus(); _podSet(single, digits.join('')); return { ok: true, mode: 'single' }; }
      return { ok: false, reason: 'no code field', cells: cells.length };
    `,
    submit: `
      const doc = _podIdmsaDoc();
      if (!doc) return { ok: false, reason: 'no login doc' };
      const clicked = _podClickContinue(doc);
      return { ok: !!clicked, clicked: clicked };
    `,
    // Rich diagnostic snapshot used by the backend to sequence steps and to
    // capture the (untested) 2FA DOM live.
    probe: `
      const out = { ok: true, mut: window.__podMut || null, authErr: window.__podErr || null, authStarted: !!window.__podAuth, url: location.href };
      try { const mk = window.MusicKit && MusicKit.getInstance(); out.hasMK = !!mk; out.authorized = !!(mk && mk.isAuthorized); if (mk && mk.musicUserToken) out.mut = out.mut || mk.musicUserToken; } catch (e) {}
      const doc = _podIdmsaDoc();
      out.hasLoginDoc = !!doc;
      if (doc) {
        out.idmsaUrl = doc.location ? doc.location.href : null;
        const email = doc.querySelector('#account_name_text_field, input[autocomplete*="username"], input[type="email"]');
        const pw = doc.querySelector('#password_text_field, input[type="password"]');
        out.emailField = _podVisible(email);
        out.passwordField = _podVisible(pw);
        const codeInputs = Array.from(doc.querySelectorAll('input')).filter(i => _podVisible(i) && (i.maxLength === 1 || /char|digit|code|security/i.test(i.id + ' ' + i.className)));
        out.codeField = codeInputs.length > 0;
        out.codeInputCount = codeInputs.length;
        out.error = _podError(doc);
        out.buttons = Array.from(doc.querySelectorAll('button, [role="button"]')).filter(_podVisible).map(b => (b.textContent || '').trim()).filter(Boolean).slice(0, 8);
        out.inputSummary = Array.from(doc.querySelectorAll('input')).filter(_podVisible).map(i => ({ id: i.id, type: i.type, name: i.name, ml: i.maxLength, ph: i.placeholder })).slice(0, 12);
      }
      return out;
    `,
  }[action];
  if (!body) return null;
  return `(() => {\n${LOGIN_DRIVE_HELPERS}\ntry {\n${body}\n} catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }\n})()`;
}

// Execute one login-drive action against the login window and return its result.
async function driveLogin(action, value) {
  const t = loginTarget();
  if (!t) return { ok: false, error: "no signin window" };
  // Re-load the sign-in page (used if MusicKit never appeared — a stalled load).
  if (action === "reload") {
    try { await t.loadURL(SIGNIN_URL); return { ok: true, reloaded: true }; }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  }
  const script = loginDriveScript(action, value);
  if (!script) return { ok: false, error: "unknown action: " + action };
  // authorize() may require a user gesture; grant one for the start action.
  const userGesture = action === "start" || action === "submit";
  const r = await evalWithTimeout(t.webContents, script, 10000, userGesture).catch(
    (e) => ({ ok: false, error: String((e && e.message) || e) }));
  return r || { ok: false, error: "no result" };
}

// Serve the MusicKit page over localhost so it runs in a secure context.
// The page only reports boot state; podcast playback does NOT go through it.
function startPageServer() {
  const pageHtml = fs.readFileSync(path.join(__dirname, "page", "index.html"), "utf8");
  const server = http.createServer((req, res) => {
    const pathname = req.url.split("?")[0];
    if (pathname === "/logindrive") {
      // POST { action, value } — drive Apple's login form in the hidden
      // sign-in window. Values are used only to fill the form and are never
      // logged or stored.
      let body = "";
      req.on("data", (c) => { body += c; if (body.length > 8192) req.destroy(); });
      req.on("end", async () => {
        let j = {};
        try { j = JSON.parse(body || "{}"); } catch (_) {}
        let out;
        try { out = await driveLogin(j.action, j.value); }
        catch (e) { out = { ok: false, error: String((e && e.message) || e) }; }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(out || { ok: false, error: "no result" }));
      });
      return;
    }
    if (req.url === "/config") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(currentConfig));
    } else if (pathname === "/signin") {
      const hidden = /[?&]hidden=1\b/.test(req.url);
      openSignIn({ hidden });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ opened: true, hidden }));
    } else if (pathname === "/cancel-signin") {
      closeSignIn();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ closed: true }));
    } else if (req.url === "/signout") {
      (async () => {
        try {
          currentConfig.musicUserToken = "";
          writeTokenCache({ dev: currentConfig.developerToken, mut: "" });
          // Clear the persistent Apple login (cookies etc.) so it doesn't come
          // back on the next harvest — this is what makes account-switching work.
          await session.fromPartition(PARTITION).clearStorageData();
          log("Signed out; cleared Apple session");
        } catch (e) { log("signout error:", String(e)); }
      })();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } else if (req.url === "/status") {
      (async () => {
        let mkReady = false, mkError = null, attempts = 0;
        try {
          if (win && !win.isDestroyed()) {
            const s = await evalWithTimeout(
              win.webContents, "(window.__DECKYPOD__ || {})");
            if (s) { mkReady = !!s.ready; mkError = s.error || null; attempts = s.attempts || 0; }
          }
        } catch (_) {}
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          signedIn: !!currentConfig.musicUserToken,
          hasDevToken: !!currentConfig.developerToken,
          musicKitReady: mkReady,
          musicKitError: mkError,
          bootAttempts: attempts,
          windowOpen: !!(signInWindow && !signInWindow.isDestroyed()),
          windowFullscreen: !!(signInWindow && !signInWindow.isDestroyed() && signInWindow.isFullScreen()),
        }));
      })();
    } else if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("ok");
    } else {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(pageHtml);
    }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PAGE_PORT, "127.0.0.1", () => resolve(server));
  });
}

// executeJavaScript() on a dead/hung renderer can hang forever instead of
// rejecting — in one VM test a renderer crash during harvest left the
// loadURL promise unsettled and the page server unstarted past a 60 s probe.
// Race every eval against a short timeout so a bad renderer can only delay
// us, never wedge the player.
function evalWithTimeout(wc, code, ms = 3000, userGesture = false) {
  return Promise.race([
    wc.executeJavaScript(code, userGesture).catch(() => null),
    new Promise((r) => setTimeout(() => r(null), ms)),
  ]);
}

// Harvest Apple's OWN web-player developer token (and the media-user-token,
// if this browser session is already signed in) by briefly loading
// podcasts.apple.com. This is what lets us run without embedding a developer
// token of our own. Uses the persistent session so a one-time sign-in sticks.
async function harvestTokens({ show = false, timeoutMs = 22000 } = {}) {
  const w = new BrowserWindow({
    width: 1000, height: 740, show,
    webPreferences: { backgroundThrottling: false, partition: PARTITION },
  });
  let result = null;
  try {
    // Race the page load too: a crashed renderer can leave loadURL
    // unsettled forever, which would stall boot the same way.
    const loadP = w.loadURL(SIGNIN_URL);
    loadP.catch(() => {}); // avoid an unhandled rejection if it settles late
    await Promise.race([
      loadP,
      new Promise((_, reject) => setTimeout(
        () => reject(new Error("harvest load timed out")), 15000)),
    ]);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const t = await evalWithTimeout(w.webContents, `(() => {
        try {
          const mk = window.MusicKit && MusicKit.getInstance();
          return mk ? { dev: mk.developerToken || null, mut: mk.musicUserToken || null } : null;
        } catch (e) { return null; }
      })()`);
      if (t && t.dev) { result = t; break; }
      if (headerCapture) { result = { dev: null, mut: headerCapture }; break; }
      await new Promise((r) => setTimeout(r, 500));
    }
  } catch (e) {
    log("harvest error:", String(e));
  }
  // Keep the window open only when we're showing it for interactive sign-in.
  if (!show && !w.isDestroyed()) w.destroy();
  return { tokens: result, window: show ? w : null };
}

// Apple's web-player developer token is bound to the podcasts.apple.com
// origin: its API returns 401 unless the request carries Origin/Referer of
// podcasts.apple.com. Rewrite those headers on Apple API requests from the
// player windows.
function installAppleHeaderRewrite(ses) {
  const APPLE = /(^|\.)(podcasts\.apple\.com|amp-api\.podcasts\.apple\.com|play\.itunes\.apple\.com)$/i;
  ses.webRequest.onBeforeSendHeaders((details, cb) => {
    try {
      const host = new URL(details.url).host;
      if (APPLE.test(host)) {
        details.requestHeaders["Origin"] = "https://podcasts.apple.com";
        details.requestHeaders["Referer"] = "https://podcasts.apple.com/";
      }
    } catch (_) {}
    cb({ requestHeaders: details.requestHeaders });
  });
}

app.whenReady().then(async () => {
  log("App ready");
  // Preload close control for the injected sign-in Close button.
  ipcMain.on("deckypod-close-signin", () => { closeSignIn(); });
  installAppleHeaderRewrite(session.defaultSession);
  installAppleHeaderRewrite(session.fromPartition(PARTITION));
  installHeaderCapture();

  const config = readConfig();

  // Prefer a freshly-harvested (signed-in) user token; otherwise keep any
  // previously captured / configured one.
  const cache = readTokenCache();
  try {
    const { tokens } = await harvestTokens({ show: false });
    if (tokens && tokens.dev) {
      config.developerToken = tokens.dev;
      config.musicUserToken = tokens.mut || cache.mut || config.musicUserToken || "";
      writeTokenCache({ dev: tokens.dev, mut: config.musicUserToken });
      log("Harvested Apple dev token; user token:", config.musicUserToken ? "present" : "none");
    } else if (tokens && tokens.mut) {
      config.musicUserToken = tokens.mut;
      if (cache.dev) config.developerToken = cache.dev;
      writeTokenCache({ dev: config.developerToken, mut: tokens.mut });
      log("Harvested user token from AMP traffic");
    } else if (cache.dev) {
      config.developerToken = cache.dev;
      config.musicUserToken = cache.mut || config.musicUserToken || "";
      log("Harvest failed; using cached Apple dev token");
    } else {
      log("Harvest failed and no cache; using configured developer token");
    }
  } catch (e) {
    log("Harvest step failed:", String(e));
  }

  currentConfig = config;
  try {
    await startPageServer();
    log(`Page server on http://127.0.0.1:${PAGE_PORT}`);
  } catch (e) {
    log("FATAL: page server failed:", String(e));
    app.exit(1);
    return;
  }

  win = new BrowserWindow({
    width: 800,
    height: 600,
    show: cli.show,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      // The page talks only to our localhost + Apple; disabling web security
      // lets it read Apple API responses whose CORS allow-origin is
      // podcasts.apple.com (see installAppleHeaderRewrite above).
      webSecurity: false,
    },
  });
  win.on("closed", () => { win = null; });
  win.webContents.on("console-message", (_e, _level, message) => {
    log("[page]", message);
  });
  await win.loadURL(`http://127.0.0.1:${PAGE_PORT}/`);
  log("MusicKit page loaded");
});

// Keep the daemon alive even with no visible windows.
app.on("window-all-closed", () => {});
