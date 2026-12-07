// The installation's repositories: ranking state, scoring, history backfill, and which model serves each and how it is doing.
// Each read fails on its own: without the model or retrain data the list still shows.
import Link from "next/link";
import { RetrainButton, type RetrainControls } from "@/components/repos/retrain-button";
import { Card, Empty, Notice, TAG, When } from "@/components/ui";
import { requireInstallation } from "@/lib/auth";
import { backfillLabel, type BackfillTone, type RepoBackfill } from "@/lib/backfill";
import { parseModelVersion } from "@/lib/explain";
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

/** A repository's history backfill as a tag and when; nothing when none was requested. */
function Backfill({ b, now }: { b: RepoBackfill | undefined; now: Date }) {
  if (!b) return null;
  const l = backfillLabel(b, now);
  return (
    <p className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px] text-grey">
      <span className={`${TAG} max-w-full whitespace-normal ${BACKFILL_TONE[l.tone]}`} title={l.detail}>
        {l.text}
      </span>
      <When at={l.at} now={now} />
      {l.tone === "alert" && <span className="min-w-0 truncate">{l.detail}</span>}
    </p>
  );
}

/** The repo table's columns from xl: repository, model, health, skill, retrain, action. */
const COLS = "xl:grid xl:grid-cols-[minmax(0,1fr)_6rem_8.5rem_7.5rem_11.5rem_11rem] xl:items-start xl:gap-x-5";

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
          Manage repositories on GitHub <span aria-hidden>↗</span>
        </a>
      </div>

      {model ? (
        <GlobalModel g={model.global} />
      ) : (
        <p className="text-[13px] text-grey">Model health could not be loaded; try again in a minute.</p>
      )}

      <Card>
        {repos.length === 0 ? (
          <Empty>No repositories yet. Choose some on GitHub; they appear here within a minute.</Empty>
        ) : (
          <>
          {model && (
            <div className={`hidden border-b px-4 py-2 text-[11.5px] font-medium text-grey ${COLS}`} aria-hidden>
              <span>Repository</span>
              <span>Model</span>
              <span>Health</span>
              <span title="Live skill on PRs whose outcome is known / the model's validation skill">Skill, live / val.</span>
              <span>Retrain</span>
              <span />
            </div>
          )}
          <ul className="divide-y">
            {repos.map((r) => (
              <RepoRow
                key={r.full_name}
                id={id}
                r={r}
                m={status.get(r.full_name)}
                modelRead={model !== null}
                next={model && status.get(r.full_name) ? nextRetrain(model.settings.lifecycle, status.get(r.full_name)!, repoModels, today) : null}
                backfill={backfills?.get(r.full_name)}
                retrain={retrain}
                admin={admin}
                repoModels={repoModels}
                github={github}
                now={now}
              />
            ))}
          </ul>
          </>
        )}
      </Card>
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

function RepoRow({
  id,
  r,
  m,
  modelRead,
  next,
  backfill,
  retrain,
  admin,
  repoModels,
  github,
  now,
}: {
  id: string;
  r: RepoSummary;
  m: RepoModelStatus | undefined;
  modelRead: boolean;
  next: string | null;
  backfill: RepoBackfill | undefined;
  retrain: RetrainControls | null;
  admin: boolean;
  repoModels: boolean;
  github: string;
  now: Date;
}) {
  const h = m?.health;
  const version = m?.model_version?.split("/")[1];
  return (
    <li className={`relative flex flex-col gap-3 px-4 py-3.5 ${COLS}`}>
      <div className="min-w-0 sm:pr-48 xl:pr-0">
        <p className="flex flex-wrap items-center gap-2">
          <Link href={`/i/${id}?repo=${encodeURIComponent(r.full_name)}`} className="truncate font-medium hover:underline" title="Show its PRs in the queue">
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
        </p>
        <p className="mt-0.5 text-[13px] text-grey">
          {r.scores > 0 ? (
            <>
              {r.prs} {r.prs === 1 ? "PR" : "PRs"} ranked in 90 days · last <When at={r.last_scored as Date} now={now} /> ·{" "}
              <a href={`${github}/${r.full_name}/pulls`} className="text-accent hover:underline">
                on GitHub
              </a>
            </>
          ) : (
            "Nothing ranked yet: PRs are ranked when opened or pushed to"
          )}
        </p>
        <Backfill b={backfill} now={now} />
      </div>

      {modelRead ? (
        <dl className="tabular grid grid-cols-2 gap-x-4 gap-y-2.5 text-[12.5px] sm:grid-cols-4 xl:contents">
          <Item label="Model">
            {!m?.model_version ? (
              <span className="text-grey">—</span>
            ) : m.own_model ? (
              <>own · v{version}</>
            ) : (
              <>
                global · v{version}
                {!repoModels && <span className="block text-[11px] text-grey">own model: Pro</span>}
              </>
            )}
          </Item>
          <Item label="Health">
            {h ? <StatusTag status={h.status} title={h.reasons.join("; ") || undefined} /> : <span className="text-grey">not checked yet</span>}
          </Item>
          <Item label="Skill, live / val.">
            {h && h.live_skill !== null ? (
              <span title={`${h.n_outcomes} outcomes known; calibration error ${fmt(h.live_calibration_error)}`}>
                <span className="text-ink">{fmt(h.live_skill)}</span> / {fmt(h.validation_skill)}
              </span>
            ) : (
              <span className="text-grey" title={h ? `${h.n_outcomes} outcomes known` : "not checked yet"}>
                not enough data
              </span>
            )}
          </Item>
          <Item label="Retrain">
            {m?.last_retrain ? (
              <>
                last {m.last_retrain.day} <span className="text-grey">({m.last_retrain.reason})</span>
              </>
            ) : (
              <span className="text-grey">never</span>
            )}
            {next && next !== "—" && <span className="block text-[11px] text-grey">next: {next}</span>}
          </Item>
        </dl>
      ) : (
        <p className="text-[12.5px] text-grey xl:col-span-4">
          {parseModelVersion(r.last_model)?.scope === "repo" ? "own model" : r.last_model ? "global model" : ""}
        </p>
      )}

      <div className="flex sm:absolute sm:right-4 sm:top-3.5 sm:justify-end xl:static">
        {retrain && <RetrainButton repo={r.full_name} controls={retrain} admin={admin} repoModels={repoModels} />}
      </div>
    </li>
  );
}

function Item({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] text-grey xl:sr-only">{label}</dt>
      <dd className="mt-0.5 text-nickel xl:mt-0">{children}</dd>
    </div>
  );
}
