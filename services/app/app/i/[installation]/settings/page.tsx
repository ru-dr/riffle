// The installation's settings. Everyone who can see it sees them; only the account owner or an org owner may save.
import { ExternalEnrichment } from "@/components/settings/external-enrichment";
import { SettingsForm } from "@/components/settings/settings-form";
import { ago, Notice } from "@/components/ui";
import { readConfigFiles, type ConfigFile } from "@/lib/config-files";
import { requireInstallation } from "@/lib/auth";
import { config } from "@/lib/github";
import { PLAN_LABEL, tenantPlan, type Plan } from "@/lib/queries";
import { readModelPage, type ModelPage } from "@/lib/model-status";
import { readEnrichment, type EnrichmentPage } from "@/lib/enrichment-store";
import { canAdminister, readSettingsPage, type AdminCheck, type SettingsPage as Data } from "@/lib/settings";
import { saveSettings } from "./actions";
import { saveEnrichment } from "./enrichment-action";

export const metadata = { title: "Settings" };

export default async function SettingsPage({ params }: { params: Promise<{ installation: string }> }) {
  const { installation: id } = await params;
  const { session, installation } = await requireInstallation(id);
  const c = config();
  let data: Data;
  let plan: Plan;
  let check: AdminCheck;
  let model: ModelPage | null;
  let files: ConfigFile[];
  let enrichment: EnrichmentPage | null;
  try {
    [data, plan, check, model, files, enrichment] = await Promise.all([
      readSettingsPage(id),
      tenantPlan(id),
      canAdminister(c, session, installation),
      // The model settings fail on their own: without them the page loads and their stored values stay as they are.
      readModelPage(id).catch((e) => {
        console.error(JSON.stringify({ level: "error", msg: "model status read failed", tenant_id: id, error: String(e) }));
        return null;
      }),
      // The riffle.yml list fails on its own too: then it is not shown.
      readConfigFiles(id).catch((e) => {
        console.error(JSON.stringify({ level: "error", msg: "riffle.yml files read failed", tenant_id: id, error: String(e) }));
        return [] as ConfigFile[];
      }),
      // External enrichment fails on its own too: without it the section is not shown and nothing changes.
      readEnrichment(id).catch((e) => {
        console.error(JSON.stringify({ level: "error", msg: "enrichment read failed", tenant_id: id, error: String(e) }));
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
    <div className="w-full space-y-6">
      {files.length > 0 && <FilesNotice files={files} />}
      <SettingsForm
        action={saveSettings.bind(null, id)}
        canEdit={canEdit}
        initial={{ settings: stored.settings, riffleMode: stored.riffleMode, aiReview: data.aiReview, prComment: data.prComment }}
        savedMode={stored.settings.mode}
        repos={data.repos}
        prs={data.prs}
        plan={{ label: PLAN_LABEL[plan.plan], maxRepos: plan.max_repos, repoModels: plan.repo_model }}
        savedLabel={savedLabel}
        readOnlyNote={readOnlyNote}
        reposUrl={`/i/${id}/repos`}
        model={model ? { settings: model.settings } : null}
        enrichment={
          enrichment && (
            <ExternalEnrichment
              key="enrichment"
              initial={enrichment.enrichment}
              keySet={enrichment.keySet}
              canStoreKeys={enrichment.canStoreKeys}
              canEdit={canEdit}
              action={saveEnrichment.bind(null, id)}
            />
          )
        }
      />
    </div>
  );
}

/** Which .github/riffle.yml files are in force, and any that are invalid. */
function FilesNotice({ files }: { files: ConfigFile[] }) {
  const now = new Date();
  const bad = files.filter((f) => f.error);
  const name = (f: ConfigFile) => (f.scope === "org" ? `${f.full_name} (organisation defaults)` : f.full_name);
  return (
    <Notice title=".github/riffle.yml in force" tone={bad.length ? "alert" : "neutral"}>
      <p>
        A riffle.yml on the default branch overrides these settings for the keys it sets. The organisation file applies
        to every repository; a repository&apos;s own file wins over it.
      </p>
      <ul className="space-y-1">
        {files.map((f) => (
          <li key={f.full_name}>
            <code className="font-mono text-[13px] text-ink">{name(f)}</code>
            <span className="text-grey"> · read {ago(f.updated_at, now)}</span>
            {f.error && (
              <span className="block text-alert">
                Invalid: {f.error}. {f.in_force ? "Its last valid version is still in force." : "Nothing from it is in force."}
              </span>
            )}
          </li>
        ))}
      </ul>
    </Notice>
  );
}
