export interface PodcastShow {
  /** AMP catalog id (string) — equals the iTunes collectionId for the same show. */
  id?: string;
  collectionId: number;
  collectionName: string;
  artistName: string;
  artworkUrl100: string;
  /** 600px artwork, derived from artworkUrl100 when present. */
  artworkUrl600?: string;
  feedUrl: string;
  trackCount?: number;
  description?: string;
  genreNames?: string[];
  subscriptionUrl?: string;
}

export interface Episode {
  /** AMP episode id (string) — present for episodes from the AMP backend. */
  ampId?: string;
  id?: string;
  title: string;
  pubDate: string;
  /** Duration as given in the feed, e.g. "1:23:45" or seconds. */
  duration: string;
  /** Duration in milliseconds (AMP episodes). */
  durationMs?: number;
  audioUrl: string;
  /** Preferred audio URL (AMP assetUrl); falls back to the RSS enclosure. */
  assetUrl?: string;
  description: string;
  guid: string;
  /** True when the episode is a paid / FairPlay subscriber-only episode. */
  isPaid?: boolean;
  showTitle?: string;
  show_id?: string;
  subscriptionUrl?: string | null;
  /** Seconds in, from cross-device position sync (0 = no resume point). */
  resumeSeconds?: number;
}

export interface NowPlaying {
  show: PodcastShow;
  episode: Episode;
}

/** Shape of one iTunes Search API podcast result (only the fields we use). */
export interface ITunesPodcastResult {
  collectionId: number;
  collectionName: string;
  artistName: string;
  artworkUrl100?: string;
  artworkUrl600?: string;
  feedUrl?: string;
  trackCount?: number;
}

export interface AuthStatus {
  signed_in: boolean;
  has_dev_token: boolean;
  storefront: string;
  player_installed: boolean;
  player_running: boolean;
}

export interface PlayerStatus {
  downloading: boolean;
  progress: number | null;
  error: string | null;
  installed: boolean;
  version: string | null;
  running: boolean;
}

export interface SigninStatus {
  signed_in: boolean;
  has_dev_token: boolean;
  player_ready: boolean;
  window_open: boolean;
}

export interface PanelSigninResult {
  step: "signedin" | "2fa" | "error";
  error?: string;
  codeInputCount?: number;
}

export function toShow(r: ITunesPodcastResult): PodcastShow {
  return {
    collectionId: r.collectionId,
    collectionName: r.collectionName,
    artistName: r.artistName,
    artworkUrl100: r.artworkUrl100 ?? "",
    artworkUrl600: r.artworkUrl600 ?? r.artworkUrl100?.replace("100x100bb", "600x600bb"),
    feedUrl: r.feedUrl ?? "",
    trackCount: r.trackCount,
  };
}

/** The backend's AMP parse already returns PodcastShow-shaped dicts. */
export function ampToShow(r: Record<string, unknown>): PodcastShow {
  return {
    id: String(r.id ?? r.collectionId ?? ""),
    collectionId: Number(r.collectionId ?? r.id ?? 0),
    collectionName: String(r.collectionName ?? ""),
    artistName: String(r.artistName ?? ""),
    artworkUrl100: String(r.artworkUrl100 ?? ""),
    artworkUrl600: String(r.artworkUrl600 ?? r.artworkUrl100 ?? ""),
    feedUrl: String(r.feedUrl ?? ""),
    trackCount: typeof r.trackCount === "number" ? r.trackCount : undefined,
    description: String(r.description ?? ""),
    genreNames: Array.isArray(r.genreNames) ? (r.genreNames as string[]) : [],
    subscriptionUrl: String(r.subscriptionUrl ?? ""),
  };
}

/** The backend's AMP parse already returns Episode-shaped dicts. */
export function ampToEpisode(r: Record<string, unknown>): Episode {
  const durationMs = typeof r.duration_ms === "number" ? r.duration_ms : 0;
  return {
    ampId: String(r.id ?? ""),
    id: String(r.id ?? ""),
    title: String(r.title ?? "Untitled episode"),
    pubDate: String(r.pubDate ?? ""),
    duration: String(r.duration ?? (durationMs ? String(Math.floor(durationMs / 1000)) : "")),
    durationMs,
    audioUrl: String(r.audioUrl ?? r.assetUrl ?? ""),
    assetUrl: String(r.assetUrl ?? r.audioUrl ?? ""),
    description: String(r.description ?? ""),
    guid: String(r.guid ?? r.id ?? ""),
    isPaid: r.is_paid === true,
    showTitle: String(r.show_title ?? ""),
    show_id: String(r.show_id ?? ""),
    subscriptionUrl:
      typeof r.subscriptionUrl === "string" ? r.subscriptionUrl : null,
  };
}

/** Parse an RSS feed document into episodes. Skips items with no audio. */
export function parseFeed(xml: string): Episode[] {
  const doc = new DOMParser().parseFromString(xml, "text/xml");
  const items = Array.from(doc.querySelectorAll("item"));
  const episodes: Episode[] = [];
  for (const item of items) {
    const enclosure = item.querySelector("enclosure");
    const audioUrl = enclosure?.getAttribute("url") ?? "";
    if (!audioUrl) continue;
    const text = (sel: string) =>
      item.querySelector(sel)?.textContent?.trim() ?? "";
    episodes.push({
      title: text("title") || "Untitled episode",
      pubDate: text("pubDate"),
      duration: text("duration") || text("itunes\\:duration"),
      audioUrl,
      description: text("description") || text("itunes\\:summary"),
      guid: text("guid") || audioUrl,
    });
  }
  return episodes;
}

/** "1:23:45", "23:45", "3720" -> seconds. Returns 0 when unparseable. */
export function durationToSeconds(raw: string): number {
  if (!raw) return 0;
  if (/^\d+$/.test(raw.trim())) return parseInt(raw.trim(), 10);
  const parts = raw.trim().split(":").map((p) => parseInt(p, 10));
  if (parts.some(isNaN)) return 0;
  let total = 0;
  for (const p of parts) total = total * 60 + p;
  return total;
}

export function formatSeconds(total: number): string {
  if (!isFinite(total) || total <= 0) return "0:00";
  total = Math.floor(total);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function formatDate(pubDate: string): string {
  if (!pubDate) return "";
  const d = new Date(pubDate);
  if (isNaN(d.getTime())) return pubDate;
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** Resume only beyond 30 seconds and before an episode's end. */
export function resumeSeconds(
  positionMs: number,
  completed: boolean,
  durationMs: number
): number {
  if (completed || positionMs <= 30_000) return 0;
  if (durationMs > 0 && positionMs >= durationMs) return 0;
  return positionMs / 1000;
}
