// The installation's repositories: ranking state, scoring, history backfill, and which model serves each and how it is doing.
// Each read fails on its own: without the model or retrain data the list still shows.
import { ArrowUpRight } from "lucide-react";
import Link from "next/link";
import { RetrainButton, type RetrainControls } from "@/components/repos/retrain-button";
import { Card, Empty, Notice, TAG, When } from "@/components/ui";
import { requireInstallation } from "@/lib/auth";
import { backfillLabel, type BackfillTone, type RepoBackfill } from "@/lib/backfill";
import { config } from "@/lib/github";
import { fmt, nextRetrain, STATUS_TEXT, type HealthStatus, type RepoModelStatus } from "@/lib/model-settings";
import { readModelPage, withManualRetrains, type GlobalModelStatus, type ModelPage } from "@/lib/model-status";
import { repoBackfills, repoSummaries, tenantPlan, type Plan, type RepoSummary } from "@/lib/queries";
import { readRetrainRequests } from "@/lib/retrain";
import { canAdminister } from "@/lib/settings";
import { retrainNow } from "./retrain-action";

const BACKFILL_TONE: Record<BackfillTone, string> = {
  progress: "bg-accent/15 text-accent",
  done: "bg-grey/15 text-nickel",
  alert: "bg-alert/15 text-alert",
};

/** Health tags, tinted like the bands. */
const STATUS_TAG: Record<HealthStatus, string> = {
  ok: "bg-accent/15 text-accent",
  warn: "bg-warn/15 text-warn",
  drift: "bg-alert/15 text-alert",
  insufficient_data: "bg-wash font-normal text-grey",
};

function StatusTag({ status, n, title }: { status: HealthStatus; n?: number; title?: string }) {
  return (
    <span className={`${TAG} whitespace-nowrap ${STATUS_TAG[status]}`} title={title}>
      {n !== undefined && <span className="mr-1">{n}</span>}
      {STATUS_TEXT[status]}
    </span>
  );
}

const BACKFILL_SHORT = { pending: "Queued", running: "Running", done: "Done", failed: "Failed" } as const;

/** A repository's history backfill as one short tag; the full text and when in its title. */
function Backfill({ b, now }: { b: RepoBackfill | undefined; now: Date }) {
  if (!b) return <span className="text-grey">–</span>;
  const l = backfillLabel(b, now);
  return (
    <span className={`${TAG} ${BACKFILL_TONE[l.tone]}`} title={`${l.text}${l.detail ? `: ${l.detail}` : ""}`}>
      {BACKFILL_SHORT[b.status]}
    </span>
  );
}

const soft = <T,>(what: string, id: string, p: Promise<T>): Promise<T | null> =>
  p.catch((e) => {
    console.error(JSON.stringify({ level: "error", msg: `${what} read failed`, tenant_id: id, error: String(e) }));
    return null;
  });

export const metadata = { title: "Repositories" };

export default async function ReposPage({ params }: { params: Promise<{ installation: string }> }) {
  const { installation: id } = await params;
  const { session, installation } = await requireInstallation(id);
  const c = config();

  let repos: RepoSummary[];
  let backfills: Map<string, RepoBackfill> | null;
  let model: ModelPage | null;
  let plan: Plan | null;
  let admin: boolean;
  let retrain: RetrainControls | null;
  try {
    const [r, b, m, p, a, rr] = await Promise.all([
      repoSummaries(id),
      soft("backfills", id, repoBackfills(id)),
      soft("model status", id, readModelPage(id)),
      soft("plan", id, tenantPlan(id)),
      canAdminister(c, session, installation).then(
        (x) => x.admin,
        () => false,
      ),
      soft("retrain requests", id, readRetrainRequests(id)),
    ]);
    [repos, backfills, model, plan, admin] = [r, b, m, p, a];
    retrain = rr ? { ...rr, action: retrainNow.bind(null, id) } : null;
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "repos read failed", tenant_id: id, error: String(e) }));
    return (
      <Notice title="The repositories could not be loaded" tone="alert">
        <p>Riffle could not reach its database. Try again in a minute.</p>
      </Notice>
    );
  }

  const github = c.githubUrl;
  const settings = `${github}/${installation.account_type === "User" ? "settings" : `organizations/${installation.account_login}/settings`}/installations/${id}`;
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const repoModels = plan?.repo_model ?? false;
  const status = new Map((model ? withManualRetrains(model.repos, retrain) : []).map((m) => [m.repo, m]));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Repositories</h1>
          <p className="mt-1 text-sm text-nickel">
            {repos.length} {repos.length === 1 ? "repository" : "repositories"} the App can see on {installation.account_login}.
            Turn ranking on or off in <Link href={`/i/${id}/settings#repositories`} className="text-accent hover:underline">Settings</Link>.
          </p>
        </div>
        <a
          href={settings}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md border bg-surface px-3 py-1.5 text-[13px] font-medium text-ink hover:border-nickel"
        >
          Manage repositories on GitHub <ArrowUpRight className="size-3.5" aria-hidden />
        </a>
      </div>

      {model ? (
        <GlobalModel g={model.global} />
      ) : (
        <p className="text-[13px] text-grey">Model health could not be loaded; try again in a minute.</p>
      )}

      {repos.length === 0 ? (
        <Card>
          <Empty>No repositories yet. Choose some on GitHub; they appear here within a minute.</Empty>
        </Card>
      ) : (
        <RepoList
          rows={repos.map((r) => {
            const m = status.get(r.full_name);
            return {
              r,
              m,
              next: model && m ? nextRetrain(model.settings.lifecycle, m, repoModels, today) : null,
              backfill: backfills?.get(r.full_name),
            };
          })}
          id={id}
          modelRead={model !== null}
          retrain={retrain}
          admin={admin}
          repoModels={repoModels}
          now={now}
        />
      )}
    </div>
  );
}

