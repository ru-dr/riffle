import { Fragment } from "react";
import localFont from "next/font/local";
import type { Metadata } from "next";
import type { CodeLine } from "@/components/home/data";
import { T } from "@/components/home/tokens";
import { Arrow, ArtPanel, Band, Big, Cell, Head, IsoStack, LINE, Mark, Mono, Pill, Slide, StackBar, Tag, Title, LABEL } from "./kit";

// The data-pipeline walkthrough, written as the site is written: real
// components, real tokens, real CSS. `bun scripts/export-deck.mjs` prints this
// route to a PDF; opened in a browser it is the same deck, slide by slide.
//
// Every number is one of: read from the repo (stages.py, merge_shards.py,
// contracts/), run on this machine (the test counts), pasted from the team
// store, or taken from the project report / ARCHITECTURE.md and named as such.
// Anything derived is tagged `derived`; anything not a real capture says so.

export const metadata: Metadata = {
  title: "Riffle · data pipeline walkthrough",
  robots: { index: false, follow: false },
};

const deckSans = localFont({
  variable: "--font-deck-sans",
  src: [
    { path: "../../node_modules/geist/dist/fonts/geist-sans/Geist-Regular.ttf", weight: "400" },
    { path: "../../node_modules/geist/dist/fonts/geist-sans/Geist-Medium.ttf", weight: "500" },
    { path: "../../node_modules/geist/dist/fonts/geist-sans/Geist-SemiBold.ttf", weight: "600" },
    { path: "../../node_modules/geist/dist/fonts/geist-sans/Geist-Bold.ttf", weight: "700" },
  ],
});
const deckMono = localFont({
  variable: "--font-deck-mono",
  src: [
    { path: "../../node_modules/geist/dist/fonts/geist-mono/GeistMono-Regular.ttf", weight: "400" },
    { path: "../../node_modules/geist/dist/fonts/geist-mono/GeistMono-Medium.ttf", weight: "500" },
    { path: "../../node_modules/geist/dist/fonts/geist-mono/GeistMono-SemiBold.ttf", weight: "600" },
    { path: "../../node_modules/geist/dist/fonts/geist-mono/GeistMono-Bold.ttf", weight: "700" },
  ],
});

const TOTAL = 17;
const DIV = "divide-x divide-[color:var(--rf-stroke)]";
const ROW = "divide-y divide-[color:var(--rf-stroke)]";

function Lede({ children, dark = false, className = "" }: { children: React.ReactNode; dark?: boolean; className?: string }) {
  return (
    <p className={`text-[17px] leading-[1.55] ${className}`} style={{ color: dark ? T.darkNickel : T.nickel }}>
      {children}
    </p>
  );
}

const PRINT_CSS = `
@page { size: 1280px 720px; margin: 0; }
/* Static Geist files (next/font/local, above) instead of the variable font:
   Chromium writes a variable font to PDF as Type 3 glyphs, whose bounding
   boxes some viewers clip by a pixel or two. Static TTFs embed as TrueType. */
.slide, .slide .font-geist { font-family: var(--font-deck-sans), var(--font-geist-sans), ui-sans-serif, system-ui, sans-serif !important; }
.slide .font-mono, .slide pre { font-family: var(--font-deck-mono), var(--font-geist-mono), ui-monospace, monospace !important; }
html, body { height: auto !important; overflow: visible !important; background: #e9e8ec; }
.slide { overflow: hidden; break-after: page; break-inside: avoid; }
.slide:last-child { break-after: auto; }
@media screen { .slide { margin: 24px auto; box-shadow: 0 8px 30px rgba(0,0,0,.12); } }
@media print { html, body { background: #fff; } .slide { margin: 0; box-shadow: none; } }
`;

/* ---------- small slide-local pieces ---------- */

function Sensor() {
  return <i className="inline-block size-[26px] shrink-0 rounded-[5px]" style={{ border: `1px solid ${T.live}`, backgroundColor: "#fff" }} />;
}

function StageChain({ names, live }: { names: string[]; live?: string }) {
  return (
    <div className="flex items-center gap-2">
      {names.map((n, i) => (
        <div key={n} className="flex items-center gap-2">
          <Pill live={n === live}>{n}</Pill>
          {i < names.length - 1 ? <span style={{ color: T.grey }}>›</span> : null}
        </div>
      ))}
    </div>
  );
}

// Miner releases by phase, from ARCHITECTURE.md section 21 (59 releases, 16 Oct to 7 Nov 2026).
const PHASES: [string, string, string, string, string, number][] = [
  ["01", "1.6 → 2.3", "16–19 Oct", "Targets and contract", "We had to predict whether a PR merges, not only whether it later breaks, and features had to describe the PR as it opened. Both are built in (ADR 0009 and 0010), with a first 199-column contract.", 4],
  ["02", "3.0 → 6.1", "19 Oct", "Make it scale", "A real run needs more than a diff: LLM checks sized to the Claude quota, PR snapshots, date windows with bot/agent labels, training targets, flaky-check detection, and exact resume after a stop.", 9],
  ["03", "6.2 → 6.5", "20–21 Oct", "Run on many PCs", "One PC is too slow, so the repo list is split across machines. That needed a run trace to see each stage and merge_shards.py to join the output, plus fixes to revert, hotfix and CI labels found on the way.", 7],
  ["04", "6.6 → 6.11", "21 Oct", "The team store", "Output sat on each PC and reached the lead by hand. A central store now takes logs and tables: PCs join with a code and a per-PC token, and one dashboard shows every run (ADR 0015). The first real two-PC run exposed bugs, fixed in 6.11.", 22],
  ["05", "6.12 → 6.13", "21–23 Oct", "GitHub's limits", "Real runs hit GitHub's quotas and list limits, so requests were batched through GraphQL and CI history now reaches past the 40,000-run cap (it had left two CI features null for about 98% of nuxt/nuxt PRs).", 11],
  ["06", "7.0.0 → 7.0.1", "23–24 Oct", "Audit fix: re-mine", "An audit found columns that did not mean what the contract says: CVEs looked up at run date (leakage), failed scans and timeouts stored as 0. 7.0.0 fixes them (ADR 0016); older data must be re-mined before retraining.", 2],
  ["07", "7.1.0 → 7.2.2", "27 Oct – 7 Nov", "Survive restarts", "Runs get interrupted, so each fix targets a restart: 7.1.0 keeps earlier work across versions, 7.2.0 stores a timed-out blame as null not 0, 7.2.1 builds tables for finished repos, 7.2.2 caches setup (2.5\u00a0h per restart).", 4],
];

