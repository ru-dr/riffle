import { Shell } from "@/components/shell";
import { requireInstallation } from "@/lib/auth";

export default async function InstallationLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ installation: string }>;
}) {
  const { installation } = await params;
  const { session, installation: current } = await requireInstallation(installation);
  return (
    <Shell session={session} current={current}>
      {children}
    </Shell>
  );
}
