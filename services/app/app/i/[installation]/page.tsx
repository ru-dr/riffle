// The ranked queue of one installation; unranked PRs follow with their reason. Read-only: Riffle never merges,
// approves or hides a PR. Filters, search and pages are search params, so every view is a link.
import { ArrowDownWideNarrow, ArrowRight, CircleCheck, FolderGit2, GitPullRequest, Inbox, SearchX, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { Fragment } from "react";
import { AutoSubmitSelect } from "@/components/auto-submit-select";
import { FirstRun } from "@/components/first-run";
import { LiveQueue } from "@/components/live-queue";
import { Drivers } from "@/components/pr/drivers";
import { RowToggle } from "@/components/row-toggle";
import { Shortcuts } from "@/components/shortcuts";
import { StateIcon } from "@/components/pr/ci-panel";
import { QueueSearch } from "@/components/queue-search";
import {
  Avatar,
  Band,
  button,
  ButtonLink,
  EmptyState,
  SELECT,
  LineDelta,
  ModeNotice,
  LINK,
  Notice,
  OutcomeBar,
  Pager,
  ScoreChip,
  SEGMENT,
  SEGMENTED,
  StaleTag,
  Tag,
  Unranked,
  When,
  isStale,
} from "@/components/ui";
import type { Attribution } from "@/lib/attribution";
import { BASE_PATH, requireInstallation } from "@/lib/auth";
import { attributionsFor } from "@/lib/explanations";
import { config, installUrl } from "@/lib/github";
import { stage } from "@/lib/onboarding";
import { prMeta, prTitles, SEARCH_LIMIT, type CiRollup, type PrMeta } from "@/lib/pulls";
import { openQueue, overview, PLAN_LABEL, QUEUE_DAYS, rankedRepos, type Overview } from "@/lib/queries";
import { BANDS, matches, needsText, paginate, parsePage, parseQuery, parseView, regroup, selectView, viewQuery, type QueueEntry, type QueueStatus } from "@/lib/queue-view";
import { BAND_LABEL, buildQueue, isRanked, MODE_LABEL, type Queue, type RankBand, type Score } from "@/lib/ranking";
import { readMode } from "@/lib/settings";

export async function generateMetadata() {
  return { title: "Queue" };
}

type Search = { welcome?: string; status?: string; repo?: string; band?: string; q?: string; page?: string };

export default async function QueuePage({
  params,
  searchParams,
}: {
  params: Promise<{ installation: string }>;
  searchParams: Promise<Search>;
}) {
  const { installation: id } = await params;
  const sp = await searchParams;
  const { session, installation } = await requireInstallation(id);

  let info: Overview;
  let queue: Queue = { ranked: [], unranked: [] };
  const mode = readMode(id); // never rejects: a failed read shows no notice
  try {
    info = await overview(id);
    if (stage(info) !== "registering") queue = buildQueue(await openQueue(id));
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "queue read failed", tenant_id: id, error: String(e) }));
    return (
      <Notice title="The queue could not be loaded" tone="alert">
        <p>Riffle could not reach its database. Your pull requests are unaffected; try again in a minute.</p>
      </Notice>
    );
  }

  const s = stage(info);
  const riffleMode = await mode;
  const ranked = rankedRepos(info);
  const all = [...queue.ranked.flatMap((g) => g.items), ...queue.unranked];
  const total = all.length;
  const github = config().githubUrl;
  const settings = `${github}/${installation.account_type === "User" ? "settings" : `organizations/${installation.account_login}/settings`}/installations/${id}`;

  // Views: ranked PRs (in rank order) and unranked ones (newest first) never share a list. Within a view, repo
  // (and in the ranked view, band) narrow it, and rank positions are counted within them.
  const repos = [...new Set(all.map((x) => x.repo))].sort();
  const viewFilter = parseView(sp, repos);
  const { status, repo, band } = viewFilter;
  const inRepo = (x: Score) => !repo || x.repo === repo;
  const filtered = selectView(queue, viewFilter);
  const rankedCount = queue.ranked.reduce((n, g) => n + g.items.filter(inRepo).length, 0);
  const unrankedCount = queue.unranked.filter(inRepo).length;
  const counts = Object.fromEntries(BANDS.map((b) => [b, all.filter((x) => isRanked(x) && x.rank_band === b && inRepo(x)).length]));

  // Search: repo and number on the rows; title and author from one light GitHub read, only while searching for text.
  const query = parseQuery(sp.q);
  /** The view and search, carried to each PR page so it can step through this same list. */
  const ctx = viewQuery(viewFilter, query);
  const titles = needsText(query) && filtered.length ? await prTitles(session.token, filtered.map((e) => e.s)) : null;
  const searched = query ? filtered.filter((e) => matches(e.s, query, titles?.get(`${e.s.repo}#${e.s.pr_number}`))) : filtered;
  const partial = needsText(query) && filtered.length > SEARCH_LIMIT;

  // One page, and GitHub's details for its rows only.
  const paged = paginate(searched, parsePage(sp.page));
  const [meta, attrs] = await Promise.all([
    paged.items.length ? prMeta(session.token, paged.items.map((e) => e.s)) : new Map<string, PrMeta>(),
    // The inline reasons; fail open: a row without them simply has no chevron.
    attributionsFor(id, paged.items.filter((e) => isRanked(e.s)).map((e) => e.s.delivery_id)).catch(() => new Map<string, Attribution>()),
  ]);
  const view = regroup(paged.items);

  const href = (o: { status?: QueueStatus; repo?: string | null; band?: string | null; q?: string | null; page?: number }) => {
    const q = new URLSearchParams();
    const st = o.status ?? status;
    const r = o.repo === undefined ? repo : o.repo;
    const b = st === "unranked" ? null : o.band === undefined ? band : o.band;
    const text = o.q === undefined ? query?.raw : o.q;
    if (st === "unranked") q.set("status", st);
    if (r) q.set("repo", r);
    if (b) q.set("band", b);
    if (text) q.set("q", text);
    if (o.page && o.page > 1) q.set("page", String(o.page));
    const qs = q.toString();
    return `/i/${id}${qs ? `?${qs}` : ""}`;
  };
  const filteredView = !!(repo || band || query);

  return (
    <div className="space-y-6">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight">Review queue</h1>
        <p className="mt-1 text-sm text-nickel">
          Open pull requests on <span className="font-medium text-ink">{installation.account_login}</span>
          {status === "unranked" ? " that Riffle could not rank, newest first." : ", in rank order."}
        </p>
      </div>

      {s === "ready" && total > 0 && (
        <dl className="grid gap-3 sm:grid-cols-3">
          <StatCard icon={GitPullRequest} label="Open PRs" value={total} hint={`Scored in the last ${QUEUE_DAYS} days`}>
            <BandSplit
              parts={[
                ...BANDS.map((b) => ({ n: all.filter((x) => isRanked(x) && x.rank_band === b).length, color: BAND_DOT[b], label: BAND_LABEL[b] })),
                { n: queue.unranked.length, color: "bg-nowhere", label: "Not ranked" },
              ]}
            />
          </StatCard>
          <StatCard
            icon={ArrowDownWideNarrow}
            label="Ranked"
            value={total - queue.unranked.length}
           
            hint={queue.unranked.length ? `${queue.unranked.length} listed without a rank` : "Every open PR has a rank"}
          >
            <BandSplit
              parts={[
                { n: total - queue.unranked.length, color: "bg-accent", label: "Ranked" },
                { n: queue.unranked.length, color: "bg-nowhere", label: "Not ranked" },
              ]}
            />
          </StatCard>
          <StatCard
            icon={FolderGit2}
            label="Repos ranked"
            value={ranked < info.repos ? `${ranked} of ${info.repos}` : info.repos}
           
            hint={ranked < info.repos ? `${PLAN_LABEL[info.plan.plan]} plan limit` : `${PLAN_LABEL[info.plan.plan]} plan`}
          >
            <RepoDots ranked={ranked} total={info.repos} />
          </StatCard>
        </dl>
      )}

      {s !== "registering" && <ModeNotice mode={riffleMode} settingsHref={`${BASE_PATH}/i/${id}/settings#general`} />}

      {s === "registering" && (
        <Notice title="Setting up" tone="progress">
          <p>
            {sp.welcome ? "Thanks for installing Riffle. " : ""}
            Riffle is registering this installation from GitHub&apos;s install event. This usually takes under a
            minute.
          </p>
          <ButtonLink href={`${BASE_PATH}/i/${id}`}>Check again</ButtonLink>
        </Notice>
      )}
      {s === "waiting" && (
        <FirstRun
          account={installation.account_login}
          repos={info.repos}
          enabledRepos={info.enabled_repos}
          githubSettings={settings}
          settings={`/i/${id}/settings`}
        />
      )}
      {s === "suspended" && (
        <Notice title="The App is suspended on this account">
          <p>New pull requests are not ranked while it is suspended. Earlier rankings are shown below.</p>
          <ButtonLink href={settings}>Open the installation on GitHub</ButtonLink>
        </Notice>
      )}
      {s === "deleting" && (
        <Notice title="The App was uninstalled" tone="alert">
          <p>
            This account&apos;s data is deleted 30 days after the uninstall. Installing the App again before then keeps
            it.
          </p>
          {installUrl(config()) && <ButtonLink href={installUrl(config()) as string}>Install again</ButtonLink>}
        </Notice>
      )}

      {total > 0 && (
        <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between lg:gap-x-6">
          <div className="flex flex-wrap items-center gap-2">
            <div className={`${SEGMENTED} inline-flex`} role="group" aria-label="Ranked or unranked">
              <Link href={href({ status: "ranked", page: 1 })} aria-current={status === "ranked" ? "true" : undefined} className={SEGMENT}>
                Ranked <span className={COUNT}>{rankedCount}</span>
              </Link>
              <Link href={href({ status: "unranked", page: 1 })} aria-current={status === "unranked" ? "true" : undefined} className={SEGMENT}>
                Unranked <span className={COUNT}>{unrankedCount}</span>
              </Link>
            </div>
            {status === "ranked" && (
            <div className={`${SEGMENTED} inline-flex`} role="group" aria-label="Filter by band">
              <Link href={href({ band: null })} aria-current={!band ? "true" : undefined} className={SEGMENT}>
                All <span className={COUNT}>{rankedCount}</span>
              </Link>
              {BANDS.map((b) => (
                <Link key={b} href={href({ band: band === b ? null : b })} aria-current={band === b ? "true" : undefined} className={SEGMENT}>
                  <span className={`size-1.5 rounded-full ${BAND_DOT[b]}`} aria-hidden />
                  <span className="hidden md:inline">{BAND_LABEL[b]}</span>
                  <span className="md:hidden">{BAND_SHORT[b]}</span>
                  <span className={COUNT}>{counts[b]}</span>
                </Link>
              ))}
            </div>
            )}
            {filteredView && (
              <Link href={href({ repo: null, band: null, q: null })} className={button("ghost")}>
                Clear filters
              </Link>
            )}
          </div>
          <div className="flex w-full min-w-0 flex-col gap-2 sm:flex-row sm:items-center lg:ml-auto lg:w-auto">
            {repos.length > 1 && (
              <form action={`${BASE_PATH}/i/${id}`} method="get" className="flex min-w-0 items-center gap-2 max-sm:w-full">
                {status === "unranked" && <input type="hidden" name="status" value="unranked" />}
                {band && <input type="hidden" name="band" value={band} />}
                {query && <input type="hidden" name="q" value={query.raw} />}
                <label htmlFor="repo" className="sr-only">
                  Repository
                </label>
                <AutoSubmitSelect id="repo" name="repo" defaultValue={repo ?? ""} className={`${SELECT} max-sm:w-full sm:max-w-[16rem]`}>
                  <option value="">All repositories</option>
                  {repos.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </AutoSubmitSelect>
                <noscript>
                  <button type="submit" className={button("secondary")}>
                    Apply
                  </button>
                </noscript>
              </form>
            )}
            <QueueSearch action={`${BASE_PATH}/i/${id}`} initial={query?.raw ?? ""} placeholder="Search pull requests" className="w-full min-w-0 sm:w-auto sm:flex-1 lg:w-72 lg:flex-none" />
          </div>
        </div>
      )}
      {(s === "waiting" || (s === "ready" && total > 0)) && <LiveQueue installation={id} renderedAt={new Date().toISOString()} />}
      {s === "ready" && total > 0 && <Shortcuts scope="queue" />}
      {query && (titles !== null && titles.size === 0 ? (
        <p className="-mt-3 text-xs text-grey">GitHub could not be read, so titles and authors are not searched: matching repo and number only.</p>
      ) : partial ? (
        <p className="-mt-3 text-xs text-grey">Titles and authors are searched in the first {SEARCH_LIMIT} pull requests; the rest match on repo and number.</p>
      ) : null)}

      {view.groups.map((g, i) => (
        <section key={g.mode} aria-labelledby={`mode-${g.mode}`} className="space-y-2.5">
          <div className="flex items-baseline justify-between gap-3">
            <h2 id={`mode-${g.mode}`} className="text-title font-semibold text-ink">
              {MODE_LABEL[g.mode]}
            </h2>
            {i === 0 && <OutcomeKey />}
          </div>
          <QueueList id={id} ctx={ctx} items={g.items} meta={meta} attrs={attrs} ranked caption={`${MODE_LABEL[g.mode]}: open pull requests in rank order`} />
        </section>
      ))}

      {view.unranked.length > 0 && (
        <section aria-labelledby="unranked" className="space-y-2.5">
          <h2 id="unranked" className="sr-only">
            Not ranked
          </h2>
          <QueueList id={id} ctx={ctx} items={view.unranked} meta={meta} attrs={attrs} ranked={false} caption="Open pull requests without a rank" />
        </section>
      )}

      {paged.total > 0 && (
        <Pager page={paged.page} pages={paged.pages} from={paged.from} to={paged.to} total={paged.total} href={(n) => href({ page: n })} />
      )}

      {s === "ready" && total === 0 && (
        <EmptyState icon={Inbox} title="No open pull requests" art>
          Nothing ranked in the last {QUEUE_DAYS} days is still open. New PRs appear here as they are opened or pushed.
        </EmptyState>
      )}
      {total > 0 && paged.total === 0 && !filteredView && (
        <EmptyState
          icon={status === "unranked" ? CircleCheck : Inbox}
          title={status === "unranked" ? "Every open pull request has a rank" : "Nothing is ranked yet"}
          action={
            <Link href={href({ status: status === "unranked" ? "ranked" : "unranked", page: 1 })} className={button("secondary")}>
              {status === "unranked" ? "Show the ranked queue" : "Show the unranked ones"}
            </Link>
          }
        >
          {status === "unranked"
            ? "Nothing is waiting without a rank."
            : "The open pull requests are listed without a rank until a model can score them."}
        </EmptyState>
      )}
      {total > 0 && paged.total === 0 && filteredView && (
        <EmptyState
          icon={SearchX}
          title={query ? `No pull requests match “${query.raw}”` : "No pull requests match these filters"}
          action={
            <Link href={query ? href({ q: null }) : href({ repo: null, band: null })} className={button("secondary")}>
              {query ? "Clear the search" : "Clear the filters"}
            </Link>
          }
        >
          {query ? "Search matches the title, author, repository and PR number." : null}
        </EmptyState>
      )}
    </div>
  );
}

