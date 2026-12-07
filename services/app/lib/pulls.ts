// GitHub reads for the queue and PR pages with the signed-in user's own token. Every call fails soft.
import { config, type Config } from "./github";
import type { CheckRun, CommitStatus } from "./checks";
import type { PrFile } from "./diff";

export type GhResult<T> = { ok: true; data: T } | { ok: false; status: number };

const TIMEOUT_MS = 6000;

async function gh<T>(token: string, path: string, init: RequestInit = {}, c: Config = config()): Promise<GhResult<T>> {
  try {
    const r = await fetch(`${c.apiUrl}${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "riffle-dashboard",
        ...(init.headers ?? {}),
      },
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) return { ok: false, status: r.status };
    return { ok: true, data: (await r.json()) as T };
  } catch {
    return { ok: false, status: 0 };
  }
}

export interface GhUser {
  login: string;
  avatar_url: string;
  html_url: string;
}

/** GET /repos/{o}/{r}/pulls/{n}, the fields the page uses. */
export interface Pull {
  number: number;
  title: string;
  html_url: string;
  state: "open" | "closed";
  draft?: boolean;
  merged?: boolean;
  merged_at: string | null;
  closed_at: string | null;
  created_at: string;
  updated_at: string;
  user: GhUser | null;
  head: { ref: string; sha: string; label?: string };
  base: { ref: string };
  additions: number;
  deletions: number;
  changed_files: number;
  commits: number;
  comments?: number;
  review_comments?: number;
}

export function getPull(token: string, repo: string, n: number) {
  return gh<Pull>(token, `/repos/${repo}/pulls/${n}`);
}

export const MAX_FILE_PAGES = 3;

/** GET /repos/{o}/{r}/pulls/{n}/files, up to MAX_FILE_PAGES pages of 100. */
export async function getFiles(token: string, repo: string, n: number): Promise<GhResult<{ files: PrFile[]; more: boolean }>> {
  const files: PrFile[] = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const r = await gh<PrFile[]>(token, `/repos/${repo}/pulls/${n}/files?per_page=100&page=${page}`);
    if (!r.ok) return page === 1 ? r : { ok: true, data: { files, more: true } };
    files.push(...r.data);
    if (r.data.length < 100) return { ok: true, data: { files, more: false } };
  }
  return { ok: true, data: { files, more: true } };
}

export interface Ci {
  runs: CheckRun[] | null;
  statuses: CommitStatus[] | null;
  /** HTTP status of a part that failed (403: the App lacks Checks or Commit statuses read). */
  failed: number[];
}

/** Check runs and commit statuses of one commit; either part may be missing. */
export async function getCi(token: string, repo: string, sha: string): Promise<Ci> {
  const [runs, status] = await Promise.all([
    gh<{ check_runs: CheckRun[] }>(token, `/repos/${repo}/commits/${sha}/check-runs?per_page=100&filter=latest`),
    gh<{ statuses: CommitStatus[] }>(token, `/repos/${repo}/commits/${sha}/status?per_page=100`),
  ]);
  return {
    runs: runs.ok ? runs.data.check_runs : null,
    statuses: status.ok ? status.data.statuses : null,
    failed: [runs, status].filter((r) => !r.ok).map((r) => (r as { status: number }).status),
  };
}

/** What the queue shows of a PR, from GitHub. */
export interface PrMeta {
  title: string;
  author: string | null;
  avatar: string | null;
  branch: string;
  createdAt: Date;
  additions: number;
  deletions: number;
  /** Files changed. */
  files: number;
  /** The head commit's combined CI state (checks and statuses); null when none or unreadable. */
  ci: CiRollup | null;
  draft: boolean;
  state: "OPEN" | "CLOSED" | "MERGED";
  /** The PR's current head commit, to tell whether its score is stale. */
  headSha: string | null;
}

/** GitHub's StatusState for a commit's statusCheckRollup. */
export type CiRollup = "SUCCESS" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED";

const NAME = /^[A-Za-z0-9._-]+$/;
export const META_LIMIT = 100;

/** PRs grouped by repository, dropping any name that could not be written into a GraphQL query safely. */
function byRepository(prs: { repo: string; pr_number: number }[]): [string, Set<number>][] {
  const byRepo = new Map<string, Set<number>>();
  for (const p of prs) {
    const [owner, name] = p.repo.split("/");
    if (!owner || !name || !NAME.test(owner) || !NAME.test(name) || !Number.isInteger(p.pr_number)) continue;
    byRepo.set(p.repo, (byRepo.get(p.repo) ?? new Set()).add(p.pr_number));
  }
  return [...byRepo.entries()];
}

function pullsQuery(repos: [string, Set<number>][], fields: string): string {
  return `query { ${repos
    .map(([repo, nums], i) => {
      const [owner, name] = repo.split("/");
      return `r${i}: repository(owner: "${owner}", name: "${name}") { ${[...nums].map((n) => `p${n}: pullRequest(number: ${n}) { ${fields} }`).join(" ")} }`;
    })
    .join(" ")} }`;
}

/** The most PRs whose title and author the queue's search reads (META_LIMIT per call). */
export const SEARCH_LIMIT = 500;

/**
 * Only the title and author of many PRs, for the queue's search: a light query per META_LIMIT PRs, run together.
 * Keyed "owner/repo#n"; a failed call leaves its PRs out (they then match on repo and number only).
 */
export async function prTitles(token: string, prs: { repo: string; pr_number: number }[]): Promise<Map<string, { title: string; author: string | null }>> {
  const out = new Map<string, { title: string; author: string | null }>();
  const list = prs.slice(0, SEARCH_LIMIT);
  const chunks: (typeof list)[] = [];
  for (let i = 0; i < list.length; i += META_LIMIT) chunks.push(list.slice(i, i + META_LIMIT));
  type Node = { title: string; author: { login: string } | null } | null;
  await Promise.all(
    chunks.map(async (chunk) => {
      const repos = byRepository(chunk);
      if (repos.length === 0) return;
      const r = await gh<{ data?: Record<string, Record<string, Node> | null> }>(token, "/graphql", {
        method: "POST",
        body: JSON.stringify({ query: pullsQuery(repos, "title author { login }") }),
        headers: { "Content-Type": "application/json" },
      });
      if (!r.ok || !r.data.data) return;
      repos.forEach(([repo, nums], i) => {
        const node = r.data.data?.[`r${i}`];
        if (!node) return;
        for (const n of nums) {
          const p = node[`p${n}`];
          if (p) out.set(`${repo}#${n}`, { title: p.title, author: p.author?.login ?? null });
        }
      });
    }),
  );
  return out;
}

