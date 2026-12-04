// Why this PR ranks where it does, for the PR page: the attribution graph (ADR 0035) with a summary in
// plain words under it, then the score's top reasons (SHAP, written by the scorer). The summary is
// one sentence built from the numbers alone; when the installation opted in (tenants.ai_review), an
// "Ask AI" button asks the explainer for the optional AI summary (ADR 0034, on demand since ADR 0038),
// which then shows instead, with "Regenerate". Nothing is sent to an LLM unless someone clicks. Dashboard only, never on GitHub (ADR 0020). A server
// component: it reads explanations through withTenant.
// It renders the lower sections of "How this score was computed" (components/pr/explain-panel.tsx).
// If there is no explanation, or it cannot be read, it renders `fallback` (nothing by default): the
// rank stands without it. A score from before the attribution existed shows its reasons only.
import type { ReactNode } from "react";
import { AskAi } from "@/components/pr/ask-ai";
import { AttributionGraph } from "@/components/pr/attribution";
import { getSession } from "@/lib/auth";
import { plainSentence } from "@/lib/attribution";
import { explanationFor, findExplanation, type Explanation, type Reason } from "@/lib/explanations";
import { canSee } from "@/lib/session";

export async function ExplanationSlot({
  scoreDeliveryId,
  tenantId,
  fallback = null,
}: {
  scoreDeliveryId: string;
  tenantId?: string;
  fallback?: ReactNode;
}) {
  let explanation: Explanation | null = null;
  try {
    const session = await getSession();
    if (!session) return fallback;
    if (tenantId) {
      if (!canSee(session, tenantId)) return fallback;
      explanation = await explanationFor(tenantId, scoreDeliveryId);
    } else {
      explanation = await findExplanation(
        session.installations.map((i) => i.id),
        scoreDeliveryId,
      );
    }
  } catch (e) {
    console.error(
      JSON.stringify({ level: "warn", msg: "explanation read failed", delivery_id: scoreDeliveryId, error: String(e) }),
    );
    return fallback;
  }
  if (!explanation || explanation.reasons.length === 0) return fallback;
  const a = explanation.attribution;

  return (
    <>
      {(a || explanation.ai_review) && (
        <div className="border-t px-4 pt-4">
          <Summary explanation={explanation} />
        </div>
      )}

      <div className="px-4 py-4">
        <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-[12px] font-medium uppercase tracking-wider text-grey">What moved the score</h3>
          {a && (
            <p className="tabular text-[12px] text-grey">
              typical PR <span className="text-nickel">{a.base.rank.toFixed(2)}</span> → this PR{" "}
              <span className="font-semibold text-ink">{a.final.rank.toFixed(2)}</span>
            </p>
          )}
        </div>
        {a ? (
          <Drivers a={a} />
        ) : (
          <ul className="space-y-2">
            {explanation.reasons.map((r) => (
              <ReasonLine key={r.feature} reason={r} />
            ))}
          </ul>
        )}
      </div>

      {a && (
        <details className="group border-t">
          <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 text-[12px] font-medium uppercase tracking-wider text-grey hover:text-ink">
            All {a.n_features} inputs, as a graph
            <span className="text-[14px] transition-transform group-open:rotate-90" aria-hidden>›</span>
          </summary>
          <div className="px-4 pb-4">
            <AttributionGraph a={a} modelVersion={explanation.model_version} />
          </div>
        </details>
      )}
    </>
  );
}