const BAND_DOT: Record<RankBand, string> = { senior_recommended: "bg-alert", review_first: "bg-warn", standard: "bg-grey" };
/** A count beside a label: muted and tabular. */
const COUNT = "tabular font-normal text-grey";
const BAND_SHORT: Record<RankBand, string> = { senior_recommended: "Senior", review_first: "First", standard: "Standard" };

/** A compact figure: a muted icon and label, the number, one quiet detail and a caption. */
function StatCard({
  icon: Icon,
  label,
  value,
  hint,
  children,
}: {
  icon: LucideIcon;
  label: string;
  value: React.ReactNode;
  hint: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border bg-surface">
      <div className="px-4 pb-3.5 pt-3">
        <dt className="flex items-center gap-1.5 text-ui text-grey">
          <Icon className="size-3.5" aria-hidden />
          {label}
        </dt>
        <dd className="tabular mt-1 text-2xl font-semibold leading-8 text-ink">{value}</dd>
        <dd className="mt-2">{children}</dd>
        <dd className="mt-1.5 truncate text-xs text-grey" title={hint}>
          {hint}
        </dd>
      </div>
    </div>
  );
}

/** Shares of a whole as one thin stacked bar; the parts are named in its label and its title. */
function BandSplit({ parts }: { parts: { n: number; color: string; label: string }[] }) {
  const sum = parts.reduce((a, p) => a + p.n, 0) || 1;
  const text = parts.filter((p) => p.n > 0).map((p) => `${p.n} ${p.label.toLowerCase()}`).join(", ");
  return (
    <span className="flex h-1.5 w-full max-w-56 gap-px overflow-hidden rounded-full bg-wash" role="img" aria-label={text} title={text}>
      {parts.map((p) => (p.n > 0 ? <span key={p.label} className={p.color} style={{ width: `${(p.n / sum) * 100}%` }} /> : null))}
    </span>
  );
}

