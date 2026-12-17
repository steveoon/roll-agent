import { marked, type Token, type Tokens } from "marked";
import { displayWidth } from "./display-width.ts";

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#x27;": "'",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|#39|#x27);/g, (match) => ENTITIES[match] ?? match);
}

function inline(tokens: Token[] = []): string {
  return tokens.map(render).join("");
}

function blocks(tokens: Token[], separator = "\n\n"): string {
  return tokens.map(render).filter(Boolean).join(separator);
}

function listText(list: Tokens.List): string {
  return list.items
    .map((item, index) => {
      const number = list.ordered ? `${Number(list.start) + index}. ` : "";
      const prefix = item.task ? number + (item.checked ? "☑ " : "☐ ") : number || "• ";
      const indent = " ".repeat(displayWidth(prefix));
      return prefix + blocks(item.tokens, "\n").replace(/\n(?=.)/g, "\n" + indent);
    })
    .join("\n");
}

// Pair each value with its column name so proportional fonts and narrow inputs need no alignment.
function tableText(table: Tokens.Table): string {
  const labels = table.header.map((cell) => inline(cell.tokens));
  if (table.rows.length === 0) return labels.join("  ·  ");
  return table.rows
    .map((row) => {
      const fields = row.map((cell, index) => {
        const value = inline(cell.tokens);
        const label = labels[index];
        return label ? label + "：" + value : value;
      });
      return "• " + fields.join("  ·  ");
    })
    .join("\n");
}

function render(token: Token): string {
  switch (token.type) {
    case "space":
    case "def":
    case "checkbox": // The list item handles both loose and tight task lists.
      return "";
    case "heading":
      return (token.depth <= 2 ? "▎" : "▸ ") + inline(token.tokens);
    case "strong":
    case "em":
    case "paragraph":
      return inline(token.tokens);
    case "text":
      return token.tokens ? inline(token.tokens) : decodeEntities(token.text);
    case "del":
      return "（已划去：" + inline(token.tokens) + "）";
    case "link":
    case "image": {
      const label = inline(token.tokens);
      const href = decodeEntities(token.href);
      if (!label || label === href) return href;
      if (!href || href === "mailto:" + label) return label;
      return label + " (" + href + ")";
    }
    case "code":
    case "codespan":
    case "escape":
      return token.text;
    case "br":
      return "\n";
    case "html":
      return /^<br\s*\/?>$/i.test(token.raw) ? "\n" : token.raw;
    case "blockquote":
      return blocks(token.tokens ?? []).replace(/^/gm, "│ ");
    case "hr":
      return "────────";
    case "list":
      return listText(token as Tokens.List);
    case "table":
      return tableText(token as Tokens.Table);
    default:
      return token.raw;
  }
}

export type ShareInline =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "strong"; readonly text: string }
  | { readonly type: "em"; readonly text: string }
  | { readonly type: "strong-em"; readonly text: string }
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "del"; readonly text: string }
  | { readonly type: "link"; readonly text: string; readonly href: string };

export interface ShareListItem {
  readonly marker: string;
  readonly depth: number;
  readonly checked?: boolean;
  readonly runs: readonly ShareInline[];
  readonly text: string;
}

export type ShareBlock =
  | {
      readonly kind: "heading";
      readonly depth: 1 | 2 | 3;
      readonly runs: readonly ShareInline[];
      readonly text: string;
    }
  | {
      readonly kind: "paragraph";
      readonly runs: readonly ShareInline[];
      readonly text: string;
    }
  | {
      readonly kind: "code";
      readonly lang: string;
      readonly text: string;
    }
  | {
      readonly kind: "diff";
      readonly text: string;
    }
  | {
      readonly kind: "quote";
      readonly runs: readonly ShareInline[];
      readonly text: string;
    }
  | {
      readonly kind: "list";
      readonly items: readonly ShareListItem[];
      readonly text: string;
    }
  | {
      readonly kind: "table";
      readonly headers: readonly (readonly ShareInline[])[];
      readonly rows: readonly (readonly (readonly ShareInline[])[])[];
      readonly text: string;
    }
  | {
      readonly kind: "hr";
      readonly text: string;
    };

