// One PR: what GitHub says about it (title, author, branch, files, CI) next to what Riffle made of it
// (rank, band, how they were computed, score history, the services' activity). GitHub data is read
// with the signed-in user's own token; each panel streams on its own and fails soft.
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { ActivityPanel } from "@/components/pr/activity-panel";
import { CiPanel } from "@/components/pr/ci-panel";
import { DiffPanel } from "@/components/pr/diff-view";
import { ExplainPanel } from "@/components/pr/explain-panel";
import { Avatar, Band, Card, LineDelta, Notice, OutcomeBar, PanelSkeleton, ScoreChip, Unranked, When } from "@/components/ui";
import { requireInstallation } from "@/lib/auth";
import { config } from "@/lib/github";
import { getPull, type GhResult, type Pull } from "@/lib/pulls";
import { prHistory } from "@/lib/queries";
import { isRanked, type Score } from "@/lib/ranking";

type Params = { installation: string; owner: string; repo: string; number: string };

const NAME = /^[A-Za-z0-9-]+$/;
const REPO = /^[A-Za-z0-9._-]+$/;

export async function generateMetadata({ params }: { params: Promise<Params> }) {
  const { owner, repo, number } = await params;
  return { title: `${owner}/${repo}#${number}` };
}

export default async function PrPage({ params }: { params: Promise<Params> }) {
  const { installation: id, owner, repo, number } = await params;
  const { session } = await requireInstallation(id);
  const pr = Number(number);
  if (!NAME.test(owner) || !REPO.test(repo) || !Number.isInteger(pr) || pr < 1 || pr > 2_147_483_647) notFound();
  const fullName = `${owner}/${repo}`;

  let history: Score[];
  try {
    history = await prHistory(id, fullName, pr);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "history read failed", tenant_id: id, error: String(e) }));
    return (
      <Notice title="This pull request could not be loaded" tone="alert">
        <p>Riffle could not reach its database. Try again in a minute.</p>
      </Notice>
    );
  }
  if (history.length === 0) notFound();

  const latest = history[0];
  const now = new Date();
  const prUrl = `${config().githubUrl}/${fullName}/pull/${pr}`;
  const pull = await getPull(session.token, fullName, pr);
  const p = pull.ok ? pull.data : null;
  const headSha = p?.head.sha ?? latest.head_sha;

  return (
    <div className="space-y-6">
      <nav className="flex items-center gap-1.5 text-sm text-grey" aria-label="Breadcrumb">
        <Link href={`/i/${id}`} className="hover:text-ink hover:underline">
          Queue
        </Link>
        <span aria-hidden>/</span>
        <span className="whitespace-nowrap text-nickel">
          {fullName}
          <span className="text-grey">#{pr}</span>
        </span>
      </nav>

      <Header pull={pull} fullName={fullName} pr={pr} prUrl={prUrl} latest={latest} now={now} />

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0 space-y-6">
          <Suspense fallback={<Card title="How this score was computed"><PanelSkeleton rows={3} label="Loading the explanation" /></Card>}>
            <ExplainPanel tenantId={id} s={latest} />
          </Suspense>
          <Suspense fallback={<Card title="Files changed"><PanelSkeleton rows={6} label="Loading the files" /></Card>}>
            <DiffPanel token={session.token} repo={fullName} number={pr} prUrl={prUrl} />
          </Suspense>
        </div>
        <aside className="min-w-0 space-y-6">
          <Suspense fallback={<Card title="Checks"><PanelSkeleton rows={4} label="Loading the checks" /></Card>}>
            <CiPanel token={session.token} repo={fullName} sha={headSha} prUrl={prUrl} />
          </Suspense>
          <Suspense fallback={<Card title="Activity"><PanelSkeleton rows={4} label="Loading the activity" /></Card>}>
            <ActivityPanel deliveryIds={history.map((s) => s.delivery_id)} prNumber={pr} />
          </Suspense>
          <History history={history} now={now} />
        </aside>
      </div>
    </div>
  );
}