/** One dot per repository: filled when ranked, hollow when not; long lists end in "+n". */
function RepoDots({ ranked, total }: { ranked: number; total: number }) {
  const MAX = 24;
  const shown = Math.min(total, MAX);
  return (
    <span className="flex h-1.5 items-center gap-1" role="img" aria-label={`${ranked} of ${total} repositories ranked`} title={`${ranked} of ${total} ranked`}>
      {Array.from({ length: shown }, (_, i) => (
        <span key={i} className={`size-1.5 shrink-0 rounded-full ${i < ranked ? "bg-accent" : "border border-grey/60"}`} />
      ))}
      {total > MAX && <span className="tabular ml-0.5 text-2xs leading-none text-grey">+{total - MAX}</span>}
    </span>
  );
}

function OutcomeKey() {
  const k = (c: string, l: string) => (
    <span className="flex items-center gap-1">
      <span className={`size-2 rounded-sm ${c}`} aria-hidden />
      {l}
    </span>
  );
  return (
    <span className="hidden items-center gap-3 text-xs text-grey sm:flex">
      {k("bg-clean", "lands clean")}
      {k("bg-rework", "after rework")}
      {k("bg-nowhere", "goes nowhere")}
    </span>
  );
}

/**
 * Header and body cells. Widths are in em of the header's 12px text, so they grow with the text (zoom, a
 * minimum font size); each fits its widest value with room to spare; only the PR title column flexes and truncates.
 */
