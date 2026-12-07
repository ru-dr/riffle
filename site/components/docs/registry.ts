// The docs' information architecture, in one place. The sidebar, the
// /docs landing cards, the prev/next pager and the static routes are all
// derived from this list, so a page cannot exist in one and not the others.
//
// `file` is a path relative to site/content/docs. `source` instead points
// outside the site, at a file the repository already maintains - rendered
// as-is so it cannot drift from what CI checks.

export type DocStatus = "accepted" | "proposed" | "planned" | "generated" | "draft";

export type DocPage = {
  slug: string; // under /docs/
  title: string;
  description: string;
  status?: DocStatus;
} & ({ file: string } | { source: string } | { outline: string[] });
// `outline` marks a page that is planned but not yet written: it renders as a
// draft with the list of what it will cover, so every gap is visible and
// has a place to be filled.

export type DocSection = {
  id: string;
  title: string;
  blurb: string;
  pages: DocPage[];
};

export const SECTIONS: DocSection[] = [
  {
    id: "getting-started",
    title: "Getting started",
    blurb: "What Riffle does, how a pull request moves through it, and how to run it locally.",
    pages: [
      { slug: "getting-started/introduction", title: "Introduction", description: "A review queue ordered by risk, learned from your repository's own history.", file: "introduction.md" },
      { slug: "getting-started/how-it-works", title: "How it works", description: "The path of one pull request, from webhook to ranked queue.", file: "how-it-works.md" },
      { slug: "getting-started/quickstart", title: "Quickstart", description: "Run the local stack and score a fixture pull request.", file: "quickstart.md" },
      {
        slug: "getting-started/installation",
        title: "Installation",
        description: "Install the GitHub App on an organisation or a single repository.",
        status: "draft",
        outline: [
          "Installing the GitHub App, organisation-wide or per repository",
          "Permissions requested, and why each is needed",
          "Webhook events subscribed",
          "Verifying the installation in shadow mode",
          "Uninstalling, and what data is removed",
        ],
      },
    ],
  },
  {
    id: "concepts",
    title: "Concepts",
    blurb: "The ideas the ranking rests on: bands, the model, labels, and the invariants that bound it.",
    pages: [
      { slug: "concepts/rank-bands", title: "Rank bands", description: "The three bands every pull request lands in, and how they are cut.", file: "rank-bands.md" },
      { slug: "concepts/model", title: "The model", description: "One global model from the first pull request, with a per-repository layer that earns its weight.", status: "accepted", file: "model.md" },
      { slug: "concepts/labels", title: "Labels and maturity", description: "What counts as a bad change, and when an outcome is old enough to learn from.", status: "proposed", file: "labels.md" },
      { slug: "concepts/invariants", title: "Invariants", description: "Nine rules that outrank the tests, and where each is held.", file: "invariants.md" },
      { slug: "concepts/explanations", title: "Explanations", description: "SHAP reasons for every ranked PR, and an optional AI summary written only when asked.", status: "accepted", file: "explanations.md" },
      { slug: "concepts/holdout-and-lift", title: "Holdout and lift", description: "How Riffle is measured against FIFO today, and the live holdout the settings reserve.", status: "planned", file: "holdout-and-lift.md" },
      { slug: "concepts/shadow-mode", title: "Shadow mode", description: "Score, rank and learn without posting anything to GitHub; or turn Riffle off.", file: "shadow-mode.md" },
    ],
  },
  {
    id: "configuration",
    title: "Configuration",
    blurb: "Organisation defaults and per-repository overrides, as versioned YAML.",
    pages: [
      { slug: "configuration/overview", title: "Overview", description: "Where the files live, how they merge, and how versions are checked.", file: "configuration.md" },
      { slug: "configuration/rules", title: "Rules", description: "Declare how your organisation manages its code, as typed rules the model reads.", status: "planned", file: "rules.md" },
      { slug: "configuration/reviewer-routing", title: "Reviewer routing", description: "Suggest or request reviewers by path, team and availability.", status: "planned", file: "reviewer-routing.md" },
      { slug: "configuration/pull-request-output", title: "Pull request output", description: "What Riffle shows on a pull request: a neutral check run with the band, and an optional comment.", file: "pull-request-output.md" },
      { slug: "configuration/reference", title: "Reference", description: "Every rule kind, setting and default, generated from the schemas.", status: "generated", source: "../contracts/REFERENCE.md" },
    ],
  },
  {
    id: "architecture",
    title: "Architecture",
    blurb: "The services, the boundaries between them, and the contracts that cross those boundaries.",
    pages: [
      { slug: "architecture/services", title: "Services", description: "What each service owns, and where each one is allowed to fail.", file: "services.md" },
      { slug: "architecture/contracts", title: "Contracts", description: "The JSON shapes that cross every service boundary.", file: "contracts.md" },
      { slug: "architecture/pr-miner", title: "PR miner", description: "Each live pull request as the row the model was trained on, made by the miner's own code.", status: "accepted", file: "pr-miner.md" },
      { slug: "architecture/outcome-labeler", title: "Outcome labeller", description: "What happened to each pull request, written as labels with the miner's rules.", status: "accepted", file: "outcome-labeler.md" },
      { slug: "architecture/dashboard", title: "Dashboard", description: "The ranked queue, the PR page, settings, and who may see and change what.", file: "dashboard.md" },
      { slug: "architecture/model-lifecycle", title: "Model lifecycle", description: "Health checks, promotion, rollback and retraining, on a daily schedule.", status: "accepted", file: "model-lifecycle.md" },
      { slug: "architecture/backfill", title: "History backfill", description: "A newly enabled repository's recent history, mined so it does not start from nothing.", status: "proposed", file: "backfill.md" },
      { slug: "architecture/repo-miner", title: "Repo miner", description: "How the training-data miner works: architecture, every stage, every column, every flag, and why.", source: "../pipelines/ingestion/repo_miner/ARCHITECTURE.md" },
    ],
  },
  {
    id: "integrations",
    title: "Integrations",
    blurb: "GitHub, LLM providers and notifications.",
    pages: [
      { slug: "integrations/github", title: "GitHub App", description: "Events, permissions, the neutral check run and the optional comment.", file: "github.md" },
      { slug: "integrations/llm-providers", title: "LLM providers", description: "Which models can write the optional AI summary, and what they are sent.", file: "llm-providers.md" },
      { slug: "integrations/notifications", title: "Notifications", description: "Operator alerts through Cloud Monitoring (email, Slack, PagerDuty, webhook), and where pull requests are shown.", file: "notifications.md" },
    ],
  },
  {
    id: "api",
    title: "API",
    blurb: "The two HTTP endpoints Riffle exposes.",
    pages: [
      { slug: "api/outcomes", title: "Outcomes API", description: "Send outcomes from your own systems with POST /v1/outcomes.", status: "planned", file: "outcomes-api.md" },
      { slug: "api/explain", title: "Explain API", description: "The explainer's internal endpoint, POST /explain, called by the dashboard.", file: "explain-api.md" },
    ],
  },
  {
    id: "security",
    title: "Security",
    blurb: "What Riffle stores, what never leaves, and how to report a problem.",
    pages: [
      { slug: "security/data-handling", title: "Data handling", description: "What is stored, for how long, and what never leaves your installation.", file: "data-handling.md" },
      { slug: "security/reporting", title: "Reporting a vulnerability", description: "How to report a security issue, and the channel that still needs to be set up.", status: "planned", file: "vulnerabilities.md" },
    ],
  },
  {
    id: "operations",
    title: "Operations",
    blurb: "Running Riffle yourself: environments, and what to watch once it is live.",
    pages: [
      { slug: "operations/self-hosting", title: "Self-hosting", description: "How an installation is set up, what runs where, and the values you choose.", file: "self-hosting.md" },
      { slug: "operations/observability", title: "Observability", description: "The metrics, logs and dashboards that tell you Riffle is healthy.", file: "observability.md" },
      { slug: "operations/upgrading", title: "Upgrading", description: "Moving between versions without losing scores or history.", file: "upgrading.md" },
      { slug: "operations/troubleshooting", title: "Troubleshooting", description: "Symptoms, causes and fixes for common problems.", file: "troubleshooting.md" },
    ],
  },
  {
    id: "reference",
    title: "Reference",
    blurb: "Terms defined once, every source cited, and what is changing.",
    pages: [
      { slug: "reference/glossary", title: "Glossary", description: "Tenant, rank band, promotion, fallback, drift.", file: "glossary.md" },
      { slug: "reference/dataset-plan", title: "Dataset plan: 100 repositories", description: "The next model's corpus: 100 repositories, 2,919,190 pull requests measured, and how they split.", status: "proposed", file: "dataset-plan.md" },
      { slug: "reference/sources", title: "Sources", description: "Every figure, dataset and paper these docs rely on, and what each is used for.", file: "sources.md" },
      { slug: "reference/diagrams", title: "Writing diagrams", description: "Draw a diagram in Mermaid; the site renders it in its own theme.", file: "diagrams.md" },
      { slug: "reference/changelog", title: "Changelog", description: "What changed on main, by month, with each pull request.", file: "changelog.md" },
      { slug: "reference/roadmap", title: "Roadmap", description: "What is being built next.", file: "roadmap.md" }],
  },
];

export const ALL_PAGES: (DocPage & { section: DocSection })[] = SECTIONS.flatMap((section) =>
  section.pages.map((p) => ({ ...p, section })),
);

export function findPage(slug: string) {
  const i = ALL_PAGES.findIndex((p) => p.slug === slug);
  if (i < 0) return null;
  return { page: ALL_PAGES[i], prev: ALL_PAGES[i - 1] ?? null, next: ALL_PAGES[i + 1] ?? null };
}
