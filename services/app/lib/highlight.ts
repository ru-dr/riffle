// Syntax highlighting for the diff viewer, on the server: the page ships coloured spans and no
// highlighter. The palette is the docs site's (site/components/docs/highlight.ts), light and dark,
// carried as CSS variables so the colour scheme picks one. The JavaScript regex engine avoids
// loading Oniguruma's WebAssembly. Languages load on first use.
import { bundledLanguages, createHighlighter, createJavaScriptRegexEngine, type Highlighter } from "shiki";

type Ink = { fg: string; dim: string; val: string; str: string; kw: string };
const DARK: Ink = { fg: "#e7e6ea", dim: "#8b8993", val: "#8ab4ff", str: "#6ee7d8", kw: "#c4b5fd" };
const LIGHT: Ink = { fg: "#16171d", dim: "#867e8e", val: "#2f5bd3", str: "#0f766e", kw: "#6d4fb8" };

function theme(name: string, type: "light" | "dark", ink: Ink) {
  return {
    name,
    type,
    colors: { "editor.background": "transparent", "editor.foreground": ink.fg },
    tokenColors: [
      { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: ink.dim, fontStyle: "italic" } },
      { scope: ["punctuation", "meta.brace", "punctuation.separator", "punctuation.definition"], settings: { foreground: ink.dim } },
      { scope: ["string", "string.quoted", "string.unquoted.plain.out.yaml"], settings: { foreground: ink.str } },
      { scope: ["constant.numeric", "constant.language", "constant.language.boolean"], settings: { foreground: ink.val } },
      { scope: ["support.type.property-name", "entity.name.tag", "meta.mapping.key"], settings: { foreground: ink.fg } },
      { scope: ["keyword", "storage", "keyword.operator"], settings: { foreground: ink.kw } },
      { scope: ["entity.name.function", "support.function"], settings: { foreground: ink.fg, fontStyle: "bold" } },
    ],
  };
}

let highlighter: Promise<Highlighter> | null = null;
function get() {
  highlighter ??= createHighlighter({
    themes: [theme("riffle-light", "light", LIGHT), theme("riffle-dark", "dark", DARK)],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  });
  return highlighter;
}

export interface Token {
  content: string;
  /** --hl-light and --hl-dark (and font-style), for a React style prop. */
  style?: Record<string, string>;
}

/**
 * Tokens per line of `code` (one entry per input line). Lines of a diff are highlighted as one
 * block so that strings and comments spanning lines keep their colour; for a diff that is only an
 * approximation (removed and added lines are interleaved), which is good enough to read by.
 * Unknown languages and any highlighter error come back as plain text.
 */
export async function tokenize(code: string[], lang: string): Promise<Token[][]> {
  const plain = () => code.map((l) => [{ content: l }]);
  if (lang === "text" || !(lang in bundledLanguages)) return plain();
  try {
    const h = await get();
    if (!h.getLoadedLanguages().includes(lang)) await h.loadLanguage(lang as keyof typeof bundledLanguages);
    const lines = h.codeToTokens(code.join("\n"), {
      lang: lang as keyof typeof bundledLanguages,
      themes: { light: "riffle-light", dark: "riffle-dark" },
      defaultColor: false,
      cssVariablePrefix: "--hl-",
    }).tokens;
    if (lines.length !== code.length) return plain();
    return lines.map((line) =>
      line.map((t) => ({
        content: t.content,
        style: t.htmlStyle,
      })),
    );
  } catch {
    return plain();
  }
}
