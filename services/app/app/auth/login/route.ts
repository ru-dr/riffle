// Start GitHub sign-in: a random state in a short-lived cookie, checked on the way back (CSRF).
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { absolute, cookieOptions } from "@/lib/auth";
import { authorizeUrl, config, missingConfig } from "@/lib/github";
import { newState, STATE_COOKIE } from "@/lib/session";

export async function GET() {
  const c = config();
  if (missingConfig(c).length) return NextResponse.redirect(absolute("/?error=config"));
  const state = newState();
  (await cookies()).set(STATE_COOKIE, state, cookieOptions(10 * 60));
  return NextResponse.redirect(authorizeUrl(c, state));
}
