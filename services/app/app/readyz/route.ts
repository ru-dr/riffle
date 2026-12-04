// Readiness: the server is up and configured. Missing settings are reported, not fatal, so a
// half-configured pod still serves the sign-in page that says what is missing.
import { config, missingConfig } from "@/lib/github";

export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ status: "ok", missing: missingConfig(config()) });
}
