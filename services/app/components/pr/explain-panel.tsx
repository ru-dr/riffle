// "How this score was computed": the scorer's rule (lib/explain.ts) with this score's own numbers,
// the band's cut-offs against the repo's other PRs, and which model made it. The per-feature
// reasons (and the optional AI summary) come through ExplanationSlot (ADR 0034); when a score has
// none, the slot renders the placeholder below instead.
import { ExplanationSlot } from "@/components/explanation-slot";
import { Band, BAND_HINT, Card, Legend } from "@/components/ui";
import {
  bandContext,
  n2,
  parseModelVersion,
  rankTerms,
  RECENT_DAYS,
  RECENT_LIMIT,
  REWORK_WEIGHT,
  riskTerms,
} from "@/lib/explain";
import { bandPeers } from "@/lib/queries";
import { isRanked, MODE_LABEL, UNRANKED_LABEL, type Score } from "@/lib/ranking";
import { readStored } from "@/lib/settings";
import { DEFAULTS, type RankingSettings } from "@/lib/settings-model";

const pct = (f: number) => `${Math.round(f * 1000) / 10}%`;

export async function ExplainPanel({ tenantId, s }: { tenantId: string; s: Score }) {
  const risk = s.rank_mode === "risk_first" ? riskTerms(s) : null;
  const terms = risk ? null : rankTerms(s);
  const model = parseModelVersion(s.model_version);
  let peers: number[] | null = null;
  // The band cut-offs in force now (Settings, ADR 0036); the defaults when none are saved or unreadable.
  let bands: RankingSettings = DEFAULTS;
  if (isRanked(s) && (s.rank_mode === "merge_first" || s.rank_mode === "risk_first")) {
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

  return (
    <Card title="How this score was computed" aside={s.rank_mode ? MODE_LABEL[s.rank_mode] : undefined} id="explain">
      <div className="grid gap-px bg-stroke @4xl:grid-cols-3">
        {/* 1. The model's three probabilities */}
        <Step n={1} title="The model predicts three outcomes">
          {s.p_lands_clean !== null && s.p_lands_after_rework !== null && s.p_goes_nowhere !== null ? (
            <>
              <div className="flex h-2.5 overflow-hidden rounded-full bg-wash" aria-hidden>
                <span className="bg-clean" style={{ width: `${s.p_lands_clean * 100}%` }} />
                <span className="bg-rework" style={{ width: `${s.p_lands_after_rework * 100}%` }} />
                <span className="bg-nowhere" style={{ width: `${s.p_goes_nowhere * 100}%` }} />
              </div>
              <div className="mt-2.5 text-[13px]">
                <Legend clean={s.p_lands_clean} rework={s.p_lands_after_rework} nowhere={s.p_goes_nowhere} />
              </div>
            </>
          ) : (
            <p>Not predicted: {s.unranked_reason ? UNRANKED_LABEL[s.unranked_reason].toLowerCase() : "no model ran"}.</p>
          )}
        </Step>

        {/* 2. Rank score */}
        <Step n={2} title={risk ? "They make the rank, riskiest first" : "Two of them make the rank"}>
          {risk ? (
            <>
              <div className="overflow-x-auto rounded-md bg-wash px-3 py-2 font-mono text-[12px] leading-6 text-nickel">
                <p className="whitespace-nowrap">rank = p(merged)·p(breaks | merged)</p>
                <p className="whitespace-nowrap">
                  {"     "}= {n2(risk.merge)}·{risk.bad === null ? "–" : n2(risk.bad)}
                </p>
                <p className="whitespace-pre">
                  {"     "}={" "}
                  <span className="rounded bg-ink px-1.5 py-0.5 font-semibold text-bg">{n2(s.rank_score ?? 0)}</span>
                </p>
              </div>
              <p className="mt-2">
                Riskiest first: p(merged) is p(clean) + p(rework); p(breaks) is the model&apos;s chance that, once merged,
                the PR is reverted or needs a hotfix. A PR likely to merge and break something scores highest.
              </p>
            </>
          ) : terms ? (
            <>
              <RankEquation clean={terms.clean} rework={terms.rework} total={s.rank_score ?? terms.total} />
              <p className="mt-3 text-[13px] text-nickel">
                Landing clean counts in full; landing after rework counts {REWORK_WEIGHT * 100}% as much.
                &ldquo;Goes nowhere&rdquo; adds nothing, so the rank runs from 0 to 1.
              </p>
            </>
          ) : (
            <p>No rank: this PR stays in the queue unranked (Riffle fails open).</p>
          )}
        </Step>

        {/* 3. Band */}
        <Step n={3} title="The rank against this repository sets the band">
          {isRanked(s) ? (
            <>
              <p className="mb-2">
                <Band band={s.rank_band} />
              </p>
              {ctx && ctx.fractionAbove !== null ? (
                <p>
                  {ctx.above} of the {ctx.compared} other PRs scored in the {RECENT_DAYS} days before ranked higher (
                  {Math.round(ctx.fractionAbove * 100)}%). With the current settings: top {pct(bands.seniorTop)}, senior review;
                  top {pct(bands.reviewTop)}, review first; the rest, standard.
                </p>
              ) : ctx ? (
                <p>
                  Only {ctx.compared} other {ctx.compared === 1 ? "PR was" : "PRs were"} scored in this repository in the{" "}
                  {RECENT_DAYS} days before; bands start at {bands.minScored}, so every PR is standard until then.
                </p>
              ) : (
                <p>{s.rank_band ? BAND_HINT[s.rank_band] : ""}.</p>
              )}
              {ctx && s.rank_band && ctx.band !== s.rank_band && (
                <p className="mt-1.5 text-[12px] text-grey">
                  Recomputed now this gives {ctx.band.replace(/_/g, " ")}: scores of the same moment can differ slightly, and
                  the band settings may have changed since. The band shown is the one the scorer stored.
                </p>
              )}
            </>
          ) : (
            <p>No band without a rank.</p>
          )}
        </Step>
      </div>

      <div className="grid gap-4 border-t px-4 py-4 text-[13px] leading-6 text-nickel @2xl:grid-cols-2">
        <div>
          <h3 className="mb-1 text-[12px] font-medium uppercase tracking-wider text-grey">Model</h3>
          {model ? (
            <>
              <p>
                <code className="font-mono text-[12.5px] text-ink">{s.model_version}</code>
                {s.miner_version && <span className="text-grey"> · features from miner {s.miner_version}</span>}
              </p>
              <p className="mt-1">
                {model.scope === "repo"
                  ? "This repository's own model: the global model trained further on its closed PRs."
                  : model.scope === "global"
                    ? "The global model, used because this repository has no model of its own yet."
                    : "A model from the registry."}{" "}
                {model.bundle === "new_repos"
                  ? "Its new_repos variant is calibrated on repositories it never saw in training, so it does not assume it knows this one."
                  : model.bundle === "seen_repos"
                    ? "Its seen_repos variant is fitted on this repository's own history."
                    : ""}
              </p>
            </>
          ) : (
            <p>No model scored this PR.</p>
          )}
        </div>
        <div>
          <h3 className="mb-1 text-[12px] font-medium uppercase tracking-wider text-grey">What the model reads</h3>
          <p>
            The miner&apos;s features of this PR at its head commit (size, files, tests, commits and more), plus history
            features: how earlier PRs of this repository and author ended, counting only PRs closed before this one
            opened, so nothing from the future leaks in. Settings never change what the model sees, only the order and
            bands.
          </p>
        </div>
      </div>

      <ExplanationSlot
        scoreDeliveryId={s.delivery_id}
        tenantId={tenantId}
        fallback={
          <div className="border-t px-4 py-4">
            <h3 className="mb-2 text-[12px] font-medium uppercase tracking-wider text-grey">Top reasons for this PR</h3>
            {s.explanation ? (
              <p className="text-[13px] leading-6 text-nickel">{s.explanation}</p>
            ) : (
              <div className="flex items-start gap-3 rounded-md border border-dashed px-3 py-3 text-[13px] text-grey">
                <span className="mt-0.5 flex gap-1" aria-hidden>
                  <span className="skeleton h-2 w-8" style={{ animation: "none" }} />
                  <span className="skeleton h-2 w-5" style={{ animation: "none" }} />
                </span>
                <span>
                  No reasons are written for this score. The scorer writes the features that moved a PR&apos;s rank
                  most, and how every input added up to it, for each ranked score; unranked scores, and scores from
                  before reasons existed, have none. The rank does not depend on them.
                </span>
              </div>
            )}
          </div>
        }
      />
    </Card>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <div className="bg-surface px-4 py-4">
      <p className="mb-2.5 flex items-center gap-2 text-[13px] font-semibold text-ink">
        <span className="tabular flex h-5 w-5 items-center justify-center rounded-full border text-[11px] text-grey">{n}</span>
        {title}
      </p>
      <div className="text-[13px] leading-6 text-nickel">{children}</div>
    </div>
  );
}

/** The rank as a sum the reader can follow: two weighted terms, the result, and a bar of the two parts. */
function RankEquation({ clean, rework, total }: { clean: number; rework: number; total: number }) {
  const part = REWORK_WEIGHT * rework;
  const term = (label: string, value: string, sub: string, dot: string) => (
    <div className="min-w-0 flex-1 rounded-md border bg-bg px-3 py-2">
      <p className="flex items-center gap-1.5 text-[11.5px] text-grey">
        <span className={`h-2 w-2 shrink-0 rounded-full ${dot}`} aria-hidden />
        <span className="truncate">{label}</span>
      </p>
      <p className="tabular mt-0.5 text-lg font-semibold text-ink">{value}</p>
      <p className="tabular text-[11.5px] text-grey">{sub}</p>
    </div>
  );
  const op = (c: string) => (
    <span className="shrink-0 self-center px-0.5 text-lg font-light text-grey" aria-hidden>
      {c}
    </span>
  );
  return (
    <div role="group" aria-label={`Rank ${total.toFixed(2)} = ${clean.toFixed(2)} + ${REWORK_WEIGHT} × ${rework.toFixed(2)}`}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-stretch">
        {term("Lands clean", clean.toFixed(2), "counts in full", "bg-clean")}
        {op("+")}
        {term("After rework", part.toFixed(2), `${REWORK_WEIGHT} × ${rework.toFixed(2)}`, "bg-rework")}
        {op("=")}
        <div className="brand-ring flex min-w-[7rem] flex-col justify-center rounded-md px-3 py-2">
          <p className="text-[11.5px] text-grey">Rank</p>
          <p className="tabular brand-text text-2xl font-semibold">{total.toFixed(2)}</p>
        </div>
      </div>
      <div className="mt-3 flex h-2 overflow-hidden rounded-full bg-wash" aria-hidden>
        <span className="bg-clean" style={{ width: `${Math.min(100, clean * 100)}%` }} />
        <span className="bg-rework" style={{ width: `${Math.min(100, part * 100)}%` }} />
      </div>
      <div className="tabular mt-1 flex justify-between text-[11px] text-grey" aria-hidden>
        <span>0</span>
        <span>1</span>
      </div>
    </div>
  );
}