/** The inputs with the biggest parts of the rank: name, this PR's value, and a signed bar of the part. */
function Drivers({ a }: { a: NonNullable<Explanation["attribution"]> }) {
  const rows = a.features.slice(0, 8);
  const restRank = a.other.rank + a.blend.rank + a.features.slice(8).reduce((t, f) => t + f.rank, 0);
  const max = Math.max(1e-6, ...rows.map((f) => Math.abs(f.rank)), Math.abs(restRank));
  const Row = ({ label, value, rank, muted }: { label: string; value?: string; rank: number; muted?: boolean }) => {
    const up = rank >= 0;
    return (
      <li className="grid grid-cols-[minmax(0,1.3fr)_minmax(0,0.7fr)_minmax(8rem,1.4fr)_3.5rem] items-center gap-3 py-1.5 text-[13px]">
        <span className={`truncate ${muted ? "text-grey" : "text-ink"}`} title={label}>
          {label}
        </span>
        <span className="tabular truncate font-mono text-[12px] text-nickel" title={value}>
          {value ?? ""}
        </span>
        <span className="relative h-2" aria-hidden>
          <span className="absolute -inset-y-[3px] left-1/2 w-px bg-stroke" />
          <span
            className={`absolute inset-y-0 rounded-sm ${up ? "left-1/2 bg-clean" : "right-1/2 bg-alert"} ${muted ? "opacity-40" : ""}`}
            style={{ width: `${(Math.abs(rank) / max) * 50}%` }}
          />
        </span>
        <span className={`tabular text-right font-mono text-[12px] ${up ? "text-clean" : "text-alert"} ${muted ? "opacity-60" : ""}`}>
          {up ? "+" : "−"}
          {Math.abs(rank).toFixed(3)}
        </span>
      </li>
    );
  };
  return (
    <ul className="divide-y divide-stroke/60" aria-label="Inputs that moved the rank, largest first">
      {rows.map((f) => (
        <Row key={f.feature} label={f.label} value={f.display} rank={f.rank} />
      ))}
      <Row label={`${a.n_features - rows.length} other inputs`} rank={restRank} muted />
    </ul>
  );
}

/**
 * The plain-words summary under the graph: the AI one when someone asked for it, else a sentence from
 * the numbers. With ai_review off there is no button, and a summary stored earlier is not shown.
 */
function Summary({ explanation }: { explanation: Explanation }) {
  const offered = explanation.ai_review && explanation.tenant_id !== "";
  const ai = offered ? explanation.ai : null;
  const a = explanation.attribution;
  return (
    <section
      aria-label="In plain words"
      className="rounded-lg border border-transparent px-4 py-3.5"
      style={{
        background:
          "linear-gradient(var(--color-surface), var(--color-surface)) padding-box, linear-gradient(120deg, #27187E, #758BFD, #AEB8FE) border-box",
      }}
    >
      <h4 className="flex flex-wrap items-center gap-2 text-[11.5px] font-semibold uppercase tracking-[0.08em] text-[#3f4fcf] dark:text-[#AEB8FE]">
        <span aria-hidden>✦</span> In plain words
        <span className="rounded-full border px-2 py-px text-[10.5px] font-medium normal-case tracking-normal text-grey">
          {ai ? "AI summary · on request" : "From the numbers above · no AI"}
        </span>
      </h4>
      {ai ? (
        <>
          <p className="mt-1.5 max-w-[75ch] text-[14.5px] leading-7 text-ink">{ai.summary}</p>
          {ai.checklist.length > 0 && (
            <>
              <h5 className="mt-3 text-[12px] font-medium text-nickel">When reviewing, check</h5>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-[13.5px] leading-6 text-nickel">
                {ai.checklist.map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
            </>
          )}
          <p className="mt-2 text-[12px] text-grey">
            Written by <code className="font-mono text-[11px]">{ai.model}</code> from the attribution and the PR&apos;s diff.
            It can be wrong; the numbers are what the rank is made of.
          </p>
          <AskAi tenantId={explanation.tenant_id} deliveryId={explanation.delivery_id} regenerate />
        </>
      ) : (
        <>
          {a && <p className="mt-1.5 max-w-[75ch] text-[14.5px] leading-7 text-ink">{plainSentence(a)}</p>}
          {offered && <AskAi tenantId={explanation.tenant_id} deliveryId={explanation.delivery_id} />}
        </>
      )}
    </section>
  );
}

function ReasonLine({ reason }: { reason: Reason }) {
  const raises = reason.direction === "raises";
  return (
    <li className="flex items-start gap-2.5 text-sm leading-6">
      <span
        className={`mt-1 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-sm ${raises ? "bg-accent/10 text-accent" : "bg-alert-wash text-alert"}`}
        title={raises ? "Raised its rank" : "Lowered its rank"}
      >
        <svg viewBox="0 0 10 10" className="h-2.5 w-2.5" aria-hidden>
          {raises ? <path d="M5 1.5 9 7.5H1z" fill="currentColor" /> : <path d="M5 8.5 1 2.5h8z" fill="currentColor" />}
        </svg>
        <span className="sr-only">{raises ? "Raised its rank:" : "Lowered its rank:"}</span>
      </span>
      <span className="text-nickel">{reason.text}</span>
    </li>
  );
}

export default ExplanationSlot;