function GlobalModel({ g }: { g: GlobalModelStatus }) {
  const counted = (Object.keys(g.statuses) as HealthStatus[]).filter((k) => g.statuses[k] > 0);
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] text-nickel">
      <span className="text-grey">Global model</span>
      <span className="font-mono text-[12px] text-ink">{g.name}</span>
      {g.version ? <span>v{g.version}</span> : <span className="text-grey">not serving any of your repos yet</span>}
      {counted.length > 0 && <span className="text-grey">·</span>}
      {counted.map((k) => (
        <StatusTag key={k} status={k} n={g.statuses[k]} />
      ))}
      {g.checked && <span className="text-grey">(checked {g.checked})</span>}
      <span className="text-grey">· retrained weekly by Riffle</span>
    </p>
  );
}

type Row = { r: RepoSummary; m: RepoModelStatus | undefined; next: string | null; backfill: RepoBackfill | undefined };

/** Header and body cells; the table shows from 75rem, cards below it. */
const TH = "whitespace-nowrap border-b px-3 py-2.5 text-left text-[12px] font-medium text-grey";
const TD = "border-b px-3 py-3 align-baseline";
const NUM = "tabular text-right";

function RepoList({
  rows,
  id,
  modelRead,
  retrain,
  admin,
  repoModels,
  now,
}: {
  rows: Row[];
  id: string;
  modelRead: boolean;
  retrain: RetrainControls | null;
  admin: boolean;
  repoModels: boolean;
  now: Date;
}) {
  const action = (repo: string) =>
    retrain ? <RetrainButton repo={repo} controls={retrain} admin={admin} repoModels={repoModels} /> : null;
  return (
    <>
      <div className="hidden rounded-lg border bg-surface min-[75rem]:block">
        <table className="w-full table-fixed border-separate border-spacing-0 text-sm">
          <caption className="sr-only">Repositories, their ranking, model and history backfill</caption>
          <thead>
            <tr>
              <th scope="col" className={TH}>Repository</th>
              <th scope="col" className={`${TH} w-24 text-right`} title="Pull requests ranked in the last 90 days">Ranked PRs</th>
              <th scope="col" className={`${TH} w-[5.5rem] text-right`}>Last ranked</th>
              {modelRead && (
                <>
                  <th scope="col" className={`${TH} w-[5.5rem]`}>Model</th>
                  <th scope="col" className={`${TH} w-32`}>Health</th>
                  <th scope="col" className={`${TH} w-20 text-right`} title="Skill on ranked PRs whose outcome is known">Live skill</th>
                  <th scope="col" className={`${TH} w-[5.5rem] text-right`} title="The model version's skill on held-out PRs">Validation</th>
                  <th scope="col" className={`${TH} w-28`}>Last retrain</th>
                </>
              )}
              <th scope="col" className={`${TH} w-[5.5rem]`} title="Mining of the repository's recent closed PRs">History</th>
              <th scope="col" className={`${TH} w-48`}>
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ r, m, next, backfill }) => (
              <tr key={r.full_name} className="hover:bg-wash [&:last-child>td]:border-b-0">
                <td className={TD}>
                  <RepoName id={id} r={r} />
                </td>
                <td className={`${TD} ${NUM}`}>{r.scores > 0 ? r.prs : <span className="text-grey">0</span>}</td>
                <td className={`${TD} ${NUM} text-nickel`}>
                  {r.last_scored ? <When at={r.last_scored} now={now} /> : <span className="text-grey">–</span>}
                </td>
                {modelRead && (
                  <>
                    <td className={TD}>
                      <ModelCell m={m} repoModels={repoModels} />
                    </td>
                    <td className={TD}>
                      <HealthCell m={m} />
                    </td>
                    <td className={`${TD} ${NUM}`}>
                      <Skill v={m?.health?.live_skill ?? null} title={m?.health ? `${m.health.n_outcomes} outcomes known; calibration error ${fmt(m.health.live_calibration_error)}` : undefined} />
                    </td>
                    <td className={`${TD} ${NUM}`}>
                      <Skill v={m?.health?.validation_skill ?? null} />
                    </td>
                    <td className={TD}>
                      <RetrainCell m={m} next={next} compact />
                    </td>
                  </>
                )}
                <td className={TD}>
                  <Backfill b={backfill} now={now} />
                </td>
                <td className={`${TD} text-right`}>
                  <div className="flex justify-end">{action(r.full_name)}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ul className="divide-y rounded-lg border bg-surface min-[75rem]:hidden" aria-label="Repositories">
        {rows.map(({ r, m, next, backfill }) => (
          <li key={r.full_name} className="flex flex-col gap-3 px-4 py-3.5">
            <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
              <div className="min-w-0 flex-1 basis-48">
                <RepoName id={id} r={r} />
                <p className="mt-0.5 text-[12.5px] text-grey">
                  {r.scores > 0 ? (
                    <>
                      {r.prs} {r.prs === 1 ? "PR" : "PRs"} ranked in 90 days · last <When at={r.last_scored as Date} now={now} />
                    </>
                  ) : (
                    "Nothing ranked yet"
                  )}
                </p>
              </div>
              <div className="shrink-0">{action(r.full_name)}</div>
            </div>
            <dl className="tabular grid grid-cols-2 gap-x-4 gap-y-2.5 text-[13px] sm:grid-cols-3 md:grid-cols-6">
              {modelRead && (
                <>
                  <Field label="Model">
                    <ModelCell m={m} repoModels={repoModels} />
                  </Field>
                  <Field label="Health">
                    <HealthCell m={m} />
                  </Field>
                  <Field label="Live skill">
                    <Skill v={m?.health?.live_skill ?? null} />
                  </Field>
                  <Field label="Validation">
                    <Skill v={m?.health?.validation_skill ?? null} />
                  </Field>
                  <Field label="Last retrain">
                    <RetrainCell m={m} next={next} />
                  </Field>
                </>
              )}
              <Field label="History">
                <Backfill b={backfill} now={now} />
              </Field>
            </dl>
          </li>
        ))}
      </ul>
    </>
  );
}

