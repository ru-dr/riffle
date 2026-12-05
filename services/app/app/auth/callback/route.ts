// OAuth callback: check the state, swap the code for the user's token and seal their installations in the session.
// After an install GitHub may land here with installation_id, which says which one to open.
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { absolute, cookieOptions, sealSession } from "@/lib/auth";
import { config, currentUser, exchangeCode, missingConfig, userInstallations } from "@/lib/github";
import { sameState, SESSION_COOKIE, SESSION_SECONDS, STATE_COOKIE } from "@/lib/session";

export async function GET(request: NextRequest) {
  const c = config();
  if (missingConfig(c).length) return NextResponse.redirect(absolute("/?error=config"));
  const params = request.nextUrl.searchParams;
  const jar = await cookies();
  const expected = jar.get(STATE_COOKIE)?.value;
  jar.delete({ name: STATE_COOKIE, path: cookieOptions().path });
  const code = params.get("code");
  if (!code || !sameState(params.get("state"), expected)) return NextResponse.redirect(absolute("/?error=state"));

  try {
    const token = await exchangeCode(c, code);
    const [user, installations] = await Promise.all([currentUser(c, token), userInstallations(c, token)]);
    jar.set(
      SESSION_COOKIE,
      sealSession({ user, token, installations, expires: Math.floor(Date.now() / 1000) + SESSION_SECONDS }),
      cookieOptions(),
    );
    const installed = params.get("installation_id");
    const target = installed && installations.some((i) => i.id === installed) ? `/i/${installed}` : "/";
    return NextResponse.redirect(absolute(target));
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "github sign-in failed", error: String(e) }));
    return NextResponse.redirect(absolute("/?error=github"));
  }
}
