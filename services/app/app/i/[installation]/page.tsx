// The ranked queue of one installation; unranked PRs follow with their reason. Read-only: Riffle never merges,
// approves or hides a PR.
import Link from "next/link";
import { AutoSubmitSelect } from "@/components/auto-submit-select";
import { StateIcon } from "@/components/pr/ci-panel";
import { Avatar, Band, ButtonLink, LineDelta, Notice, OutcomeBar, ScoreChip, Unranked, When } from "@/components/ui";
import { BASE_PATH, requireInstallation } from "@/lib/auth";
import { config, installUrl } from "@/lib/github";
import { stage } from "@/lib/onboarding";
import { prMeta, type CiRollup, type PrMeta } from "@/lib/pulls";
import { openQueue, overview, PLAN_LABEL, QUEUE_DAYS, rankedRepos, type Overview } from "@/lib/queries";
import { BAND_LABEL, buildQueue, isRanked, MODE_LABEL, type Queue, type RankBand, type Score } from "@/lib/ranking";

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
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-tight">Review queue</h1>
        <p className="mt-1 text-sm text-nickel">
          Open pull requests on <span className="font-medium text-ink">{installation.account_login}</span>, in rank order.
        </p>
      </div>

      {s === "ready" && (
        <dl className="grid grid-cols-3 gap-px overflow-hidden rounded-lg border bg-stroke">
          <Stat label="Open PRs" value={total} />
          <Stat label="Ranked" value={total - queue.unranked.length} hint={queue.unranked.length ? `${queue.unranked.length} shown unranked` : "All ranked"} />
          <Stat
            label="Repos ranked"
            value={ranked < info.repos ? `${ranked} / ${info.repos}` : info.repos}
            hint={ranked < info.repos ? `${PLAN_LABEL[info.plan.plan]} plan limit` : `${PLAN_LABEL[info.plan.plan]} plan`}
          />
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
        <section key={g.mode} aria-labelledby={`mode-${g.mode}`} className="space-y-2.5">
          <div className="flex items-baseline justify-between gap-3">
            <h2 id={`mode-${g.mode}`} className="text-sm font-semibold text-ink">
              {MODE_LABEL[g.mode]} <span className="tabular font-normal text-grey">{g.items.length}</span>
            </h2>
            <OutcomeKey />
          </div>
          <QueueList id={id} items={g.items} meta={meta} ranked caption={`${MODE_LABEL[g.mode]}: open pull requests in rank order`} />
        </section>
      ))}

      {unranked.length > 0 && (
        <section aria-labelledby="unranked" className="space-y-2.5">
          <div>
            <h2 id="unranked" className="text-sm font-semibold text-ink">
              Not ranked <span className="tabular font-normal text-grey">{unranked.length}</span>
            </h2>
            <p className="mt-0.5 text-[13px] text-grey">Still in the queue; review them as you normally would.</p>
          </div>
          <QueueList id={id} items={unranked} meta={meta} ranked={false} caption="Open pull requests without a rank" />
        </section>
      )}

      {s === "ready" && total === 0 && (
        <div className="rounded-lg border border-dashed bg-surface px-6 py-12 text-center">
          <p className="text-[15px] font-semibold">No open pull requests</p>
          <p className="mt-1 text-sm text-grey">Nothing ranked in the last {QUEUE_DAYS} days is still open. New PRs appear here as they are opened or pushed.</p>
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

function Stat({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <div className="bg-surface px-4 py-3">
      <dt className="eyebrow text-grey">{label}</dt>
      <dd className="tabular mt-1 text-xl font-semibold text-ink">{value}</dd>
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

/** Header cells: sticky under the top bar; CI and size join from xl. */
const TH = "sticky top-14 z-20 border-b bg-surface px-3 py-2.5 text-left text-[12px] font-medium text-grey";
const TD = "h-[3.75rem] border-b px-3 py-2.5 align-middle";
const WIDE = "hidden xl:table-cell";

/** One list of the queue: a table from lg, cards below it. */
function QueueList({ id, items, meta, ranked, caption }: { id: string; items: Score[]; meta: Map<string, PrMeta>; ranked: boolean; caption: string }) {
  const now = new Date();
  const rows = items.map((s, i) => ({ s, m: meta.get(`${s.repo}#${s.pr_number}`), n: ranked ? i + 1 : undefined }));
  return (
    <>
      <div className="hidden rounded-lg border bg-surface lg:block">
        <table className="w-full table-fixed border-separate border-spacing-0 text-sm">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr>
              <th scope="col" className={`${TH} w-12 rounded-tl-lg text-right`}>#</th>
              <th scope="col" className={TH}>Pull request</th>
              <th scope="col" className={`${TH} w-36`}>Band</th>
              <th scope="col" className={`${TH} w-36`}>Outcome</th>
              <th scope="col" className={`${TH} w-20 text-right`}>Rank</th>
              <th scope="col" className={`${TH} ${WIDE} w-28`}>CI</th>
              <th scope="col" className={`${TH} ${WIDE} w-28 text-right`}>Size</th>
              <th scope="col" className={`${TH} w-24 rounded-tr-lg text-right`}>Ranked</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ s, m, n }) => (
              <tr key={s.delivery_id} className="group relative hover:bg-wash [&:last-child>td]:border-b-0">
                <td className={`${TD} tabular text-right text-grey`}>{n ?? ""}</td>
                <td className={TD}>
                  <PrCell id={id} s={s} m={m} now={now} />
                </td>
                {isRanked(s) ? (
                  <>
                    <td className={TD}>
                      <Band band={s.rank_band} />
                    </td>
                    <td className={`${TD} relative z-10`}>
                      <OutcomeBar clean={s.p_lands_clean} rework={s.p_lands_after_rework} nowhere={s.p_goes_nowhere} className="w-28" />
                    </td>
                    <td className={`${TD} relative z-10 text-right`}>
                      <ScoreChip score={s.rank_score} clean={s.p_lands_clean} rework={s.p_lands_after_rework} mode={s.rank_mode} />
                    </td>
                  </>
                ) : (
                  <td className={TD} colSpan={3}>
                    <Unranked reason={s.unranked_reason} />
                  </td>
                )}
                <td className={`${TD} ${WIDE}`}>{m?.ci ? <CiBadge ci={m.ci} /> : <span className="text-grey">–</span>}</td>
                <td className={`${TD} ${WIDE} text-right`}>
                  {m ? (
                    <span className="flex flex-col items-end text-[12.5px]">
                      <LineDelta add={m.additions} del={m.deletions} />
                      <span className="tabular text-grey">
                        {m.files} {m.files === 1 ? "file" : "files"}
                      </span>
                    </span>
                  ) : (
                    <span className="text-grey">–</span>
                  )}
                </td>
                <td className={`${TD} tabular whitespace-nowrap text-right text-[13px] text-grey`}>
                  <When at={s.scored_at} now={now} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ul className="divide-y rounded-lg border bg-surface lg:hidden" aria-label={caption}>
        {rows.map(({ s, m, n }) => (
          <li key={s.delivery_id} className="relative flex flex-col gap-2.5 px-4 py-3.5 hover:bg-wash">
            <div className="flex items-start gap-3">
              {n !== undefined && <span className="tabular w-5 shrink-0 pt-px text-right text-sm text-grey">{n}</span>}
              <div className="min-w-0 flex-1">
                <PrCell id={id} s={s} m={m} now={now} />
              </div>
              <span className="relative z-10 shrink-0">
                <ScoreChip score={s.rank_score} clean={s.p_lands_clean} rework={s.p_lands_after_rework} mode={s.rank_mode} />
              </span>
            </div>
            <div className={`flex flex-wrap items-center gap-x-3 gap-y-2 ${n !== undefined ? "pl-8" : ""}`}>
              {isRanked(s) ? <Band band={s.rank_band} /> : <Unranked reason={s.unranked_reason} />}
              {isRanked(s) && (
                <span className="relative z-10">
                  <OutcomeBar clean={s.p_lands_clean} rework={s.p_lands_after_rework} nowhere={s.p_goes_nowhere} className="w-24" />
                </span>
              )}
              {m?.ci && <CiBadge ci={m.ci} />}
              <span className="tabular ml-auto text-[12.5px] text-grey">
                <When at={s.scored_at} now={now} />
              </span>
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Title, then repo#number · author · opened, then the explanation; the title's link covers the whole row. */
function PrCell({ id, s, m, now }: { id: string; s: Score; m?: PrMeta; now: Date }) {
  const href = `/i/${id}/${s.repo}/pull/${s.pr_number}`;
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
        <Link
          href={href}
          className="block truncate font-medium text-ink after:absolute after:inset-0 focus-visible:outline-none focus-visible:after:rounded-md focus-visible:after:outline-2 focus-visible:after:outline-accent group-hover:underline"
        >
          {m?.title ?? ref}
          {m?.draft && <span className="ml-2 rounded-full border px-1.5 py-px align-middle text-[11px] font-normal text-grey">Draft</span>}
        </Link>
        {sub.length > 0 && (
          <p className="mt-0.5 flex min-w-0 items-center gap-1.5 truncate text-[12.5px] text-nickel">
            {sub.map((x, i) => (
              <span key={i} className="flex items-center gap-1.5">
                {i > 0 && <span className="text-grey" aria-hidden>·</span>}
                {x}
              </span>
            ))}
          </p>
        )}
        {s.explanation && <p className="mt-0.5 truncate text-[12.5px] text-grey">{s.explanation}</p>}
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
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[12px] text-nickel">
      <span className="sr-only">CI:</span>
      <span aria-hidden className="flex">
        <StateIcon state={c.state} />
      </span>
      <span>{c.label}</span>
    </span>
  );
}
