// Sign out: POST only, so a link or an image elsewhere cannot sign the user out.
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { absolute, cookieOptions } from "@/lib/auth";
import { SESSION_COOKIE } from "@/lib/session";

export async function POST() {
  (await cookies()).delete({ name: SESSION_COOKIE, path: cookieOptions().path });
  return NextResponse.redirect(absolute("/"), 303);
}
