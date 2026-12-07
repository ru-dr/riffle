"use client";
// One repo's "Retrain now" tag and button, on the Repositories page.
import { useState, useTransition } from "react";
import type { RetrainState } from "@/app/i/[installation]/repos/retrain-action";
import { RefreshCw } from "lucide-react";
import { button, Tag, type Tone } from "@/components/ui";
import { retrainCell, type RetrainInfo } from "@/lib/model-settings";

/** The latest requests, and the Server Action bound to the installation. */
export interface RetrainControls extends RetrainInfo {
  action: (repo: string) => Promise<RetrainState>;
}

const RETRAIN_TONE: Record<"progress" | "done" | "alert" | "quiet", Tone> = {
  progress: "accent",
  done: "neutral",
  alert: "alert",
  quiet: "muted",
};

/** The latest retrain request's state ("trained v3", "failed"), as a tag; nothing when there is none. */
export function RetrainTag({ repo, controls, admin, repoModels }: { repo: string; controls: RetrainControls; admin: boolean; repoModels: boolean }) {
  const cell = retrainCell(controls.latest[repo], controls, { admin, repoModels });
  return cell.text ? (
    <Tag tone={RETRAIN_TONE[cell.tone]} title={cell.detail}>
      {cell.text}
    </Tag>
  ) : null;
}

export function RetrainButton({
  repo,
  controls,
  admin,
  repoModels,
  tag = true,
}: {
  repo: string;
  controls: RetrainControls;
  admin: boolean;
  repoModels: boolean;
  /** Show the state tag beside the button (cards); the table shows it in its own column. */
  tag?: boolean;
}) {
  const [pending, start] = useTransition();
  const [answer, setAnswer] = useState<RetrainState | null>(null);
  const cell = retrainCell(controls.latest[repo], controls, { admin, repoModels });
  return (
    <div className="flex min-w-0 flex-col items-start gap-1 sm:items-end">
      <div className="flex items-center justify-end gap-2">
        {tag && cell.text && (
          <Tag tone={RETRAIN_TONE[cell.tone]} title={cell.detail}>
            {cell.text}
          </Tag>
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
          className={button("secondary", "sm")}
        >
          <RefreshCw className={`size-3.5 text-grey ${pending ? "motion-safe:animate-spin" : ""}`} aria-hidden />
          {pending ? "Requesting…" : "Retrain now"}
        </button>
      </div>
      {answer && (
        <span role="status" aria-live="polite" className={`max-w-56 whitespace-normal text-xs ${answer.ok ? "text-grey" : "text-alert"}`}>
          {answer.message}
        </span>
      )}
    </div>
  );
}
