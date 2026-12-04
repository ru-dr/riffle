// The ranked queue of one installation: the latest score of each open PR, highest rank first,
// unranked PRs after them with their reason. Read-only: Riffle never merges, approves or hides a PR,
// so this page offers no such action.
import Link from "next/link";
import { ButtonLink, Band, Notice, Prob, Unranked, When } from "@/components/ui";
import { BASE_PATH, requireInstallation } from "@/lib/auth";
import { config, installUrl } from "@/lib/github";
import { stage } from "@/lib/onboarding";
import { openQueue, overview, PLAN_LABEL, QUEUE_DAYS, rankedRepos, type Overview } from "@/lib/queries";
import { buildQueue, MODE_LABEL, type Queue, type Score } from "@/lib/ranking";

export async function generateMetadata({ params }: { params: Promise<{ installation: string }> }) {
  const { installation } = await params;
  return { title: `Queue ${installation}` };
}

export default async function QueuePage({
  params,
  searchParams,
}: {
  params: Promise<{ installation: string }>;
  searchParams: Promise<{ welcome?: string }>;
}) {
  const { installation: id } = await params;
  const { welcome } = await searchParams;
  const { installation } = await requireInstallation(id);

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
  const total = queue.ranked.reduce((n, g) => n + g.items.length, 0) + queue.unranked.length;
  const github = config().githubUrl;
  const settings = `${github}/${installation.account_type === "User" ? "settings" : `organizations/${installation.account_login}/settings`}/installations/${id}`;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Review queue</h1>
          <p className="mt-1 text-sm text-nickel">
            {installation.account_login}
            {info.repos > 0 &&
              (ranked < info.repos
                ? ` · ${ranked} of ${info.repos} repositories ranked on ${PLAN_LABEL[info.plan.plan]}`
                : ` · ${info.repos} ${info.repos === 1 ? "repository" : "repositories"}`)}
            {s === "ready" && ` · ${total} open ${total === 1 ? "pull request" : "pull requests"}`}
          </p>
        </div>
        <a href={settings} className="text-sm text-accent hover:underline">
          Repositories on GitHub
        </a>
      </div>

      {s === "registering" && (
        <Notice title="Setting up" tone="progress">
          <p>
            {welcome ? "Thanks for installing Riffle. " : ""}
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

      {queue.ranked.map((g) => (
        <section key={g.mode} aria-labelledby={`mode-${g.mode}`}>
          {queue.ranked.length > 1 && (
            <h2 id={`mode-${g.mode}`} className="mb-2 text-sm font-semibold text-nickel">
              {MODE_LABEL[g.mode]}
            </h2>
          )}
          <RankedTable id={id} items={g.items} />
        </section>
      ))}

      {queue.unranked.length > 0 && (
        <section aria-labelledby="unranked">
          <h2 id="unranked" className="mb-1 text-sm font-semibold text-nickel">
            Not ranked
          </h2>
          <p className="mb-2 text-sm text-grey">Still in the queue; review them as you normally would.</p>
          <UnrankedTable id={id} items={queue.unranked} />
        </section>
      )}

      {s === "ready" && total === 0 && (
        <Notice title="No open pull requests">
          <p>Nothing scored in the last {QUEUE_DAYS} days is still open.</p>
        </Notice>
      )}
    </div>
  );
}

function PrCell({ id, s }: { id: string; s: Score }) {
  return (
    <Link href={`/i/${id}/${s.repo}/pull/${s.pr_number}`} className="group block">
      <span className="font-medium group-hover:underline">
        {s.repo}
        <span className="text-grey">#{s.pr_number}</span>
      </span>
      {s.explanation && <span className="mt-0.5 block max-w-md truncate text-[13px] text-grey">{s.explanation}</span>}
    </Link>
  );
}

const TH = "px-3 py-2 text-left text-[12px] font-medium uppercase tracking-wider text-grey";
const TD = "px-3 py-2.5 align-middle";

function RankedTable({ id, items }: { id: string; items: Score[] }) {
  const now = new Date();
  return (
    <div className="overflow-x-auto rounded-md border bg-surface">
      <table className="w-full min-w-[760px] text-sm">
        <thead className="border-b bg-bg">
          <tr>
            <th className={`${TH} w-10`}>#</th>
            <th className={TH}>Pull request</th>
            <th className={TH}>Band</th>
            <th className={`${TH} text-right`}>Rank</th>
            <th className={TH} title="Chance the PR is merged without rework">
              Lands clean
            </th>
            <th className={TH} title="Chance the PR is merged after rework">
              After rework
            </th>
            <th className={TH} title="Chance the PR is never merged">
              Goes nowhere
            </th>
            <th className={TH}>Scored</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {items.map((s, i) => (
            <tr key={s.delivery_id} className="hover:bg-wash">
              <td className={`${TD} tabular text-grey`}>{i + 1}</td>
              <td className={TD}>
                <PrCell id={id} s={s} />
              </td>
              <td className={TD}>
                <Band band={s.rank_band} />
              </td>
              <td className={`${TD} tabular text-right font-medium`}>{s.rank_score?.toFixed(2)}</td>
              <td className={TD}>
                <Prob p={s.p_lands_clean} tone="accent" />
              </td>
              <td className={TD}>
                <Prob p={s.p_lands_after_rework} />
              </td>
              <td className={TD}>
                <Prob p={s.p_goes_nowhere} tone="grey" />
              </td>
              <td className={`${TD} whitespace-nowrap text-grey`}>
                <When at={s.scored_at} now={now} />
                <span className="block font-mono text-[11px]" title="Model version">
                  {s.model_version}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function UnrankedTable({ id, items }: { id: string; items: Score[] }) {
  const now = new Date();
  return (
    <div className="overflow-x-auto rounded-md border bg-surface">
      <table className="w-full min-w-[560px] text-sm">
        <thead className="border-b bg-bg">
          <tr>
            <th className={TH}>Pull request</th>
            <th className={TH}>Why not ranked</th>
            <th className={TH}>Scored</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {items.map((s) => (
            <tr key={s.delivery_id} className="hover:bg-wash">
              <td className={TD}>
                <PrCell id={id} s={s} />
              </td>
              <td className={TD}>
                <Unranked reason={s.unranked_reason} />
              </td>
              <td className={`${TD} whitespace-nowrap text-grey`}>
                <When at={s.scored_at} now={now} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
