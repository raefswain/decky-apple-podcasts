import { useEffect, useRef, useState } from "react";
import {
  ButtonItem,
  PanelSection,
  PanelSectionRow,
  TextField,
} from "@decky/ui";
import { callable, definePlugin, toaster } from "@decky/api";
import { FaPodcast } from "react-icons/fa";
import { audioManager } from "./audioManager";
import {
  AuthStatus,
  Episode,
  ITunesPodcastResult,
  PanelSigninResult,
  PlayerStatus,
  PodcastShow,
  SigninStatus,
  ampToEpisode,
  ampToShow,
  formatDate,
  formatSeconds,
  parseFeed,
  resumeSeconds,
  toShow,
} from "./types";

// Backend calls (see main.py).
// v1 (anonymous fallback, unchanged): local subscriptions, RSS, iTunes Search.
const getSubscriptions = callable<[], PodcastShow[]>("get_subscriptions");
const addSubscription = callable<[show: PodcastShow], PodcastShow[]>(
  "add_subscription"
);
const removeSubscription = callable<[collectionId: number], PodcastShow[]>(
  "remove_subscription"
);
const fetchFeed = callable<[feedUrl: string], string>("fetch_feed");
const searchItunes = callable<[term: string], ITunesPodcastResult[]>(
  "search_itunes"
);
// v2 (signed-in): auth, player install, sign-in orchestration, AMP Library.
const getAuthStatus = callable<[], AuthStatus>("get_auth_status");
const installPlayer = callable<[], { started: boolean; ok?: boolean; error?: string }>(
  "install_player"
);
const getPlayerStatus = callable<[], PlayerStatus>("player_status");
const startSignin = callable<[], { ok: boolean }>("start_signin");
const getSigninStatus = callable<[], SigninStatus>("signin_status");
const signOut = callable<[], { ok: boolean }>("sign_out");
const cancelSignin = callable<[], { ok: boolean }>("cancel_signin");
const panelSignin = callable<
  [{ email: string; password: string }],
  PanelSigninResult
>("panel_signin");
const panelSubmit2fa = callable<
  [{ code: string }],
  PanelSigninResult
>("panel_submit_2fa");
const getLibraryShows = callable<[], Record<string, unknown>[]>(
  "get_library_shows"
);
const getUpNext = callable<[], Record<string, unknown>[]>("get_up_next");
const getLatestEpisodes = callable<[], Record<string, unknown>[]>(
  "get_latest_episodes"
);
const searchAmp = callable<[term: string], Record<string, unknown>[]>(
  "search_amp"
);
const getAmpEpisodes = callable<[showId: string], Record<string, unknown>[]>(
  "get_amp_episodes"
);
const followShow = callable<[showId: string], { ok: boolean }>("follow_show");
const unfollowShow = callable<[showId: string], { ok: boolean }>(
  "unfollow_show"
);
const saveEpisode = callable<[episodeId: string], { ok: boolean }>(
  "save_episode"
);
const unsaveEpisode = callable<[episodeId: string], { ok: boolean }>(
  "unsave_episode"
);
const getPosition = callable<
  [episodeId: string],
  { position_ms: number; completed: boolean }
>("get_position");
const putPosition = callable<
  [
    episodeId: string,
    positionMs: number,
    durationMs: number,
    completed: boolean,
    force: boolean
  ],
  { written: boolean }
>("put_position");

type View = "subs" | "search" | "episodes" | "upnext" | "latest";

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function ShowRow({
  show,
  onOpen,
  actionLabel,
  onAction,
}: {
  show: PodcastShow;
  onOpen: () => void;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        padding: "8px 4px",
        borderBottom: "1px solid rgba(255,255,255,0.08)",
        cursor: "pointer",
      }}
      onClick={onOpen}
    >
      {show.artworkUrl100 ? (
        <img
          src={show.artworkUrl100}
          alt=""
          style={{ width: 52, height: 52, borderRadius: 6, flexShrink: 0 }}
        />
      ) : (
        <div
          style={{
            width: 52,
            height: 52,
            borderRadius: 6,
            background: "#2a2f3a",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexShrink: 0,
          }}
        >
          <FaPodcast size={24} />
        </div>
      )}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontWeight: 600,
            fontSize: 15,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {show.collectionName}
        </div>
        <div
          style={{
            fontSize: 13,
            opacity: 0.75,
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {show.artistName}
          {show.trackCount ? ` · ${show.trackCount} episodes` : ""}
        </div>
      </div>
      {actionLabel && onAction && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onAction();
          }}
          style={{
            flexShrink: 0,
            padding: "8px 12px",
            borderRadius: 6,
            border: "none",
            background: "#1a9fff",
            color: "#fff",
            fontSize: 14,
            cursor: "pointer",
          }}
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}

