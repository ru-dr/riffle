// The ranked queue of one installation: the latest score of each open PR, highest rank first,
// unranked PRs after them with their reason. Titles, authors and sizes come from GitHub with the
// user's own token; if GitHub does not answer, the rows show Riffle's data alone. Read-only: Riffle
// never merges, approves or hides a PR, so this page offers no such action.
import Link from "next/link";
import { AutoSubmitSelect } from "@/components/auto-submit-select";
import { StateIcon } from "@/components/pr/ci-panel";
import { Avatar, Band, ButtonLink, LineDelta, Notice, OutcomeBar, ScoreChip, Unranked, When } from "@/components/ui";
import { BASE_PATH, requireInstallation } from "@/lib/auth";
import { config, installUrl } from "@/lib/github";
import { stage } from "@/lib/onboarding";
import { prMeta, type CiRollup, type PrMeta } from "@/lib/pulls";
import { openQueue, overview, PLAN_LABEL, QUEUE_DAYS, rankedRepos, type Overview } from "@/lib/queries";
import { BAND_LABEL, buildQueue, MODE_LABEL, pct, type Queue, type RankBand, type Score } from "@/lib/ranking";

export async function generateMetadata() {
  return { title: "Queue" };
}

type Search = { welcome?: string; repo?: string; band?: string };
const BANDS: RankBand[] = ["senior_recommended", "review_first", "standard"];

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
  const ranked = rankedRepos(info);
  const all = [...queue.ranked.flatMap((g) => g.items), ...queue.unranked];
  const total = all.length;
  const meta = total ? await prMeta(session.token, all) : new Map<string, PrMeta>();
  const github = config().githubUrl;
  const settings = `${github}/${installation.account_type === "User" ? "settings" : `organizations/${installation.account_login}/settings`}/installations/${id}`;

  const repos = [...new Set(all.map((x) => x.repo))].sort();
  const repo = sp.repo && repos.includes(sp.repo) ? sp.repo : null;
  const band = BANDS.includes(sp.band as RankBand) ? (sp.band as RankBand) : null;
  const keep = (x: Score) => (!repo || x.repo === repo) && (!band || x.rank_band === band);
  const groups = queue.ranked.map((g) => ({ ...g, items: g.items.filter(keep) })).filter((g) => g.items.length);
  const unranked = band ? [] : queue.unranked.filter(keep);
  const shown = groups.reduce((n, g) => n + g.items.length, 0) + unranked.length;
  const counts = Object.fromEntries(BANDS.map((b) => [b, all.filter((x) => x.rank_band === b && (!repo || x.repo === repo)).length]));

  const href = (o: { repo?: string | null; band?: string | null }) => {
    const q = new URLSearchParams();
    const r = o.repo === undefined ? repo : o.repo;
    const b = o.band === undefined ? band : o.band;
    if (r) q.set("repo", r);
    if (b) q.set("band", b);
    const qs = q.toString();
    return `/i/${id}${qs ? `?${qs}` : ""}`;
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">Review queue</h1>
          <p className="mt-1 text-sm text-nickel">
            Open pull requests on <span className="font-medium text-ink">{installation.account_login}</span>, most likely
            to land first.
          </p>
        </div>
        <a
          href={settings}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border bg-surface px-3 py-1.5 text-[13px] font-medium text-ink hover:border-nickel"
        >
          Manage repositories <span aria-hidden>↗</span>
        </a>
      </div>

      {s === "ready" && (
        <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-stroke md:grid-cols-4">
          <Stat label="Open pull requests" value={total} />
          <Stat label="Ranked" value={total - queue.unranked.length} hint={queue.unranked.length ? `${queue.unranked.length} shown unranked` : "All ranked"} />
          <Stat
            label="Repositories ranked"
            value={ranked < info.repos ? `${ranked} / ${info.repos}` : info.repos}
            hint={ranked < info.repos ? `${PLAN_LABEL[info.plan.plan]} plan limit` : `${PLAN_LABEL[info.plan.plan]} plan`}
          />
          <Stat label="Senior review" value={counts.senior_recommended ?? 0} hint="Top 5% of a repository's PRs" accent />
        </dl>
      )}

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
        <Notice title="Setting up: waiting for the first pull request" tone="progress">
          <p>
            Riffle is installed. Each pull request is scored when it is opened, pushed to, or marked ready for review,
            so the queue fills as your team works. Pull requests opened before the install appear after their next push.
          </p>
        </Notice>
      )}
      {s === "suspended" && (
        <Notice title="The App is suspended on this account">
          <p>New pull requests are not scored while it is suspended. Earlier scores are shown below.</p>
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
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-surface p-1.5">
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter by band">
            <FilterChip href={href({ band: null })} active={!band}>
              All <span className="tabular text-grey">{all.filter((x) => !repo || x.repo === repo).length}</span>
            </FilterChip>
            {BANDS.map((b) => (
              <FilterChip key={b} href={href({ band: band === b ? null : b })} active={band === b}>
                <span className={`h-1.5 w-1.5 rounded-full ${BAND_DOT[b]}`} aria-hidden />
                {BAND_LABEL[b]} <span className="tabular text-grey">{counts[b]}</span>
              </FilterChip>
            ))}
          </div>
          {repos.length > 1 && (
            <form action={`${BASE_PATH}/i/${id}`} method="get" className="ml-auto flex items-center gap-2 pr-1 text-[13px]">
              {band && <input type="hidden" name="band" value={band} />}
              <label htmlFor="repo" className="text-grey">
                Repository
              </label>
              <AutoSubmitSelect
                id="repo"
                name="repo"
                defaultValue={repo ?? ""}
                className="max-w-[16rem] truncate rounded-md border bg-bg px-2 py-1 text-[13px] text-ink hover:border-nickel focus-visible:outline-2 focus-visible:outline-accent"
              >
                <option value="">All repositories</option>
                {repos.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </AutoSubmitSelect>
              <noscript>
                <button type="submit" className="rounded-md border bg-surface px-2.5 py-1 font-medium hover:border-nickel">
                  Apply
                </button>
              </noscript>
            </form>
          )}
          {(repo || band) && (
            <Link href={`/i/${id}`} className="text-[13px] text-accent hover:underline">
              Clear filters
            </Link>
          )}
        </div>
      )}

      {groups.map((g) => (
        <section key={g.mode} aria-labelledby={`mode-${g.mode}`} className="space-y-2">
          <div className="flex items-baseline justify-between gap-3">
            <h2 id={`mode-${g.mode}`} className="text-sm font-semibold text-nickel">
              {MODE_LABEL[g.mode]} <span className="tabular font-normal text-grey">{g.items.length}</span>
            </h2>
            <OutcomeKey />
          </div>
          <div className="rounded-lg border bg-surface">
            <ColumnHeads />
            <ol className="divide-y">
              {g.items.map((x, i) => (
                <PrRow key={x.delivery_id} id={id} s={x} meta={meta.get(`${x.repo}#${x.pr_number}`)} position={i + 1} />
              ))}
            </ol>
          </div>
        </section>
      ))}

      {unranked.length > 0 && (
        <section aria-labelledby="unranked" className="space-y-2">
          <div>
            <h2 id="unranked" className="text-sm font-semibold text-nickel">
              Not ranked <span className="tabular font-normal text-grey">{unranked.length}</span>
            </h2>
            <p className="text-sm text-grey">Still in the queue; review them as you normally would.</p>
          </div>
          <div className="rounded-lg border bg-surface">
            <ColumnHeads />
            <ul className="divide-y">
              {unranked.map((x) => (
                <PrRow key={x.delivery_id} id={id} s={x} meta={meta.get(`${x.repo}#${x.pr_number}`)} />
              ))}
            </ul>
          </div>
        </section>
      )}

      {s === "ready" && total === 0 && (
        <div className="rounded-lg border border-dashed bg-surface px-6 py-12 text-center">
          <p className="text-[15px] font-semibold">No open pull requests</p>
          <p className="mt-1 text-sm text-grey">Nothing scored in the last {QUEUE_DAYS} days is still open. New PRs appear here as they are opened or pushed.</p>
        </div>
      )}
      {total > 0 && shown === 0 && (
        <div className="rounded-lg border border-dashed bg-surface px-6 py-10 text-center">
          <p className="text-[15px] font-semibold">No pull requests match these filters</p>
          <Link href={`/i/${id}`} className="mt-2 inline-block text-sm text-accent hover:underline">
            Show the whole queue
          </Link>
        </div>
      )}
    </div>
  );
}

