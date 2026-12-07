// The queue page's view of the ranked queue: one ordered list (ranked groups, then unranked), its rank
// positions, search and pages. Pure, so the paging and matching rules are tested without a database or GitHub.
import type { Queue, QueueGroup, RankBand, RankMode, Score } from "./ranking";

export const PAGE_SIZE = 10;

/** The queue shows ranked and unranked PRs as separate views, never on one page. */
export type QueueStatus = "ranked" | "unranked";
/** "?status=": unranked only when asked for; anything else is the ranked view. */
export const parseStatus = (raw: string | undefined): QueueStatus => (raw === "unranked" ? "unranked" : "ranked");
/** Longest search kept from the URL. */
export const MAX_QUERY = 100;

/** One row of the queue: the score, its mode group and its position in that group (ranked rows only). */
export interface QueueEntry {
  s: Score;
  mode: RankMode | null;
  n?: number;
}

/** The ranked groups in their order, each numbered from 1, then the unranked rows. */
export function flatten(groups: QueueGroup[], unranked: Score[]): QueueEntry[] {
  return [
    ...groups.flatMap((g) => g.items.map((s, i) => ({ s, mode: g.mode, n: i + 1 }))),
    ...unranked.map((s) => ({ s, mode: null })),
  ];
}

export const BANDS: RankBand[] = ["senior_recommended", "review_first", "standard"];

/** The filters that pick a view of the queue, from the URL; search and page are separate. */
export interface ViewFilter {
  status: QueueStatus;
  repo: string | null;
  /** Only in the ranked view. */
  band: RankBand | null;
}

export function parseView(sp: { status?: string; repo?: string; band?: string }, repos: string[]): ViewFilter {
  const status = parseStatus(sp.status);
  return {
    status,
    repo: sp.repo && repos.includes(sp.repo) ? sp.repo : null,
    band: status === "ranked" && BANDS.includes(sp.band as RankBand) ? (sp.band as RankBand) : null,
  };
}

/** One view of the queue: ranked rows in rank order (numbered within the filters), or unranked rows newest first. */
export function selectView(queue: Queue, f: ViewFilter): QueueEntry[] {
  const inRepo = (x: Score) => !f.repo || x.repo === f.repo;
  const keep = (x: Score) => inRepo(x) && (!f.band || x.rank_band === f.band);
  return f.status === "ranked"
    ? flatten(queue.ranked.map((g) => ({ ...g, items: g.items.filter(keep) })).filter((g) => g.items.length), [])
    : flatten([], queue.unranked.filter(inRepo));
}

/** The view and search as a query string ("?status=unranked&q=api"), carried from the queue to a PR and back. */
export function viewQuery(f: ViewFilter, q: Query | null, page?: number): string {
  const p = new URLSearchParams();
  if (f.status === "unranked") p.set("status", "unranked");
  if (f.repo) p.set("repo", f.repo);
  if (f.band) p.set("band", f.band);
  if (q) p.set("q", q.raw);
  if (page && page > 1) p.set("page", String(page));
  const s = p.toString();
  return s ? `?${s}` : "";
}

/** A PR's place in a view: its index (or -1) and the PRs before and after it. */
export function neighbours(entries: QueueEntry[], repo: string, n: number): { index: number; prev: Score | null; next: Score | null } {
  const index = entries.findIndex((e) => e.s.repo === repo && e.s.pr_number === n);
  if (index < 0) return { index, prev: null, next: null };
  return { index, prev: entries[index - 1]?.s ?? null, next: entries[index + 1]?.s ?? null };
}

/** A page of entries back into sections: each mode group present on the page, then the unranked ones. */
export function regroup(entries: QueueEntry[]): { groups: { mode: RankMode; items: QueueEntry[] }[]; unranked: QueueEntry[] } {
  const groups: { mode: RankMode; items: QueueEntry[] }[] = [];
  const unranked: QueueEntry[] = [];
  for (const e of entries) {
    if (e.mode === null) {
      unranked.push(e);
      continue;
    }
    const last = groups[groups.length - 1];
    if (last && last.mode === e.mode) last.items.push(e);
    else groups.push({ mode: e.mode, items: [e] });
  }
  return { groups, unranked };
}

/** "?page=" as a page number: 1 for anything that is not a whole number of at least 1. */
export function parsePage(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

export interface Paged<T> {
  items: T[];
  /** The page shown: the one asked for, or the last page when it asked past the end. */
  page: number;
  pages: number;
  /** 1-based positions of the first and last item shown; 0 and 0 when there are none. */
  from: number;
  to: number;
  total: number;
}

export function paginate<T>(all: T[], page: number, size = PAGE_SIZE): Paged<T> {
  const total = all.length;
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.min(Math.max(1, Math.floor(page) || 1), pages);
  const start = (p - 1) * size;
  const items = all.slice(start, start + size);
  return { items, page: p, pages, from: items.length ? start + 1 : 0, to: start + items.length, total };
}

/** A search: lower-case words, and the PR number when the whole query is one ("123" or "#123"). */
export interface Query {
  raw: string;
  words: string[];
  number: number | null;
}

export function parseQuery(raw: string | undefined): Query | null {
  const text = (raw ?? "").trim().slice(0, MAX_QUERY);
  if (!text) return null;
  const num = /^#?(\d{1,9})$/.exec(text);
  return {
    raw: text,
    words: text.toLowerCase().split(/\s+/).filter(Boolean),
    number: num ? Number(num[1]) : null,
  };
}

/** True when the query needs GitHub's title or author to answer (not only a number). */
export const needsText = (q: Query | null): boolean => q !== null && q.number === null;

/**
 * Whether a PR matches: the number when the query is one, else every word in the repo, the title or the author.
 * `text` is the PR's title and author from GitHub, when they were read.
 */
export function matches(s: Pick<Score, "repo" | "pr_number">, q: Query, text?: { title: string; author: string | null }): boolean {
  if (q.number !== null) return s.pr_number === q.number;
  const hay = [s.repo, `#${s.pr_number}`, text?.title ?? "", text?.author ?? ""].join("\n").toLowerCase();
  return q.words.every((w) => hay.includes(w));
}
