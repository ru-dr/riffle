// A repository's history backfill (repo_backfills, ADR 0040), as the Repositories page shows it. The
// repo-backfill CronJob mines a repo's recent closed PRs into mined_prs when it is enabled, then rescores
// its open PRs. Pure (no database), so tests run it as is; the read is repoBackfills in lib/queries.ts.

export type BackfillStatus = "pending" | "running" | "done" | "failed";

export interface RepoBackfill {
  full_name: string;
  status: BackfillStatus;
  requested_at: Date;
  /** pending: not claimed before this (a retry's backoff, or waiting for GitHub's rate limit). */
  not_before: Date;
  started_at: Date | null;
  finished_at: Date | null;
  attempts: number;
  /** null: not recorded (the run has not finished), never "none written". */
  rows_written: number | null;
  rescored: number | null;
  error: string | null;
}

export type BackfillTone = "progress" | "done" | "alert";

export interface BackfillLabel {
  text: string;
  tone: BackfillTone;
  /** The longer story for a title attribute: when, attempts, the error. */
  detail: string;
  /** The moment the text is about, shown as "3 h ago". */
  at: Date;
}

/** The first line of an error, at most 140 characters: the page shows a hint, the logs have the rest. */
export function shortError(e: string | null): string | null {
  if (!e) return null;
  const line = e.split("\n")[0].trim();
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

const prs = (n: number) => `${n.toLocaleString("en-GB")} ${n === 1 ? "PR" : "PRs"}`;

/** What one backfill row says, in words. A null count is left out, never shown as 0. */
export function backfillLabel(b: RepoBackfill, now: Date = new Date()): BackfillLabel {
  const err = shortError(b.error);
  switch (b.status) {
    case "pending": {
      const retry = b.attempts > 0 && err !== null;
      const later = b.not_before > now;
      return {
        text: retry ? "History backfill: retrying" : "History backfill: queued",
        tone: "progress",
        detail: [
          retry ? `Attempt ${b.attempts} failed: ${err}` : "Riffle will read this repository's recent closed PRs.",
          later ? `Next try after ${b.not_before.toISOString().slice(0, 16).replace("T", " ")} UTC.` : "",
        ]
          .filter(Boolean)
          .join(" "),
        at: b.requested_at,
      };
    }
    case "running":
      return {
        text: "History backfill: running",
        tone: "progress",
        detail: "Reading this repository's recent closed PRs; open PRs are rescored when it ends.",
        at: b.started_at ?? b.requested_at,
      };
    case "done": {
      const parts = [
        b.rows_written !== null ? `${prs(b.rows_written)} of history` : null,
        b.rescored !== null ? `${b.rescored.toLocaleString("en-GB")} open rescored` : null,
      ].filter(Boolean);
      return {
        text: parts.length ? `History backfilled: ${parts.join(", ")}` : "History backfilled",
        tone: "done",
        detail: "Recent closed PRs were added to this repository's history.",
        at: b.finished_at ?? b.requested_at,
      };
    }
    case "failed":
      return {
        text: "History backfill failed",
        tone: "alert",
        detail: `${err ?? "No error was recorded."} Ranking goes on without it. Switching the repo off and on again in Settings, saving each time, queues it again.`,
        at: b.finished_at ?? b.requested_at,
      };
  }
}
