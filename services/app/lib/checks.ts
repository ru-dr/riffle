// The PR head commit's CI: GitHub check runs and commit statuses mapped to one list of states.
// Pure, so it is tested without GitHub (tests/checks.test.ts).

/** One entry of GET /repos/{o}/{r}/commits/{sha}/check-runs (the fields the page uses). */
export interface CheckRun {
  id: number;
  name: string;
  status: "queued" | "in_progress" | "completed" | "waiting" | "requested" | "pending";
  conclusion:
    | "success"
    | "failure"
    | "neutral"
    | "cancelled"
    | "skipped"
    | "timed_out"
    | "action_required"
    | "stale"
    | "startup_failure"
    | null;
  started_at: string | null;
  completed_at: string | null;
  html_url: string | null;
  details_url?: string | null;
  app: { slug?: string; name?: string } | null;
  output?: { title?: string | null; summary?: string | null } | null;
}

/** One entry of GET /repos/{o}/{r}/commits/{sha}/status (`statuses`: the latest per context). */
export interface CommitStatus {
  context: string;
  state: "error" | "failure" | "pending" | "success";
  description: string | null;
  target_url: string | null;
  created_at: string;
  updated_at: string;
}

export type CiState = "failure" | "action_required" | "pending" | "cancelled" | "success" | "neutral" | "skipped";

export const CI_LABEL: Record<CiState, string> = {
  failure: "Failed",
  action_required: "Action required",
  pending: "Running",
  cancelled: "Cancelled",
  success: "Passed",
  neutral: "Neutral",
  skipped: "Skipped",
};

/** Display order: what needs attention first. */
const ORDER: CiState[] = ["failure", "action_required", "pending", "cancelled", "success", "neutral", "skipped"];

export function checkRunState(r: Pick<CheckRun, "status" | "conclusion">): CiState {
  if (r.status !== "completed") return "pending";
  switch (r.conclusion) {
    case "success":
      return "success";
    case "failure":
    case "timed_out":
    case "startup_failure":
      return "failure";
    case "cancelled":
      return "cancelled";
    case "skipped":
      return "skipped";
    case "action_required":
      return "action_required";
    case "neutral":
    case "stale":
      return "neutral";
    default:
      return "pending";
  }
}

export function statusState(s: Pick<CommitStatus, "state">): CiState {
  if (s.state === "success") return "success";
  if (s.state === "pending") return "pending";
  return "failure"; // error and failure
}

export interface CiItem {
  key: string;
  name: string;
  /** The GitHub App that posted a check run, or "status" for a commit status. */
  source: string;
  state: CiState;
  detail: string | null;
  url: string | null;
  startedAt: Date | null;
  /** Completed: start to finish; still running: start to now; unknown: null. */
  durationMs: number | null;
  /** Riffle's own check run ("Riffle"), shown first. */
  riffle: boolean;
}

const date = (s: string | null | undefined) => (s ? new Date(s) : null);

/**
 * Check runs and statuses as one list: the latest run per name (re-runs replace older ones),
 * Riffle's own check first, then by state (failures first) and name.
 */
export function ciItems(
  runs: CheckRun[],
  statuses: CommitStatus[],
  opts: { now?: Date; riffleName?: string; riffleSlug?: string } = {},
): CiItem[] {
  const now = opts.now ?? new Date();
  const riffleName = opts.riffleName ?? "Riffle";
  const latest = new Map<string, CheckRun>();
  for (const r of runs) {
    const k = `${r.app?.slug ?? ""}\0${r.name}`;
    const seen = latest.get(k);
    if (!seen || r.id > seen.id) latest.set(k, r);
  }
  const items: CiItem[] = [...latest.values()].map((r) => {
    const start = date(r.started_at);
    const end = date(r.completed_at) ?? (r.status === "completed" ? null : now);
    return {
      key: `run-${r.id}`,
      name: r.name,
      source: r.app?.name ?? r.app?.slug ?? "check",
      state: checkRunState(r),
      detail: r.output?.title || null,
      url: r.html_url ?? r.details_url ?? null,
      startedAt: start,
      durationMs: start && end ? Math.max(0, end.getTime() - start.getTime()) : null,
      riffle: r.name === riffleName && (!opts.riffleSlug || !r.app?.slug || r.app.slug === opts.riffleSlug),
    };
  });
  for (const s of statuses) {
    const start = date(s.created_at);
    const end = s.state === "pending" ? now : date(s.updated_at);
    items.push({
      key: `status-${s.context}`,
      name: s.context,
      source: "status",
      state: statusState(s),
      detail: s.description || null,
      url: s.target_url || null,
      startedAt: start,
      durationMs: start && end && end > start ? end.getTime() - start.getTime() : null,
      riffle: false,
    });
  }
  return items.sort(
    (a, b) =>
      Number(b.riffle) - Number(a.riffle) ||
      ORDER.indexOf(a.state) - ORDER.indexOf(b.state) ||
      a.name.localeCompare(b.name),
  );
}

export interface CiSummary {
  total: number;
  counts: Partial<Record<CiState, number>>;
  /** failure if anything failed, pending if anything runs, success otherwise; none when there is no CI. */
  overall: "failure" | "pending" | "success" | "none";
}

export function summarise(items: CiItem[]): CiSummary {
  const counts: Partial<Record<CiState, number>> = {};
  for (const i of items) counts[i.state] = (counts[i.state] ?? 0) + 1;
  const overall =
    items.length === 0
      ? "none"
      : counts.failure || counts.action_required
        ? "failure"
        : counts.pending
          ? "pending"
          : "success";
  return { total: items.length, counts, overall };
}

/** 950 → "<1s", 45_000 → "45s", 192_000 → "3m 12s", 3_840_000 → "1h 4m". */
export function duration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "–";
  if (ms < 1000) return ms <= 0 ? "0s" : "<1s";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}
