// The settings this installation is ranked with. Per-installation settings (org_config) are not
// built yet, so every installation gets the defaults; this page shows them read-only.
import { Card } from "@/components/ui";
import { requireInstallation } from "@/lib/auth";
import { MIN_SCORES_FOR_BANDS, RECENT_DAYS, REVIEW_TOP, REWORK_WEIGHT, SENIOR_TOP } from "@/lib/explain";
import { config } from "@/lib/github";
import { MODE_LABEL } from "@/lib/ranking";

export const metadata = { title: "Settings" };

export default async function SettingsPage({ params }: { params: Promise<{ installation: string }> }) {
  const { installation: id } = await params;
  const { installation } = await requireInstallation(id);
  const github = config().githubUrl;
  const settings = `${github}/${installation.account_type === "User" ? "settings" : `organizations/${installation.account_login}/settings`}/installations/${id}`;
  const rows: [string, React.ReactNode][] = [
    ["Ranking mode", `${MODE_LABEL.merge_first} (merge_first): rank = p(lands clean) + ${REWORK_WEIGHT} × p(lands after rework)`],
    ["Senior review band", `Top ${SENIOR_TOP * 100}% of the repository's recent rank scores`],
    ["Review first band", `Top ${REVIEW_TOP * 100}%`],
    ["Bands start after", `${MIN_SCORES_FOR_BANDS} scored PRs in the repository in the last ${RECENT_DAYS} days`],
    ["Explanations", "Off: the explainer is not running yet"],
    ["Actions on pull requests", "None. Riffle never merges, approves or hides a pull request"],
  ];
  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
        <p className="mt-1 text-sm text-nickel">
          Per-account settings are not editable yet; {installation.account_login} is ranked with Riffle&apos;s defaults.
        </p>
      </div>
      <Card title="Ranking">
        <dl className="divide-y">
          {rows.map(([k, v]) => (
            <div key={k} className="grid gap-1 px-4 py-3 text-sm sm:grid-cols-[12rem_1fr] sm:gap-4">
              <dt className="text-grey">{k}</dt>
              <dd className="text-ink">{v}</dd>
            </div>
          ))}
        </dl>
      </Card>
      <Card title="Installation">
        <div className="px-4 py-3 text-sm text-nickel">
          Repository access, permissions and uninstalling are managed on GitHub.{" "}
          <a href={settings} className="text-accent hover:underline">
            Open the installation on GitHub
          </a>
        </div>
      </Card>
    </div>
  );
}