type TextRunStyle = "text" | "strong" | "em" | "strong-em";

function combineStyle(current: TextRunStyle, added: "strong" | "em"): TextRunStyle {
  if (current === "strong-em") return "strong-em";
  if (current === "strong" && added === "em") return "strong-em";
  if (current === "em" && added === "strong") return "strong-em";
  return added;
}

function pushRun(target: ShareInline[], run: ShareInline): void {
  if (run.text.length === 0) return;
  const previous = target.at(-1);
  if (
    previous !== undefined &&
    previous.type === run.type &&
    previous.type !== "link" &&
    previous.type !== "code"
  ) {
    target[target.length - 1] = { type: previous.type, text: previous.text + run.text };
    return;
  }
  target.push(run);
}

function collectInlineRuns(
  tokens: readonly Token[] = [],
  style: TextRunStyle = "text",
  out: ShareInline[] = [],
): ShareInline[] {
  for (const token of tokens) {
    switch (token.type) {
      case "strong":
        collectInlineRuns(token.tokens, combineStyle(style, "strong"), out);
        break;
      case "em":
        collectInlineRuns(token.tokens, combineStyle(style, "em"), out);
        break;
      case "codespan":
        pushRun(out, { type: "code", text: String(token.text) });
        break;
      case "del":
        pushRun(out, { type: "del", text: inline(token.tokens) });
        break;
      case "link":
      case "image": {
        const label = inline(token.tokens);
        const href = decodeEntities(String(token.href ?? ""));
        const display = label || href;
        if (href && display) {
          pushRun(out, { type: "link", text: display, href });
        } else if (display) {
          pushRun(out, { type: style, text: display });
        }
        break;
      }
      case "br":
        pushRun(out, { type: "text", text: "\n" });
        break;
      case "html":
        if (/^<br\s*\/?>$/i.test(token.raw)) {
          pushRun(out, { type: "text", text: "\n" });
        } else {
          pushRun(out, { type: style, text: token.raw });
        }
        break;
      case "escape":
        pushRun(out, { type: style, text: String(token.text) });
        break;
      case "text":
        if (token.tokens) {
          collectInlineRuns(token.tokens, style, out);
        } else {
          pushRun(out, { type: style, text: decodeEntities(String(token.text)) });
        }
        break;
      case "checkbox":
      case "space":
      case "def":
        break;
      default:
        pushRun(out, { type: style, text: render(token) });
        break;
    }
  }
  return out;
}

function inlineSource(tokens: readonly Token[] = []): string {
  return tokens
    .map((token) => token.raw)
    .join("")
    .trim();
}

function collectListItems(
  list: Tokens.List,
  depth = 0,
  out: ShareListItem[] = [],
): ShareListItem[] {
  const parsedStart = Number(list.start);
  const start =
    list.start === "" || list.start === undefined || !Number.isFinite(parsedStart)
      ? 1
      : parsedStart;
  list.items.forEach((item, index) => {
    const marker = item.task
      ? item.checked
        ? "☑"
        : "☐"
      : list.ordered
        ? `${String(start + index)}.`
        : "•";
    const inlineTokens: Token[] = [];
    const nestedLists: Tokens.List[] = [];
    const rawParts: string[] = [];

    for (const child of item.tokens) {
      if (child.type === "list") {
        nestedLists.push(child as Tokens.List);
      } else if (child.type === "paragraph" || child.type === "text") {
        if (inlineTokens.length > 0) {
          inlineTokens.push({ type: "br", raw: "\n" });
        }
        if ("tokens" in child && Array.isArray(child.tokens)) {
          inlineTokens.push(...child.tokens);
        } else {
          inlineTokens.push(child);
        }
        rawParts.push(child.raw.trim());
      } else if (child.type !== "space" && child.type !== "checkbox") {
        if (inlineTokens.length > 0) {
          inlineTokens.push({ type: "br", raw: "\n" });
        }
        inlineTokens.push(child);
        rawParts.push(child.raw.trim());
      }
    }

    const runs = collectInlineRuns(inlineTokens);
    const text = rawParts.filter(Boolean).join("\n");
    if (runs.length > 0 || text.length > 0) {
      out.push({
        marker,
        depth,
        ...(item.task ? { checked: Boolean(item.checked) } : {}),
        runs,
        text,
      });
    }
    for (const nested of nestedLists) {
      collectListItems(nested, depth + 1, out);
    }
  });
  return out;
}