const BAND_DOT: Record<RankBand, string> = { senior_recommended: "bg-alert", review_first: "bg-warn", standard: "bg-grey" };

function Stat({ label, value, hint, accent }: { label: string; value: React.ReactNode; hint?: string; accent?: boolean }) {
  return (
    <div className="bg-surface px-4 py-3">
      <dt className="eyebrow text-grey">{label}</dt>
      <dd className={`tabular mt-1 text-xl font-semibold ${accent ? "brand-text" : "text-ink"}`}>{value}</dd>
      {hint && <dd className="mt-0.5 truncate text-[12px] text-grey">{hint}</dd>}
    </div>
  );
}

function FilterChip({ href, active, children }: { href: string; active: boolean; children: React.ReactNode }) {
  return (
    <Link
      href={href}
      aria-current={active ? "true" : undefined}
      className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[13px] font-medium text-nickel hover:bg-wash hover:text-ink aria-[current=true]:bg-wash aria-[current=true]:text-ink aria-[current=true]:shadow-[inset_0_0_0_1px_var(--color-stroke)]"
    >
      {children}
    </Link>
  );
}

function OutcomeKey() {
  const k = (c: string, l: string) => (
    <span className="flex items-center gap-1">
      <span className={`h-2 w-2 rounded-sm ${c}`} aria-hidden />
      {l}
    </span>
  );
  return (
    <span className="hidden items-center gap-3 text-[12px] text-grey sm:flex">
      {k("bg-clean", "lands clean")}
      {k("bg-rework", "after rework")}
      {k("bg-nowhere", "goes nowhere")}
    </span>
  );
}

