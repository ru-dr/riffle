// The live queue's client state, as a pure reducer: which PRs changed since the page was rendered, and how the page
// is listening. The page never reorders itself: the count only offers a refresh.

export type Transport = "connecting" | "live" | "polling" | "paused";
export type LiveKind = "opened" | "scored" | "closed";

export interface LiveState {
  /** "owner/repo#n" -> the latest kind of change seen for it since the last refresh. */
  changed: Record<string, LiveKind>;
  /** The polling fallback's count since the last refresh (it cannot name PRs). */
  polled: number;
  /** Something may have been missed (reconnect after a gap): offer a refresh without a count. */
  stale: boolean;
  transport: Transport;
  /** Failed connection attempts in a row; reset when the stream opens. */
  attempts: number;
}

export type LiveAction =
  | { type: "event"; repo: string; pr: number; kind: LiveKind }
  | { type: "resync" }
  | { type: "polled"; n: number }
  | { type: "open" }
  | { type: "error" }
  | { type: "hidden" }
  | { type: "visible" }
  | { type: "refreshed" };

/** Failed stream attempts after which the page polls instead. */
export const MAX_ATTEMPTS = 3;
export const POLL_MS = 60_000;

export const initialLive: LiveState = { changed: {}, polled: 0, stale: false, transport: "connecting", attempts: 0 };

export function liveReducer(s: LiveState, a: LiveAction): LiveState {
  switch (a.type) {
    case "event":
      return { ...s, changed: { ...s.changed, [`${a.repo}#${a.pr}`]: a.kind } };
    case "resync":
      return { ...s, stale: true };
    case "polled":
      return a.n === s.polled ? s : { ...s, polled: Math.max(0, a.n) };
    case "open":
      return { ...s, transport: "live", attempts: 0 };
    case "error": {
      const attempts = s.attempts + 1;
      return { ...s, attempts, transport: attempts >= MAX_ATTEMPTS ? "polling" : "connecting" };
    }
    case "hidden":
      return { ...s, transport: "paused" };
    case "visible":
      return { ...s, transport: s.attempts >= MAX_ATTEMPTS ? "polling" : "connecting" };
    case "refreshed":
      return { ...s, changed: {}, polled: 0, stale: false };
  }
}

/** How many updates to offer: PRs named by events, or the poll's count when that is larger. */
export function updates(s: LiveState): number {
  return Math.max(Object.keys(s.changed).length, s.polled);
}

/** Whether to show the refresh pill. */
export function hasUpdates(s: LiveState): boolean {
  return updates(s) > 0 || s.stale;
}

/** "1 update", "3 updates", or "Updates" when only a gap is known. */
export function updatesLabel(s: LiveState): string {
  const n = updates(s);
  return n === 0 ? "Updates" : `${n} ${n === 1 ? "update" : "updates"}`;
}

/** Delay before reconnect attempt n (0-based): 1 s, 2 s, 4 s ... up to 30 s, with up to 20% jitter. */
export function reconnectDelay(n: number, rand = Math.random): number {
  const base = Math.min(30_000, 1_000 * 2 ** n);
  return Math.round(base * (1 + 0.2 * rand()));
}