/** Title, author, size, files, CI and age of many PRs in one GraphQL call, keyed "owner/repo#n"; empty on failure. */
export async function prMeta(token: string, prs: { repo: string; pr_number: number }[]): Promise<Map<string, PrMeta>> {
  const out = new Map<string, PrMeta>();
  const repos = byRepository(prs.slice(0, META_LIMIT));
  if (repos.length === 0) return out;
  const fields =
    "title additions deletions changedFiles isDraft state createdAt headRefName headRefOid author { login avatarUrl(size: 48) } " +
    "commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }";
  const query = pullsQuery(repos, fields);
  type Node = {
    title: string;
    additions: number;
    deletions: number;
    changedFiles?: number;
    isDraft: boolean;
    state: PrMeta["state"];
    createdAt: string;
    headRefName: string;
    headRefOid?: string;
    author: { login: string; avatarUrl: string } | null;
    commits?: { nodes: ({ commit: { statusCheckRollup: { state: CiRollup } | null } } | null)[] } | null;
  } | null;
  const r = await gh<{ data?: Record<string, Record<string, Node> | null> }>(token, "/graphql", {
    method: "POST",
    body: JSON.stringify({ query }),
    headers: { "Content-Type": "application/json" },
  });
  if (!r.ok || !r.data.data) return out;
  repos.forEach(([repo, nums], i) => {
    const node = r.data.data?.[`r${i}`];
    if (!node) return;
    for (const n of nums) {
      const p = node[`p${n}`];
      if (!p) continue;
      out.set(`${repo}#${n}`, {
        title: p.title,
        author: p.author?.login ?? null,
        avatar: p.author?.avatarUrl ?? null,
        branch: p.headRefName,
        createdAt: new Date(p.createdAt),
        additions: p.additions,
        deletions: p.deletions,
        files: p.changedFiles ?? 0,
        ci: p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null,
        draft: p.isDraft,
        state: p.state,
        headSha: p.headRefOid ?? null,
      });
    }
  });
  return out;
}
