// Every number and claim on this page comes from the repository README, so
// the page and the docs cannot drift — except SURGE, which is public industry
// data, each figure linked to its source. Nothing here is invented: the site
// has no customers, no public star count and no funding, and those sections
// of the reference layout are therefore not reproduced.

import { IG_QUARTERLY, NPM_SEPTEMBER_2026, NPM_WEEKLY } from "./surge-data";

export const REPO = "https://github.com/ru-dr/riffle";

export const INVARIANTS = [
  ["Idempotent scoring", "The same delivery ID must never produce two scores."],
  ["Version pinning", "A request never mixes a new model with an old feature extractor."],
  ["Tenant fairness", "One monorepo pushing 500 PRs an hour must not starve a small team."],
  ["Training backpressure", "Bounded job pool. Excess requests queue or defer, never run."],
  ["Fail open, not closed", "If scoring fails the PR still appears, unranked and flagged."],
  ["Explanation is optional", "The explainer's failure degrades quality only."],
] as const;

export const PR_EVENT = `{
  "delivery_id": "X-GitHub-Delivery header",
  "tenant_id":   "string, installation id",
  "repo":        "string, owner/name",
  "pr_number":   0,
  "action":      "opened | synchronize | reopened",
  "head_sha":    "string",
  "received_at": "RFC3339 timestamp"
}`;

export const SCORE_RESULT = `{
  "delivery_id":   "string",
  "tenant_id":     "string",
  "pr_number":     0,
  "risk_score":    0.0,
  "rank_band":     "review_first | standard | senior_recommended",
  "model_version": "string, pinned for this request",
  "features":      { "...": "vector used, for audit" },
  "explanation":   "string | null (explainer timed out)",
  "scored_at":     "RFC3339 timestamp"
}`;

// --- Sections below the fold ------------------------------------------------
// The reference page carries a dark product block, a statistics band, a
// mission panel, an investor row, a resources grid and a dark footer CTA.
// Riffle has real material for all of them except investors and a mailing
// list, and those two are substituted rather than faked.

// Each service gets a panel of its own real payload, which is what their
// gradient code panels are doing: showing the thing, not a mock of it.
// Terminal output is stored as coloured segments rather than a string, so the
// panels can syntax-highlight the way the reference's terminals do.
export type TokenKind = "cmd" | "key" | "dim" | "val" | "str" | "ok" | "warn";
export type CodeLine = readonly (readonly [string, TokenKind])[];

export const SERVICE_PANELS = [
  {
    name: "intake",
    icon: "go",
    art: "/art/streak-green.webp",
    lang: "Go",
    title: "The webhook front door",
    body: "Verify the signature, deduplicate by delivery ID, publish, return 200 — inside the ten seconds GitHub allows. Nothing else happens here.",
    budget: "10s",
    budgetLabel: "hard budget",
    tone: ["#7dd3a0", "#2f6f52"],
    code: [
      [["POST ", "dim"], ["/webhook", "cmd"]],
      [["X-GitHub-Delivery: ", "dim"], ["8f2c…a91", "val"]],
      [["X-Hub-Signature-256: ", "dim"], ["sha256=…", "val"]],
      [],
      [["✓ ", "ok"], ["signature  ", "key"], ["verified", "dim"]],
      [["✓ ", "ok"], ["duplicate  ", "key"], ["no", "dim"]],
      [["→ ", "dim"], ["published  ", "key"], ["pr_event", "str"]],
      [["200 ", "ok"], ["in ", "dim"], ["41ms", "val"]],
    ],
  },
  {
    name: "scorer",
    icon: "python",
    art: "/art/streak-indigo.webp",
    lang: "Python",
    title: "Features, model, result",
    body: "Adds the repository's history to the mined row, scores it with the repository's own model or the global one, writes the result and its SHAP reasons.",
    budget: "1 model",
    budgetLabel: "pinned per request",
    tone: ["#a5b4fc", "#4453b5"],
    code: [
      [["$ ", "dim"], ["riffle score ", "cmd"], ["--delivery ", "dim"], ["8f2c…a91", "val"]],
      [],
      [["inputs         ", "key"], ["161", "val"]],
      [["model          ", "key"], ["acme/payments ", "val"], ["@champion", "str"]],
      [["fallback       ", "key"], ["setup-g (global)", "dim"]],
      [],
      [["rank_score     ", "key"], ["0.81", "val"]],
      [["rank_band      ", "key"], ["review_first", "warn"]],
      [["reasons        ", "key"], ["top 5 ", "val"], ["(SHAP)", "dim"]],
    ],
  },
  {
    name: "explainer",
    icon: "python",
    art: "/art/streak-violet.webp",
    lang: "Python",
    title: "Allowed to fail",
    body: "An optional AI summary of a score's reasons, written only when someone clicks Ask AI. Off by default, cached, rate-limited, and never on the scoring path.",
    budget: "null",
    budgetLabel: "valid answer",
    tone: ["#c4b5fd", "#6d4fb8"],
    code: [
      [["POST ", "dim"], ["/explain", "cmd"]],
      [["→ ", "dim"], ["cache      ", "key"], ["miss", "dim"]],
      [["→ ", "dim"], ["llm        ", "key"], ["timeout", "warn"]],
      [["→ ", "dim"], ["stored     ", "key"], ["nothing", "str"]],
      [],
      [["502 ", "warn"], ["no_summary", "val"]],
      [["✓ ", "ok"], ["rank and reasons still valid", "dim"]],
    ],
  },
  {
    name: "app",
    icon: "typescript",
    art: "/art/streak-orange.webp",
    lang: "TypeScript",
    title: "The only human surface",
    body: "The GitHub App and the dashboard. It reorders the queue, and it never merges a pull request or removes one from review.",
    budget: "0",
    budgetLabel: "auto-merges",
    tone: ["#e0a45e", "#8a5326"],
    code: [
      [["queue ", "dim"], ["riffle/api ", "cmd"], ["(14 open)", "dim"]],
      [],
      [["#2841  ", "key"], ["review_first    ", "warn"], ["0.81", "val"]],
      [["#2838  ", "key"], ["senior_rec.     ", "str"], ["0.64", "val"]],
      [["#2844  ", "key"], ["standard        ", "dim"], ["0.22", "val"]],
      [["#2839  ", "key"], ["standard        ", "dim"], ["0.19", "val"]],
    ],
  },
] as const;

