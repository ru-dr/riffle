// Why this PR ranks where it does: the waterfall of every input, a plain-words summary (or the opt-in AI one) and the
// top reasons. Renders `fallback` when there is no explanation (fail open).
import { ArrowRight, ChevronRight, Sparkles, TrendingDown, TrendingUp } from "lucide-react";
import { Tag } from "@/components/ui";
import type { ReactNode } from "react";
import { AskAi } from "@/components/pr/ask-ai";
import { AttributionWaterfall } from "@/components/pr/attribution";
import { Drivers } from "@/components/pr/drivers";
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
          <h3 className="text-xs font-medium text-grey">What moved the rank</h3>
          {a && (
            <p className="tabular text-xs text-grey">
              typical PR <span className="text-nickel">{a.base.rank.toFixed(2)}</span> <ArrowRight className="inline size-3 align-[-2px]" aria-label="to" /> this PR{" "}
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
          <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-3 text-xs font-medium text-grey hover:text-ink">
            All {a.n_features} inputs
            <ChevronRight className="size-3.5 transition-transform group-open:rotate-90" aria-hidden />
          </summary>
          <div className="px-4 pb-4">
            <AttributionWaterfall a={a} />
          </div>
        </details>
      )}
    </>
  );
}

/** The summary above the inputs: the AI one when asked for and opted in, else a sentence from the numbers. */
function Summary({ explanation }: { explanation: Explanation }) {
  const offered = explanation.ai_review && explanation.tenant_id !== "";
  const ai = offered ? explanation.ai : null;
  const a = explanation.attribution;
  return (
    <section aria-label="In plain words" className="brand-ring rounded-lg px-4 py-3.5">
      <h4 className="flex flex-wrap items-center gap-2 text-ui font-semibold text-pro">
        <Sparkles className="size-3.5" aria-hidden /> In plain words
        <Tag tone="muted">{ai ? "AI summary · on request" : "From the numbers above · no AI"}</Tag>
      </h4>
      {ai ? (
        <>
          <p className="mt-1.5 max-w-[75ch] text-sm leading-7 text-ink">{ai.summary}</p>
          {ai.checklist.length > 0 && (
            <>
              <h5 className="mt-3 text-xs font-medium text-nickel">When reviewing, check</h5>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-6 text-nickel">
                {ai.checklist.map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
            </>
          )}
          <p className="mt-2 text-xs text-grey">
            Written by <code className="font-mono text-2xs">{ai.model}</code> from the attribution and the PR&apos;s diff.
            It can be wrong; the numbers are what the rank is made of.
          </p>
          <AskAi tenantId={explanation.tenant_id} deliveryId={explanation.delivery_id} regenerate />
        </>
      ) : (
        <>
          {a && <p className="mt-1.5 max-w-[75ch] text-sm leading-7 text-ink">{plainSentence(a)}</p>}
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
        {raises ? <TrendingUp className="size-3" aria-hidden /> : <TrendingDown className="size-3" aria-hidden />}
        <span className="sr-only">{raises ? "Raised its rank:" : "Lowered its rank:"}</span>
      </span>
      <span className="text-nickel">{reason.text}</span>
    </li>
  );
}

export default ExplanationSlot;