/**
 * The queue's columns. Below xl a row is a card (title, then band, outcome and rank). From xl it is
 * a table row on this grid (position, PR, band, outcome, rank, scored); from 3xl (1792px) size and
 * CI get their own columns and the outcome its numbers. The column heads use the same grid.
 */
const COLS =
  "xl:grid xl:items-center xl:gap-x-4 xl:grid-cols-[1.5rem_minmax(0,1fr)_8.75rem_9rem_4.25rem_4.75rem] " +
  "3xl:gap-x-5 3xl:grid-cols-[1.75rem_minmax(0,1fr)_7rem_6.5rem_9rem_minmax(12rem,16rem)_4.5rem_5.5rem]";

function ColumnHeads() {
  return (
    <div className={`eyebrow hidden border-b px-4 py-2 text-grey xl:grid ${COLS}`} aria-hidden>
      <span className="text-right">#</span>
      <span>Pull request</span>
      <span className="hidden 3xl:block">Size</span>
      <span className="hidden 3xl:block">CI</span>
      <span>Band</span>
      <span>Outcome</span>
      <span className="text-right">Rank</span>
      <span className="text-right">Scored</span>
    </div>
  );
}

function PrRow({ id, s, meta, position }: { id: string; s: Score; meta?: PrMeta; position?: number }) {
  const now = new Date();
  const ranked = position !== undefined;
  const href = `/i/${id}/${s.repo}/pull/${s.pr_number}`;
  return (
    <li className={`group relative flex flex-col gap-3 px-4 py-3.5 hover:bg-wash sm:flex-row sm:items-center sm:gap-4 xl:py-3 ${COLS}`}>
      <span
        className="tabular hidden w-6 shrink-0 text-right text-sm text-grey sm:block xl:w-auto"
        aria-label={ranked ? `Position ${position}` : undefined}
      >
        {position ?? ""}
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Avatar src={meta?.avatar} alt="" size={28} />
        <div className="min-w-0 flex-1">
          <Link href={href} className="block truncate text-[15px] font-medium text-ink after:absolute after:inset-0 group-hover:underline">
            {meta?.title ?? (
              <span className="whitespace-nowrap">
                {s.repo}#{s.pr_number}
              </span>
            )}
            {meta?.draft && <span className="ml-2 rounded-full border px-1.5 py-px align-middle text-[11px] font-normal text-grey">Draft</span>}
          </Link>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] text-grey">
            <span className="whitespace-nowrap text-nickel">
              {s.repo}
              <span className="text-grey">#{s.pr_number}</span>
            </span>
            {meta?.author && <span className="whitespace-nowrap">by {meta.author}</span>}
            {meta && (
              <span className="whitespace-nowrap">
                opened <When at={meta.createdAt} now={now} />
              </span>
            )}
            {meta && (
              <span className="3xl:hidden">
                <LineDelta add={meta.additions} del={meta.deletions} />
              </span>
            )}
            {meta?.ci && (
              <span className="3xl:hidden">
                <CiBadge ci={meta.ci} />
              </span>
            )}
            {s.explanation && <span className="block w-full truncate">{s.explanation}</span>}
          </p>
        </div>
      </div>
      <div className="hidden text-[12px] text-grey 3xl:block">
        {meta ? (
          <>
            <LineDelta add={meta.additions} del={meta.deletions} />
            <p className="tabular mt-0.5">
              {meta.files} {meta.files === 1 ? "file" : "files"}
            </p>
          </>
        ) : (
          "–"
        )}
      </div>
      <div className="hidden 3xl:block">{meta?.ci ? <CiBadge ci={meta.ci} /> : <span className="text-[12px] text-grey">–</span>}</div>
      <div className="relative z-10 flex shrink-0 flex-wrap items-center gap-2 pl-10 sm:justify-end sm:gap-3 sm:pl-0 xl:contents">
        {ranked ? (
          <>
            <span className="relative z-10">
              <Band band={s.rank_band} />
            </span>
            <div className="relative z-10 xl:flex xl:flex-col xl:gap-1.5">
              <OutcomeBar clean={s.p_lands_clean} rework={s.p_lands_after_rework} nowhere={s.p_goes_nowhere} className="w-16 sm:w-24 xl:w-full" />
              <OutcomeNumbers s={s} />
            </div>
            <span className="relative z-10 xl:text-right">
              <ScoreChip score={s.rank_score} clean={s.p_lands_clean} rework={s.p_lands_after_rework} mode={s.rank_mode} />
            </span>
          </>
        ) : (
          <span className="relative z-10 xl:col-span-3">
            <Unranked reason={s.unranked_reason} />
          </span>
        )}
        <span className="hidden whitespace-nowrap text-[12px] text-grey sm:inline sm:w-20 sm:text-right xl:w-auto" title="Scored">
          <When at={s.scored_at} now={now} />
        </span>
      </div>
    </li>
  );
}

/** The three probabilities under the bar, from 3xl where the column has room for them. */
function OutcomeNumbers({ s }: { s: Score }) {
  if (s.p_lands_clean === null || s.p_lands_after_rework === null || s.p_goes_nowhere === null) return null;
  const n = (dot: string, label: string, p: number) => (
    <span className="flex items-center gap-1" title={label}>
      <span className={`h-1.5 w-1.5 rounded-full ${dot}`} aria-hidden />
      {pct(p)}
    </span>
  );
  return (
    <span className="tabular hidden justify-between gap-2 text-[11.5px] text-nickel 3xl:flex" aria-hidden>
      {n("bg-clean", "Lands clean", s.p_lands_clean)}
      {n("bg-rework", "Lands after rework", s.p_lands_after_rework)}
      {n("bg-nowhere", "Goes nowhere", s.p_goes_nowhere)}
    </span>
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
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[12px] text-nickel">
      <span className="sr-only">CI:</span>
      <span aria-hidden className="flex">
        <StateIcon state={c.state} />
      </span>
      <span>{c.label}</span>
    </span>
  );
}
