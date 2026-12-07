// The live queue's polling fallback: how many PRs changed since the page was rendered. Cheap, ids only.
import { getSession } from "@/lib/auth";
import { isTenantId } from "@/lib/db";
import { queueChangesSince } from "@/lib/queries";
import { canSee } from "@/lib/session";

export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ installation: string }> }) {
  const { installation: id } = await params;
  const session = await getSession();
  if (!session) return new Response(null, { status: 401 });
  if (!isTenantId(id) || !canSee(session, id)) return new Response(null, { status: 404 });
  const raw = new URL(req.url).searchParams.get("since");
  const since = raw ? new Date(raw) : null;
  if (!since || Number.isNaN(since.getTime())) return Response.json({ error: "since is required" }, { status: 400 });
  try {
    return Response.json({ n: await queueChangesSince(id, since) }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ n: null }, { status: 503 });
  }
}