// Statistics from the dataset plan (PR counts measured from each repository's
// Pull Requests tab, July-September 2026). Every figure carries the plan's
// own status, so a target is never shown as if it were a result.
export type Status = "measured" | "derived" | "estimate" | "decision" | "target" | "reported";

// The pace of shipping code, 2016 to 2026. The series, their sources and how
// each was summed are in surge-data.ts.
const OCTOVERSE_2025 =
  "https://github.blog/news-insights/octoverse/octoverse-a-new-developer-joins-github-every-second-as-ai-leads-typescript-to-1/";
const INNOVATION_GRAPH = "https://github.com/github/innovationgraph";
const VERCEL = "https://vercel.com/blog/agentic-infrastructure";
// Kyle Daigle, GitHub COO, on X, 3 April 2026.
const DAIGLE = "https://x.com/kdaigle/status/2040164759836778878";
export const SURGE = {
  // Two-tone: the measured fact, then its cause in grey. The cause is
  // Vercel's own wording ("with agents driving the growth").
  headline: "Code is shipping twice as fast as in 2024.",
  headlineCause: "Agents are driving it.",
  // Only series that measure code being shipped: git pushes (code pushed)
  // and npm downloads (every build, CI run and deploy installs packages).
  // Counts of repositories or developers, and forum traffic, measure other
  // things and are left out. Each series spans the chart over its own
  // published range, labelled with that range.
  series: [
    {
      key: "pushes",
      label: "Git pushes",
      from: "January 2020",
      to: "March 2026",
      figureLabel: "Git pushes on GitHub, Q1 2026",
      figure: IG_QUARTERLY.pushes.at(-1)!,
      start: IG_QUARTERLY.start,
      end: IG_QUARTERLY.end,
      values: IG_QUARTERLY.pushes,
      source: INNOVATION_GRAPH,
      cite: "GitHub Innovation Graph",
    },
    {
      key: "npm",
      label: "npm downloads",
      from: "January 2016",
      to: "October 2026",
      figureLabel: "npm package downloads, September 2026",
      figure: NPM_SEPTEMBER_2026,
      ...NPM_WEEKLY,
      source: "https://github.com/npm/registry/blob/main/docs/download-counts.md",
      cite: "npm registry",
    },
  ],
  // Each cell: value, label, source URL, citation. Agent attribution is
  // only stated where the source states it (Vercel: "with agents driving
  // the growth"); GitHub's own posts report the surge without naming a cause.
  cells: [
    ["50%+", "of deployments on Vercel triggered by coding agents by September 2026, from about 3% in late 2025", VERCEL, "Vercel, 2026"],
    ["2\u00d7", "weekly deployments on Vercel in three months, with agents driving the growth", VERCEL, "Vercel, 2026"],
    ["275M", "commits a week on GitHub in April 2026, after 1 billion in all of 2025", DAIGLE, "GitHub COO"],
    ["2.1B", "GitHub Actions minutes in a week, up from 1B a week in 2025", DAIGLE, "GitHub COO"],
    // 319,841,623 / 153,037,523 (Q1 2026 / Q1 2024), Innovation Graph.
    ["2.1\u00d7", "git pushes in Q1 2026 against Q1 2024", INNOVATION_GRAPH, "Innovation Graph"],
    ["1M+", "pull requests opened by Copilot coding agent, May to September 2025", OCTOVERSE_2025, "Octoverse 2025"],
  ] as const,
} as const;

