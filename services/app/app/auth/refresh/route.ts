// List the user's installations again, then go back to `next`. A dead token means signing in again.
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { absolute, cookieOptions, getJar, jarMaxAge, sealJar } from "@/lib/auth";
import { config, ownInstallations } from "@/lib/github";
import { activeAccount, replaceActive, safeNext, SESSION_COOKIE } from "@/lib/session";

export async function GET(request: NextRequest) {
  const back = safeNext(request.nextUrl.searchParams.get("next"));
  const jar = await getJar();
  const session = activeAccount(jar);
  if (!jar || !session) return NextResponse.redirect(absolute("/auth/login"));
  try {
    const installations = await ownInstallations(config(), session.token, session.user.login);
    const updated = replaceActive(jar, { ...session, installations });
    (await cookies()).set(SESSION_COOKIE, sealJar(updated), cookieOptions(jarMaxAge(updated)));
    return NextResponse.redirect(absolute(back));
  } catch {
    return NextResponse.redirect(absolute("/auth/login"));
  }
}