const STAGES = ["fetching PRs", "required checks", "merge style", "timelines", "author index", "open snapshots", "concurrency", "ci history", "loading history", "szz", "reviews prefetch", "mining PRs", "repo-wide labels"];
const STEPS = ["diff", "diff_stats", "history_index", "per_file", "aggregate", "deterministic", "scanners", "deps_cve", "api_contract", "reviews", "llm", "merge_signals", "labels", "capture"];

// Real excerpt of contracts/mined_dataset.schema.json (schema v1.3, 210 columns).
const SCHEMA: CodeLine[] = [
  [["// contracts/mined_dataset.schema.json", "dim"]],
  [["{", "dim"]],
  [['  "title"', "key"], [": ", "dim"], ['"Riffle repo miner training row"', "str"], [",", "dim"]],
  [['  "x-riffle-version"', "key"], [": ", "dim"], ['"1.3"', "str"], [",", "dim"]],
  [['  "properties"', "key"], [": ", "dim"], ["{ 210 columns }", "val"], [",", "dim"]],
  [],
  [['  "label_bad"', "key"], [": ", "dim"], ['["boolean", "null"]', "val"]],
  [["    // known only after merge", "dim"]],
  [["    // never a model input (ADR 0002)", "dim"]],
  [["    // null = not observed, never 0", "dim"]],
  [["}", "dim"]],
];

// Test-run flags are from the project report (27 Oct demo); the store lines are the live team-store view.
const MONITOR: CodeLine[] = [
  [["// demo run, 27 Oct", "dim"]],
  [["run   ", "dim"], ["pallets/itsdangerous", "cmd"], ["  12 PRs", "dim"]],
  [["warn  ", "warn"], ["only 10 rows (< 50)", "key"]],
  [["warn  ", "warn"], ["CI unobserved on 100%", "key"]],
  [["      ", "dim"], ["of merged rows", "key"]],
  [],
  [["// live team store", "dim"]],
  [["silent  ", "warn"], ["PC 1, last seen 1 d ago", "key"]],
  [["stopped ", "warn"], ["PC 5 at 3 of 7 repos", "key"]],
  [["stopped ", "warn"], ["PC 3 at 4 of 7, 1 failed", "key"]],
];

// Verbatim from the report's DVC capture (27 Oct demo run, local remote).
const DVC: CodeLine[] = [
  [["$ ", "dim"], ["python publish.py check", "cmd"]],
  [["    --dir shards --version 7.0.1", "dim"]],
  [["[publish] tables match their contracts", "ok"]],
  [],
  [["$ ", "dim"], ["python publish.py push", "cmd"]],
  [["    --dir shards --workspace ws", "dim"]],
  [["    --remote ./remote --version 7.0.1", "dim"]],
  [["5 files pushed", "key"]],
  [],
  [["$ ", "dim"], ["cat ws/mined.dvc", "cmd"]],
  [["- md5: fd70977af9b41ad307cafbb65bdb3c20.dir", "val"]],
  [["  size: 309988   nfiles: 4", "dim"]],
  [],
  [["$ ", "dim"], ["dvc status -c", "cmd"]],
  [["Cache and remote 'store' are in sync.", "ok"]],
];

// The live team-store view, as pasted.
const STORE: CodeLine[] = [
  [["team store · live view", "dim"]],
  [],
  [["PCs reporting  ", "dim"], ["5 of 6", "val"]],
  [["repos done     ", "dim"], ["27 of 36", "val"]],
  [["PRs mined      ", "dim"], ["275,237", "val"]],
  [["PRs planned    ", "dim"], ["~436,677", "val"]],
  [],
  [["failed repos   ", "dim"], ["1", "warn"]],
  [["not started    ", "dim"], ["6", "warn"]],
];

const CRITERIA: [string, boolean][] = [
  ["Documentation", true], ["Modular code", true], ["Airflow DAG", true], ["Tracking and logging", true],
  ["DVC", false], ["Flow optimisation", false], ["Schema and statistics", true], ["Anomalies and alerts", true],
  ["Bias detection", false], ["Test modules", true], ["Reproducibility", true], ["Error handling", true],
];

const BIAS: [string, number][] = [
  ["react-router", 49.5], ["solid", 29.6], ["vite", 16.4], ["typescript-eslint", 11.3], ["nuxt", 10.5], ["preact", 6.9],
];

const PCS: [string, string, string, string, string, number][] = [
  ["pc4", "done", "75,004", "7 / 7 repos", "miner 7.1.0", 75004],
  ["pc2", "done", "74,755", "7 / 7 repos", "miner 7.2.1", 74755],
  ["pc1", "silent", "58,982", "6 / 8 repos", "miner 7.2.2 · 1 d ago", 58982],
  ["pc5", "stopped", "39,431", "3 / 7 repos", "miner 7.2.2 · 1 d ago", 39431],
  ["pc3", "stopped", "27,065", "4 / 7 repos", "miner 7.2.1 · 1 failed", 27065],
];

