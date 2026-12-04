"use client";

// The "Ask AI" and "Regenerate" buttons of the PR page's summary (ADR 0038). They call the askAi
// server action, which asks the explainer and, when a summary is stored, refreshes the page so it
// renders from Postgres. Pending and error states only live here.
import { useActionState } from "react";
import { askAi, type AskState } from "@/app/i/[installation]/ask-ai-action";

export function AskAi({
  tenantId,
  deliveryId,
  regenerate = false,
}: {
  tenantId: string;
  deliveryId: string;
  regenerate?: boolean;
}) {
  const [state, action, pending] = useActionState<AskState, FormData>(askAi, null);
  const failed = state && !state.ok ? state : null;
  return (
    <form action={action} className={regenerate ? "mt-2 flex flex-wrap items-center gap-2" : "mt-3 flex flex-wrap items-center gap-3"}>
      <input type="hidden" name="tenant" value={tenantId} />
      <input type="hidden" name="delivery" value={deliveryId} />
      {regenerate && <input type="hidden" name="regenerate" value="1" />}
      <button
        type="submit"
        disabled={pending}
        aria-busy={pending}
        className={
          regenerate
            ? "rounded-md border px-2 py-0.5 text-[12px] text-nickel hover:text-ink disabled:cursor-wait disabled:opacity-60"
            : "inline-flex items-center gap-1.5 rounded-md border border-[#758BFD]/60 px-3 py-1.5 text-[13px] font-medium text-[#3f4fcf] hover:bg-[#758BFD]/10 disabled:cursor-wait disabled:opacity-60 dark:text-[#AEB8FE]"
        }
      >
        {!regenerate && <span aria-hidden>✦</span>}
        {pending ? (regenerate ? "Regenerating…" : "Asking…") : regenerate ? "Regenerate" : "Ask AI"}
      </button>
      <span role="status" aria-live="polite" className="text-[12px]">
        {pending ? (
          <span className="text-grey">The model is writing a summary of this PR. This can take up to a minute.</span>
        ) : failed ? (
          <span className="text-alert">{failed.message}</span>
        ) : !regenerate ? (
          <span className="text-grey">Sends this PR&apos;s reasons, title and diff to the LLM this Riffle uses.</span>
        ) : null}
      </span>
    </form>
  );
}
