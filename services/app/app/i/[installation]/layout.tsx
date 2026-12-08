import { Shell } from "@/components/shell";
import { getJar, requireInstallation } from "@/lib/auth";
import { otherAccounts } from "@/lib/session";
import { tenantPlan, type Plan } from "@/lib/queries";

export default async function InstallationLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ installation: string }>;
}) {
  const { installation } = await params;
  const { session, installation: current } = await requireInstallation(installation);
  let plan: Plan | null = null;
  try {
    plan = await tenantPlan(installation);
  } catch (e) {
    // The badge is decoration: a failed read leaves it out, and the page reports its own errors.
    console.error(JSON.stringify({ level: "error", msg: "plan read failed", tenant_id: installation, error: String(e) }));
  }
  return (
    <Shell session={session} others={otherAccounts(await getJar(), session)} current={current} plan={plan?.plan}>
      {children}
    </Shell>
  );
}
