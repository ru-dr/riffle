// What Riffle's services did with this PR's deliveries, from Loki (lib/activity.ts). Fails soft.
// The newest delivery is open; older ones fold to one line each, so the rail stays short.
import { Card, Empty } from "@/components/ui";
import { ACTIVITY_DAYS, queryActivity, type StepKind } from "@/lib/activity";
import { duration } from "@/lib/checks";
import { StateIcon } from "./ci-panel";

const SERVICE: Record<StepKind, string> = {
  webhook: "intake",
  mined: "pr-miner",
  scored: "scorer",
  check: "app-github",
  other: "",
};

const fmt = new Intl.DateTimeFormat("en-GB", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC" });

export async function ActivityPanel({ deliveryIds, prNumber }: { deliveryIds: string[]; prNumber: number }) {
  const r = await queryActivity(process.env.LOKI_URL, deliveryIds, { prNumber });
  return (
    <Card title="Activity" aside={`last ${ACTIVITY_DAYS} days · UTC`} id="activity">
      {!r.ok ? (
        <Empty>Activity unavailable{r.reason === "not_configured" ? ": no log store is configured." : ": the log store did not answer."}</Empty>
      ) : r.timelines.length === 0 ? (
        <Empty>No log lines for this PR in the last {ACTIVITY_DAYS} days.</Empty>
      ) : (
        <ol className="divide-y">
          {r.timelines.map((t, n) => (
            <li key={t.deliveryId}>
              <details open={n === 0}>
                <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-[12px] text-grey hover:bg-wash">
                  <svg viewBox="0 0 6 10" className="chev h-2.5 w-1.5 shrink-0 transition-transform" aria-hidden>
                    <path d="M1 1l4 4-4 4" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  </svg>
                  <span className="min-w-0 flex-1 truncate font-mono" title="Delivery id">
                    {t.deliveryId}
                  </span>
                  <span className="tabular shrink-0">
                    {t.steps.length} {t.steps.length === 1 ? "step" : "steps"} · {duration(t.totalMs)}
                  </span>
                </summary>
                <ol className="relative mx-4 mb-3 ml-6 space-y-2.5 border-l pl-4">
                  {t.steps.map((s, i) => (
                    <li key={i} className="relative">
                      <span className="absolute -left-[1.5rem] top-0.5 rounded-full bg-surface">
                        <StateIcon state={s.level === "info" ? "info" : s.level} />
                      </span>
                      <p className="text-[13px] font-medium text-ink">{s.title}</p>
                      <p className="text-[12px] text-grey">
                        <span className="font-mono">{s.service || SERVICE[s.kind]}</span>
                        {" · "}
                        <time dateTime={s.at.toISOString()}>{fmt.format(s.at)}</time>
                        {s.sincePrevMs !== null && <span className="tabular"> · +{duration(s.sincePrevMs)}</span>}
                        {s.detail && <span className="block truncate">{s.detail}</span>}
                      </p>
                    </li>
                  ))}
                </ol>
              </details>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}
