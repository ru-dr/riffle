"use client";
// The live queue's pill: "3 updates · Show" above the queue when PRs changed since the page was rendered. Clicking
// re-reads the page in place (same view, page and search); nothing moves until then. Listens with server-sent
// events, reconnects with backoff, falls back to polling a count every minute, and pauses while the tab is hidden.
import { RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useReducer, useRef, useTransition } from "react";
import { BASE_PATH } from "@/lib/base-path";
import { hasUpdates, initialLive, liveReducer, POLL_MS, reconnectDelay, updatesLabel } from "@/lib/live-reducer";

export function LiveQueue({ installation, renderedAt }: { installation: string; renderedAt: string }) {
  const router = useRouter();
  const [state, dispatch] = useReducer(liveReducer, initialLive);
  const [pending, startTransition] = useTransition();
  const since = useRef(renderedAt);
  useEffect(() => {
    since.current = renderedAt;
  }, [renderedAt]);

  const transport = state.transport;
  const attempts = state.attempts;

  // The stream, while visible and not polling.
  useEffect(() => {
    if (transport !== "connecting" && transport !== "live") return;
    if (typeof EventSource === "undefined") {
      dispatch({ type: "error" });
      return;
    }
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const connect = () => {
      es = new EventSource(`${BASE_PATH}/i/${installation}/events`);
      es.addEventListener("ready", () => dispatch({ type: "open" }));
      es.addEventListener("queue", (m) => {
        try {
          const d = JSON.parse((m as MessageEvent).data);
          if (typeof d.repo === "string" && typeof d.pr === "number") dispatch({ type: "event", repo: d.repo, pr: d.pr, kind: d.kind });
        } catch {
          // ignore a malformed event
        }
      });
      es.addEventListener("resync", () => dispatch({ type: "resync" }));
      es.onerror = () => {
        es?.close();
        es = null;
        dispatch({ type: "error" });
      };
    };
    if (attempts === 0) connect();
    else retry = setTimeout(connect, reconnectDelay(attempts - 1));
    return () => {
      if (retry) clearTimeout(retry);
      es?.close();
    };
    // Reconnect on each failed attempt; an open stream keeps attempts at 0 and stays put.
  }, [installation, transport === "polling" || transport === "paused" ? transport : "stream", attempts]); // eslint-disable-line react-hooks/exhaustive-deps

  // The polling fallback, and one catch-up poll whenever the tab comes back.
  const poll = useCallback(async () => {
    try {
      const r = await fetch(`${BASE_PATH}/i/${installation}/events/count?since=${encodeURIComponent(since.current)}`, { cache: "no-store" });
      if (!r.ok) return;
      const { n } = (await r.json()) as { n: number | null };
      if (typeof n === "number") dispatch({ type: "polled", n });
    } catch {
      // offline: try again next time
    }
  }, [installation]);
  useEffect(() => {
    if (transport !== "polling") return;
    void poll();
    const t = setInterval(poll, POLL_MS);
    return () => clearInterval(t);
  }, [transport, poll]);

  useEffect(() => {
    const onVis = () => {
      if (document.hidden) dispatch({ type: "hidden" });
      else {
        dispatch({ type: "visible" });
        void poll();
      }
    };
    if (document.hidden) dispatch({ type: "hidden" });
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [poll]);

  const show = () => {
    startTransition(() => {
      router.refresh();
      dispatch({ type: "refreshed" });
    });
  };

  const visible = hasUpdates(state);
  return (
    <div className="pointer-events-none sticky top-16 z-30 -mb-2 flex h-0 justify-center" aria-live="polite">
      {visible && (
        <button
          type="button"
          onClick={show}
          disabled={pending}
          className="shadow-pop pointer-events-auto -translate-y-1 inline-flex h-7 items-center gap-1.5 rounded-full border bg-surface px-3 text-xs font-medium text-ink transition-colors hover:bg-wash disabled:opacity-70"
        >
          <RefreshCw className={`size-3.5 text-accent ${pending ? "motion-safe:animate-spin" : ""}`} aria-hidden />
          {updatesLabel(state)}
          <span className="text-grey" aria-hidden>
            ·
          </span>
          <span className="text-accent">Show</span>
        </button>
      )}
    </div>
  );
}