function RepoName({ id, r }: { id: string; r: RepoSummary }) {
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <Link href={`/i/${id}?repo=${encodeURIComponent(r.full_name)}`} className="break-all font-medium text-ink hover:underline" title="Show its PRs in the queue">
        {r.full_name}
      </Link>
      {!r.enabled && (
        <Link
          href={`/i/${id}/settings#repositories`}
          title="Ranking is off for this repository: its PRs are listed without a rank"
          className="shrink-0 rounded-full border border-dashed px-2 py-px text-[11px] text-grey hover:text-ink"
        >
          ranking off
        </Link>
      )}
    </span>
  );
}

function ModelCell({ m, repoModels }: { m: RepoModelStatus | undefined; repoModels: boolean }) {
  if (!m?.model_version) return <span className="text-grey">–</span>;
  const v = m.model_version.split("/")[1];
  return (
    <span className="whitespace-nowrap text-nickel" title={!m.own_model && !repoModels ? "Own models come with the Pro plan" : undefined}>
      {m.own_model ? "Own" : "Global"} <span className="text-grey">v{v}</span>
    </span>
  );
}

function HealthCell({ m }: { m: RepoModelStatus | undefined }) {
  const h = m?.health;
  return h ? <StatusTag status={h.status} title={h.reasons.join("; ") || undefined} /> : <span className="text-grey">Not checked</span>;
}

function Skill({ v, title }: { v: number | null; title?: string }) {
  return v === null ? (
    <span className="text-grey" title="Not enough known outcomes yet">–</span>
  ) : (
    <span className="text-ink" title={title}>{fmt(v)}</span>
  );
}

function RetrainCell({ m, next, compact }: { m: RepoModelStatus | undefined; next: string | null; compact?: boolean }) {
  const hasNext = next && next !== "—";
  const why = m?.last_retrain ? `Last retrain ${m.last_retrain.day} (${m.last_retrain.reason})` : "Never retrained";
  return (
    <span className={`block min-w-0 ${compact ? "" : "text-[13px]"}`} title={compact ? `${why}${hasNext ? `; next: ${next}` : ""}` : undefined}>
      <span className="block truncate text-nickel">
        {m?.last_retrain ? (
          <>
            {m.last_retrain.day}
            {!compact && <span className="text-grey"> ({m.last_retrain.reason})</span>}
          </>
        ) : (
          <span className="text-grey">Never</span>
        )}
      </span>
      {hasNext && (
        <span className="block truncate text-[12px] text-grey">
          next: {next}
        </span>
      )}
    </span>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[12px] text-grey">{label}</dt>
      <dd className="mt-0.5">{children}</dd>
    </div>
  );
}