function EpisodeRow({
  episode,
  show,
  resumeAt,
  saved,
  onToggleSave,
  signedIn,
}: {
  episode: Episode;
  show: PodcastShow;
  resumeAt: number;
  saved: boolean;
  onToggleSave: (() => void) | null;
  signedIn: boolean;
}) {
  const isCurrent =
    audioManager.nowPlaying?.episode.guid === episode.guid &&
    audioManager.nowPlaying?.show.collectionId === show.collectionId;
  const playing = isCurrent && audioManager.isPlaying;
  const seconds = episode.durationMs
    ? Math.floor(episode.durationMs / 1000)
    : 0;
  return (
    <div
      onClick={() => audioManager.play(show, episode)}
      style={{
        padding: "10px 4px",
        borderBottom: "1px solid rgba(255,255,255,0.08)",
        cursor: episode.isPaid ? "not-allowed" : "pointer",
        background: isCurrent ? "rgba(26,159,255,0.12)" : "transparent",
        opacity: episode.isPaid ? 0.6 : 1,
      }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
        <span style={{ fontSize: 14, flexShrink: 0 }}>
          {episode.isPaid ? "🔒" : playing ? "❚❚" : "▶"}
        </span>
        <span style={{ fontWeight: 600, fontSize: 14, flex: 1 }}>
          {episode.title}
        </span>
        <span style={{ fontSize: 13, opacity: 0.75, flexShrink: 0 }}>
          {episode.isPaid ? "Subscriber-only" : formatSeconds(seconds)}
        </span>
      </div>
      <div
        style={{
          fontSize: 12,
          opacity: 0.65,
          marginTop: 2,
          paddingLeft: 22,
        }}
      >
        {formatDate(episode.pubDate)}
        {resumeAt > 0 ? ` · Resume ${formatSeconds(resumeAt)}` : ""}
        {episode.description
          ? ` · ${stripHtml(episode.description).slice(0, 140)}`
          : ""}
      </div>
      {signedIn && onToggleSave && !episode.isPaid && (
        <div style={{ paddingLeft: 22, marginTop: 4 }}>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onToggleSave();
            }}
            style={{
              padding: "4px 10px",
              borderRadius: 6,
              border: "1px solid rgba(255,255,255,0.25)",
              background: "transparent",
              color: "#fff",
              fontSize: 12,
              cursor: "pointer",
            }}
          >
            {saved ? "Saved ✓" : "Save"}
          </button>
        </div>
      )}
    </div>
  );
}

