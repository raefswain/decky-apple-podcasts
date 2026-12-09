import { Episode, NowPlaying, PodcastShow } from "./types";

/**
 * Position-sync adapter, wired by the UI to the backend's get/put_position
 * callables. Only used for AMP episodes (ones with an ampId); RSS episodes
 * and anonymous mode skip sync entirely.
 */
export interface PositionSyncAdapter {
  /** Remote resume point in seconds (0 = none). */
  readPosition(episodeId: string): Promise<number>;
  /** Write current position. `completed` marks the episode played. */
  writePosition(
    episodeId: string,
    positionMs: number,
    durationMs: number,
    completed: boolean,
    force: boolean
  ): Promise<void>;
}

const SYNC_TICK_MS = 30_000;

/**
 * Module-level audio player.
 *
 * The Decky frontend unmounts a plugin's QAM panel when the Quick Access
 * Menu closes, which would destroy any <audio> element rendered by React
 * and stop playback. This manager owns a single `Audio` object at module
 * scope instead: the module stays loaded in the Steam client for as long
 * as Steam runs, so playback keeps going while a game is running and the
 * QAM is closed. The panel UI subscribes to it and re-renders on state
 * changes when it is open.
 *
 * Position sync (v2): when a position-sync adapter is set, playing an AMP
 * episode resumes from the cross-device position (past 30s), and the
 * position is written back every 30s while playing, on pause, and on end.
 */
class AudioManager {
  private audio: HTMLAudioElement;
  private listeners = new Set<() => void>();
  private syncAdapter: PositionSyncAdapter | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;

  nowPlaying: NowPlaying | null = null;
  isPlaying = false;
  currentTime = 0;
  duration = 0;
  error: string | null = null;

  constructor() {
    this.audio = new Audio();
    this.audio.preload = "metadata";
    this.audio.addEventListener("timeupdate", () => {
      this.currentTime = this.audio.currentTime;
      this.duration = this.audio.duration || this.duration;
      this.emit();
    });
    this.audio.addEventListener("loadedmetadata", () => {
      this.duration = this.audio.duration || 0;
      this.emit();
    });
    this.audio.addEventListener("play", () => {
      this.isPlaying = true;
      this.error = null;
      this.emit();
    });
    this.audio.addEventListener("pause", () => {
      this.isPlaying = false;
      this.emit();
      this.writeSync(false, true);
    });
    this.audio.addEventListener("ended", () => {
      this.isPlaying = false;
      this.currentTime = 0;
      this.emit();
      this.writeSync(true, true);
    });
    this.audio.addEventListener("error", () => {
      this.isPlaying = false;
      this.error = "Couldn't play this episode's audio.";
      this.emit();
    });
  }

  setPositionSync(adapter: PositionSyncAdapter | null) {
    this.syncAdapter = adapter;
  }

  private episodeMs(): number {
    return Math.floor((this.audio.duration || this.duration || 0) * 1000);
  }

  private startSyncTimer() {
    this.stopSyncTimer();
    if (!this.syncAdapter) return;
    this.syncTimer = setInterval(() => {
      if (this.isPlaying) this.writeSync(false, false);
    }, SYNC_TICK_MS);
  }

  private stopSyncTimer() {
    if (this.syncTimer !== null) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  private writeSync(completed: boolean, force: boolean) {
    const adapter = this.syncAdapter;
    const ep = this.nowPlaying?.episode;
    if (!adapter || !ep?.ampId) return;
    const positionMs = Math.floor(this.audio.currentTime * 1000);
    const durationMs = this.episodeMs();
    adapter
      .writePosition(ep.ampId, positionMs, durationMs, completed, force)
      .catch(() => {});
  }

  play(show: PodcastShow, episode: Episode) {
    // Paid / FairPlay episodes are listed but never playable here.
    if (episode.isPaid) {
      this.error = "Subscriber-only episode — listen in Apple Podcasts.";
      this.emit();
      return;
    }
    const sameEpisode =
      this.nowPlaying?.episode.guid === episode.guid &&
      this.nowPlaying?.show.collectionId === show.collectionId;
    if (sameEpisode && this.audio.src) {
      // Resume the episode already loaded.
      this.audio.play().catch(() => {});
      return;
    }
    this.stopSyncTimer();
    this.nowPlaying = { show, episode };
    this.currentTime = 0;
    this.duration = episode.durationMs ? episode.durationMs / 1000 : 0;
    this.error = null;
    this.audio.src = episode.audioUrl;
    this.audio.play().catch(() => {
      this.error = "Couldn't play this episode's audio.";
      this.emit();
    });
    // Resume from the cross-device position, when there is one.
    if (this.syncAdapter && episode.ampId) {
      const ampId = episode.ampId;
      this.syncAdapter
        .readPosition(ampId)
        .then((seconds) => {
          if (
            seconds > 0 &&
            this.nowPlaying?.episode.ampId === ampId &&
            isFinite(seconds)
          ) {
            this.audio.currentTime = seconds;
            this.currentTime = seconds;
            this.emit();
          }
        })
        .catch(() => {});
      this.startSyncTimer();
    }
    this.emit();
  }

  toggle() {
    if (!this.nowPlaying) return;
    if (this.audio.paused) {
      this.audio.play().catch(() => {});
    } else {
      this.audio.pause();
    }
  }

  seek(seconds: number) {
    if (!this.nowPlaying || !isFinite(seconds)) return;
    this.audio.currentTime = Math.max(0, Math.min(seconds, this.duration || seconds));
    this.currentTime = this.audio.currentTime;
    this.emit();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit() {
    for (const fn of this.listeners) fn();
  }
}

export const audioManager = new AudioManager();
