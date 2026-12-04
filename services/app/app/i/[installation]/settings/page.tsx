// The installation's settings (ADR 0036): ranking mode, band cut-offs, which repositories are
// ranked, the AI summary opt-in, and the plan (read-only). Everyone who can see the installation
// sees them; only the account's owner (a personal account) or an organisation owner may save, as
// GitHub says for the signed-in user. Saving is the saveSettings Server Action (./actions.ts).
import { SettingsForm } from "@/components/settings/settings-form";
import { ago, Notice } from "@/components/ui";
import { requireInstallation } from "@/lib/auth";
import { config } from "@/lib/github";
import { PLAN_LABEL, tenantPlan, type Plan } from "@/lib/queries";
import { canAdminister, readSettingsPage, type AdminCheck, type SettingsPage as Data } from "@/lib/settings";
import { saveSettings } from "./actions";

export const metadata = { title: "Settings" };

export default async function SettingsPage({ params }: { params: Promise<{ installation: string }> }) {
  const { installation: id } = await params;
  const { session, installation } = await requireInstallation(id);
  const c = config();
  let data: Data;
  let plan: Plan;
  let check: AdminCheck;
  try {
    [data, plan, check] = await Promise.all([readSettingsPage(id), tenantPlan(id), canAdminister(c, session, installation)]);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "settings read failed", tenant_id: id, error: String(e) }));
    return (
      <div className="space-y-6">
        <Heading account={installation.account_login} />
        <Notice title="The settings could not be loaded" tone="alert">
          <p>Riffle could not reach its database. Nothing has changed; try again in a minute.</p>
        </Notice>
      </div>
    );
  }

  const isUser = installation.account_type === "User";
  const githubSettings = `${c.githubUrl}/${isUser ? "settings" : `organizations/${installation.account_login}/settings`}/installations/${id}`;
  const canEdit = check.admin && data.registered;
  const { stored } = data;
  const savedLabel =
    stored.saved && stored.updated_at
      ? `Saved by ${stored.updated_by} ${ago(stored.updated_at, new Date())}`
      : "Riffle's defaults are in force";

  const readOnlyNote = !data.registered ? (
    <Notice title="This account is still being registered" tone="progress">
      <p>Settings can be changed once Riffle has finished setting up {installation.account_login}, usually within a minute.</p>
    </Notice>
  ) : !check.admin ? (
    <Notice title="You can view these settings">
      <p>
        {check.why === "unverified" ? (
          <>
            GitHub did not let Riffle check your role in {installation.account_login}, so the settings are read-only for
            you. The Riffle GitHub App needs the organisation permission &ldquo;Members: read&rdquo; for this check.
          </>
        ) : isUser ? (
          <>Only {installation.account_login} can change the settings of this personal account.</>
        ) : (
          <>Only an owner of the {installation.account_login} organisation on GitHub can change them. Ask one if something should change.</>
        )}
      </p>
    </Notice>
  ) : undefined;

  const aside = (
    <>
      <section aria-labelledby="plan" className="rounded-lg border bg-surface">
        <header className="flex items-center justify-between border-b px-4 py-3">
          <h2 id="plan" className="text-[14px] font-semibold">
            Plan
          </h2>
          <span
            className={`eyebrow inline-flex rounded-[4px] border px-1.5 py-0.5 ${plan.plan === "pro" ? "brand-ring text-ink" : "text-grey"}`}
          >
            {PLAN_LABEL[plan.plan]}
          </span>
        </header>
        <dl className="divide-y text-[13px]">
          <Row k="Repositories ranked" v={plan.max_repos === null ? "All" : `Up to ${plan.max_repos}`} />
          <Row k="Model" v={plan.plan === "pro" ? "Each repository's own, when trained" : "The global model"} />
          <Row k="Score history" v={`${plan.history_days} days`} />
        </dl>
        <p className="border-t px-4 py-3 text-[12px] leading-5 text-grey">
          There is no billing yet: an admin switches the plan from the account menu. Every plan scores and lists every pull request.
        </p>
      </section>
      <section aria-labelledby="installation" className="rounded-lg border bg-surface">
        <header className="border-b px-4 py-3">
          <h2 id="installation" className="text-[14px] font-semibold">
            Installation
          </h2>
        </header>
        <dl className="divide-y text-[13px]">
          <Row k="Account" v={`${installation.account_login} (${isUser ? "personal" : "organisation"})`} />
          <Row k="Installation" v={<span className="tabular font-mono text-[12px]">{id}</span>} />
          <Row k="You" v={check.admin ? (check.as === "owner" ? "Owner" : "Organisation owner") : "Viewer"} />
        </dl>
        <div className="border-t px-4 py-3 text-[12.5px] leading-5 text-nickel">
          Repository access, permissions and uninstalling are managed on GitHub.{" "}
          <a href={githubSettings} className="font-medium text-accent hover:underline">
            Open on GitHub
          </a>
        </div>
      </section>
    </>
  );

  return (
    <div className="mx-auto max-w-[80rem] space-y-6">
      <Heading account={installation.account_login} />
      <SettingsForm
        action={saveSettings.bind(null, id)}
        canEdit={canEdit}
        initial={{ settings: stored.settings, aiReview: data.aiReview }}
        savedMode={stored.settings.mode}
        repos={data.repos}
        prs={data.prs}
        plan={{ label: PLAN_LABEL[plan.plan], maxRepos: plan.max_repos }}
        savedLabel={savedLabel}
        readOnlyNote={readOnlyNote}
        aside={aside}
      />
    </div>
  );
}

function Heading({ account }: { account: string }) {
  return (
    <div>
      <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
      <p className="mt-1 max-w-2xl text-sm leading-6 text-nickel">
        How Riffle orders and labels {account}&apos;s review queue. Settings never change what the model predicts, and
        Riffle never merges, approves or hides a pull request.
      </p>
    </div>
  );
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 px-4 py-2.5">
      <dt className="text-grey">{k}</dt>
      <dd className="text-right text-ink">{v}</dd>
    </div>
  );
}