function collectQuoteRuns(tokens: readonly Token[] = []): { runs: ShareInline[]; text: string } {
  const runs: ShareInline[] = [];
  const rawParts: string[] = [];
  for (const token of tokens) {
    if (token.type === "space" || token.type === "def") continue;
    if (runs.length > 0) {
      pushRun(runs, { type: "text", text: "\n\n" });
    }
    if (token.type === "paragraph" || token.type === "text" || token.type === "heading") {
      const childTokens = "tokens" in token && Array.isArray(token.tokens) ? token.tokens : [token];
      collectInlineRuns(childTokens, "text", runs);
      rawParts.push(token.raw.trim());
    } else if (token.type === "blockquote") {
      const nested = collectQuoteRuns(token.tokens ?? []);
      for (const run of nested.runs) pushRun(runs, run);
      if (nested.text) rawParts.push(nested.text);
    } else {
      const plain = render(token).trim();
      if (plain) {
        pushRun(runs, { type: "text", text: plain });
        rawParts.push(plain);
      }
    }
  }
  return { runs, text: rawParts.join("\n\n") };
}

/** Keep rich Markdown structure so the share studio renders crisp typography, code and tables. */
export function shareBlocks(text: string): ShareBlock[] {
  try {
    const result: ShareBlock[] = [];
    for (const token of marked.lexer(text)) {
      switch (token.type) {
        case "space":
        case "def":
          break;
        case "heading": {
          const depth: 1 | 2 | 3 = token.depth <= 1 ? 1 : token.depth === 2 ? 2 : 3;
          const runs = collectInlineRuns(token.tokens);
          const source = inlineSource(token.tokens) || inline(token.tokens);
          if (runs.length > 0) {
            result.push({ kind: "heading", depth, runs, text: source });
          }
          break;
        }
        case "code": {
          const lang = String(token.lang ?? "")
            .trim()
            .toLowerCase();
          const codeText = String(token.text);
          if (codeText.trim().length > 0) {
            if (lang === "diff") {
              result.push({ kind: "diff", text: codeText });
            } else {
              result.push({ kind: "code", lang, text: codeText });
            }
          }
          break;
        }
        case "blockquote": {
          const quote = collectQuoteRuns(token.tokens ?? []);
          if (quote.runs.length > 0) {
            result.push({ kind: "quote", runs: quote.runs, text: quote.text });
          }
          break;
        }
        case "list": {
          const listToken = token as Tokens.List;
          const items = collectListItems(listToken);
          if (items.length > 0) {
            result.push({
              kind: "list",
              items,
              text: listToken.raw.trim(),
            });
          }
          break;
        }
        case "table": {
          const tableToken = token as Tokens.Table;
          const headers = tableToken.header.map((cell) => collectInlineRuns(cell.tokens));
          const rows = tableToken.rows.map((row) =>
            row.map((cell) => collectInlineRuns(cell.tokens)),
          );
          if (headers.length > 0) {
            result.push({
              kind: "table",
              headers,
              rows,
              text: tableToken.raw.trim(),
            });
          }
          break;
        }
        case "hr":
          result.push({ kind: "hr", text: "---" });
          break;
        case "paragraph": {
          const runs = collectInlineRuns(token.tokens);
          const source = token.raw.trim();
          if (runs.length > 0) {
            result.push({ kind: "paragraph", runs, text: source });
          }
          break;
        }
        default: {
          const plain = render(token).trim();
          if (plain.length > 0) {
            result.push({
              kind: "paragraph",
              runs: [{ type: "text", text: plain }],
              text: plain,
            });
          }
          break;
        }
      }
    }
    return result;
  } catch {
    const trimmed = text.trim();
    return trimmed.length > 0
      ? [{ kind: "paragraph", runs: [{ type: "text", text: trimmed }], text: trimmed }]
      : [];
  }
}

export function markdownToPlainText(text: string): string {
  try {
    return blocks(marked.lexer(text));
  } catch {
    return text;
  }
}
