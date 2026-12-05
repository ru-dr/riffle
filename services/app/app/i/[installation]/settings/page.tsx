// The installation's settings (ADR 0036): ranking mode, band cut-offs, which repositories are
// ranked, the Ask AI button, and the plan (read-only, one line). Everyone who can see the
// installation sees them; only the account's owner (a personal account) or an organisation owner
// may save, as GitHub says for the signed-in user. Saving is the saveSettings Server Action
// (./actions.ts).
import { SettingsForm } from "@/components/settings/settings-form";
import { ago, Notice } from "@/components/ui";
import { requireInstallation } from "@/lib/auth";
import { config } from "@/lib/github";
import { PLAN_LABEL, tenantPlan, type Plan } from "@/lib/queries";
import { readModelPage, withManualRetrains, type ModelPage } from "@/lib/model-status";
import { readRetrainRequests, type RetrainInfo } from "@/lib/retrain";
import { canAdminister, readSettingsPage, type AdminCheck, type SettingsPage as Data } from "@/lib/settings";
import { saveSettings } from "./actions";
import { retrainNow } from "./retrain-action";

export const metadata = { title: "Settings" };

export default async function SettingsPage({ params }: { params: Promise<{ installation: string }> }) {
  const { installation: id } = await params;
  const { session, installation } = await requireInstallation(id);
  const c = config();
  let data: Data;
  let plan: Plan;
  let check: AdminCheck;
  let model: ModelPage | null;
  let retrain: RetrainInfo | null;
  try {
    [data, plan, check, model, retrain] = await Promise.all([
      readSettingsPage(id),
      tenantPlan(id),
      canAdminister(c, session, installation),
      // The Model section fails on its own: without it the page still loads, and its settings are
      // neither shown nor posted, so the stored ones stay as they are (ADR 0039).
      readModelPage(id).catch((e) => {
        console.error(JSON.stringify({ level: "error", msg: "model status read failed", tenant_id: id, error: String(e) }));
        return null;
      }),
      // "Retrain now" requests (ADR 0043), on their own too: without them the Model section shows no button.
      readRetrainRequests(id).catch((e) => {
        console.error(JSON.stringify({ level: "error", msg: "retrain requests read failed", tenant_id: id, error: String(e) }));
        return null;
      }),
    ]);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "settings read failed", tenant_id: id, error: String(e) }));
    return (
      <div className="w-full space-y-6">
        <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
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
      <p>Settings can be changed once setup finishes, usually within a minute.</p>
    </Notice>
  ) : !check.admin ? (
    <Notice title="View only">
      <p>
        {check.why === "unverified"
          ? "GitHub did not let Riffle check your role; the app needs the organisation permission “Members: read”."
          : isUser
            ? `Only ${installation.account_login} can change these settings.`
            : `Only an owner of the ${installation.account_login} organisation can change these settings.`}
      </p>
    </Notice>
  ) : undefined;

  return (
    <div className="w-full">
      <SettingsForm
        action={saveSettings.bind(null, id)}
        canEdit={canEdit}
        initial={{ settings: stored.settings, aiReview: data.aiReview }}
        savedMode={stored.settings.mode}
        repos={data.repos}
        prs={data.prs}
        plan={{ label: PLAN_LABEL[plan.plan], maxRepos: plan.max_repos, repoModels: plan.repo_model }}
        savedLabel={savedLabel}
        readOnlyNote={readOnlyNote}
        githubUrl={githubSettings}
        model={
          model
            ? {
                ...model,
                repos: withManualRetrains(model.repos, retrain),
                today: new Date().toISOString().slice(0, 10),
                retrain: retrain ? { ...retrain, action: retrainNow.bind(null, id) } : null,
              }
            : null
        }
      />
    </div>
  );
}
