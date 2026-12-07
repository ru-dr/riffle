// Files changed: one collapsible block per file, highlighted on the server. Large diffs are cut
// (lib/diff.ts planDiff) and link to GitHub for the rest.
import { ArrowRight, ChevronRight } from "lucide-react";
import { Card, Empty, LineDelta } from "@/components/ui";
import { langFor, planDiff, type DiffLine, type PlannedFile } from "@/lib/diff";
import { tokenize, type Token } from "@/lib/highlight";
import { getFiles, MAX_FILE_PAGES } from "@/lib/pulls";

const STATUS: Record<string, { label: string; cls: string }> = {
  added: { label: "added", cls: "text-add" },
  removed: { label: "deleted", cls: "text-del" },
  renamed: { label: "renamed", cls: "text-info" },
  copied: { label: "copied", cls: "text-info" },
};

const OPEN_LINES = 150;
const OPEN_FILES = 12;

export async function DiffPanel({ token, repo, number, prUrl }: { token: string; repo: string; number: number; prUrl: string }) {
  const r = await getFiles(token, repo, number);
  if (!r.ok) {
    return (
      <Card title="Files changed" id="files">
        <Empty>
          {r.status === 403 || r.status === 404
            ? "GitHub did not let Riffle read this pull request's files with your sign-in."
            : "GitHub did not answer. The files are on GitHub."}{" "}
          <a href={`${prUrl}/files`} className="text-accent hover:underline">
            View on GitHub
          </a>
        </Empty>
      </Card>
    );
  }
  const planned = planDiff(r.data.files);
  const add = r.data.files.reduce((n, f) => n + f.additions, 0);
  const del = r.data.files.reduce((n, f) => n + f.deletions, 0);
  const rendered = await Promise.all(planned.map(async (p) => ({ p, tokens: await tokenize(p.lines.map((l) => l.text), langFor(p.file.filename)) })));

  return (
    <Card
      title={
        <span className="flex items-center gap-2">
          Files changed <span className="tabular rounded-full bg-wash px-1.5 text-[12px] font-medium text-nickel">{r.data.files.length}{r.data.more ? "+" : ""}</span>
        </span>
      }
      aside={<LineDelta add={add} del={del} />}
      id="files"
    >
      {planned.length === 0 ? (
        <Empty>No file changes.</Empty>
      ) : (
        <div className="divide-y">
          {rendered.map(({ p, tokens }, i) => (
            <FileDiff key={p.file.filename} p={p} tokens={tokens} prUrl={prUrl} open={i < OPEN_FILES && p.lines.length <= OPEN_LINES && p.lines.length > 0} />
          ))}
        </div>
      )}
      {r.data.more && (
        <p className="border-t px-4 py-3 text-[13px] text-grey">
          Showing the first {MAX_FILE_PAGES * 100} files.{" "}
          <a href={`${prUrl}/files`} className="text-accent hover:underline">
            See every file on GitHub
          </a>
        </p>
      )}
    </Card>
  );
}

function FileDiff({ p, tokens, prUrl, open }: { p: PlannedFile; tokens: Token[][]; prUrl: string; open: boolean }) {
  const f = p.file;
  const st = STATUS[f.status];
  const link = f.blob_url ?? `${prUrl}/files`;
  return (
    <details open={open} className="group/file">
      <summary className="sticky top-[6.5rem] z-10 lg:top-0 flex cursor-pointer list-none items-center gap-2 bg-surface px-4 py-2.5 text-[13px] hover:bg-wash">
        <ChevronRight className="chev size-3.5 shrink-0 text-grey transition-transform" aria-hidden />
        <span className="min-w-0 flex-1 truncate font-mono" title={f.filename}>
          {f.previous_filename && f.status === "renamed" && <span className="text-grey">{f.previous_filename} <ArrowRight className="inline size-3 align-[-2px]" aria-label="renamed to" /> </span>}
          {f.filename}
        </span>
        {st && <span className={`text-[12px] ${st.cls}`}>{st.label}</span>}
        <LineDelta add={f.additions} del={f.deletions} />
        <DeltaBlocks add={f.additions} del={f.deletions} />
      </summary>
      {p.lines.length > 0 && (
        <div className="overflow-x-auto border-t">
          <table className="hl w-full border-collapse font-mono text-[13px] [&_td]:py-px [&_td]:leading-6">
            <tbody>
              {p.lines.map((l, i) => (
                <Line key={i} l={l} tokens={tokens[i]} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {p.cut && (
        <p className="border-t bg-wash px-4 py-2.5 text-[13px] text-nickel">
          {p.cut === "no_patch"
            ? "GitHub does not show this diff here (binary or very large)."
            : p.cut === "file_too_large"
              ? `Showing ${p.lines.length} of ${p.total} diff lines.`
              : p.lines.length
                ? `Showing ${p.lines.length} of ${p.total} diff lines: this page's diff budget ran out.`
                : "Not shown: this page's diff budget ran out."}{" "}
          <a href={link} className="text-accent hover:underline">
            View on GitHub
          </a>
        </p>
      )}
    </details>
  );
}

const ROW: Record<DiffLine["kind"], string> = {
  add: "bg-add-wash",
  del: "bg-del-wash",
  ctx: "",
  hunk: "bg-wash text-grey",
  note: "text-grey italic",
};

function Line({ l, tokens }: { l: DiffLine; tokens?: Token[] }) {
  if (l.kind === "hunk" || l.kind === "note") {
    return (
      <tr className={ROW[l.kind]}>
        <td colSpan={3} className="px-4 py-1 text-[12px]">
          {l.text}
        </td>
      </tr>
    );
  }
  const sign = l.kind === "add" ? "+" : l.kind === "del" ? "−" : " ";
  return (
    <tr className={ROW[l.kind]}>
      <td className="w-10 select-none px-2 text-right align-top text-grey/70">{l.old ?? ""}</td>
      <td className="w-10 select-none px-2 text-right align-top text-grey/70">{l.new ?? ""}</td>
      <td className="whitespace-pre pr-4 align-top">
        <span className={`inline-block w-4 select-none ${l.kind === "add" ? "text-add" : l.kind === "del" ? "text-del" : ""}`} aria-hidden>
          {sign}
        </span>
        {tokens ? tokens.map((t, i) => (
          <span key={i} style={t.style as React.CSSProperties}>
            {t.content}
          </span>
        )) : l.text}
      </td>
    </tr>
  );
}

/** GitHub's five blocks: the share of added and deleted lines. */
function DeltaBlocks({ add, del }: { add: number; del: number }) {
  const total = add + del;
  const a = total ? Math.round((add / total) * 5) : 0;
  const d = total ? Math.min(5 - a, Math.round((del / total) * 5)) : 0;
  return (
    <span className="hidden gap-px sm:flex" aria-hidden>
      {Array.from({ length: 5 }, (_, i) => (
        <span key={i} className={`h-2 w-2 rounded-[1px] ${i < a ? "bg-add" : i < a + d ? "bg-del" : "bg-wash"}`} />
      ))}
    </span>
  );
}
