// The installation's repositories and how much Riffle has scored in each. Which repositories the App
// sees is chosen on GitHub, so this page links there; whether each is ranked is set in Settings.
import Link from "next/link";
import { Card, Empty, Notice, TAG, When } from "@/components/ui";
import { requireInstallation } from "@/lib/auth";
import { backfillLabel, type BackfillTone, type RepoBackfill } from "@/lib/backfill";
import { parseModelVersion } from "@/lib/explain";
import { config } from "@/lib/github";
import { repoBackfills, repoSummaries, type RepoSummary } from "@/lib/queries";

const BACKFILL_TONE: Record<BackfillTone, string> = {
  progress: "bg-accent/15 text-accent",
  done: "bg-grey/15 text-nickel",
  alert: "bg-alert/15 text-alert",
};

/** A repository's history backfill (ADR 0040) as a tag and when; nothing when none was requested. */
function Backfill({ b, now }: { b: RepoBackfill | undefined; now: Date }) {
  if (!b) return null;
  const l = backfillLabel(b, now);
  return (
    <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px] text-grey">
      <span className={`${TAG} ${BACKFILL_TONE[l.tone]}`} title={l.detail}>
        {l.text}
      </span>
      <When at={l.at} now={now} />
      {l.tone === "alert" && <span className="min-w-0 truncate">{l.detail}</span>}
    </p>
  );
}

export const metadata = { title: "Repositories" };

export default async function ReposPage({ params }: { params: Promise<{ installation: string }> }) {
  const { installation: id } = await params;
  const { installation } = await requireInstallation(id);
  let repos: RepoSummary[];
  let backfills: Map<string, RepoBackfill>;
  try {
    [repos, backfills] = await Promise.all([
      repoSummaries(id),
      // The history backfill (ADR 0040) fails on its own: without it the list shows as before.
      repoBackfills(id).catch((e) => {
        console.error(JSON.stringify({ level: "error", msg: "backfills read failed", tenant_id: id, error: String(e) }));
        return new Map<string, RepoBackfill>();
      }),
    ]);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "repos read failed", tenant_id: id, error: String(e) }));
    return (
      <Notice title="The repositories could not be loaded" tone="alert">
        <p>Riffle could not reach its database. Try again in a minute.</p>
      </Notice>
    );
  }
  const github = config().githubUrl;
  const settings = `${github}/${installation.account_type === "User" ? "settings" : `organizations/${installation.account_login}/settings`}/installations/${id}`;
  const now = new Date();
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Repositories</h1>
          <p className="mt-1 text-sm text-nickel">
            {repos.length} {repos.length === 1 ? "repository" : "repositories"} the App can see on {installation.account_login}
          </p>
        </div>
        <a href={settings} className="text-sm text-accent hover:underline">
          Choose repositories on GitHub
        </a>
      </div>
      <Card>
        {repos.length === 0 ? (
          <Empty>No repositories yet. Choose some on GitHub; they appear here within a minute.</Empty>
        ) : (
          <ul className="divide-y">
            {repos.map((r) => {
              const m = parseModelVersion(r.last_model);
              return (
                <li key={r.full_name} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
                  <div className="min-w-0 flex-1">
                    <p className="flex items-center gap-2">
                      <Link href={`/i/${id}?repo=${encodeURIComponent(r.full_name)}`} className="whitespace-nowrap font-medium hover:underline">
                        {r.full_name}
                      </Link>
                      {!r.enabled && (
                        <Link
                          href={`/i/${id}/settings#repositories`}
                          title="Ranking is off for this repository: its PRs are listed without a rank"
                          className="rounded-full border border-dashed px-2 py-px text-[11px] text-grey hover:text-ink"
                        >
                          ranking off
                        </Link>
                      )}
                      {m && (
                        <span className="rounded-full border px-2 py-px text-[11px] text-grey">
                          {m.scope === "repo" ? "own model" : "global model"}
                        </span>
                      )}
                    </p>
                    <p className="mt-0.5 text-[13px] text-grey">
                      {r.scores > 0 ? (
                        <>
                          {r.prs} {r.prs === 1 ? "PR" : "PRs"} scored in 90 days · last <When at={r.last_scored as Date} now={now} />
                        </>
                      ) : (
                        "Nothing scored yet: PRs are scored when opened or pushed to"
                      )}
                    </p>
                    <Backfill b={backfills.get(r.full_name)} now={now} />
                  </div>
                  <a href={`${github}/${r.full_name}/pulls`} className="text-[13px] text-accent hover:underline">
                    Pull requests on GitHub
                  </a>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
