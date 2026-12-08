// Start GitHub sign-in: a random state in a short-lived cookie, checked on the way back (CSRF). ?add=1 adds another
// account to those signed in here, so GitHub is asked to show its account picker.
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { absolute, cookieOptions } from "@/lib/auth";
import { authorizeUrl, config, missingConfig } from "@/lib/github";
import { newState, STATE_COOKIE } from "@/lib/session";

export async function GET(request: NextRequest) {
  const c = config();
  if (missingConfig(c).length) return NextResponse.redirect(absolute("/?error=config"));
  const state = newState();
  (await cookies()).set(STATE_COOKIE, state, cookieOptions(10 * 60));
  const selectAccount = request.nextUrl.searchParams.get("add") === "1";
  return NextResponse.redirect(authorizeUrl(c, state, { selectAccount }));
}
