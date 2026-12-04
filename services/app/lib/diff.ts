// A PR's changed files as the diff viewer shows them. Pure, so it is tested without GitHub
// (tests/diff.test.ts). GitHub's GET /repos/{o}/{r}/pulls/{n}/files gives each file's unified
// patch; very large or binary files come without one. The page shows at most FILE_LINES lines of
// one file and TOTAL_LINES lines in all; anything cut links to GitHub instead.

/** One entry of GET /repos/{owner}/{repo}/pulls/{number}/files (the fields the page uses). */
export interface PrFile {
  filename: string;
  previous_filename?: string;
  status: "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";
  additions: number;
  deletions: number;
  changes: number;
  blob_url?: string;
  /** Missing for binary files and for diffs GitHub considers too large. */
  patch?: string;
}

export type LineKind = "add" | "del" | "ctx" | "hunk" | "note";

export interface DiffLine {
  kind: LineKind;
  /** The line without its +, - or space prefix; for a hunk, the whole @@ header. */
  text: string;
  /** Line number in the old file (del, ctx). */
  old?: number;
  /** Line number in the new file (add, ctx). */
  new?: number;
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** A unified patch as lines with their old and new numbers. */
export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  const lines = patch.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    const h = HUNK.exec(line);
    if (h) {
      oldNo = Number(h[1]);
      newNo = Number(h[2]);
      out.push({ kind: "hunk", text: line });
    } else if (line.startsWith("\\")) {
      out.push({ kind: "note", text: line.slice(1).trim() });
    } else if (line.startsWith("+")) {
      out.push({ kind: "add", text: line.slice(1), new: newNo++ });
    } else if (line.startsWith("-")) {
      out.push({ kind: "del", text: line.slice(1), old: oldNo++ });
    } else {
      out.push({ kind: "ctx", text: line.startsWith(" ") ? line.slice(1) : line, old: oldNo++, new: newNo++ });
    }
  }
  return out;
}

export const FILE_LINES = 400;
export const TOTAL_LINES = 3000;

export type CutReason =
  /** GitHub sent no patch: a binary file, or a diff too large for the API. */
  | "no_patch"
  /** This file alone has more than FILE_LINES lines of diff. */
  | "file_too_large"
  /** The page's budget of TOTAL_LINES lines ran out before this file. */
  | "budget";

export interface PlannedFile {
  file: PrFile;
  /** The lines shown (possibly the start of a longer diff). */
  lines: DiffLine[];
  /** All lines of the diff, shown or not. */
  total: number;
  cut: CutReason | null;
}

/**
 * The diff lines each file shows. A file over `fileLines` shows its first `fileLines` lines; once
 * `totalLines` are used, later files show none (only their header, with a link to GitHub).
 */
export function planDiff(files: PrFile[], fileLines = FILE_LINES, totalLines = TOTAL_LINES): PlannedFile[] {
  let budget = totalLines;
  return files.map((file) => {
    if (file.patch === undefined || file.patch === "") {
      // A rename or mode change has no patch and nothing to cut; anything else was withheld by GitHub.
      const empty = file.changes === 0;
      return { file, lines: [], total: 0, cut: empty ? null : "no_patch" };
    }
    const all = parsePatch(file.patch);
    if (budget <= 0) return { file, lines: [], total: all.length, cut: "budget" };
    const take = Math.min(all.length, fileLines, budget);
    budget -= take;
    const cut: CutReason | null = take === all.length ? null : take < Math.min(all.length, fileLines) ? "budget" : "file_too_large";
    return { file, lines: all.slice(0, take), total: all.length, cut };
  });
}

const EXT: Record<string, string> = {
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx", js: "javascript", mjs: "javascript",
  cjs: "javascript", jsx: "jsx", py: "python", go: "go", rs: "rust", java: "java", kt: "kotlin", rb: "ruby",
  php: "php", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp", cs: "csharp", swift: "swift", json: "json",
  yaml: "yaml", yml: "yaml", toml: "toml", md: "markdown", mdx: "markdown", css: "css", scss: "scss",
  html: "html", sql: "sql", sh: "bash", bash: "bash", zsh: "bash", tf: "hcl", hcl: "hcl", vue: "vue",
  svelte: "svelte", xml: "xml", proto: "proto", graphql: "graphql",
};

/** The highlighter's language for a file name, or "text". */
export function langFor(filename: string): string {
  const base = filename.split("/").pop() ?? filename;
  if (/^Dockerfile(\..+)?$/i.test(base)) return "dockerfile";
  if (base === "Makefile") return "make";
  const ext = base.includes(".") ? base.split(".").pop()!.toLowerCase() : "";
  return EXT[ext] ?? "text";
}
