// Where a new installation is on its way to a ranked queue. Pure, so it is tested
// (tests/onboarding.test.ts) apart from the page.
import type { Overview } from "./queries";

export type Stage =
  /** No tenants row yet: the installation event has not been processed (or the worker is not running). */
  | "registering"
  /** The App was suspended on GitHub: nothing new is scored. */
  | "suspended"
  /** The App was uninstalled; the data is deleted after the grace period (ADR 0032). */
  | "deleting"
  /** Registered, but no PR has been scored yet: the queue fills as PRs are opened or pushed. */
  | "waiting"
  | "ready";

export function stage(o: Pick<Overview, "tenant" | "repos" | "scores">): Stage {
  if (!o.tenant) return "registering";
  if (o.tenant.status === "suspended") return "suspended";
  if (o.tenant.status === "deleting") return "deleting";
  return o.scores > 0 ? "ready" : "waiting";
}
