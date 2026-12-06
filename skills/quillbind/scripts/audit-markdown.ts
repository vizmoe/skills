import path from "node:path";
import { object } from "./tag-vocabulary.ts";
import { formatUnknownValue, type AuditIssue } from "./audit-shared.ts";

function escapeMarkdownCell(value: unknown): string {
  return formatUnknownValue(value)
    .replaceAll(/[\r\n]+/g, " ")
    .replaceAll("|", String.raw`\|`);
}

function formatMarkdownIsbn(item: Record<string, unknown>): string {
  if (object(item.isbn) && typeof item.isbn.disposition === "string") {
    return item.isbn.disposition;
  }
  if (typeof item.isbnDisposition === "string") {
    return item.isbnDisposition;
  }
  return "—";
}

function formatMarkdownOutput(item: Record<string, unknown>): string {
  if (Array.isArray(item.finalOutputs)) {
    return `${item.finalOutputs.length} outputs`;
  }
  if (object(item.final) && typeof item.final.path === "string") {
    return `\`${path.basename(item.final.path)}\``;
  }
  return "—";
}

function formatMarkdownItemRow(raw: unknown, idx: number): string {
  const item = object(raw) ? raw : {};
  const id = typeof item.id === "string" ? item.id : `item-${idx + 1}`;
  const format = typeof item.format === "string" ? item.format : "—";
  const isbn = formatMarkdownIsbn(item);
  const anthology =
    object(item.anthologyScreening) &&
    typeof item.anthologyScreening.disposition === "string"
      ? item.anthologyScreening.disposition
      : "—";
  const cleanup =
    typeof item.originalDisposition === "string"
      ? item.originalDisposition
      : "—";
  const outputs = formatMarkdownOutput(item);
  return `| \`${escapeMarkdownCell(id)}\` | ${escapeMarkdownCell(format)} | ${escapeMarkdownCell(anthology)} | ${escapeMarkdownCell(isbn)} | ${escapeMarkdownCell(cleanup)} | ${outputs} |`;
}

function formatMarkdownIssueLine(issue: AuditIssue): string {
  const { code, item, ...rest } = issue;
  const itemLabel =
    typeof item === "string" ? ` (\`${escapeMarkdownCell(item)}\`)` : "";
  const detail = Object.keys(rest).length
    ? ` — ${escapeMarkdownCell(JSON.stringify(rest))}`
    : "";
  return `- **${escapeMarkdownCell(code)}**${itemLabel}${detail}`;
}

export function formatDeliveryMarkdown(
  result: {
    ok: boolean;
    status: string;
    report: { path: string; sha256: string };
    issues: AuditIssue[];
  },
  rawReport: Record<string, unknown>,
): string {
  const badge = result.ok ? "✅ PASS" : "❌ FAIL";
  const items = Array.isArray(rawReport.items) ? rawReport.items : [];
  const workflow =
    typeof rawReport.workflow === "string" ? rawReport.workflow : "standard";
  const itemRows = items.map((raw, idx) => formatMarkdownItemRow(raw, idx));
  const issueLines = result.issues.length
    ? result.issues.map((issue) => formatMarkdownIssueLine(issue))
    : ["None."];
  return [
    `# ${badge} · Quillbind Delivery Audit`,
    "",
    "| Field | Value |",
    "| --- | --- |",
    `| Audit Result | ${badge} |`,
    `| Delivery Status | \`${escapeMarkdownCell(result.status)}\` |`,
    `| Workflow | \`${escapeMarkdownCell(workflow)}\` |`,
    `| Items | ${items.length} |`,
    `| Issues | ${result.issues.length} |`,
    `| Report Input | \`${escapeMarkdownCell(result.report.path)}\` (\`${result.report.sha256.slice(0, 12)}\`) |`,
    "",
    ...(itemRows.length
      ? [
          "## Delivered Items",
          "",
          "| Item | Format | Anthology | ISBN | Original Cleanup | Output |",
          "| --- | --- | --- | --- | --- | --- |",
          ...itemRows,
          "",
        ]
      : []),
    `## Audit Findings (${result.issues.length})`,
    "",
    ...issueLines,
    "",
  ].join("\n");
}
