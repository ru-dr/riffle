// Why this PR ranks where it does, for the PR page: the attribution graph (ADR 0035) with a summary in
// plain words under it, then the score's top reasons (SHAP, written by the scorer). The summary is the
// optional AI one (ADR 0034) when the installation opted in and the explainer wrote it, else one
// sentence built from the numbers alone. Dashboard only, never on GitHub (ADR 0020). A server
// component: it reads explanations through withTenant.
// It renders the lower sections of "How this score was computed" (components/pr/explain-panel.tsx).
// If there is no explanation, or it cannot be read, it renders `fallback` (nothing by default): the
// rank stands without it. A score from before the attribution existed shows its reasons only.
import type { ReactNode } from "react";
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
      {a && (
        <div className="border-t px-4 py-4">
          <h3 className="mb-3 text-[12px] font-medium uppercase tracking-wider text-grey">Attribution</h3>
          <AttributionGraph a={a} modelVersion={explanation.model_version} />
        </div>
      )}

      {(a || explanation.ai) && (
        <div className="px-4 pb-4">
          <Summary explanation={explanation} />
        </div>
      )}

      <div className="border-t px-4 py-4">
        <h3 className="mb-2 text-[12px] font-medium uppercase tracking-wider text-grey">Top reasons for this PR</h3>
        <ul className="space-y-2">
          {explanation.reasons.map((r) => (
            <ReasonLine key={r.feature} reason={r} />
          ))}
        </ul>
        <p className="mt-3 text-[12px] leading-5 text-grey">
          The inputs that moved this score most, from the model that made it (
          <code className="font-mono text-[11px]">{explanation.model_version}</code>). Measured on the model&apos;s
          LightGBM part, so they approximate the whole model.
        </p>
      </div>
    </>
  );
}

/** The plain-words summary under the graph: the AI one when written, else a sentence from the numbers. */
function Summary({ explanation }: { explanation: Explanation }) {
  const ai = explanation.ai;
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
          {ai ? "AI summary · optional, off by default" : "From the numbers above · no AI"}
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
        </>
      ) : (
        a && <p className="mt-1.5 max-w-[75ch] text-[14.5px] leading-7 text-ink">{plainSentence(a)}</p>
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
