// Liveness, and the load balancer's health check (infra/k8s/platform/gateway/backend-policies.yaml).
// Never touches the database: a database outage must not take the page down (the queue page shows
// the error itself).
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ status: "ok" });
}
