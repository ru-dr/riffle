// One PR: GitHub's data next to Riffle's rank, band, explanation and history. Each panel streams and fails soft.
import { ArrowLeft, ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { ActivityPanel } from "@/components/pr/activity-panel";
import { CiPanel } from "@/components/pr/ci-panel";
import { DiffPanel } from "@/components/pr/diff-view";
import { ExplainPanel } from "@/components/pr/explain-panel";
import { Avatar, Band, Card, LineDelta, Notice, OutcomeBar, PanelSkeleton, Unranked, When } from "@/components/ui";
import { requireInstallation } from "@/lib/auth";
import { config } from "@/lib/github";
import { getPull, type GhResult, type Pull } from "@/lib/pulls";
import { prHistory } from "@/lib/queries";
import { isRanked, type RankBand, type Score } from "@/lib/ranking";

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

      {/* One column below xl (each panel carries its order); from xl a main column and a right rail. */}
      <div className="flex flex-col gap-6 xl:grid xl:grid-cols-[minmax(0,1fr)_20rem] xl:items-start 2xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="contents xl:block xl:min-w-0 xl:space-y-6">
          <div className="@container order-1 min-w-0">
            <Suspense fallback={<Card title="Why it ranks here"><PanelSkeleton rows={3} label="Loading the explanation" /></Card>}>
              <ExplainPanel tenantId={id} s={latest} />
            </Suspense>
          </div>
          <div className="order-3 min-w-0">
            <Suspense fallback={<Card title="Files changed"><PanelSkeleton rows={6} label="Loading the files" /></Card>}>
              <DiffPanel token={session.token} repo={fullName} number={pr} prUrl={prUrl} />
            </Suspense>
          </div>
        </div>
        <aside className="contents xl:block xl:min-w-0 xl:space-y-6" aria-label="Checks, activity and history">
          <div className="order-2 min-w-0">
            <Suspense fallback={<Card title="Checks"><PanelSkeleton rows={4} label="Loading the checks" /></Card>}>
              <CiPanel token={session.token} repo={fullName} sha={headSha} prUrl={prUrl} />
            </Suspense>
          </div>
          <div className="order-4 min-w-0">
            <Suspense fallback={<Card title="Activity"><PanelSkeleton rows={4} label="Loading the activity" /></Card>}>
              <ActivityPanel deliveryIds={history.map((s) => s.delivery_id)} prNumber={pr} />
            </Suspense>
          </div>
          <div className="order-5 min-w-0">
            <History history={history} now={now} />
          </div>
        </aside>
      </div>
    </div>
  );
}

/** What each band means, in one plain line. */
const BAND_LINE: Record<RankBand, string> = {
  senior_recommended: "Ranked in the top share of this repository's recent PRs: worth a senior reviewer first.",
  review_first: "Ranked above most of this repository's recent PRs: review it before the rest.",
  standard: "Ranked with the rest of this repository's queue: review it as usual.",
};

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
  const ranked = isRanked(latest);
  return (
    <header className="rounded-lg border bg-surface">
      <div className="brand-rule h-[2px] rounded-t-lg" aria-hidden />
      <div className="flex flex-col gap-4 p-5 lg:flex-row lg:items-start lg:justify-between lg:gap-8">
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-semibold leading-snug tracking-tight sm:text-2xl">
            {p?.title ?? (
              <span className="whitespace-nowrap">
                {fullName}#{pr}
              </span>
            )}{" "}
            {p && <span className="font-normal text-grey">#{pr}</span>}
          </h1>
          <p className="mt-2.5 flex flex-wrap items-center gap-2 text-[13.5px] text-nickel">
            {ranked ? <Band band={latest.rank_band} /> : <Unranked reason={latest.unranked_reason} />}
            <span>
              {ranked && latest.rank_band
                ? BAND_LINE[latest.rank_band]
                : "Not ranked, so it stays in the queue without a band: review it as you normally would."}
            </span>
          </p>
          <p className="mt-1.5 text-[12.5px] text-grey">
            Ranked <When at={latest.scored_at} now={now} /> on <code className="font-mono">{latest.head_sha.slice(0, 7)}</code>
            {p && p.head.sha !== latest.head_sha && <span className="text-warn"> · newer commits since</span>}
          </p>
          <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-grey">
            {state && <span className={`rounded-full border px-2 py-0.5 text-[12px] font-medium capitalize ${stateStyle[state]}`}>{state}</span>}
            {p?.user && (
              <a href={p.user.html_url} className="flex items-center gap-1.5 text-nickel hover:underline">
                <Avatar src={p.user.avatar_url} size={20} />
                {p.user.login}
              </a>
            )}
            {p && (
              <span className="flex min-w-0 max-w-full items-center gap-1 font-mono text-[12px]">
                <span className="truncate rounded bg-wash px-1.5 py-0.5 text-nickel">{p.base.ref}</span>
                <ArrowLeft className="size-3 shrink-0" aria-label="from" />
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
        <a
          href={prUrl}
          className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-md border bg-surface px-3 py-1.5 text-sm font-medium text-ink hover:border-nickel"
        >
          Open on GitHub <ArrowUpRight className="size-3.5" aria-hidden />
        </a>
      </div>
    </header>
  );
}

function History({ history, now }: { history: Score[]; now: Date }) {
  return (
    <Card title="Rank history" aside={`${history.length} ${history.length === 1 ? "ranking" : "rankings"}`} id="history">
      <ol className="divide-y">
        {history.map((s, i) => (
          <li key={s.delivery_id} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2">
                {isRanked(s) ? <Band band={s.rank_band} /> : <Unranked reason={s.unranked_reason} />}
                <span className="tabular font-medium">{s.rank_score?.toFixed(2) ?? "–"}</span>
              </p>
              <p className="mt-0.5 truncate text-[12px] text-grey">
                <When at={s.scored_at} now={now} /> · {s.trigger ?? "–"} · <code className="font-mono">{s.head_sha.slice(0, 7)}</code>
              </p>
              {(i === 0 || s.model_version !== history[i - 1].model_version) && (
                <p className="truncate font-mono text-[11px] text-grey" title={s.model_version ?? undefined}>
                  {s.model_version ?? "no model"}
                </p>
              )}
            </div>
            <OutcomeBar clean={s.p_lands_clean} rework={s.p_lands_after_rework} nowhere={s.p_goes_nowhere} className="w-16" align="end" />
          </li>
        ))}
      </ol>
    </Card>
  );
}
