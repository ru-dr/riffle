// The GitHub App's Setup URL: after an install, refresh the user's installations and open the new one.
import { NextResponse, type NextRequest } from "next/server";
import { absolute, getSession } from "@/lib/auth";
import { isTenantId } from "@/lib/db";

export async function GET(request: NextRequest) {
  const id = request.nextUrl.searchParams.get("installation_id");
  const next = isTenantId(id) ? `/i/${id}?welcome=1` : "/";
  if (!(await getSession())) return NextResponse.redirect(absolute("/auth/login"));
  return NextResponse.redirect(absolute(`/auth/refresh?next=${encodeURIComponent(next)}`));
}
