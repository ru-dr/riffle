// One PR: GitHub's data next to Riffle's rank, band, explanation and history. Each panel streams and fails soft.
import { Activity, ArrowLeft, ArrowUpRight, ChevronLeft, ChevronRight, FileDiff, History as HistoryIcon, ScanSearch, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import { Shortcuts } from "@/components/shortcuts";
import { ActivityPanel } from "@/components/pr/activity-panel";
import { CiPanel } from "@/components/pr/ci-panel";
import { DiffPanel } from "@/components/pr/diff-view";
import { ExplainPanel } from "@/components/pr/explain-panel";
import { modelShort, shortSha } from "@/lib/explain";
import { ArtRule, Avatar, Band, button, Card, isStale, LineDelta, ModeTag, Notice, OutcomeBar, PanelSkeleton, StaleTag, Tag, Unranked, When, type Tone } from "@/components/ui";
import { requireInstallation } from "@/lib/auth";
import { config } from "@/lib/github";
import { getPull, prTitles, type GhResult, type Pull } from "@/lib/pulls";
import { openQueue, prHistory } from "@/lib/queries";
import { matches, needsText, neighbours, PAGE_SIZE, parseQuery, parseView, selectView, viewQuery } from "@/lib/queue-view";
import { buildQueue, isRanked, type RankBand, type Score } from "@/lib/ranking";
import { readMode } from "@/lib/settings";
import type { RiffleMode } from "@/lib/settings-model";

type Params = { installation: string; owner: string; repo: string; number: string };

const NAME = /^[A-Za-z0-9-]+$/;
const REPO = /^[A-Za-z0-9._-]+$/;

export async function generateMetadata({ params }: { params: Promise<Params> }) {
  const { owner, repo, number } = await params;
  return { title: `${owner}/${repo}#${number}` };
}

type Search = { status?: string; repo?: string; band?: string; q?: string };

/**
 * Where this PR sits in the queue view it was opened from (the same filters and search): the link back to that
 * view's page, and the PRs before and after it. Fails soft: without it the page shows a plain "Queue" link.
 */
async function place(id: string, token: string, sp: Search, fullName: string, pr: number) {
  try {
    const queue = buildQueue(await openQueue(id));
    const repos = [...new Set([...queue.ranked.flatMap((g) => g.items), ...queue.unranked].map((x) => x.repo))];
    const f = parseView(sp, repos);
    const query = parseQuery(sp.q);
    let entries = selectView(queue, f);
    if (query) {
      const titles = needsText(query) ? await prTitles(token, entries.map((e) => e.s)) : null;
      entries = entries.filter((e) => matches(e.s, query, titles?.get(`${e.s.repo}#${e.s.pr_number}`)));
    }
    const n = neighbours(entries, fullName, pr);
    const ctx = viewQuery(f, query);
    const link = (s: Score | null) => (s ? `/i/${id}/${s.repo}/pull/${s.pr_number}${ctx}` : null);
    return {
      back: `/i/${id}${viewQuery(f, query, n.index >= 0 ? Math.floor(n.index / PAGE_SIZE) + 1 : 1)}`,
      label: f.status === "unranked" ? "Unranked" : "Queue",
      at: n.index >= 0 ? { index: n.index + 1, total: entries.length } : null,
      prev: link(n.prev),
      next: link(n.next),
    };
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "queue place read failed", tenant_id: id, error: String(e) }));
    return null;
  }
}

