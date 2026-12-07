// The queue before anything is scored: three steps from install to the first ranked pull request, each saying
// what it waits for. Replaces the empty table; the queue takes over once one PR is scored.
import { Check, LoaderCircle } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { LINK } from "@/components/ui";

type State = "done" | "current" | "todo";

export interface FirstRunProps {
  account: string;
  /** Repositories the App can see, and those with ranking on. */
  repos: number;
  enabledRepos: number;
  /** The installation's page on GitHub, where repositories are chosen. */
  githubSettings: string;
  /** This dashboard's settings page. */
  settings: string;
}

export function firstRunSteps(p: Pick<FirstRunProps, "repos" | "enabledRepos">): [State, State, State] {
  const repos: State = p.repos > 0 && p.enabledRepos > 0 ? "done" : "current";
  return ["done", repos, repos === "done" ? "current" : "todo"];
}

function Step({ n, state, title, children, last }: { n: number; state: State; title: string; children: ReactNode; last?: boolean }) {
  return (
    <li className="relative flex gap-4 pb-6 last:pb-0">
      {!last && <span className={`absolute left-[0.6875rem] top-7 bottom-1 w-px ${state === "done" ? "bg-accent/50" : "bg-stroke"}`} aria-hidden />}
      <span
        className={`relative flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium ${
          state === "done" ? "bg-accent text-bg" : state === "current" ? "border border-accent bg-surface text-accent" : "border bg-surface text-grey"
        }`}
        aria-hidden
      >
        {state === "done" ? <Check className="size-3.5" /> : state === "current" ? <LoaderCircle className="size-3.5 motion-safe:animate-spin [animation-duration:2.4s]" /> : n}
      </span>
      <div className="min-w-0 pt-0.5">
        <h3 className={`text-sm font-medium ${state === "todo" ? "text-grey" : "text-ink"}`}>
          {title}
          <span className="sr-only">{state === "done" ? " (done)" : state === "current" ? " (in progress)" : " (next)"}</span>
        </h3>
        <div className={`mt-1 space-y-2 text-ui leading-5 ${state === "todo" ? "text-grey" : "text-nickel"}`}>{children}</div>
      </div>
    </li>
  );
}

export function FirstRun(p: FirstRunProps) {
  const [a, b, c] = firstRunSteps(p);
  return (
    <section aria-labelledby="first-run" className="rounded-lg border bg-surface px-5 py-5 sm:px-6">
      <h2 id="first-run" className="text-title font-semibold">
        Getting the queue ready
      </h2>
      <p className="mt-1 text-ui text-grey">The queue appears here as soon as the first pull request is scored.</p>
      <ol className="mt-5">
        <Step n={1} state={a} title="App installed">
          <p>
            Riffle is installed on <span className="font-medium text-ink">{p.account}</span>.
          </p>
        </Step>
        <Step n={2} state={b} title="Repositories selected">
          <p>
            {p.repos === 0
              ? "The App cannot see any repository yet."
              : `${p.repos} ${p.repos === 1 ? "repository" : "repositories"} visible to the App, ${p.enabledRepos} with ranking on.`}
          </p>
          <p className="flex flex-wrap gap-x-4 gap-y-1">
            <a href={p.githubSettings} className={LINK}>
              Choose repositories on GitHub
            </a>
            <Link href={p.settings} className={LINK}>
              Turn ranking on in Settings
            </Link>
          </p>
        </Step>
        <Step n={3} state={c} title="First pull requests being scored" last>
          <p>
            A pull request is scored when it is opened, pushed to, or marked ready for review. Ones opened before the
            install appear after their next push, or comment <code className="rounded bg-wash px-1 font-mono text-xs">/riffle rescore</code> on one to score it now.
          </p>
        </Step>
      </ol>
    </section>
  );
}
