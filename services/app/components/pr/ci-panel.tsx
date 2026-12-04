// CI on the PR's head commit: GitHub check runs and commit statuses, Riffle's own check first.
// Compact for the side rail: a bar of the states, then what needs attention (Riffle's check,
// failures, running), with passed checks and skipped ones folded into their own disclosures.
import { Card, Empty } from "@/components/ui";
import { CI_LABEL, ciItems, duration, summarise, type CiItem, type CiState } from "@/lib/checks";
import { config } from "@/lib/github";
import { getCi } from "@/lib/pulls";

/** Passed checks stay open when there are this few of them; more fold away. */
const OPEN_PASSED = 3;

const SEGMENT: Partial<Record<CiState, string>> = {
  failure: "bg-alert",
  action_required: "bg-warn",
  pending: "bg-warn/60",
  cancelled: "bg-grey/60",
  success: "bg-clean",
  neutral: "bg-nowhere",
  skipped: "bg-wash",
};

export async function CiPanel({ token, repo, sha, prUrl }: { token: string; repo: string; sha: string; prUrl: string }) {
  const ci = await getCi(token, repo, sha);
  const items = ciItems(ci.runs ?? [], ci.statuses ?? [], { riffleSlug: config().appSlug || undefined });
  const sum = summarise(items);
  const unreadable = ci.runs === null && ci.statuses === null;
  const passed = items.filter((i) => !i.riffle && (i.state === "success" || i.state === "neutral"));
  const skipped = items.filter((i) => !i.riffle && i.state === "skipped");
  const attention = items.filter((i) => !passed.includes(i) && !skipped.includes(i));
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
        <>
          <div className="flex h-1.5 gap-px overflow-hidden" aria-hidden>
            {(Object.keys(SEGMENT) as CiState[]).map((st) =>
              sum.counts[st] ? <span key={st} className={SEGMENT[st]} style={{ flexGrow: sum.counts[st] }} /> : null,
            )}
          </div>
          {attention.length > 0 && (
            <ul className="divide-y">
              {attention.map((i) => (
                <CheckRow key={i.key} i={i} />
              ))}
            </ul>
          )}
          {passed.length > 0 && (
            <Group label={`${passed.length} passed`} state="success" open={passed.length <= OPEN_PASSED} first={attention.length === 0}>
              {passed.map((i) => (
                <CheckRow key={i.key} i={i} />
              ))}
            </Group>
          )}
          {skipped.length > 0 && (
            <Group label={`${skipped.length} skipped`} state="skipped" open={false} first={attention.length + passed.length === 0}>
              {skipped.map((i) => (
                <CheckRow key={i.key} i={i} />
              ))}
            </Group>
          )}
        </>
      )}
    </Card>
  );
}

function Group({
  label,
  state,
  open,
  first,
  children,
}: {
  label: string;
  state: CiState;
  open: boolean;
  first: boolean;
  children: React.ReactNode;
}) {
  return (
    <details open={open} className={first ? "" : "border-t"}>
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2 text-[12.5px] text-nickel hover:bg-wash">
        <svg viewBox="0 0 6 10" className="chev h-2.5 w-1.5 shrink-0 text-grey transition-transform" aria-hidden>
          <path d="M1 1l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
        <StateIcon state={state} />
        {label}
      </summary>
      <ul className="divide-y border-t">{children}</ul>
    </details>
  );
}

function CheckRow({ i }: { i: CiItem }) {
  return (
    <li className={`flex items-center gap-2.5 px-4 py-2 text-[13px] ${i.riffle ? "bg-accent-wash" : ""}`}>
      <StateIcon state={i.state} />
      <div className="min-w-0 flex-1">
        <p className="flex min-w-0 items-center gap-2">
          <span className="truncate font-medium text-ink">
            {i.url ? (
              <a href={i.url} className="hover:underline">
                {i.name}
              </a>
            ) : (
              i.name
            )}
          </span>
          {i.riffle && <span className="shrink-0 rounded-full border border-accent/30 px-1.5 text-[11px] text-accent">this app</span>}
        </p>
        {(i.detail || i.state !== "success") && (
          <p className="truncate text-[12px] text-grey" title={i.detail ?? undefined}>
            {CI_LABEL[i.state]}
            {i.detail && ` · ${i.detail}`}
            {i.source !== "status" && !i.riffle && ` · ${i.source}`}
          </p>
        )}
      </div>
      <span className="tabular shrink-0 text-[12px] text-grey">{i.state === "skipped" ? "–" : duration(i.durationMs)}</span>
    </li>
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