const TH = "sticky top-14 z-20 border-b bg-surface px-3 py-2 text-left align-bottom text-xs font-medium leading-tight text-grey";
const TD = "h-[3.75rem] border-b px-3 py-2.5 align-middle";
const WIDE = "hidden xl:table-cell";

/** One list of the queue: a table from lg, cards below it. */
function QueueList({
  id,
  ctx,
  items,
  meta,
  ranked,
  caption,
  attrs,
}: {
  id: string;
  ctx: string;
  items: QueueEntry[];
  meta: Map<string, PrMeta>;
  ranked: boolean;
  caption: string;
  /** Rank attributions by delivery id, for the inline reasons. */
  attrs: Map<string, Attribution>;
}) {
  const now = new Date();
  const rows = items.map(({ s, n }) => ({ s, m: meta.get(`${s.repo}#${s.pr_number}`), n: ranked ? n : undefined }));
  return (
    <>
      <div className="hidden rounded-lg border bg-surface lg:block">
        <table className="w-full table-fixed border-separate border-spacing-0 text-sm">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr>
              {ranked && <th scope="col" className={`${TH} w-[5.5em] rounded-tl-lg text-right`}>#</th>}
              <th scope="col" className={`${TH} ${ranked ? "" : "rounded-tl-lg pl-4"}`}>Pull request</th>
              {ranked ? (
                <>
                  <th scope="col" className={`${TH} w-[11em]`}>Band</th>
                  <th scope="col" className={`${TH} w-[13em]`}>Outcome</th>
                  <th scope="col" className={`${TH} w-[6.5em] text-right`}>Rank</th>
                </>
              ) : (
                <th scope="col" className={`${TH} w-[16em]`}>
                  Reason
                </th>
              )}
              <th scope="col" className={`${TH} ${WIDE} w-[8.5em]`}>CI</th>
              <th scope="col" className={`${TH} ${WIDE} w-[10em] text-right`}>Size</th>
              <th scope="col" className={`${TH} w-[8em] rounded-tr-lg text-right`}>{ranked ? "Ranked" : "Checked"}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ s, m, n }) => {
              const a = attrs.get(s.delivery_id);
              const why = `why-${s.delivery_id}`;
              return (
              <Fragment key={s.delivery_id}>
              <tr className={`group relative hover:bg-wash has-[[data-row]:focus-visible]:bg-wash [&:last-child>td]:border-b-0 ${a ? "[&:has(+tr[hidden]:last-child)>td]:border-b-0" : ""}`}>
                {ranked && (
                  <td className={`${TD} tabular text-right text-grey`}>
                    <span className="flex items-center justify-end gap-1">
                      {a && <RowToggle target={`${why}-t`} label={`${s.repo}#${s.pr_number}`} />}
                      {n ?? ""}
                    </span>
                  </td>
                )}
                <td className={`${TD} ${ranked ? "" : "pl-4"}`}>
                  <PrCell id={id} ctx={ctx} s={s} m={m} now={now} />
                </td>
                {isRanked(s) ? (
                  <>
                    <td className={TD}>
                      <Band band={s.rank_band} />
                    </td>
                    <td className={`${TD} relative z-10 hover:z-30 focus-within:z-30`}>
                      <OutcomeBar clean={s.p_lands_clean} rework={s.p_lands_after_rework} nowhere={s.p_goes_nowhere} className="w-32" />
                    </td>
                    <td className={`${TD} relative z-10 text-right hover:z-30 focus-within:z-30`}>
                      <ScoreChip score={s.rank_score} clean={s.p_lands_clean} rework={s.p_lands_after_rework} mode={s.rank_mode} />
                    </td>
                  </>
                ) : (
                  <td className={TD}>
                    <Unranked reason={s.unranked_reason} />
                  </td>
                )}
                <td className={`${TD} ${WIDE}`}>{m?.ci ? <CiBadge ci={m.ci} /> : <span className="text-grey">–</span>}</td>
                <td className={`${TD} ${WIDE} text-right`}>
                  {m ? (
                    <span className="flex flex-col items-end text-ui">
                      <LineDelta add={m.additions} del={m.deletions} />
                      <span className="tabular text-xs text-grey">
                        {m.files} {m.files === 1 ? "file" : "files"}
                      </span>
                    </span>
                  ) : (
                    <span className="text-grey">–</span>
                  )}
                </td>
                <td className={`${TD} tabular truncate text-right text-ui text-grey`}>
                  <When at={s.scored_at} now={now} />
                </td>
              </tr>
              {a && (
                <tr id={`${why}-t`} hidden className="[&:last-child>td]:border-b-0">
                  <td className="border-b" />
                  <td colSpan={7} className="border-b px-3 pb-4 pt-1">
                    <InlineReasons a={a} href={`/i/${id}/${s.repo}/pull/${s.pr_number}${ctx}#explain`} />
                  </td>
                </tr>
              )}
              </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      <ul className="divide-y rounded-lg border bg-surface lg:hidden" aria-label={caption}>
        {rows.map(({ s, m, n }) => (
          <li key={s.delivery_id} className="relative flex flex-col gap-2.5 px-4 py-3.5 hover:bg-wash">
            <div className="flex items-start gap-3">
              {n !== undefined && <span className="tabular min-w-[1.5em] shrink-0 pt-px text-right text-sm text-grey">{n}</span>}
              <div className="min-w-0 flex-1">
                <PrCell id={id} ctx={ctx} s={s} m={m} now={now} />
              </div>
              {isRanked(s) && (
                <span className="relative z-10 shrink-0 hover:z-30 focus-within:z-30">
                  <ScoreChip score={s.rank_score} clean={s.p_lands_clean} rework={s.p_lands_after_rework} mode={s.rank_mode} />
                </span>
              )}
            </div>
            <div className={`flex flex-wrap items-center gap-x-3 gap-y-2 ${n !== undefined ? "pl-[calc(1.5em+0.75rem)]" : ""}`}>
              {isRanked(s) ? <Band band={s.rank_band} /> : <Unranked reason={s.unranked_reason} />}
              {isRanked(s) && (
                <span className="relative z-10 hover:z-30 focus-within:z-30">
                  <OutcomeBar clean={s.p_lands_clean} rework={s.p_lands_after_rework} nowhere={s.p_goes_nowhere} className="w-24" />
                </span>
              )}
              {m?.ci && <CiBadge ci={m.ci} />}
              <span className="tabular ml-auto text-ui text-grey">
                <When at={s.scored_at} now={now} />
              </span>
              {attrs.has(s.delivery_id) && <RowToggle target={`why-${s.delivery_id}-c`} label={`${s.repo}#${s.pr_number}`} />}
            </div>
            {attrs.get(s.delivery_id) && (
              <div id={`why-${s.delivery_id}-c`} hidden className="relative z-10 border-t pt-3">
                <InlineReasons a={attrs.get(s.delivery_id) as Attribution} href={`/i/${id}/${s.repo}/pull/${s.pr_number}${ctx}#explain`} />
              </div>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

/** A row's top three drivers, in the PR page's layout, with the way to the full breakdown. Dashboard only (ADR 0020). */
function InlineReasons({ a, href }: { a: Attribution; href: string }) {
  return (
    <div className="max-w-3xl">
      <p className="mb-1 text-xs font-medium text-grey">What moved the rank most</p>
      <Drivers a={a} named={3} rest={false} />
      <Link href={href} className={`${LINK} mt-2 inline-flex items-center gap-1 text-ui`}>
        All {a.n_features} inputs on the PR page <ArrowRight className="size-3.5" aria-hidden />
      </Link>
    </div>
  );
}

/** Title, then repo#number · author · opened, then the explanation; the title's link covers the whole row. */
function PrCell({ id, ctx, s, m, now }: { id: string; ctx: string; s: Score; m?: PrMeta; now: Date }) {
  const href = `/i/${id}/${s.repo}/pull/${s.pr_number}${ctx}`;
  const ref = (
    <span className="whitespace-nowrap">
      {s.repo}
      <span className="text-grey">#{s.pr_number}</span>
    </span>
  );
  const sub = [
    m?.title ? ref : null,
    m?.author ? <span key="a">{m.author}</span> : null,
    m ? (
      <span key="o" className="whitespace-nowrap">
        opened <When at={m.createdAt} now={now} />
      </span>
    ) : null,
  ].filter(Boolean);
  return (
    <div className="flex min-w-0 items-center gap-3">
      {m?.avatar && <Avatar src={m.avatar} alt="" size={24} />}
      <div className="min-w-0">
        <span className="flex min-w-0 items-center gap-2">
          <Link
            href={href}
            title={m?.title}
            data-row
            data-gh={`${config().githubUrl}/${s.repo}/pull/${s.pr_number}`}
            style={{ outline: "none" }}
            className="truncate font-medium text-ink after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:rounded-md focus-visible:after:outline-2 focus-visible:after:outline-accent group-hover:underline"
          >
            {m?.title ?? ref}
          </Link>
          {m?.draft && <Tag tone="outline">Draft</Tag>}
          {isStale(s.head_sha, m?.headSha) && <StaleTag scored={s.head_sha} />}
        </span>
        {sub.length > 0 && (
          <p className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden text-ui text-nickel">
            {sub.map((x, i) => (
              <span key={i} className="flex min-w-0 items-center gap-1.5 truncate">
                {i > 0 && <span className="text-grey" aria-hidden>·</span>}
                {x}
              </span>
            ))}
          </p>
        )}
        {s.explanation && (
          <p className="mt-0.5 truncate text-ui text-grey" title={s.explanation}>
            {s.explanation}
          </p>
        )}
      </div>
    </div>
  );
}

const CI: Record<CiRollup, { state: "success" | "failure" | "pending"; label: string }> = {
  SUCCESS: { state: "success", label: "Passing" },
  FAILURE: { state: "failure", label: "Failing" },
  ERROR: { state: "failure", label: "Failing" },
  PENDING: { state: "pending", label: "Running" },
  EXPECTED: { state: "pending", label: "Waiting" },
};

/** The head commit's CI from the queue's one GraphQL call; the PR page has the full list. */
function CiBadge({ ci }: { ci: CiRollup }) {
  const c = CI[ci];
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 whitespace-nowrap text-xs text-nickel">
      <span className="sr-only">CI:</span>
      <span aria-hidden className="flex">
        <StateIcon state={c.state} />
      </span>
      <span className="truncate">{c.label}</span>
    </span>
  );
}
