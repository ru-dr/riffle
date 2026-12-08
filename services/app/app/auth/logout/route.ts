// Sign out: POST only, so a link or an image elsewhere cannot sign the user out. Signs out the account in use;
// another account signed in on this browser takes over. all=1 signs every account out.
import { cookies } from "next/headers";
import { NextResponse, type NextRequest } from "next/server";
import { absolute, cookieOptions, getJar, jarMaxAge, sealJar } from "@/lib/auth";
import { SESSION_COOKIE, signOutActive } from "@/lib/session";

export async function POST(request: NextRequest) {
  const form = await request.formData().catch(() => null);
  const jar = await cookies();
  const rest = form?.get("all") === "1" ? null : signOutActive(await getJar());
  if (rest) jar.set(SESSION_COOKIE, sealJar(rest), cookieOptions(jarMaxAge(rest)));
  else jar.delete({ name: SESSION_COOKIE, path: cookieOptions().path });
  return NextResponse.redirect(absolute("/"), 303);
}
