// The live queue's event stream (server-sent events) for one installation the session may see. Ids only; the page
// decides when to re-read. 503 when the database cannot be listened to, so the page polls instead (fail open).
import { getSession } from "@/lib/auth";
import { isTenantId } from "@/lib/db";
import { HEARTBEAT_MS, hub, sse } from "@/lib/live";
import { canSee } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ installation: string }> }) {
  const { installation: id } = await params;
  const session = await getSession();
  if (!session) return new Response(null, { status: 401 });
  if (!isTenantId(id) || !canSee(session, id)) return new Response(null, { status: 404 });

  const enc = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (s: string) => {
        try {
          controller.enqueue(enc.encode(s));
        } catch {
          cleanup();
        }
      };
      let sub: Awaited<ReturnType<ReturnType<typeof hub>["subscribe"]>>;
      try {
        sub = await hub().subscribe(id, (e) => send(e.kind === "resync" ? sse("resync", {}) : sse("queue", { repo: e.repo, pr: e.pr, kind: e.kind })));
      } catch {
        controller.close();
        return;
      }
      if (!sub.ok) {
        sub.unsubscribe();
        send(sse("unavailable", {}));
        controller.close();
        return;
      }
      const beat = setInterval(() => send(": heartbeat\n\n"), HEARTBEAT_MS);
      let done = false;
      cleanup = () => {
        if (done) return;
        done = true;
        clearInterval(beat);
        sub.unsubscribe();
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      req.signal.addEventListener("abort", cleanup);
      send(`retry: 5000\n${sse("ready", {})}`);
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