function NowPlayingBar() {
  // Re-render whenever the audio manager's state changes.
  const [, bump] = useState(0);
  useEffect(() => audioManager.subscribe(() => bump((n) => n + 1)), []);

  const np = audioManager.nowPlaying;
  if (!np) return null;

  return (
    <PanelSection title="Now Playing">
      <PanelSectionRow>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {np.show.artworkUrl100 && (
            <img
              src={np.show.artworkUrl100}
              alt=""
              style={{ width: 48, height: 48, borderRadius: 6, flexShrink: 0 }}
            />
          )}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div
              style={{
                fontWeight: 600,
                fontSize: 14,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {np.episode.title}
            </div>
            <div
              style={{
                fontSize: 12,
                opacity: 0.75,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
              }}
            >
              {np.show.collectionName}
            </div>
          </div>
        </div>
      </PanelSectionRow>
      <PanelSectionRow>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            onClick={() => audioManager.toggle()}
            style={{
              width: 44,
              height: 44,
              borderRadius: "50%",
              border: "none",
              background: "#1a9fff",
              color: "#fff",
              fontSize: 18,
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            {audioManager.isPlaying ? "❚❚" : "▶"}
          </button>
          <span style={{ fontSize: 13, minWidth: 44, textAlign: "center" }}>
            {formatSeconds(audioManager.currentTime)}
          </span>
          <input
            type="range"
            min={0}
            max={Math.max(1, Math.floor(audioManager.duration))}
            step={1}
            value={Math.floor(audioManager.currentTime)}
            onChange={(e) =>
              audioManager.seek(Number(e.currentTarget.value))
            }
            style={{ flex: 1, minWidth: 0 }}
          />
          <span style={{ fontSize: 13, minWidth: 44, textAlign: "center" }}>
            {formatSeconds(audioManager.duration)}
          </span>
        </div>
      </PanelSectionRow>
      {audioManager.error && (
        <PanelSectionRow>
          <div style={{ color: "#ff6b6b", fontSize: 13 }}>
            {audioManager.error}
          </div>
        </PanelSectionRow>
      )}
    </PanelSection>
  );
}

function Content() {
  const [view, setView] = useState<View>("subs");
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [subs, setSubs] = useState<PodcastShow[]>([]);
  const [subsLoading, setSubsLoading] = useState(true);

  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<PodcastShow[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [currentShow, setCurrentShow] = useState<PodcastShow | null>(null);
  const [episodes, setEpisodes] = useState<Episode[]>([]);
  const [episodesLoading, setEpisodesLoading] = useState(false);
  const [episodeShow, setEpisodeShow] = useState<PodcastShow | null>(null);

  const [upNext, setUpNext] = useState<Episode[]>([]);
  const [upNextLoading, setUpNextLoading] = useState(false);
  const [latest, setLatest] = useState<Episode[]>([]);
  const [latestLoading, setLatestLoading] = useState(false);

  const [installing, setInstalling] = useState(false);
  const [installProgress, setInstallProgress] = useState<number | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [signInNote, setSignInNote] = useState<string | null>(null);

  // In-panel sign-in (email + password, then a 2FA code when asked).
  // The password lives only in this component's state while the form is
  // being submitted, and is cleared the moment the call returns — it is
  // never stored anywhere.
  const [panelEmail, setPanelEmail] = useState("");
  const [panelPassword, setPanelPassword] = useState("");
  const [panelCode, setPanelCode] = useState("");
  const [panelBusy, setPanelBusy] = useState(false);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [panelStep, setPanelStep] = useState<"idle" | "2fa">("idle");

  // Resume badges: episode ampId -> seconds. Fetched lazily, capped.
  const [resumeMap, setResumeMap] = useState<Record<string, number>>({});
  const resumeFetched = useRef<Set<string>>(new Set());
  // Saved-episode ids (AMP library) for the Save/Saved toggle.
  const [savedIds, setSavedIds] = useState<Set<string>>(new Set());

  // Re-render when playback state changes (for play/pause glyphs).
  const [, bump] = useState(0);
  useEffect(() => audioManager.subscribe(() => bump((n) => n + 1)), []);

  const signedIn = !!auth?.signed_in;

  const loadLibrary = async (isSignedIn: boolean) => {
    setSubsLoading(true);
    try {
      if (isSignedIn) {
        const rows = await getLibraryShows();
        setSubs(rows.map(ampToShow));
      } else {
        setSubs(await getSubscriptions());
      }
    } catch {
      toaster.toast({
        title: "Apple Podcasts",
        body: "Couldn't load your shows.",
      });
    } finally {
      setSubsLoading(false);
    }
  };

  // Wire position sync once: the audio manager reads the remote resume
  // point on play and writes the position back while playing / on pause.
  useEffect(() => {
    audioManager.setPositionSync({
      readPosition: async (episodeId) => {
        try {
          const pos = await getPosition(episodeId);
          const ep = episodes.find((e) => e.ampId === episodeId);
          return resumeSeconds(
            pos.position_ms,
            pos.completed,
            ep?.durationMs ?? 0
          );
        } catch {
          return 0;
        }
      },
      writePosition: async (episodeId, positionMs, durationMs, completed, force) => {
        try {
          await putPosition(episodeId, positionMs, durationMs, completed, force);
        } catch {
          // Sync failures are silent by design — playback never depends on them.
        }
      },
    });
    return () => audioManager.setPositionSync(null);
  }, [episodes]);

  // Initial auth + library load.
  useEffect(() => {
    getAuthStatus()
      .then((a) => {
        setAuth(a);
        return loadLibrary(a.signed_in);
      })
      .catch(() => {
        setAuth(null);
        loadLibrary(false);
      });
  }, []);

  const refreshAuth = async () => {
    try {
      const a = await getAuthStatus();
      setAuth(a);
      return a;
    } catch {
      return null;
    }
  };

  const followedIds = new Set(
    subs.map((s) => s.id ?? String(s.collectionId))
  );
  const isFollowed = (show: PodcastShow) =>
    followedIds.has(show.id ?? String(show.collectionId));

  const toggleFollow = async (show: PodcastShow) => {
    const id = show.id ?? String(show.collectionId);
    try {
      if (signedIn) {
        if (isFollowed(show)) {
          await unfollowShow(id);
        } else {
          await followShow(id);
        }
        await loadLibrary(true);
      } else {
        const updated = isFollowed(show)
          ? await removeSubscription(show.collectionId)
          : await addSubscription(show);
        setSubs(updated);
      }
    } catch {
      toaster.toast({
        title: "Apple Podcasts",
        body: "Couldn't update your shows.",
      });
    }
  };

  const toggleSave = async (episode: Episode) => {
    if (!episode.ampId) return;
    try {
      if (savedIds.has(episode.ampId)) {
        await unsaveEpisode(episode.ampId);
        setSavedIds((prev) => {
          const next = new Set(prev);
          next.delete(episode.ampId as string);
          return next;
        });
      } else {
        await saveEpisode(episode.ampId);
        setSavedIds((prev) => new Set(prev).add(episode.ampId as string));
      }
    } catch {
      toaster.toast({
        title: "Apple Podcasts",
        body: "Couldn't save that episode.",
      });
    }
  };

  const fetchResumeBadges = async (eps: Episode[]) => {
    // Best-effort, capped at 10 reads, silent on failure.
    const targets = eps.filter((e) => e.ampId && !resumeFetched.current.has(e.ampId)).slice(0, 10);
    for (const ep of targets) {
      const id = ep.ampId as string;
      resumeFetched.current.add(id);
      try {
        const pos = await getPosition(id);
        const at = resumeSeconds(pos.position_ms, pos.completed, ep.durationMs ?? 0);
        if (at > 0) {
          setResumeMap((prev) => ({ ...prev, [id]: at }));
        }
      } catch {
        // Ignore — no badge, playback resume still works on play.
      }
    }
  };

  const doSearch = async () => {
    const term = query.trim();
    if (!term) return;
    setSearching(true);
    setSearchError(null);
    try {
      if (signedIn) {
        const rows = await searchAmp(term);
        setSearchResults(rows.map(ampToShow));
      } else {
        const results = await searchItunes(term);
        setSearchResults(results.filter((r) => r.feedUrl).map(toShow));
      }
    } catch {
      setSearchError("Search failed. Check your connection and try again.");
      setSearchResults([]);
    } finally {
      setSearching(false);
    }
  };

  const openShow = async (show: PodcastShow) => {
    setCurrentShow(show);
    setEpisodeShow(show);
    setView("episodes");
    setEpisodes([]);
    setEpisodesLoading(true);
    try {
      if (signedIn) {
        const ampId = show.id ?? String(show.collectionId);
        const rows = await getAmpEpisodes(ampId);
        const eps = rows.map(ampToEpisode);
        setEpisodes(eps.slice(0, 100));
        fetchResumeBadges(eps.slice(0, 100));
      } else {
        const xml = await fetchFeed(show.feedUrl);
        // Feeds are newest-first; cap the list so huge shows stay usable.
        setEpisodes(parseFeed(xml).slice(0, 100));
      }
    } catch {
      toaster.toast({
        title: "Apple Podcasts",
        body: `Couldn't load episodes for ${show.collectionName}.`,
      });
    } finally {
      setEpisodesLoading(false);
    }
  };

  const openUpNext = async () => {
    setView("upnext");
    setUpNextLoading(true);
    try {
      const rows = await getUpNext();
      const eps = rows.map(ampToEpisode);
      setUpNext(eps);
      fetchResumeBadges(eps);
    } catch {
      toaster.toast({
        title: "Apple Podcasts",
        body: "Couldn't load Up Next.",
      });
    } finally {
      setUpNextLoading(false);
    }
  };

  const openLatest = async () => {
    setView("latest");
    setLatestLoading(true);
    try {
      const rows = await getLatestEpisodes();
      const eps = rows.map(ampToEpisode);
      setLatest(eps);
      fetchResumeBadges(eps);
    } catch {
      toaster.toast({
        title: "Apple Podcasts",
        body: "Couldn't load the latest episodes.",
      });
    } finally {
      setLatestLoading(false);
    }
  };

  const doInstallPlayer = async () => {
    setInstalling(true);
    setInstallError(null);
    setInstallProgress(0);
    try {
      const res = await installPlayer();
      if (!res.started && res.error) {
        setInstallError(res.error);
        setInstalling(false);
        return;
      }
      if (!res.started) {
        // Already installed (or already running) — refresh auth state.
        setInstalling(false);
        await refreshAuth();
        return;
      }
      // Poll until the install finishes or fails.
      const timer = setInterval(async () => {
        try {
          const st = await getPlayerStatus();
          setInstallProgress(st.progress);
          if (!st.downloading) {
            clearInterval(timer);
            setInstalling(false);
            if (st.error) {
              setInstallError(st.error);
            } else if (st.installed) {
              await refreshAuth();
              toaster.toast({
                title: "Apple Podcasts",
                body: "Player installed. You can sign in now.",
              });
            }
          }
        } catch {
          clearInterval(timer);
          setInstalling(false);
        }
      }, 2000);
    } catch {
      setInstalling(false);
      setInstallError("Couldn't start the player install.");
    }
  };

  const doSignIn = async () => {
    setSigningIn(true);
    setSignInNote("Opening the Apple sign-in window…");
    try {
      await startSignin();
      setSignInNote(
        "Sign in on the player window — scan the QR code with your iPhone and approve there (including 2FA), or type your password. Close it any time: Escape, the Close button, or Cancel below."
      );
      const timer = setInterval(async () => {
        try {
          const st = await getSigninStatus();
          if (st.signed_in) {
            clearInterval(timer);
            setSigningIn(false);
            setSignInNote(null);
            const a = await refreshAuth();
            if (a?.signed_in) {
              await loadLibrary(true);
              toaster.toast({
                title: "Apple Podcasts",
                body: "Signed in — your Library is loading.",
              });
            }
          } else if (!st.window_open) {
            // Window closed without a sign-in.
            clearInterval(timer);
            setSigningIn(false);
            setSignInNote(null);
          }
        } catch {
          clearInterval(timer);
          setSigningIn(false);
          setSignInNote(null);
        }
      }, 2000);
    } catch {
      setSigningIn(false);
      setSignInNote("Couldn't open the sign-in window. Try again.");
    }
  };

  const doCancelSignin = async () => {
    try {
      await cancelSignin();
    } catch {
      // The window may already be gone; either way the panel state resets.
    }
    setSigningIn(false);
    setSignInNote(null);
  };

  const doPanelSignin = async () => {
    setPanelBusy(true);
    setPanelError(null);
    try {
      const res = await panelSignin({
        email: panelEmail,
        password: panelPassword,
      });
      // Drop the password from the UI the moment the call returns.
      setPanelPassword("");
      if (res.step === "signedin") {
        setPanelStep("idle");
        setPanelCode("");
        const a = await refreshAuth();
        if (a?.signed_in) {
          await loadLibrary(true);
          toaster.toast({
            title: "Apple Podcasts",
            body: "Signed in — your Library is loading.",
          });
        }
      } else if (res.step === "2fa") {
        setPanelStep("2fa");
      } else {
        setPanelError(res.error ?? "Sign-in failed.");
      }
    } catch {
      setPanelPassword("");
      setPanelError("Couldn't reach the sign-in player.");
    } finally {
      setPanelBusy(false);
    }
  };

  const doPanelSubmit2fa = async () => {
    setPanelBusy(true);
    setPanelError(null);
    try {
      const res = await panelSubmit2fa({ code: panelCode });
      if (res.step === "signedin") {
        setPanelStep("idle");
        setPanelCode("");
        const a = await refreshAuth();
        if (a?.signed_in) {
          await loadLibrary(true);
          toaster.toast({
            title: "Apple Podcasts",
            body: "Signed in — your Library is loading.",
          });
        }
      } else if (res.step === "2fa") {
        setPanelError("That code wasn't accepted — try again.");
      } else {
        setPanelError(res.error ?? "Sign-in failed.");
        setPanelStep("idle");
      }
    } catch {
      setPanelError("Couldn't reach the sign-in player.");
    } finally {
      setPanelBusy(false);
    }
  };

  const doSignOut = async () => {
    try {
      await signOut();
      setAuth((prev) => (prev ? { ...prev, signed_in: false } : prev));
      await loadLibrary(false);
      setView("subs");
    } catch {
      toaster.toast({
        title: "Apple Podcasts",
        body: "Couldn't sign out.",
      });
    }
  };

  const episodeList = (
    eps: Episode[],
    showForPlay: PodcastShow | null,
    loading: boolean,
    emptyText: string
  ) => {
    if (eps.length === 0 && !loading) {
      return (
        <PanelSectionRow>
          <div style={{ fontSize: 14, opacity: 0.8 }}>{emptyText}</div>
        </PanelSectionRow>
      );
    }
    const fallbackShow: PodcastShow = showForPlay ?? {
      collectionId: 0,
      collectionName: "",
      artistName: "",
      artworkUrl100: "",
      feedUrl: "",
    };
    return (
      <>
        {eps.map((ep) => {
          const show = ep.show_id
            ? {
                ...fallbackShow,
                collectionId: Number(ep.show_id) || fallbackShow.collectionId,
                collectionName: ep.showTitle || fallbackShow.collectionName,
              }
            : fallbackShow;
          return (
            <EpisodeRow
              key={ep.ampId ?? ep.guid}
              episode={ep}
              show={show}
              resumeAt={ep.ampId ? resumeMap[ep.ampId] ?? 0 : 0}
              saved={!!ep.ampId && savedIds.has(ep.ampId)}
              onToggleSave={
                signedIn && ep.ampId ? () => toggleSave(ep) : null
              }
              signedIn={signedIn}
            />
          );
        })}
      </>
    );
  };

  return (
    <div>
      <PanelSection>
        <PanelSectionRow>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <ButtonItem
              layout="below"
              onClick={() => setView("subs")}
              disabled={view === "subs"}
            >
              {signedIn ? "Library" : "My Shows"}
            </ButtonItem>
            {signedIn && (
              <>
                <ButtonItem
                  layout="below"
                  onClick={openUpNext}
                  disabled={view === "upnext"}
                >
                  Up Next
                </ButtonItem>
                <ButtonItem
                  layout="below"
                  onClick={openLatest}
                  disabled={view === "latest"}
                >
                  Latest
                </ButtonItem>
              </>
            )}
            <ButtonItem
              layout="below"
              onClick={() => setView("search")}
              disabled={view === "search"}
            >
              Search
            </ButtonItem>
            {(view === "episodes" || view === "upnext" || view === "latest") &&
              currentShow && (
                <ButtonItem layout="below" onClick={() => setView("subs")}>
                  ← Back
                </ButtonItem>
              )}
          </div>
        </PanelSectionRow>
      </PanelSection>

      <PanelSection title="Apple ID">
        {signedIn ? (
          <PanelSectionRow>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                width: "100%",
              }}
            >
              <div style={{ flex: 1, fontSize: 14 }}>
                Signed in{auth?.storefront ? ` · ${auth.storefront}` : ""}
              </div>
              <ButtonItem layout="below" onClick={doSignOut}>
                Sign out
              </ButtonItem>
            </div>
          </PanelSectionRow>
        ) : (
          <>
            <PanelSectionRow>
              <div style={{ fontSize: 14, opacity: 0.8 }}>
                Sign in with your Apple ID to see your Library, Up Next, and
                listening position from your phone.
              </div>
            </PanelSectionRow>
            {!auth?.player_installed ? (
              <PanelSectionRow>
                <div style={{ width: "100%" }}>
                  <ButtonItem
                    layout="below"
                    onClick={doInstallPlayer}
                    disabled={installing}
                  >
                    {installing
                      ? `Installing player…${
                          installProgress !== null
                            ? ` ${Math.round(installProgress * 100)}%`
                            : ""
                        }`
                      : "Install Player"}
                  </ButtonItem>
                  <div style={{ fontSize: 12, opacity: 0.7, marginTop: 4 }}>
                    One-time download of the sign-in player.
                  </div>
                  {installError && (
                    <div style={{ color: "#ff6b6b", fontSize: 13, marginTop: 4 }}>
                      {installError}
                    </div>
                  )}
                </div>
              </PanelSectionRow>
            ) : (
              <>
                <PanelSectionRow>
                  <div style={{ width: "100%" }}>
                    <ButtonItem
                      layout="below"
                      onClick={doSignIn}
                      disabled={signingIn || panelBusy}
                    >
                      {signingIn
                        ? "Waiting for sign-in…"
                        : "Sign in with iPhone (QR)"}
                    </ButtonItem>
                    <div style={{ fontSize: 12, opacity: 0.7, marginTop: 4 }}>
                      Opens the Apple sign-in window — scan the QR code with
                      your iPhone and approve there, including 2FA. Nothing
                      is typed on the Deck.
                    </div>
                    {signInNote && (
                      <div style={{ fontSize: 13, opacity: 0.8, marginTop: 4 }}>
                        {signInNote}
                      </div>
                    )}
                    {signingIn && (
                      <div style={{ marginTop: 8 }}>
                        <ButtonItem layout="below" onClick={doCancelSignin}>
                          Cancel sign-in
                        </ButtonItem>
                      </div>
                    )}
                  </div>
                </PanelSectionRow>
                <PanelSectionRow>
                  <div style={{ width: "100%" }}>
                    <div
                      style={{ fontSize: 13, opacity: 0.8, marginBottom: 6 }}
                    >
                      Or sign in here with your Apple ID:
                    </div>
                    {panelStep === "2fa" ? (
                      <>
                        <TextField
                          label="Verification code"
                          value={panelCode}
                          onChange={(e) => setPanelCode(e.target.value)}
                          mustBeNumeric
                          disabled={panelBusy}
                        />
                        <div style={{ marginTop: 8 }}>
                          <ButtonItem
                            layout="below"
                            onClick={doPanelSubmit2fa}
                            disabled={panelBusy || panelCode.trim().length < 4}
                          >
                            {panelBusy ? "Verifying…" : "Verify code"}
                          </ButtonItem>
                        </div>
                        <div
                          style={{ fontSize: 12, opacity: 0.7, marginTop: 4 }}
                        >
                          Enter the 6-digit code from your trusted device.
                        </div>
                      </>
                    ) : (
                      <>
                        <TextField
                          label="Apple ID (email)"
                          value={panelEmail}
                          onChange={(e) => setPanelEmail(e.target.value)}
                          mustBeEmail
                          disabled={panelBusy}
                        />
                        <div style={{ marginTop: 8 }}>
                          <TextField
                            label="Password"
                            value={panelPassword}
                            onChange={(e) => setPanelPassword(e.target.value)}
                            bIsPassword
                            disabled={panelBusy}
                          />
                        </div>
                        <div style={{ marginTop: 8 }}>
                          <ButtonItem
                            layout="below"
                            onClick={doPanelSignin}
                            disabled={
                              panelBusy ||
                              !panelEmail.trim() ||
                              !panelPassword
                            }
                          >
                            {panelBusy ? "Signing in…" : "Sign in"}
                          </ButtonItem>
                        </div>
                        <div
                          style={{ fontSize: 12, opacity: 0.7, marginTop: 4 }}
                        >
                          Your password is only used to fill Apple&apos;s
                          sign-in form and is never stored.
                        </div>
                      </>
                    )}
                    {panelError && (
                      <div
                        style={{ color: "#ff6b6b", fontSize: 13, marginTop: 4 }}
                      >
                        {panelError}
                      </div>
                    )}
                  </div>
                </PanelSectionRow>
              </>
            )}
          </>
        )}
      </PanelSection>

      {view === "subs" && (
        <PanelSection
          title={signedIn ? "Library" : "My Shows"}
          spinner={subsLoading}
        >
          {subs.length === 0 && !subsLoading && (
            <PanelSectionRow>
              <div style={{ fontSize: 14, opacity: 0.8 }}>
                {signedIn
                  ? "No followed shows yet. Search for a podcast and follow it."
                  : "No shows yet. Search for a podcast and subscribe to add it here."}
              </div>
            </PanelSectionRow>
          )}
          {subs.map((show) => (
            <ShowRow
              key={show.id ?? show.collectionId}
              show={show}
              onOpen={() => openShow(show)}
              actionLabel={
                signedIn
                  ? "Unfollow"
                  : "Remove"
              }
              onAction={() => toggleFollow(show)}
            />
          ))}
        </PanelSection>
      )}

      {view === "search" && (
        <PanelSection title="Search Podcasts" spinner={searching}>
          <PanelSectionRow>
            <TextField
              label="Search Apple Podcasts"
              value={query}
              onChange={(e) => setQuery(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") doSearch();
              }}
            />
          </PanelSectionRow>
          <PanelSectionRow>
            <ButtonItem layout="below" onClick={doSearch} disabled={searching}>
              {searching ? "Searching…" : "Search"}
            </ButtonItem>
          </PanelSectionRow>
          {searchError && (
            <PanelSectionRow>
              <div style={{ color: "#ff6b6b", fontSize: 13 }}>
                {searchError}
              </div>
            </PanelSectionRow>
          )}
          {searchResults.map((show) => (
            <ShowRow
              key={show.id ?? show.collectionId}
              show={show}
              onOpen={() => openShow(show)}
              actionLabel={
                signedIn
                  ? isFollowed(show)
                    ? "Following ✓"
                    : "Follow"
                  : isFollowed(show)
                    ? "Added ✓"
                    : "Subscribe"
              }
              onAction={() => toggleFollow(show)}
            />
          ))}
        </PanelSection>
      )}

      {view === "episodes" && currentShow && (
        <PanelSection
          title={currentShow.collectionName}
          spinner={episodesLoading}
        >
          <PanelSectionRow>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              {currentShow.artworkUrl100 && (
                <img
                  src={currentShow.artworkUrl100}
                  alt=""
                  style={{ width: 72, height: 72, borderRadius: 8 }}
                />
              )}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 15 }}>
                  {currentShow.collectionName}
                </div>
                <div style={{ fontSize: 13, opacity: 0.75 }}>
                  {currentShow.artistName}
                </div>
                <div style={{ marginTop: 6 }}>
                  <button
                    onClick={() => toggleFollow(currentShow)}
                    style={{
                      padding: "8px 14px",
                      borderRadius: 6,
                      border: "none",
                      background: isFollowed(currentShow)
                        ? "#3a3f4a"
                        : "#1a9fff",
                      color: "#fff",
                      fontSize: 14,
                      cursor: "pointer",
                    }}
                  >
                    {signedIn
                      ? isFollowed(currentShow)
                        ? "Following ✓"
                        : "Follow"
                      : isFollowed(currentShow)
                        ? "Subscribed ✓"
                        : "Subscribe"}
                  </button>
                </div>
              </div>
            </div>
          </PanelSectionRow>
          {episodeList(
            episodes,
            episodeShow,
            episodesLoading,
            "No playable episodes found for this show."
          )}
        </PanelSection>
      )}

      {view === "upnext" && (
        <PanelSection title="Up Next" spinner={upNextLoading}>
          {episodeList(
            upNext,
            null,
            upNextLoading,
            "Nothing in your Up Next queue."
          )}
        </PanelSection>
      )}

      {view === "latest" && (
        <PanelSection title="Latest Episodes" spinner={latestLoading}>
          {episodeList(
            latest,
            null,
            latestLoading,
            "No new episodes from your shows."
          )}
        </PanelSection>
      )}

      <NowPlayingBar />
    </div>
  );
}

export default definePlugin(() => {
  console.log("Apple Podcasts plugin v2 initializing");

  return {
    name: "Apple Podcasts",
    titleView: <>Apple Podcasts</>,
    content: <Content />,
    icon: <FaPodcast />,
    onDismount() {
      console.log("Apple Podcasts plugin unloading");
    },
  };
});
