import { fileURLToPath } from "node:url";
import { requireValue } from "./tag-vocabulary.ts";

export const defaultReferencesDir = fileURLToPath(
  new URL("../references", import.meta.url),
);

export function checkRule(
  condition: unknown,
  message: string,
): asserts condition {
  requireValue(condition, "RULE_TABLE_INVALID", message);
}

function stripHeadingAnchor(headingText: string): string {
  const trimmed = headingText.trim();
  if (trimmed.length < 4 || !trimmed.endsWith("}")) return trimmed;
  const prevClose = trimmed.lastIndexOf("}", trimmed.length - 2);
  const open = trimmed.indexOf("{#", prevClose + 1);
  if (open === -1 || open + 2 >= trimmed.length - 1) return trimmed;
  return trimmed.slice(0, open).trim();
}

export function parseMarkdownSectionTables(
  markdown: string,
  heading: string,
): Record<string, string>[] {
  const lines = markdown.split(/\r?\n/u);
  const rows: Record<string, string>[] = [];
  let inSection = false;
  let header: string[] | null = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^#{2,3}\s+/u.test(line)) {
      const title = stripHeadingAnchor(line.replace(/^#{2,3}\s+/u, ""));
      inSection = title === heading;
      header = null;
      continue;
    }
    if (!inSection || !line.startsWith("|")) continue;
    const cells = line
      .replace(/^\|/u, "")
      .replace(/\|$/u, "")
      .split("|")
      .map((cell) => cell.trim());
    if (!header) {
      header = cells;
      continue;
    }
    if (cells.every((cell) => /^:?-+:?$/u.test(cell))) continue;
    checkRule(
      cells.length === header.length,
      `Malformed table row under "${heading}": ${line}`,
    );
    const currentHeader = header;
    rows.push(
      Object.fromEntries(
        currentHeader.map((col, index) => [col, cells[index] ?? ""]),
      ),
    );
  }
  checkRule(rows.length > 0, `Missing or empty rule table under "${heading}"`);
  return rows;
}

export function singleCode(cell: string | undefined, label: string): string {
  checkRule(typeof cell === "string", `Missing table cell in ${label}`);
  const match = /^`([^`]+)`$/u.exec(cell);
  checkRule(match !== null, `Expected backtick code in ${label}, got: ${cell}`);
  return match[1]!;
}

export function codeList(cell: string | undefined, label: string): string[] {
  checkRule(typeof cell === "string", `Missing table cell in ${label}`);
  if (cell === "-" || cell === "`-`") return [];
  const items = cell.split(",").map((part) => part.trim());
  return items.map((part) => singleCode(part, label));
}