// The corpus as the dataset plan has it (docs: dataset-plan.md):
// two versions of 50 repositories each. PR counts are measured; rust-lang/
// rust and envoyproxy/envoy are not yet, so the total covers 98 of the 100.
export const STATS = {
  headline: "Planned on one hundred public repositories",
  big: 2919190,
  bigLabel: "pull requests measured across 98 of the 100 repositories, open and closed",
  bigStatus: "measured" as Status,
  // Measured subtotals per category, in two versions; the bar is drawn to
  // these proportions.
  versions: [
    {
      name: "v1",
      label: "50 repositories",
      categories: [
        ["Systems & dev tools", 437114],
        ["Web frameworks", 259494],
        ["Data systems", 425940],
        ["Cloud & infra", 272176],
        ["ML & end-user", 505272],
      ],
    },
    {
      name: "v2",
      label: "50 more",
      categories: [
        ["Languages & compilers", 226858],
        ["Frontend & mobile", 204664],
        ["Security & networking", 111406],
        ["Data & ML infra", 174680],
        ["Dev tools & editors", 83853],
        ["Embedded, games & more", 217733],
      ],
    },
  ],
  cells: [
    ["70 / 15 / 15", "repositories for training / unseen-repo validation / final test", "decision"],
    ["100–300", "feature columns per pull request", "estimate"],
    // Target from Kamei et al., cross-project JIT defect prediction (EMSE 2016).
    ["0.65+", "ROC-AUC target on repositories never trained on", "target", "https://link.springer.com/article/10.1007/s10664-015-9400-x"],
  ],
} as const;

export const MISSION =
  "Our claim is narrower than a verdict: the next incident follows the seams your repository has already broken along, and its own history is where they are written.";

// Stands in for their investor row. These are the papers and datasets the
// approach rests on — the honest version of "backed by".
// Every entry links to the primary source, each URL checked to resolve.
export const PRIOR_WORK = [
  { name: "Faros AI", note: "Acceleration Whiplash, 2026", domain: "faros.ai", url: "https://www.faros.ai/research/ai-acceleration-whiplash" },
  { name: "LinearB", note: "2026 Benchmarks", domain: "linearb.io", url: "https://linearb.io/resources/software-engineering-benchmarks-report" },
  { name: "GitHub", note: "Agent PRs are everywhere", domain: "github.com", url: "https://github.blog/ai-and-ml/generative-ai/agent-pull-requests-are-everywhere-heres-how-to-review-them/" },
  { name: "ApacheJIT", note: "MSR 2022", domain: "apache.org", url: "https://arxiv.org/abs/2203.00101" },
  // A paper, not a company — no logo to fetch, so it stays as text.
  { name: "MSR 2020", note: "On the Shoulders of Giants", domain: null, url: "https://yuyue.github.io/res/paper/newPR_MSR2020.pdf" },
] as const;

export const RESOURCES = [
  {
    kind: "architecture",
    art: "/art/streak-green.webp",
    title: "Four services, four failure modes",
    href: "#architecture",
    tone: ["#7dd3a0", "#2f6f52"],
  },
  {
    kind: "invariants",
    art: "/art/streak-indigo.webp",
    title: "Six rules that outrank the tests",
    href: "#invariants",
    tone: ["#a5b4fc", "#4453b5"],
  },
  {
    kind: "contracts",
    art: "/art/streak-teal.webp",
    title: "The two shapes on the wire",
    href: "#contracts",
    tone: ["#c4b5fd", "#6d4fb8"],
  },
] as const;

export const FOOTER_LINKS = [
  ["Project", [["Repository", REPO], ["Issues", `${REPO}/issues`], ["Licence", `${REPO}/blob/main/LICENSE`]]],
  ["Docs", [["How it works", `${REPO}#how-it-works`], ["Invariants", `${REPO}#invariants`], ["Contracts", `${REPO}/tree/main/contracts`]]],
  ["Status", [["Self-hosted", `${REPO}#deploy-your-own`], ["Configuration", `${REPO}#configuration`], ["Apache-2.0", `${REPO}#license`]]],
] as const;
