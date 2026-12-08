// Switch to another account signed in on this browser: POST only (form fields `to`, the user id, and `next`), so a
// link elsewhere cannot change which account is in use. An account not signed in here changes nothing.
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { absolute, cookieOptions, getJar, jarMaxAge, sealJar } from "@/lib/auth";
import { safeNext, SESSION_COOKIE, switchTo } from "@/lib/session";

export async function POST(request: NextRequest) {
  const form = await request.formData().catch(() => null);
  const to = Number(form?.get("to"));
  const next = switchTo(await getJar(), to);
  if (!next) return NextResponse.redirect(absolute("/"), 303);
  (await cookies()).set(SESSION_COOKIE, sealJar(next), cookieOptions(jarMaxAge(next)));
  return NextResponse.redirect(absolute(safeNext(String(form?.get("next") ?? "/"))), 303);
}
