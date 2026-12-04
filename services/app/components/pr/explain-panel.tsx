// "Why it ranks here": this score's own numbers first (rank, band and where the PR stands in its
// repository, the three outcome chances), then what moved the score (ExplanationSlot: the inputs
// with the biggest parts, the plain-words summary and the attribution graph, ADR 0034/0035), and a
// one-line footer with the model. How the rank is computed sits behind a disclosure, as one line
// with this score's numbers.
import { ExplanationSlot } from "@/components/explanation-slot";
import { Band, Card } from "@/components/ui";
import { bandContext, n2, parseModelVersion, rankTerms, RECENT_DAYS, RECENT_LIMIT, REWORK_WEIGHT, riskTerms } from "@/lib/explain";
import { bandPeers } from "@/lib/queries";
import { isRanked, MODE_LABEL, UNRANKED_LABEL, type Score } from "@/lib/ranking";
import { readStored } from "@/lib/settings";
import { DEFAULTS, type RankingSettings } from "@/lib/settings-model";

const pct0 = (f: number) => `${Math.round(f * 100)}%`;

function ago(d: Date): string {
  const s = Math.max(0, (Date.now() - new Date(d).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

export async function ExplainPanel({ tenantId, s }: { tenantId: string; s: Score }) {
  const ranked = isRanked(s);
  const risk = s.rank_mode === "risk_first" ? riskTerms(s) : null;
  const terms = risk ? null : rankTerms(s);
  const model = parseModelVersion(s.model_version);
  let peers: number[] | null = null;
  let bands: RankingSettings = DEFAULTS;
  if (ranked) {
    try {
      [peers, bands] = await Promise.all([
        bandPeers(tenantId, s, RECENT_DAYS, RECENT_LIMIT),
        readStored(tenantId).then((x) => x.settings, () => DEFAULTS),
      ]);
    } catch {
      peers = null;
    }
  }
  const ctx = peers && s.rank_score !== null ? bandContext(s.rank_score, peers, bands) : null;
  const hasP = s.p_lands_clean !== null && s.p_lands_after_rework !== null && s.p_goes_nowhere !== null;

  const formula = risk
    ? `rank = p(merged) ${n2(risk.merge)} × p(breaks after merge) ${risk.bad === null ? "–" : n2(risk.bad)} = ${n2(s.rank_score ?? 0)}`
    : terms
      ? `rank = lands clean ${n2(terms.clean)} + ${REWORK_WEIGHT} × after rework ${n2(s.p_lands_after_rework ?? 0)} = ${n2(s.rank_score ?? terms.total)}`
      : null;

  return (
    <Card title="Why it ranks here" aside={s.rank_mode ? MODE_LABEL[s.rank_mode] : undefined} id="explain">
      <div className="grid gap-px bg-stroke @3xl:grid-cols-[minmax(10rem,auto)_1fr_1fr]">
        {/* Rank and band */}
        <div className="flex items-center gap-4 bg-surface px-4 py-4">
          <div>
            <p className="text-[11.5px] font-medium uppercase tracking-wider text-grey">Rank</p>
            <p className="tabular brand-text text-[34px] font-semibold leading-none">
              {s.rank_score !== null ? n2(s.rank_score) : "–"}
            </p>
          </div>
          <div className="min-w-0">{ranked ? <Band band={s.rank_band} /> : <span className="text-[13px] text-grey">Unranked</span>}</div>
        </div>

        {/* Where it stands in the repository */}
        <div className="bg-surface px-4 py-4 text-[13px]">
          <p className="mb-1.5 text-[11.5px] font-medium uppercase tracking-wider text-grey">In this repository</p>
          {!ranked ? (
            <p className="text-nickel">
              {s.unranked_reason ? UNRANKED_LABEL[s.unranked_reason] : "Not ranked"}. It stays in the queue.
            </p>
          ) : ctx && ctx.fractionAbove !== null ? (
            <>
              <p className="text-ink">
                Higher than <span className="tabular font-semibold">{pct0(1 - ctx.fractionAbove)}</span> of{" "}
                <span className="tabular">{ctx.compared}</span> PRs from the last {RECENT_DAYS} days
              </p>
              <Percentile above={ctx.fractionAbove} senior={bands.seniorTop} review={bands.reviewTop} />
            </>
          ) : ctx ? (
            <>
              <p className="text-ink">
                <span className="tabular font-semibold">
                  {ctx.compared}/{bands.minScored}
                </span>{" "}
                PRs scored, bands start at {bands.minScored}
              </p>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-wash" aria-hidden>
                <span className="block h-full bg-grey" style={{ width: `${Math.min(100, (ctx.compared / bands.minScored) * 100)}%` }} />
              </div>
              <p className="mt-1.5 text-[12px] text-grey">Until then every PR is standard.</p>
            </>
          ) : (
            <p className="text-grey">Repository comparison unavailable.</p>
          )}
        </div>

        {/* The model's three outcome chances */}
        <div className="bg-surface px-4 py-4 text-[13px]">
          <p className="mb-1.5 text-[11.5px] font-medium uppercase tracking-wider text-grey">Predicted outcome</p>
          {hasP ? (
            <>
              <div className="flex h-1.5 overflow-hidden rounded-full bg-wash" aria-hidden>
                <span className="bg-clean" style={{ width: `${s.p_lands_clean! * 100}%` }} />
                <span className="bg-rework" style={{ width: `${s.p_lands_after_rework! * 100}%` }} />
                <span className="bg-nowhere" style={{ width: `${s.p_goes_nowhere! * 100}%` }} />
              </div>
              <dl className="tabular mt-2 grid grid-cols-3 gap-2">
                <Outcome dot="bg-clean" label="Lands clean" p={s.p_lands_clean!} />
                <Outcome dot="bg-rework" label="After rework" p={s.p_lands_after_rework!} />
                <Outcome dot="bg-nowhere" label="Goes nowhere" p={s.p_goes_nowhere!} />
              </dl>
            </>
          ) : (
            <p className="text-grey">No prediction for this score.</p>
          )}
        </div>
      </div>

      <ExplanationSlot
        scoreDeliveryId={s.delivery_id}
        tenantId={tenantId}
        fallback={
          ranked ? (
            <div className="border-t px-4 py-3.5 text-[13px] text-grey">
              {s.explanation ?? "Score drivers were not recorded for this score. They appear after the next push or /riffle rescore."}
            </div>
          ) : null
        }
      />

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t px-4 py-2.5 text-[12px] text-grey">
        {model ? (
          <span>
            {model.scope === "repo" ? "Repository model" : model.scope === "global" ? "Global model" : model.name}
            {model.version && ` v${model.version}`}
            {model.bundle === "new_repos" ? " · unseen-repo calibration" : model.bundle === "seen_repos" ? " · fitted on this repo" : ""}
            {s.miner_version && ` · miner ${s.miner_version}`}
          </span>
        ) : (
          <span>No model</span>
        )}
        <span aria-hidden>·</span>
        <span>scored {ago(s.scored_at)}</span>
        {formula && (
          <details className="group ml-auto">
            <summary className="cursor-pointer list-none text-nickel hover:text-ink">
              How the rank is computed <span className="inline-block transition-transform group-open:rotate-90">›</span>
            </summary>
            <p className="tabular mt-1.5 font-mono text-[11.5px] text-nickel">{formula}</p>
          </details>
        )}
      </div>
    </Card>
  );
}

function Outcome({ dot, label, p }: { dot: string; label: string; p: number }) {
  return (
    <div className="min-w-0">
      <dt className="flex items-center gap-1.5 truncate text-[11.5px] text-grey">
        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} aria-hidden />
        {label}
      </dt>
      <dd className="text-[15px] font-semibold text-ink">{pct0(p)}</dd>
    </div>
  );
}

/** Where the PR sits among the repo's recent PRs, with the band cut-offs marked (right = highest). */
function Percentile({ above, senior, review }: { above: number; senior: number; review: number }) {
  const at = Math.min(100, Math.max(0, (1 - above) * 100));
  return (
    <div className="relative mt-3 mb-1" aria-hidden>
      <div className="flex h-1.5 overflow-hidden rounded-full">
        <span className="bg-grey/30" style={{ width: `${(1 - review) * 100}%` }} />
        <span className="bg-warn/60" style={{ width: `${(review - senior) * 100}%` }} />
        <span className="bg-alert/70" style={{ width: `${senior * 100}%` }} />
      </div>
      <span className="absolute -top-1 h-3.5 w-0.5 -translate-x-1/2 rounded bg-ink" style={{ left: `${at}%` }} />
      <div className="tabular mt-1 flex justify-between text-[10.5px] text-grey">
        <span>standard</span>
        <span>review first · top {pct0(review)}</span>
        <span>senior · top {pct0(senior)}</span>
      </div>
    </div>
  );
}
