// The GitHub App's "Setup URL": GitHub sends the user here after installing (or changing) the App,
// with ?installation_id=<id>&setup_action=install|update. The installation itself reaches Riffle as
// a webhook (intake → installation-events → the app-installations worker, worker/ and the service
// README); this page only refreshes the user's list and opens the new installation, which shows
// "setting up" until its tenants row and first scores exist.
import { NextResponse, type NextRequest } from "next/server";
import { absolute, getSession } from "@/lib/auth";
import { isTenantId } from "@/lib/db";

export async function GET(request: NextRequest) {
  const id = request.nextUrl.searchParams.get("installation_id");
  const next = isTenantId(id) ? `/i/${id}?welcome=1` : "/";
  if (!(await getSession())) return NextResponse.redirect(absolute("/auth/login"));
  return NextResponse.redirect(absolute(`/auth/refresh?next=${encodeURIComponent(next)}`));
}
