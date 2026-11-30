// "Auto" screen-share tuning: start sharp (Text), drop to smooth (Video/motion) when the
// link can't keep up, or when fast-moving content is being encoded in software, and go
// back once neither holds. Pure logic, no React or WebRTC, so
// it can be tested on its own (see the decision table in stepAuto).
import type { Tuning } from "./capture";

/** Slow link this long → switch to motion. */
export const TO_MOTION_AFTER_MS = 7000;
/** Healthy link this long → back to text. Much longer than the way down, so it can't flap. */
export const TO_TEXT_AFTER_MS = 20000;
/** Below this the picture looks choppy. */
export const LOW_FPS = 12;

/** Captured frames/s at or above this, held, means moving content (game, video). */
export const BUSY_CAPTURE_FPS = 20;

export interface LinkSample {
  /** The encoder says the network is what's holding quality back. */
  bandwidthLimited: boolean;
  fps: number;
  /** Frames/s the screen capture delivers: high only when the picture keeps changing. */
  captured: number | null;
  /** The encoder runs on the CPU (no "(hw)" in the summary). */
  software: boolean;
}

/**
 * Busy picture on a software encoder: 1080p of a game or video makes the CPU encoder fall
 * behind, so the viewer gets a handful of frames a second (LOG 2026-12-01: 7-8fps at
 * 1080p vs 20fps at 720p on the same PC and game). Text and documents rarely change, so
 * their capture rate stays low and they keep 1080p.
 */
export function busySoftware(sample: LinkSample): boolean {
  return sample.software && sample.captured !== null && sample.captured >= BUSY_CAPTURE_FPS;
}

/** Reads the sender's video summary line ("1920×1080 · 4fps · H264 · … · limited by bandwidth"). */
export function parseVideoSummary(summary: string | null): LinkSample | null {
  if (!summary) return null;
  const fps = /(\d+)fps/.exec(summary);
  if (!fps) return null;
  const captured = /captured (\d+)fps/.exec(summary);
  const encoder = /encoder (\S+)( \(hw\))?/.exec(summary);
  return {
    fps: Number(fps[1]),
    bandwidthLimited: summary.includes("limited by bandwidth"),
    captured: captured ? Number(captured[1]) : null,
    // Unknown encoder (stats not in yet) counts as hardware: don't act on a guess.
    software: !!encoder && !encoder[2],
  };
}

export interface AutoState {
  tuning: Tuning;
  /** When the current "should switch" streak began; null when there is none. */
  since: number | null;
}

/**
 * One step of the decision. In text: (bandwidth-limited AND choppy) OR busy picture on a
 * software encoder, for TO_MOTION_AFTER_MS → motion (a static screen also has low fps,
 * but isn't bandwidth-limited). In motion: neither, for TO_TEXT_AFTER_MS → text. Any sample that breaks the streak
 * restarts the clock.
 */
export function stepAuto(state: AutoState, sample: LinkSample | null, now: number): AutoState {
  const wantsSwitch =
    sample !== null &&
    (state.tuning === "text"
      ? (sample.bandwidthLimited && sample.fps < LOW_FPS) || busySoftware(sample)
      : !sample.bandwidthLimited && !busySoftware(sample));
  if (!wantsSwitch) return state.since === null ? state : { ...state, since: null };
  const since = state.since ?? now;
  const hold = state.tuning === "text" ? TO_MOTION_AFTER_MS : TO_TEXT_AFTER_MS;
  if (now - since >= hold) return { tuning: state.tuning === "text" ? "motion" : "text", since: null };
  return since === state.since ? state : { ...state, since };
}
