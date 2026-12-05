// Liveness and load-balancer health check. Never touches the database, so a database outage does not take
// the page down.
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ status: "ok" });
}
