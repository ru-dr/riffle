"use client";

// The "Ask AI" and "Regenerate" buttons of the PR page's summary.
import { RefreshCw, Sparkles } from "lucide-react";
import { useActionState } from "react";
import { button } from "@/components/ui";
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
        className={regenerate ? button("secondary", "sm", "disabled:cursor-wait") : button("ai", "md", "disabled:cursor-wait")}
      >
        {regenerate ? (
          <RefreshCw className={`size-3.5 text-grey ${pending ? "motion-safe:animate-spin" : ""}`} aria-hidden />
        ) : (
          <Sparkles className="size-3.5" aria-hidden />
        )}
        {pending ? (regenerate ? "Regenerating…" : "Asking…") : regenerate ? "Regenerate" : "Ask AI"}
      </button>
      <span role="status" aria-live="polite" className="text-xs">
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