export default function DeckPage() {
  let n = 0;
  const next = () => ++n;
  return (
    <main className={`${deckSans.variable} ${deckMono.variable}`}>
      <style dangerouslySetInnerHTML={{ __html: PRINT_CSS }} />

      {/* 1. Hero */}
      <Slide n={next()} total={TOTAL}>
        <Band className="flex flex-1 flex-col items-center pt-9">
          <span className="rf-chip inline-flex items-center gap-2 rounded px-3 py-1.5 font-mono text-[13px]">
            <span className="size-1.5 rounded-[1px]" style={{ backgroundColor: T.live }} />
            <span style={{ color: T.grey }}>data pipeline /</span>
            <span>assignment walkthrough</span>
          </span>
          <h1 className="mt-6 text-center font-geist text-[60px] leading-[1.08] font-medium tracking-[-0.04em]">
            From pull-request history
            <br />
            <span style={{ color: T.accent }}>to training tables</span>
          </h1>
          <Lede className="mt-4 max-w-[46rem] text-center">
            Riffle ranks pull requests by risk. This is the data side: how raw GitHub history becomes versioned, checked tables, what is running today, and what is still open.
          </Lede>
          <div className="mt-2 w-full shrink-0">
            <IsoStack width={640} />
          </div>
        </Band>
      </Slide>

      {/* 2. Agenda */}
      <Slide dark n={next()} total={TOTAL} numberOnArt>
        <Band className="grid min-h-0 flex-1 grid-cols-[1fr_470px]">
          <div className="flex flex-col">
            <div className="px-10 pt-10 pb-8">
              <Title dark size={48}>Six parts, six presenters</Title>
              <Lede dark className="mt-4 max-w-[30rem]">
                Data goes in, gets checked, runs on a schedule, is watched, is saved, and is audited for bias. About two minutes each. The card on the right is the live team-store view.
              </Lede>
            </div>
            <div className={`mt-auto mb-8 ${ROW} border-y ${LINE}`}>
              {["Overview, our own miner and how it reached 7.2.2", "Stages, contracts and tests", "Airflow and flow optimisation", "Logging, dashboards and alerts", "DVC, team store and merge risks", "Bias slicing and next steps"].map((t, i) => (
                <div key={t} className="flex items-center gap-6 px-10 py-[14px]">
                  <span className="w-14 font-mono text-[13px]" style={{ color: T.darkGrey }}>( {String(i + 1).padStart(2, "0")} )</span>
                  <span className="flex-1 text-[19px] font-medium tracking-[-0.01em]" style={{ color: "#fff" }}>{t}</span>
                  <Mono dark>Presenter {i + 1}</Mono>
                </div>
              ))}
            </div>
          </div>
          <ArtPanel art="/deck-art/agenda-green.jpg" tone="#0b6b35" lines={STORE} size={13} />
        </Band>
      </Slide>

      {/* 3. Overview */}
      <Slide n={next()} total={TOTAL} active={1} presenter={1}>
        <Head
          title="One pipeline, three tables"
          lede="A pull request (PR) is a proposed code change. The miner reads each repository's PR history and writes three tables. They stay separate because each describes something different, and are only joined when training starts."
        />
        <Band className={`grid grid-cols-4 ${DIV}`}>
          {[
            ["Sources", [["GitHub API"], ["git clones"], ["AIDev · test set only", "dashed"]]],
            ["Miner", [["13 stages per repo"], ["14 steps per PR", "live"], ["--shard K/N"]]],
            ["Tables", [["dataset"], ["snapshots"], ["commit features"]]],
            ["To training", [["merge_shards"], ["check · contracts"], ["DVC push"], ["frames.py"]]],
          ].map(([h, pills], i) => (
            <div key={h as string} className="relative flex flex-col gap-3 px-8 py-6">
              <Mono>{h as string}</Mono>
              {(pills as string[][]).map(([p, k]) => (
                <div key={p}><Pill live={k === "live"} dashed={k === "dashed"}>{p}</Pill></div>
              ))}
              {i > 0 ? (
                <span className="absolute top-1/2 -left-4 flex size-8 -translate-y-1/2 items-center justify-center rounded-full bg-white" style={{ outline: `1px solid ${T.stroke}` }}>
                  <Arrow />
                </span>
              ) : null}
            </div>
          ))}
        </Band>
        <Band className={`grid flex-1 grid-cols-3 ${DIV}`}>
          {[
            ["dataset", "one row per closed PR: its features and its outcome label", "mined_dataset"],
            ["snapshots", "one row per moment a PR was open, for predicting before merge", "mined_snapshot"],
            ["commit features", "one row per head commit of a PR", "mined_commit_features"],
          ].map(([a, b, c]) => (
            <div key={a} className="flex flex-col justify-center gap-3 px-10">
              <p className="text-[26px] leading-none font-medium tracking-[-0.03em]">{a}</p>
              <p className="max-w-[17rem] text-[15px] leading-[1.45]" style={{ color: T.grey }}>{b}</p>
              <div><Tag>{c}</Tag></div>
            </div>
          ))}
        </Band>
      </Slide>

      {/* 4. Version history */}
      <Slide n={next()} total={TOTAL} active={1} presenter={1}>
        <Head
          title="59 releases in three weeks: how we reached 7.2.2"
          lede="The version number says what changed in the output: MAJOR = columns or their meaning (re-mine before retraining), MINOR = new features or flags, PATCH = same output, faster or safer. Every table row carries the version that wrote it."
          right={<Tag>from ARCHITECTURE.md · section 21</Tag>}
        />
        <Band className={`flex min-h-0 flex-1 flex-col ${ROW}`}>
          {PHASES.map(([num, vers, dates, name, what, count], i) => (
            <div
              key={num}
              className="grid flex-1 grid-cols-[36px_124px_104px_150px_1fr_92px] items-center gap-x-5 px-10"
              style={{ backgroundColor: i === PHASES.length - 1 ? "#fbfaf7" : undefined }}
            >
              <span className="font-mono text-[11px]" style={{ color: T.grey }}>{num}</span>
              <span className="font-mono text-[12.5px] font-medium whitespace-nowrap" style={{ color: i === PHASES.length - 1 ? T.accent : T.ink }}>{vers}</span>
              <span className="font-mono text-[11.5px]" style={{ color: T.grey }}>{dates}</span>
              <span className="text-[14.5px] leading-[1.2] font-medium tracking-[-0.01em]">{name}</span>
              <span className="text-[12.5px] leading-[1.4]" style={{ color: T.nickel }}>{what}</span>
              <span className="justify-self-end whitespace-nowrap rounded px-1.5 py-0.5 font-mono text-[10.5px] tracking-[0.06em] uppercase" style={{ outline: `1px solid ${T.stroke}`, color: T.grey }}>{`${count} ${count === 1 ? "release" : "releases"}`}</span>
            </div>
          ))}
        </Band>
        <Band className="flex items-center gap-6 px-10 py-3.5">
          <Mono>59 releases</Mono>
          <span className="text-[13.5px]" style={{ color: T.nickel }}>6 major · 20 minor · 33 patch</span>
          <span className="text-[13.5px]" style={{ color: T.grey }}>Rows keep the version that wrote them, so one table can mix versions (slide 14).</span>
        </Band>
      </Slide>

      {/* 4. Why our own miner */}
      <Slide n={next()} total={TOTAL} active={1} presenter={1}>
        <Head
          title="Why we mine our own data"
          lede="Public datasets lack what a risk model needs: features as they were when the PR opened, and honest outcome labels. So we build both ourselves. The catch: outcomes take time to appear."
          right={<><Tag>PC 1 shard · 32,165 PRs</Tag><Tag>miner 6.12.1 to 7.0.1 · not the merged data</Tag></>}
        />
        <Band className={`grid grid-cols-[25%_1fr] ${DIV}`}>
          <div className="flex flex-col justify-between gap-8 p-9">
            <div className="flex items-center gap-3">
              <p className="text-[15px]" style={{ color: T.nickel }}>PRs with a known outcome</p>
              <Tag>measured</Tag>
            </div>
            <div>
              <Big value="9.5%" size={68} />
              <p className="mt-3 text-[14px] leading-[1.5]" style={{ color: T.grey }}>3,068 of 32,165 PRs. Most are too recent to know whether they caused a bug.</p>
            </div>
          </div>
          <div className="flex flex-col justify-between gap-6 p-9">
            <div className="flex items-center gap-3">
              <span className="rounded px-2 py-1 font-mono text-[12px]" style={{ outline: `1px solid ${T.stroke}`, color: T.nickel }}>label_bad</span>
              <p className="text-[14px]" style={{ color: T.grey }}>= later reverted, hotfixed, failed CI or traced to a bug (SZZ)</p>
            </div>
            <StackBar
              height={72}
              segs={[
                { v: 3068, color: "#00913a", name: "observed", share: "9.5%" },
                { v: 29097, color: "#d4d5d8", name: "not yet observed, kept null", share: "90.5%", ink: true, inside: "null, never counted as “no bug”" },
              ]}
            />
          </div>
        </Band>
        <Band className={`grid flex-1 grid-cols-4 ${DIV}`}>
          <Cell num="01" head="Full control">We choose the repositories, PRs, features and labels. The lists are data files, not code.</Cell>
          <Cell num="02" head="One code path">Training and live scoring use the same miner code, so features cannot drift apart.</Cell>
          <Cell num="03" head="Point-in-time">Each feature uses only what existed when the PR opened (ADR 0010), so no future information leaks in.</Cell>
          <Cell num="04" head="Honest labels">Revert, hotfix, CI failure and SZZ. If an outcome is unknown it stays null.</Cell>
        </Band>
      </Slide>

      {/* 5. Stages */}
      <Slide n={next()} total={TOTAL} active={2} presenter={2}>
        <Head
          title="13 stages per repo, 14 steps per PR"
          lede="Each repository goes through 13 stages in order. The “mining PRs” stage then turns every PR into one table row in 14 steps, several PRs at a time. Black is where the rows are made."
        />
        <Band className="flex flex-col gap-3 px-10 py-5">
          <StageChain names={STAGES.slice(0, 7)} />
          <StageChain names={STAGES.slice(7)} live="mining PRs" />
        </Band>
        <Band className="px-10 py-5">
          <div className="rounded-[10px] p-4" style={{ border: "1px dashed #b9b3bf" }}>
            <Mono>Inside “mining PRs” · the 14 steps for each PR</Mono>
            <div className="mt-3 grid grid-cols-7 gap-x-3 gap-y-2.5">
              {STEPS.map((s) => (
                <span
                  key={s}
                  className="inline-flex items-center justify-center rounded-full py-[6px] font-mono text-[12px]"
                  style={{ border: `1px solid ${s === "labels" ? T.accent : T.stroke}`, color: s === "labels" ? T.accent : T.nickel, fontWeight: s === "labels" ? 600 : 400 }}
                >
                  {s}
                </span>
              ))}
            </div>
          </div>
        </Band>
        <Band className={`grid flex-1 grid-cols-3 ${DIV}`}>
          <Cell num="01" head="Null is not a pass">If a CI result or label could not be observed, it stays null. It is never turned into “passed”.</Cell>
          <Cell num="02" head="No leakage">Features see only the past. Two tests enforce it: history leakage and CVE-as-of-date.</Cell>
          <Cell num="03" head="Shards merge cleanly">Each PC mines a share. merge_shards.py joins them only if they are complete and consistent.</Cell>
        </Band>
      </Slide>

      {/* 6. Contracts and tests */}
      <Slide dark n={next()} total={TOTAL} active={2} presenter={2} numberOnArt>
        <Band className="grid min-h-0 flex-1 grid-cols-[1fr_560px]">
          <div className="flex flex-col">
            <div className="px-10 pt-10">
              <Mono dark>Contracts and tests</Mono>
              <div className="mt-4"><Title dark size={40}>A schema for every table, 869 tests behind it</Title></div>
              <Lede dark className="mt-5 max-w-[27rem]">
                A contract is a JSON Schema: the single definition of a table&apos;s columns. CI fails if the miner and its schema ever disagree, in either direction.
              </Lede>
            </div>
            <div className={`mt-auto mb-8 ${ROW} border-y ${LINE}`}>
              {[["869", "tests pass today, 4 skipped (run on this machine)"], ["210", "columns in the mined_dataset contract"], ["3", "table contracts: dataset, snapshots, commit features"]].map(([v, l]) => (
                <div key={l} className="flex items-center gap-7 px-10 py-3.5">
                  <span className="w-24 text-[30px] leading-none font-medium tracking-[-0.03em]" style={{ color: "#fff" }}>{v}</span>
                  <span className="text-[14.5px] leading-[1.35]" style={{ color: T.darkNickel }}>{l}</span>
                </div>
              ))}
            </div>
          </div>
          <ArtPanel art="/deck-art/contracts-violet.jpg" tone="#5b3fb0" lines={SCHEMA} size={13.5} />
        </Band>
      </Slide>

      {/* 7. Airflow */}
      <Slide n={next()} total={TOTAL} active={3} presenter={3}>
        <Head
          title="Airflow draws one chain per repository"
          lede="Airflow is the scheduler, not the miner: mining runs on team PCs. Airflow reads each repository's run trace and shows every stage as a task, then merges the shards, checks them against the contracts and versions them."
        />
        <Band className="flex flex-col gap-4 px-10 py-5">
          <div className="flex items-center gap-4">
            <Pill>TRIGGER</Pill>
            <Arrow />
            <div className="flex flex-1 flex-col gap-2.5 rounded-[10px] p-4" style={{ border: "1px dashed #b9b3bf" }}>
              <Mono>Repo task group · 27 tasks per repository (13 stages + 14 PR steps)</Mono>
              <div className="flex items-center gap-2">
                {Array.from({ length: 12 }).map((_, i) => (
                  <div key={i} className="flex shrink-0 items-center gap-2"><Sensor />{i < 11 ? <Arrow tone={T.live} /> : null}</div>
                ))}
                <Arrow tone={T.live} />
                <i className="inline-block h-[26px] w-[44px] shrink-0 rounded-[6px]" style={{ backgroundColor: T.ink }} />
                <span className="ml-1 font-mono text-[11px] whitespace-nowrap" style={{ color: T.grey }}>mining PRs</span>
              </div>
              <div className="flex items-center gap-2">
                {Array.from({ length: 14 }).map((_, i) => <Sensor key={i} />)}
                <span className="ml-3 font-mono text-[11px] whitespace-nowrap" style={{ color: T.grey }}>14 PR steps in parallel</span>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-3">
            <Mono className="mr-3">After all repos</Mono>
            {["gate", "gather", "merge", "check"].map((p) => (
              <div key={p} className="flex items-center gap-3"><Pill accent>{p}</Pill><Arrow /></div>
            ))}
            <Pill dashed>publish</Pill>
            <Tag>skipped · no DVC remote given</Tag>
          </div>
        </Band>
        <Band className={`grid flex-1 grid-cols-3 ${DIV}`}>
          {[["27", "tasks per repository", "Green box = a stage sensor that waits for the run trace to show that stage finished."], ["33", "task instances in the test run", "One demo repository plus the merge, check and gate tasks."], ["1 week", "sensor timeout", "A sensor reschedules itself while waiting, and gives up after seven days."]].map(([v, l, s]) => (
            <div key={l} className="flex flex-col justify-center gap-1.5 px-10">
              <Big value={v} size={46} />
              <p className="mt-1 text-[16px]" style={{ color: T.nickel }}>{l}</p>
              <p className="max-w-[20rem] text-[13.5px] leading-[1.45]" style={{ color: T.grey }}>{s}</p>
            </div>
          ))}
        </Band>
      </Slide>

      {/* 8. Flow optimisation */}
      <Slide n={next()} total={TOTAL} active={3} presenter={3}>
        <Head
          title="Cut 2.5 hours of repeated setup per restart"
          lede="Long runs get interrupted. Before miner 7.2.2, every restart redid three slow setup stages before mining a single PR. 7.2.2 saves their results and reuses them when nothing has changed."
          right={<><Tag>measured · n8n, 23k PRs</Tag><Tag>pending · full-run gantt</Tag></>}
        />
        <Band className={`grid grid-cols-[25%_1fr] ${DIV}`}>
          <div className="flex flex-col justify-between gap-6 p-9">
            <p className="text-[15px]" style={{ color: T.nickel }}>Setup on every restart, before 7.2.2</p>
            <div>
              <Big value="~2.5 h" size={60} />
              <p className="mt-3 text-[14px] leading-[1.5]" style={{ color: T.grey }}>before the first PR was mined, even with every other cache warm.</p>
            </div>
          </div>
          <div className="flex flex-col justify-center gap-5 p-9">
            {[["author index", "~2,700 s (45 min)", 57], ["concurrency", "~1,100 s (18 min)", 23], ["szz stage", "79 min · its relevant-commit set is most of it", 100]].map(([name, t, w]) => (
              <div key={name as string} className="grid grid-cols-[130px_1fr] items-center gap-4">
                <span className="text-right font-mono text-[12px]" style={{ color: T.nickel }}>{name}</span>
                <div className="flex items-center gap-3">
                  <div className="h-7 rounded-[3px]" style={{ width: `${(w as number) * 0.55}%`, backgroundColor: T.ink }} />
                  <span className="font-mono text-[11.5px] whitespace-nowrap" style={{ color: T.nickel }}>{t}</span>
                </div>
              </div>
            ))}
            <p className="text-[13.5px] leading-[1.45]" style={{ color: T.grey }}>
              Now: saved in ci_cache/&lt;repo&gt;.setup.json and printed as “[setup-cache] reused” when the PR list and git history are unchanged.
            </p>
          </div>
        </Band>
        <Band className={`grid flex-1 grid-cols-4 ${DIV}`}>
          <Cell num="01" head="Setup cache (7.2.2)">The three slow stages are computed once and reused across restarts.</Cell>
          <Cell num="02" head="Chains in parallel">Per-repository stage chains run side by side in the DAG.</Cell>
          <Cell num="03" head="Shards and CI windows">--shard K/N splits repos over PCs; CI history is fetched in parallel windows.</Cell>
          <Cell num="04" head="Checkpoint resume">An interrupted run picks up from its last checkpoint, not from zero.</Cell>
        </Band>
      </Slide>

      {/* 9. Monitoring */}
      <Slide dark n={next()} total={TOTAL} active={4} presenter={4} numberOnArt>
        <Band className="grid min-h-0 flex-1 grid-cols-[1fr_560px]">
          <div className="flex flex-col">
            <div className="px-10 pt-10">
              <Mono dark>Tracking and logging</Mono>
              <div className="mt-4"><Title dark size={40}>See every run, on one PC and across the team</Title></div>
              <Lede dark className="mt-5 max-w-[27rem]">
                Each stage writes a run trace. A terminal UI, a local web page and the team-store dashboard all read those traces, so a stalled PC or a suspicious repository is visible without reading logs.
              </Lede>
            </div>
            <div className="mt-auto flex flex-col gap-3 px-10 pb-9">
              <Mono dark>Where a trace travels</Mono>
              {["run traces", "team store", "Loki", "Grafana"].map((r, i) => (
                <div key={r} className="flex items-center gap-3 text-[17px]" style={{ color: i === 3 ? "#fff" : T.darkNickel }}>
                  <span className="font-mono" style={{ color: T.darkGrey }}>(</span>
                  <span style={{ fontWeight: i === 3 ? 500 : 400 }}>{r}</span>
                  <span className="font-mono" style={{ color: T.darkGrey }}>)</span>
                </div>
              ))}
              <div className="mt-1"><Tag dark>ADR 0017 · traces go through the team store</Tag></div>
            </div>
          </div>
          <ArtPanel art="/deck-art/monitor-orange.jpg" tone="#b8431a" lines={MONITOR} size={13.5} />
        </Band>
      </Slide>

      {/* 10. Anomalies */}
      <Slide n={next()} total={TOTAL} active={4} presenter={4}>
        <Head
          title="health.py flags suspicious repos"
          lede="After each repository finishes, health.py compares it to five thresholds. A flag is a warning for a person to review before the data is trusted for training."
        />
        <Band className="grid min-h-0 flex-1 grid-cols-[1fr_380px]">
          <div className="grid grid-cols-3 grid-rows-2">
            {[
              ["too few rows", "< 50", "rows: too small to learn from"], ["outside contributors", "< 5%", "of outsider PRs are unmerged"], ["bot PRs", "> 50%", "of rows are written by bots"],
              ["rows in scope", "> 2%", "of rows are missing LLM columns"], ["unobserved CI", "> 80%", "of CI labels could not be observed"], ["contract gate", "check", "fails the DAG if tables break their schema or the miner version drifts"],
            ].map(([t, v, l], i) => (
              <div key={t} className={`flex flex-col justify-between gap-3 p-7 ${i % 3 !== 2 ? `border-r ${LINE}` : ""} ${i >= 3 ? `border-t ${LINE}` : ""}`}>
                <div><Tag>{t}</Tag></div>
                <Big value={v} size={48} />
                <p className="text-[13.5px] leading-[1.45]" style={{ color: T.grey }}>{l}</p>
              </div>
            ))}
          </div>
          <div className={`grid min-h-0 grid-rows-2 border-l ${LINE}`}>
            <div className="flex min-h-0 flex-col">
              <p className={`${LABEL} px-8 pt-6 pb-4`} style={{ color: T.grey }}>Alerts reach people in four places</p>
              <div className={`flex flex-1 flex-col ${ROW} border-t ${LINE}`}>
                {["Warnings in the terminal UI log", "Same warnings in web view and big picture", "Offline banner when a PC stops syncing", "Failed check or gate task in Airflow"].map((a, i) => (
                  <div key={a} className="flex flex-1 items-center gap-4 px-8 text-[14.5px] leading-[1.3]">
                    <span className="font-mono text-[11px]" style={{ color: T.grey }}>{String(i + 1).padStart(2, "0")}</span>
                    <span>{a}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className={`flex flex-col justify-center gap-3 border-t px-8 ${LINE}`}>
              <div><Tag>not wired</Tag></div>
              <p className="text-[14.5px] leading-[1.5]" style={{ color: T.grey }}>Email or Slack delivery. Alerts live in the tools the team already watches.</p>
            </div>
          </div>
        </Band>
      </Slide>

      {/* 11. DVC */}
      <Slide dark n={next()} total={TOTAL} active={5} presenter={5} numberOnArt>
        <Band className="grid min-h-0 flex-1 grid-cols-[1fr_560px]">
          <div className="flex flex-col">
            <div className="px-10 pt-10">
              <Mono dark>Data versioning</Mono>
              <div className="mt-4"><Title dark size={40}>Every table pinned to the code that made it</Title></div>
              <Lede dark className="mt-5 max-w-[27rem]">
                DVC is git for data: the tables live in cloud storage and git keeps a small pointer file, mined.dvc, holding their hash. Anyone can fetch exactly the tables a model was trained on.
              </Lede>
            </div>
            <div className={`mt-auto mb-6 ${ROW} border-t ${LINE}`}>
              {[["publish.py check", "tables match their contracts, one miner version"], ["publish.py push", "copy to mined/<version>/, dvc add, dvc push"], ["mined.dvc", "the pointer committed to git"]].map(([a, b], i) => (
                <div key={a} className="flex items-center gap-5 px-10 py-3.5">
                  <span className="font-mono text-[11px]" style={{ color: T.darkGrey }}>{String(i + 1).padStart(2, "0")}</span>
                  <span className="w-40 font-mono text-[13.5px]" style={{ color: "#fff" }}>{a}</span>
                  <span className="text-[13.5px] leading-[1.35]" style={{ color: T.darkNickel }}>{b}</span>
                </div>
              ))}
              <div className="flex gap-2 px-10 py-3.5"><Tag dark>real capture · 27 Oct demo run</Tag><Tag dark>pending · final v7 push</Tag></div>
            </div>
          </div>
          <ArtPanel art="/deck-art/dvc-indigo.jpg" tone="#3b2fb0" lines={DVC} size={12} leading={1.6} />
        </Band>
      </Slide>

      {/* 12. Team store */}
      <Slide n={next()} total={TOTAL} active={5} presenter={5}>
        <Head
          title="Five of six PCs reporting, 63% of PRs mined"
          lede="Six machines mine in parallel and report to one team store, so progress is visible without logging into any of them. Silent = stopped reporting; stopped = the run was stopped; done = every assigned repo finished."
          right={<Tag>live view · as of each PC&apos;s last sync</Tag>}
        />
        <Band className={`grid grid-cols-[40%_1fr] ${DIV}`}>
          <div className="flex flex-col justify-between gap-5 p-7">
            <div className="flex items-center gap-3"><p className="text-[15px]" style={{ color: T.nickel }}>Pull requests mined</p><Tag>measured</Tag></div>
            <div>
              <Big value="275,237" size={56} />
              <p className="mt-2 text-[14px] leading-[1.45]" style={{ color: T.grey }}>of about 436,677 planned for the 36 repositories assigned.</p>
            </div>
          </div>
          <div className="flex flex-col justify-between gap-4 p-7">
            <div>
              <div className="mb-2"><Tag>PRs</Tag></div>
              <StackBar
                height={30}
                segs={[
                  { v: 275237, color: "#00913a", name: "mined", share: "275,237" },
                  { v: 21135, color: "#3fcb72", name: "left in repos being mined", share: "21,135", ink: true },
                  { v: 140305, color: "#d4d5d8", name: "pending (derived)", share: "140,305", ink: true },
                ]}
              />
            </div>
            <div>
              <div className="mb-2"><Tag>repositories</Tag></div>
              <StackBar
                height={30}
                segs={[
                  { v: 27, color: "#00913a", name: "done", share: "27", inside: "27" },
                  { v: 2, color: "#3fcb72", name: "in progress, stopped", share: "2", ink: true },
                  { v: 1, color: "#e5484d", name: "failed", share: "1" },
                  { v: 6, color: "#d4d5d8", name: "not started", share: "6", ink: true },
                ]}
              />
            </div>
          </div>
        </Band>
        <Band className={`grid flex-1 grid-cols-5 ${DIV}`}>
          {PCS.map(([pc, st, v, r, m, num]) => (
            <div key={pc} className="flex flex-col justify-between gap-3 px-6 pt-5 pb-11">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[12px]" style={{ color: T.nickel }}>{pc}of6</span>
                <Tag done={st === "done"}>{st}</Tag>
              </div>
              <div>
                <p className="text-[34px] leading-none font-medium tracking-[-0.04em]">{v}</p>
                <p className="mt-2 text-[13px]" style={{ color: T.grey }}>PRs mined</p>
              </div>
              <div className="h-1.5 w-full rounded-full" style={{ backgroundColor: "#eeedf0" }}>
                <div className="h-full rounded-full" style={{ width: `${(num / 75004) * 100}%`, backgroundColor: st === "done" ? "#00913a" : "#3fcb72" }} />
              </div>
              <div>
                <p className="font-mono text-[12px]" style={{ color: T.ink }}>{r}</p>
                <p className="mt-1 font-mono text-[10.5px]" style={{ color: T.grey }}>{m}</p>
              </div>
            </div>
          ))}
        </Band>
      </Slide>

      {/* 13. Merge risks */}
      <Slide n={next()} total={TOTAL} active={5} presenter={5}>
        <Head
          title="Today's data would fail its own merge"
          lede="merge_shards.py refuses to merge shards that are incomplete or inconsistent. Against the live team-store view, it would stop on the first three points below. The fourth is a data-quality risk the guards cannot see."
          right={<Tag>from the merge code + live store view</Tag>}
        />
        <Band className="grid min-h-0 flex-1 grid-cols-2 grid-rows-2">
          {[
            ["01", "PC 6 has not reported", "The merge needs every PC from 1 to 6, and has no override flag. The 36-repo plan on slide 13 leaves out PC 6's share.", "hard stop"],
            ["02", "Three miner versions", "PC 4 ran 7.1.0; PC 2 and PC 3 ran 7.2.1; PC 1 and PC 5 ran 7.2.2. The merge stops unless --allow-version-mix is given, and publish.py check wants exactly one.", "needs a flag"],
            ["03", "Shards not finished", "PC 3 has 1 failed and 2 waiting repos, PC 5 has 3 waiting, PC 1 is silent partway through one repo. The merge stops unless --allow-incomplete is given.", "needs a flag"],
            ["04", "Older rows may differ", "7.0.0 fixed the revert and hotfix labels and 7.2.0 made a timed-out blame null, not 0, so older rows can differ. PC 4's 75,004 rows (27% of mined PRs) are from 7.1.0, and a resumed run reuses older rows, so other PCs may hold some too.", "data risk"],
          ].map(([num, h, b, t], i) => (
            <div key={num} className={`flex flex-col gap-3 p-8 ${i % 2 === 0 ? `border-r ${LINE}` : ""} ${i >= 2 ? `border-t ${LINE}` : ""}`}>
              <div className="flex items-center justify-between">
                <span className="font-mono text-[11px]" style={{ color: T.grey }}>{num}</span>
                <Tag>{t}</Tag>
              </div>
              <p className="text-[22px] leading-[1.15] font-medium tracking-[-0.02em]">{h}</p>
              <p className="text-[14.5px] leading-[1.5]" style={{ color: T.grey }}>{b}</p>
            </div>
          ))}
        </Band>
        <Band className="flex items-center gap-5 px-10 py-5" style={{ backgroundColor: "#fbfaf7" }}>
          <Tag>proposed plan</Tag>
          <p className="text-[14.5px] leading-[1.5]" style={{ color: T.nickel }}>
            Finish or re-run PC 1, 3 and 5; bring PC 6 online; re-mine repos written before 7.2.0 with --remine-repo; then merge without override flags.
          </p>
        </Band>
      </Slide>

      {/* 14. Bias */}
      <Slide n={next()} total={TOTAL} active={6} presenter={6}>
        <Head
          title="Slicing shows where labels are thin"
          lede="A slice is one group of PRs, such as one repository or one kind of author. If a group has few known outcomes, a model cannot learn it, or learns the repository instead of the risk."
          right={<><Tag>PC 1 shard · 32,165 PRs · miner 6.12.1 to 7.0.1</Tag><Tag>indicative · rerun on merged data</Tag></>}
        />
        <Band className="grid min-h-0 flex-1 grid-cols-[1fr_400px]">
          <div className="flex flex-col gap-5 p-9">
            <div className="flex items-center gap-3"><p className="text-[15px]" style={{ color: T.nickel }}>Share of PRs with a bad outcome, by repository</p></div>
            <div className="grid flex-1 grid-cols-[190px_1fr] items-center gap-x-4">
              {BIAS.map(([name, v]) => (
                <Fragment key={name}>
                  <span className="text-right font-mono text-[12px]" style={{ color: T.nickel }}>{name}</span>
                  <div className="flex items-center gap-3">
                    <div className="h-8 rounded-[3px]" style={{ width: `${(v / 50) * 85}%`, backgroundColor: T.live }} />
                    <span className="font-mono text-[12px]" style={{ color: T.ink }}>{v.toFixed(1)}%</span>
                  </div>
                </Fragment>
              ))}
            </div>
          </div>
          <div className={`flex flex-col ${ROW} border-l ${LINE}`}>
            {[["thin labels", "18 of 3,250", "Outside contributors have only 18 known outcomes, so their 38.9% bad rate means little."], ["repo skew", "49.5%", "react-router's bad rate, against 7 to 16% in four other repositories: a model could learn the repo."], ["small slice", "0.4%", "AI-agent PRs: 129 rows, too few to learn from yet."]].map(([t, v, b]) => (
              <div key={t} className="flex flex-1 flex-col justify-center gap-2 px-8">
                <div><Tag>{t}</Tag></div>
                <p className="text-[32px] leading-none font-medium tracking-[-0.03em]">{v}</p>
                <p className="text-[13.5px] leading-[1.45]" style={{ color: T.grey }}>{b}</p>
              </div>
            ))}
          </div>
        </Band>
      </Slide>

      {/* 15. Checklist */}
      <Slide n={next()} total={TOTAL} active={6} presenter={6}>
        <Head
          title="Nine of twelve criteria done"
          lede="Pending: the final DVC push and the full-run Gantt wait for the mining target; bias mitigation waits for training to exist. The slicing tool itself is built, tested and has run."
        />
        <Band className="grid min-h-0 flex-1 grid-cols-4 grid-rows-3">
          {CRITERIA.map(([name, ok], i) => (
            <div key={name} className={`flex flex-col justify-between p-6 ${i % 4 !== 3 ? `border-r ${LINE}` : ""} ${i >= 4 ? `border-t ${LINE}` : ""}`}>
              <span className="font-mono text-[11px]" style={{ color: T.grey }}>{String(i + 1).padStart(2, "0")}</span>
              <p className="text-[21px] leading-[1.15] font-medium tracking-[-0.02em]">{name}</p>
              <div><Tag done={ok}>{ok ? "done" : "pending"}</Tag></div>
            </div>
          ))}
        </Band>
      </Slide>

      {/* 17. Closing */}
      <Slide dark n={next()} total={TOTAL} numberInFooter>
        <Band className="grid grid-cols-2 items-start gap-10 px-10 py-11">
          <h2 className="font-geist text-[54px] leading-[1.1] font-medium tracking-[-0.03em]" style={{ color: "#fff" }}>Questions, and<br />a live demo</h2>
          <div className="flex flex-col gap-4 pt-1">
            <h3 className="text-[26px] leading-none font-normal" style={{ color: "#fff" }}>Run it yourself</h3>
            <div className="flex items-center overflow-hidden rounded border" style={{ borderColor: "rgba(255,255,255,0.2)" }}>
              <span className="flex-1 truncate px-5 py-4 font-mono text-[15px]" style={{ color: "rgba(255,255,255,0.55)" }}>python tui.py</span>
              <span className="mr-2 rounded px-6 py-2.5 text-[16px] font-medium" style={{ backgroundColor: "#fff", color: T.ink }}>Test run</span>
            </div>
          </div>
        </Band>
        <div className="relative flex h-[210px] shrink-0 items-center justify-center" style={{ backgroundImage: "url(/deck-art/rays-purple.jpg)", backgroundSize: "cover", backgroundPosition: "center" }}>
          <span
            className="relative flex size-[80px] items-center justify-center rounded-[18px]"
            style={{ backgroundColor: "#0d0c10", boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.1), inset 0 1px 0 rgba(255,255,255,0.14), 0 12px 30px -8px rgba(0,0,0,0.6)" }}
          >
            <Mark aria-hidden="true" className="h-auto w-11" style={{ color: "#fff" }} />
          </span>
        </div>
        <div className="flex flex-1 items-center gap-16 px-10">
          <span className={LABEL} style={{ color: T.grey }}>Next steps</span>
          {["Clear the four merge blockers", "Rerun slices.py on merged data", "Push v7 tables with DVC"].map((t) => (
            <span key={t} className="text-[16px]" style={{ color: "#fff" }}>{t}</span>
          ))}
        </div>
        <Band className="flex h-[56px] items-center justify-between pr-5 pl-10">
          <p className="text-[14px] leading-none" style={{ color: T.grey }}>© 2026 Riffle contributors. Data pipeline walkthrough.</p>
          <span className="text-[14px] leading-none font-medium tabular-nums" style={{ color: T.grey }}>{TOTAL} / {TOTAL}</span>
        </Band>
      </Slide>
    </main>
  );
}