export default async function PrPage({ params, searchParams }: { params: Promise<Params>; searchParams: Promise<Search> }) {
  const { installation: id, owner, repo, number } = await params;
  const sp = await searchParams;
  const { session } = await requireInstallation(id);
  const pr = Number(number);
  if (!NAME.test(owner) || !REPO.test(repo) || !Number.isInteger(pr) || pr < 1 || pr > 2_147_483_647) notFound();
  const fullName = `${owner}/${repo}`;

  let history: Score[];
  const modeRead = readMode(id); // never rejects: a failed read shows no tag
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
  const [pull, where, mode] = await Promise.all([
    getPull(session.token, fullName, pr),
    place(id, session.token, sp, fullName, pr),
    modeRead,
  ]);
  const p = pull.ok ? pull.data : null;
  const headSha = p?.head.sha ?? latest.head_sha;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav className="flex min-w-0 items-center gap-1.5 text-sm text-grey" aria-label="Breadcrumb">
          <Link href={where?.back ?? `/i/${id}`} className="hover:text-ink hover:underline">
            {where?.label ?? "Queue"}
          </Link>
          <span aria-hidden>/</span>
          <span className="truncate text-nickel">
            {fullName}
            <span className="text-grey">#{pr}</span>
          </span>
        </nav>
        <Shortcuts scope="pr" />
        {where?.at && (
          <nav aria-label="Previous and next pull request" className="flex items-center gap-2">
            <span className="tabular text-ui text-grey">
              {where.at.index} of {where.at.total}
            </span>
            {where.prev ? (
              <Link href={where.prev} className={button("secondary", "sm")} rel="prev">
                <ChevronLeft className="size-3.5" aria-hidden />
                Previous
              </Link>
            ) : (
              <span aria-disabled className={button("secondary", "sm", "text-grey")}>
                <ChevronLeft className="size-3.5" aria-hidden />
                Previous
              </span>
            )}
            {where.next ? (
              <Link href={where.next} className={button("secondary", "sm")} rel="next">
                Next
                <ChevronRight className="size-3.5" aria-hidden />
              </Link>
            ) : (
              <span aria-disabled className={button("secondary", "sm", "text-grey")}>
                Next
                <ChevronRight className="size-3.5" aria-hidden />
              </span>
            )}
          </nav>
        )}
      </div>

      <Header pull={pull} fullName={fullName} pr={pr} prUrl={prUrl} latest={latest} now={now} mode={mode} />

      {/* One column below xl (each panel carries its order); from xl a main column and a right rail. */}
      <div className="flex flex-col gap-6 xl:grid xl:grid-cols-[minmax(0,1fr)_20rem] xl:items-start 2xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="contents xl:block xl:min-w-0 xl:space-y-6">
          <div className="@container order-1 min-w-0">
            <Suspense fallback={<Card title="Why it ranks here" icon={ScanSearch}><PanelSkeleton rows={3} label="Loading the explanation" /></Card>}>
              <ExplainPanel tenantId={id} s={latest} />
            </Suspense>
          </div>
          <div className="order-3 min-w-0">
            <Suspense fallback={<Card title="Files changed" icon={FileDiff}><PanelSkeleton rows={6} label="Loading the files" /></Card>}>
              <DiffPanel token={session.token} repo={fullName} number={pr} prUrl={prUrl} />
            </Suspense>
          </div>
        </div>
        <aside className="contents xl:block xl:min-w-0 xl:space-y-6" aria-label="Checks, activity and history">
          <div className="order-2 min-w-0">
            <Suspense fallback={<Card title="Checks" icon={ShieldCheck}><PanelSkeleton rows={4} label="Loading the checks" /></Card>}>
              <CiPanel token={session.token} repo={fullName} sha={headSha} prUrl={prUrl} />
            </Suspense>
          </div>
          <div className="order-4 min-w-0">
            <Suspense fallback={<Card title="Activity" icon={Activity}><PanelSkeleton rows={4} label="Loading the activity" /></Card>}>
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
  mode,
}: {
  pull: GhResult<Pull>;
  fullName: string;
  pr: number;
  prUrl: string;
  latest: Score;
  now: Date;
  mode: RiffleMode;
}) {
  const p = pull.ok ? pull.data : null;
  const state = p ? (p.merged_at ? "merged" : p.state === "closed" ? "closed" : p.draft ? "draft" : "open") : null;
  const stateTone: Record<string, Tone> = { open: "accent", draft: "neutral", merged: "info", closed: "alert" };
  const ranked = isRanked(latest);
  return (
    <header className="rounded-lg border bg-surface">
      <ArtRule src="rays-purple" className="rounded-t-lg" />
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
          <p className="mt-2.5 flex flex-wrap items-center gap-2 text-sm text-nickel">
            {ranked ? <Band band={latest.rank_band} /> : <Unranked reason={latest.unranked_reason} />}
            <span>
              {ranked && latest.rank_band
                ? BAND_LINE[latest.rank_band]
                : "Not ranked, so it stays in the queue without a band: review it as you normally would."}
            </span>
          </p>
          <p className="mt-1.5 text-ui text-grey">
            Ranked <When at={latest.scored_at} now={now} />
            {shortSha(latest.head_sha) && (
              <>
                {" "}on <code className="font-mono">{shortSha(latest.head_sha)}</code>
              </>
            )}
            {isStale(latest.head_sha, p?.head.sha) && (
              <>
                {" "}
                <StaleTag scored={latest.head_sha} />
              </>
            )}
          </p>
          <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 text-ui text-grey">
            {state && <Tag tone={stateTone[state]} className="capitalize">{state}</Tag>}
            <ModeTag mode={mode} />
            {p?.user && (
              <a href={p.user.html_url} className="flex items-center gap-1.5 text-nickel hover:underline">
                <Avatar src={p.user.avatar_url} size={20} />
                {p.user.login}
              </a>
            )}
            {p && (
              <span className="flex min-w-0 max-w-full items-center gap-1 font-mono text-xs">
                <span className="truncate rounded-[5px] bg-wash px-1.5 py-0.5 text-nickel" title={p.base.ref}>{p.base.ref}</span>
                <ArrowLeft className="size-3 shrink-0" aria-label="from" />
                <span className="truncate rounded-[5px] bg-wash px-1.5 py-0.5 text-nickel" title={p.head.ref}>{p.head.ref}</span>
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
        <a href={prUrl} data-gh={prUrl} className={button("secondary", "md", "self-start")}>
          Open on GitHub <ArrowUpRight className="size-3.5" aria-hidden />
        </a>
      </div>
    </header>
  );
}

/** One "· item" of a meta line; the dot stays with its item when the line wraps. */
function Meta({ children }: { children: ReactNode }) {
  return (
    <span className="whitespace-nowrap">
      <span aria-hidden className="mr-1.5">
        ·
      </span>
      {children}
    </span>
  );
}

function History({ history, now }: { history: Score[]; now: Date }) {
  return (
    <Card title="Rank history" icon={HistoryIcon} aside={`${history.length} ${history.length === 1 ? "ranking" : "rankings"}`} id="history">
      <ol className="divide-y">
        {history.map((s) => {
          const sha = shortSha(s.head_sha);
          const model = modelShort(s.model_version);
          return (
            <li key={s.delivery_id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-4 py-3">
              <div className="min-w-0">
                <p className="flex min-w-0 items-center gap-2">
                  {isRanked(s) ? <Band band={s.rank_band} /> : <Unranked reason={s.unranked_reason} />}
                  <span className="tabular text-sm font-medium">{s.rank_score?.toFixed(2) ?? "–"}</span>
                  {model && (
                    <span className="truncate text-xs text-grey" title={s.model_version ?? undefined}>
                      {model}
                    </span>
                  )}
                </p>
                <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-grey">
                  <When at={s.scored_at} now={now} />
                  {s.trigger && <Meta>{s.trigger}</Meta>}
                  {sha && (
                    <Meta>
                      <code className="font-mono">{sha}</code>
                    </Meta>
                  )}
                </p>
              </div>
              <OutcomeBar clean={s.p_lands_clean} rework={s.p_lands_after_rework} nowhere={s.p_goes_nowhere} className="w-20" align="end" />
            </li>
          );
        })}
      </ol>
    </Card>
  );
}
