// Why this PR ranks where it does, for the PR page: the score's top reasons (SHAP, written by the
// scorer) and, only when the installation opted in, the optional AI summary (ADR 0034). Dashboard
// only, never on GitHub (ADR 0020). A server component: it reads explanations through withTenant.
// It renders inside the PR page's "Top reasons" section (components/pr/explain-panel.tsx), which owns
// the heading. If there is no explanation, or it cannot be read, it renders `fallback` (nothing by
// default): the rank stands without it.
import type { ReactNode } from "react";
import { getSession } from "@/lib/auth";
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

  return (
    <div>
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

      {explanation.ai && (
        <div className="mt-4 border-t pt-4">
          <h4 className="text-[12px] font-medium uppercase tracking-wider text-grey">
            AI summary (optional, off by default)
          </h4>
          <p className="mt-1.5 text-sm leading-6 text-nickel">{explanation.ai.summary}</p>
          {explanation.ai.checklist.length > 0 && (
            <>
              <h5 className="mt-3 text-[12px] font-medium text-nickel">When reviewing, check</h5>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-sm leading-6 text-nickel">
                {explanation.ai.checklist.map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
            </>
          )}
          <p className="mt-2 text-[12px] text-grey">
            Written by <code className="font-mono text-[11px]">{explanation.ai.model}</code> from the reasons above and
            the PR&apos;s diff. It can be wrong; the reasons are what the rank is made of.
          </p>
        </div>
      )}
    </div>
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
