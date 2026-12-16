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

/** Keep block boundaries so the image can wrap code and headings independently. */
export function shareBlocks(text: string) {
  try {
    return marked
      .lexer(text)
      .map((token) => {
        switch (token.type) {
          case "heading":
            return { kind: "heading", text: inline(token.tokens) };
          case "code":
            return { kind: token.lang === "diff" ? "diff" : "code", text: String(token.text) };
          case "blockquote":
            return { kind: "quote", text: blocks(token.tokens ?? []) };
          default:
            return { kind: "body", text: render(token) };
        }
      })
      .filter((block) => block.text.trim().length > 0);
  } catch {
    return [{ kind: "body", text }];
  }
}

export function markdownToPlainText(text: string): string {
  try {
    return blocks(marked.lexer(text));
  } catch {
    return text;
  }
}
