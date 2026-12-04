// List the user's installations again (after installing the App on another account, or being added
// to an org), then go back to `next`. A dead token means signing in again.
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { absolute, cookieOptions, getSession, sealSession } from "@/lib/auth";
import { config, userInstallations } from "@/lib/github";
import { safeNext, SESSION_COOKIE } from "@/lib/session";

export async function GET(request: NextRequest) {
  const next = safeNext(request.nextUrl.searchParams.get("next"));
  const session = await getSession();
  if (!session) return NextResponse.redirect(absolute("/auth/login"));
  try {
    const installations = await userInstallations(config(), session.token);
    const remaining = session.expires - Math.floor(Date.now() / 1000);
    (await cookies()).set(SESSION_COOKIE, sealSession({ ...session, installations }), cookieOptions(remaining));
    return NextResponse.redirect(absolute(next));
  } catch {
    return NextResponse.redirect(absolute("/auth/login"));
  }
}
