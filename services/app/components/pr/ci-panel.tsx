// CI on the PR's head commit: GitHub check runs and commit statuses, Riffle's own check first.
import { Card, Empty } from "@/components/ui";
import { CI_LABEL, ciItems, duration, summarise, type CiState } from "@/lib/checks";
import { config } from "@/lib/github";
import { getCi } from "@/lib/pulls";

export async function CiPanel({ token, repo, sha, prUrl }: { token: string; repo: string; sha: string; prUrl: string }) {
  const ci = await getCi(token, repo, sha);
  const items = ciItems(ci.runs ?? [], ci.statuses ?? [], { riffleSlug: config().appSlug || undefined });
  const sum = summarise(items);
  const unreadable = ci.runs === null && ci.statuses === null;
  const aside =
    sum.overall === "none" ? null : (
      <span className="flex items-center gap-1.5">
        <StateIcon state={sum.overall === "failure" ? "failure" : sum.overall === "pending" ? "pending" : "success"} />
        {[
          sum.counts.failure && `${sum.counts.failure} failed`,
          sum.counts.pending && `${sum.counts.pending} running`,
          sum.counts.success && `${sum.counts.success} passed`,
        ]
          .filter(Boolean)
          .join(", ")}
      </span>
    );
  return (
    <Card title={<>Checks <span className="font-mono text-[12px] font-normal text-grey">{sha.slice(0, 7)}</span></>} aside={aside} id="checks">
      {unreadable ? (
        <Empty>
          {ci.failed.includes(403)
            ? "The Riffle App cannot read checks here yet (it needs Checks and Commit statuses: read)."
            : "GitHub did not answer."}{" "}
          <a href={`${prUrl}/checks`} className="text-accent hover:underline">
            View on GitHub
          </a>
        </Empty>
      ) : items.length === 0 ? (
        <Empty>No checks have reported on this commit.</Empty>
      ) : (
        <ul className="divide-y">
          {items.map((i) => (
            <li key={i.key} className={`flex items-center gap-3 px-4 py-2.5 text-[13px] ${i.riffle ? "bg-accent-wash" : ""}`}>
              <StateIcon state={i.state} />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-ink">
                  {i.url ? (
                    <a href={i.url} className="hover:underline">
                      {i.name}
                    </a>
                  ) : (
                    i.name
                  )}
                  {i.riffle && <span className="ml-2 rounded-full border border-accent/30 px-1.5 text-[11px] font-normal text-accent">this app</span>}
                </p>
                <p className="truncate text-[12px] text-grey">
                  {CI_LABEL[i.state]}
                  {i.detail && ` · ${i.detail}`}
                  {i.source !== "status" && !i.riffle && ` · ${i.source}`}
                </p>
              </div>
              <span className="tabular shrink-0 text-[12px] text-grey">{i.state === "skipped" ? "–" : duration(i.durationMs)}</span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

export function StateIcon({ state }: { state: CiState | "warning" | "info" | "error" }) {
  const common = "h-4 w-4 shrink-0";
  switch (state) {
    case "success":
      return (
        <svg viewBox="0 0 16 16" className={`${common} text-accent`} role="img" aria-label="Passed">
          <circle cx="8" cy="8" r="7" fill="currentColor" opacity=".14" />
          <path d="M4.8 8.2l2.1 2.1 4.3-4.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "failure":
    case "error":
      return (
        <svg viewBox="0 0 16 16" className={`${common} text-alert`} role="img" aria-label="Failed">
          <circle cx="8" cy="8" r="7" fill="currentColor" opacity=".14" />
          <path d="M5.5 5.5l5 5m0-5l-5 5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case "pending":
      return (
        <svg viewBox="0 0 16 16" className={`${common} text-warn`} role="img" aria-label="Running">
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.6" opacity=".25" />
          <path d="M8 2a6 6 0 016 6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" className="origin-center motion-safe:animate-spin" />
        </svg>
      );
    case "action_required":
    case "warning":
      return (
        <svg viewBox="0 0 16 16" className={`${common} text-warn`} role="img" aria-label="Needs attention">
          <circle cx="8" cy="8" r="7" fill="currentColor" opacity=".14" />
          <path d="M8 4.5v4.2M8 11.2v.1" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        </svg>
      );
    case "info":
      return (
        <svg viewBox="0 0 16 16" className={`${common} text-accent`} role="img" aria-label="Done">
          <circle cx="8" cy="8" r="3.5" fill="currentColor" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 16 16" className={`${common} text-grey`} role="img" aria-label={CI_LABEL[state as CiState] ?? state}>
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M5.5 8h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
  }
}