function Header({
  pull,
  fullName,
  pr,
  prUrl,
  latest,
  now,
}: {
  pull: GhResult<Pull>;
  fullName: string;
  pr: number;
  prUrl: string;
  latest: Score;
  now: Date;
}) {
  const p = pull.ok ? pull.data : null;
  const state = p ? (p.merged_at ? "merged" : p.state === "closed" ? "closed" : p.draft ? "draft" : "open") : null;
  const stateStyle: Record<string, string> = {
    open: "border-accent/30 bg-accent-wash text-accent",
    draft: "border-stroke bg-wash text-nickel",
    merged: "border-info/30 bg-wash text-info",
    closed: "border-alert/30 bg-alert-wash text-alert",
  };
  return (
    <header className="rounded-lg border bg-surface">
      <div className="flex flex-col gap-5 p-5 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-semibold leading-snug tracking-tight sm:text-2xl">
            {p?.title ?? (
              <span className="whitespace-nowrap">
                {fullName}#{pr}
              </span>
            )}{" "}
            {p && <span className="font-normal text-grey">#{pr}</span>}
          </h1>
          <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-grey">
            {state && <span className={`rounded-full border px-2 py-0.5 text-[12px] font-medium capitalize ${stateStyle[state]}`}>{state}</span>}
            {p?.user && (
              <a href={p.user.html_url} className="flex items-center gap-1.5 text-nickel hover:underline">
                <Avatar src={p.user.avatar_url} size={20} />
                {p.user.login}
              </a>
            )}
            {p && (
              <span className="flex min-w-0 items-center gap-1 font-mono text-[12px]">
                <span className="truncate rounded bg-wash px-1.5 py-0.5 text-nickel">{p.base.ref}</span>
                <span aria-label="from">←</span>
                <span className="truncate rounded bg-wash px-1.5 py-0.5 text-nickel">{p.head.ref}</span>
              </span>
            )}
            {p && (
              <span className="whitespace-nowrap">
                opened <When at={new Date(p.created_at)} now={now} />
              </span>
            )}
            {p && <LineDelta add={p.additions} del={p.deletions} />}
            {p && (
              <span className="whitespace-nowrap">
                {p.changed_files} {p.changed_files === 1 ? "file" : "files"} · {p.commits} {p.commits === 1 ? "commit" : "commits"}
              </span>
            )}
            {!p && (
              <span>
                {pull.ok === false && pull.status === 401
                  ? "Your GitHub sign-in has expired: sign out and in again to see GitHub's details."
                  : "GitHub's details are unavailable right now."}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-start gap-2 md:items-end">
          <div className="flex items-center gap-3">
            {isRanked(latest) ? <Band band={latest.rank_band} /> : <Unranked reason={latest.unranked_reason} />}
            <ScoreChip score={latest.rank_score} clean={latest.p_lands_clean} rework={latest.p_lands_after_rework} size="lg" />
          </div>
          <OutcomeBar clean={latest.p_lands_clean} rework={latest.p_lands_after_rework} nowhere={latest.p_goes_nowhere} className="w-44" />
          <p className="text-[12px] text-grey">
            scored <When at={latest.scored_at} now={now} /> on <code className="font-mono">{latest.head_sha.slice(0, 7)}</code>
            {p && p.head.sha !== latest.head_sha && <span className="text-warn"> · newer commits since</span>}
          </p>
          <a href={prUrl} className="text-sm font-medium text-accent hover:underline">
            Open on GitHub ↗
          </a>
        </div>
      </div>
    </header>
  );
}

function History({ history, now }: { history: Score[]; now: Date }) {
  return (
    <Card title="Score history" aside={`${history.length} ${history.length === 1 ? "score" : "scores"}`} id="history">
      <ol className="divide-y">
        {history.map((s) => (
          <li key={s.delivery_id} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2">
                {isRanked(s) ? <Band band={s.rank_band} /> : <Unranked reason={s.unranked_reason} />}
                <span className="tabular font-medium">{s.rank_score?.toFixed(2) ?? "–"}</span>
              </p>
              <p className="mt-0.5 truncate text-[12px] text-grey">
                <When at={s.scored_at} now={now} /> · {s.trigger ?? "–"} · <code className="font-mono">{s.head_sha.slice(0, 7)}</code>
              </p>
              <p className="truncate font-mono text-[11px] text-grey" title={s.model_version ?? undefined}>
                {s.model_version ?? "no model"}
              </p>
            </div>
            <OutcomeBar clean={s.p_lands_clean} rework={s.p_lands_after_rework} nowhere={s.p_goes_nowhere} className="w-16" />
          </li>
        ))}
      </ol>
    </Card>
  );
}
