// One PR's score history: every score Riffle wrote for it, newest first, with the model that made it.
import Link from "next/link";
import { notFound } from "next/navigation";
import { Band, Notice, Prob, Unranked, When } from "@/components/ui";
import { requireInstallation } from "@/lib/auth";
import { config } from "@/lib/github";
import { prHistory } from "@/lib/queries";
import { isRanked, MODE_LABEL, type Score } from "@/lib/ranking";

type Params = { installation: string; owner: string; repo: string; number: string };

const NAME = /^[A-Za-z0-9-]+$/;
const REPO = /^[A-Za-z0-9._-]+$/;

export async function generateMetadata({ params }: { params: Promise<Params> }) {
  const { owner, repo, number } = await params;
  return { title: `${owner}/${repo}#${number}` };
}

export default async function PrPage({ params }: { params: Promise<Params> }) {
  const { installation: id, owner, repo, number } = await params;
  await requireInstallation(id);
  const pr = Number(number);
  if (!NAME.test(owner) || !REPO.test(repo) || !Number.isInteger(pr) || pr < 1 || pr > 2_147_483_647) notFound();
  const fullName = `${owner}/${repo}`;

  let history: Score[];
  try {
    history = await prHistory(id, fullName, pr);
  } catch (e) {
    console.error(JSON.stringify({ level: "error", msg: "history read failed", tenant_id: id, error: String(e) }));
    return (
      <Notice title="The history could not be loaded" tone="alert">
        <p>Riffle could not reach its database. Try again in a minute.</p>
      </Notice>
    );
  }
  if (history.length === 0) notFound();

  const latest = history[0];
  const now = new Date();
  const githubPr = `${config().githubUrl}/${fullName}/pull/${pr}`;

  return (
    <div className="space-y-6">
      <nav className="text-sm text-grey">
        <Link href={`/i/${id}`} className="hover:text-ink hover:underline">
          Queue
        </Link>
        <span aria-hidden> / </span>
        <span className="text-nickel">{fullName}</span>
      </nav>

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">
            {fullName}
            <span className="text-grey">#{pr}</span>
          </h1>
          <p className="mt-1 text-sm text-nickel">
            {history.length} {history.length === 1 ? "score" : "scores"} · latest <When at={latest.scored_at} now={now} />{" "}
            on <code className="font-mono text-[13px]">{latest.head_sha.slice(0, 7)}</code>
          </p>
        </div>
        <a href={githubPr} className="text-sm text-accent hover:underline">
          Open on GitHub
        </a>
      </div>

      <section className="grid gap-px overflow-hidden rounded-md border bg-stroke sm:grid-cols-4">
        <Stat label="Band">{isRanked(latest) ? <Band band={latest.rank_band} /> : <Unranked reason={latest.unranked_reason} />}</Stat>
        <Stat label={latest.rank_mode ? `Rank · ${MODE_LABEL[latest.rank_mode]}` : "Rank"}>
          <span className="tabular text-lg font-semibold">{latest.rank_score?.toFixed(2) ?? "–"}</span>
        </Stat>
        <Stat label="Lands clean">
          <Prob p={latest.p_lands_clean} tone="accent" />
        </Stat>
        <Stat label="Goes nowhere">
          <Prob p={latest.p_goes_nowhere} tone="grey" />
        </Stat>
      </section>

      {latest.explanation && (
        <p className="rounded-md border bg-surface px-4 py-3 text-sm leading-6 text-nickel">{latest.explanation}</p>
      )}

      <section aria-labelledby="history">
        <h2 id="history" className="mb-2 text-sm font-semibold text-nickel">
          Score history
        </h2>
        <div className="overflow-x-auto rounded-md border bg-surface">
          <table className="w-full min-w-[820px] text-sm">
            <thead className="border-b bg-bg">
              <tr>
                {["Scored", "Trigger", "Commit", "Band", "Rank", "Lands clean", "After rework", "Goes nowhere", "Model"].map(
                  (h) => (
                    <th key={h} className="px-3 py-2 text-left text-[12px] font-medium uppercase tracking-wider text-grey">
                      {h}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody className="divide-y">
              {history.map((s) => (
                <tr key={s.delivery_id}>
                  <td className="whitespace-nowrap px-3 py-2.5 text-nickel">
                    <When at={s.scored_at} now={now} />
                  </td>
                  <td className="px-3 py-2.5 text-nickel">{s.trigger ?? "–"}</td>
                  <td className="px-3 py-2.5 font-mono text-[12px] text-nickel">{s.head_sha.slice(0, 7)}</td>
                  <td className="px-3 py-2.5">
                    {isRanked(s) ? <Band band={s.rank_band} /> : <Unranked reason={s.unranked_reason} />}
                  </td>
                  <td className="tabular px-3 py-2.5 font-medium">{s.rank_score?.toFixed(2) ?? "–"}</td>
                  <td className="px-3 py-2.5">
                    <Prob p={s.p_lands_clean} tone="accent" />
                  </td>
                  <td className="px-3 py-2.5">
                    <Prob p={s.p_lands_after_rework} />
                  </td>
                  <td className="px-3 py-2.5">
                    <Prob p={s.p_goes_nowhere} tone="grey" />
                  </td>
                  <td className="px-3 py-2.5 font-mono text-[11px] text-grey">
                    {s.model_version ?? "–"}
                    {s.miner_version && <span className="block">miner {s.miner_version}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="bg-surface px-4 py-3">
      <p className="mb-1.5 text-[12px] font-medium uppercase tracking-wider text-grey">{label}</p>
      <div className="text-sm">{children}</div>
    </div>
  );
}
