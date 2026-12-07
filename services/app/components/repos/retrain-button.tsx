"use client";
// One repo's "Retrain now" tag and button, on the Repositories page.
import { useState, useTransition } from "react";
import type { RetrainState } from "@/app/i/[installation]/repos/retrain-action";
import { TAG } from "@/components/ui";
import { retrainCell, type RetrainInfo } from "@/lib/model-settings";

/** The latest requests, and the Server Action bound to the installation. */
export interface RetrainControls extends RetrainInfo {
  action: (repo: string) => Promise<RetrainState>;
}

const RETRAIN_TONE = {
  progress: "bg-accent/15 text-accent",
  done: "bg-grey/15 text-nickel",
  alert: "bg-alert/15 text-alert",
  quiet: "",
} as const;

export function RetrainButton({ repo, controls, admin, repoModels }: { repo: string; controls: RetrainControls; admin: boolean; repoModels: boolean }) {
  const [pending, start] = useTransition();
  const [answer, setAnswer] = useState<RetrainState | null>(null);
  const cell = retrainCell(controls.latest[repo], controls, { admin, repoModels });
  return (
    <div className="flex flex-col items-start gap-1 sm:items-end">
      <div className="flex flex-wrap items-center gap-1.5">
        {cell.text && (
          <span className={`${TAG} ${RETRAIN_TONE[cell.tone]}`} title={cell.detail}>
            {cell.text}
          </span>
        )}
        <button
          type="button"
          disabled={!cell.can || pending}
          aria-busy={pending}
          aria-label={`Retrain ${repo} now`}
          title={cell.why ?? "Train this repo's own model now. Promotion decides the next morning whether it serves."}
          onClick={() =>
            start(async () => {
              try {
                setAnswer(await controls.action(repo));
              } catch {
                setAnswer({ ok: false, message: "Riffle could not take the request right now; try again in a minute." });
              }
            })
          }
          className="whitespace-nowrap rounded-md border px-2 py-0.5 text-[12px] text-nickel hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
        >
          {pending ? "Requesting…" : "Retrain now"}
        </button>
      </div>
      {answer && (
        <span role="status" aria-live="polite" className={`max-w-56 text-[11.5px] leading-4 ${answer.ok ? "text-grey" : "text-alert"}`}>
          {answer.message}
        </span>
      )}
    </div>
  );
}
