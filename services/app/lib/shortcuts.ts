// Keyboard shortcuts for the queue and the PR page, as a pure function of the key event (tested).
// Keys are ignored while typing in a field or with a modifier other than Shift.

export type Scope = "queue" | "pr";
export type ShortcutAction = "next" | "prev" | "github" | "page-prev" | "page-next" | "help" | "toggle";

export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  /** The event target's tag name, upper case as the DOM gives it. */
  tag?: string;
  editable?: boolean;
  /** Whether a queue row's link has focus (Space toggles only then). */
  onRow?: boolean;
}

const TYPING = new Set(["INPUT", "TEXTAREA", "SELECT"]);

export function keyAction(e: KeyLike, scope: Scope): ShortcutAction | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (e.editable || (e.tag && TYPING.has(e.tag))) return null;
  if (e.key === "?") return "help";
  if (e.key === "j") return "next";
  if (e.key === "k") return "prev";
  if (e.key === "o") return "github";
  if (scope === "queue") {
    if (e.key === "[") return "page-prev";
    if (e.key === "]") return "page-next";
    if (e.key === " " && e.onRow) return "toggle";
  }
  return null;
}

export const SHEET: Record<Scope, [string[], string][]> = {
  queue: [
    [["j", "k"], "Next or previous pull request"],
    [["Enter"], "Open the focused pull request"],
    [["Space"], "Show or hide its reasons"],
    [["o"], "Open it on GitHub"],
    [["/"], "Search"],
    [["[", "]"], "Previous or next page"],
    [["?"], "These shortcuts"],
  ],
  pr: [
    [["j", "k"], "Next or previous pull request in the queue"],
    [["o"], "Open on GitHub"],
    [["?"], "These shortcuts"],
  ],
};
