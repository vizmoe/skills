import type { Element } from "@xmldom/xmldom";
import {
  cleanText,
  cleanTitle,
  isPlaceholder,
  seriesPosition,
  type Contributor,
  type ContributorRole,
} from "../bibliography-normalize.js";
import type { CatalogEntry } from "../catalog-model.js";
import { textContent } from "../xml.js";

export const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export function list(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === undefined) return [];
  return [value];
}

export const str = (value: unknown): string =>
  typeof value === "string" || typeof value === "number"
    ? String(value).normalize("NFC").trim()
    : "";

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

function stripTrailingChars(value: string, chars: string): string {
  let end = value.length;
  while (end > 0 && chars.includes(value[end - 1])) end -= 1;
  return value.slice(0, end);
}

export function stripTrailingPunct(value: string, chars: string): string {
  const trimmed = value.trimEnd();
  const last = trimmed.at(-1);
  if (last && chars.includes(last)) return trimmed.slice(0, -1).trimEnd();
  return value;
}

const isAsciiDigit = (char: string) => char >= "0" && char <= "9";

function skipBackwardSpaces(value: string, pos: number): number {
  let cursor = pos;
  while (cursor > 0 && /\s/.test(value[cursor - 1])) cursor -= 1;
  return cursor;
}

function findDashBeforeDeathYear(value: string): number {
  let pos = value.trimEnd().length;
  if (pos > 0 && (value[pos - 1] === ")" || value[pos - 1] === "）")) pos -= 1;
  let deathDigits = 0;
  while (pos > 0 && deathDigits < 4 && isAsciiDigit(value[pos - 1])) {
    pos -= 1;
    deathDigits += 1;
  }
  pos = skipBackwardSpaces(value, pos);
  if (pos === 0 || value[pos - 1] !== "-") return -1;
  return pos - 1;
}

function hasFourAsciiDigitsBefore(value: string, pos: number): boolean {
  if (pos < 4) return false;
  for (let i = 1; i <= 4; i++) {
    if (!isAsciiDigit(value[pos - i])) return false;
  }
  return true;
}

function stripTrailingLifeDates(value: string): string {
  const dashPos = findDashBeforeDeathYear(value);
  if (dashPos === -1) return value;
  const yearEnd = skipBackwardSpaces(value, dashPos);
  if (!hasFourAsciiDigitsBefore(value, yearEnd)) return value;
  const yearStart = yearEnd - 4;
  if (
    yearStart > 0 &&
    (value[yearStart - 1] === "(" || value[yearStart - 1] === "（")
  )
    return value.slice(0, skipBackwardSpaces(value, yearStart - 1));
  const beforeSpaces = skipBackwardSpaces(value, yearStart);
  if (beforeSpaces > 0 && value[beforeSpaces - 1] === ",")
    return value.slice(0, beforeSpaces - 1);
  return value;
}

type OptionalCatalogFields = Partial<
  Pick<
    CatalogEntry,
    | "subtitle"
    | "originalTitle"
    | "publisher"
    | "imprint"
    | "date"
    | "series"
    | "position"
    | "language"
    | "description"
    | "coverUrl"
  >
>;

type RequiredCatalogFields = Omit<CatalogEntry, keyof OptionalCatalogFields>;

export function buildCatalogEntry(
  base: RequiredCatalogFields,
  optional: OptionalCatalogFields,
): CatalogEntry {
  const entry: CatalogEntry = { ...base };
  for (const [key, value] of Object.entries(optional)) {
    if (value) Object.assign(entry, { [key]: value });
  }
  return entry;
}

export const httpsCoverUrl = (
  raw: unknown,
  allowHttpUpgrade = false,
): string | undefined => {
  const value = str(raw);
  if (!value) return undefined;
  const candidate = allowHttpUpgrade
    ? value.replace(/^http:\/\//i, "https://")
    : value;
  try {
    const parsed = new URL(candidate);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.port
    )
      return undefined;
    parsed.hash = "";
    return parsed.href;
  } catch {
    return undefined;
  }
};

/** Normalize a single MARC/ONIX personal-name string, stripping life dates and un-inverting `Last, First`. */
export function cleanCatalogPerson(value: string, inverted = false): string {
  const normalized = value.normalize("NFC").replace(/\s+/g, " ").trim();
  const cleaned = stripTrailingChars(
    stripTrailingLifeDates(normalized),
    ",，、;；:：",
  ).trim();
  if (!cleaned || isPlaceholder(cleaned)) return "";
  if (!inverted) return cleaned;
  const parts = cleaned
    .split(/[,，]/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length !== 2) return cleaned;
  return cjk.test(cleaned)
    ? `${parts[0]}${parts[1]}`
    : `${parts[1]} ${parts[0]}`;
}

export function splitIsbdTitle(raw: string): {
  title: string;
  subtitle?: string;
} {
  const normalized = raw.normalize("NFC").replace(/\s+/g, " ").trim();
  const [head, ...rest] = normalized.split(" : ");
  const mainPart = head.split(" = ")[0] ?? head;
  const title = cleanTitle(mainPart).value;
  const subRaw = rest.join(" : ").split(" = ")[0]?.trim();
  const subtitle = subRaw ? cleanText(subRaw) || undefined : undefined;
  return { title, ...(subtitle ? { subtitle } : {}) };
}

function splitSeriesComma(head: string): [string, string] | undefined {
  const sep = Math.max(
    head.lastIndexOf(","),
    head.lastIndexOf(";"),
    head.lastIndexOf("，"),
    head.lastIndexOf("；"),
  );
  if (sep <= 0) return undefined;
  const left = head.slice(0, sep).trimEnd();
  const right = head.slice(sep + 1).trimStart();
  if (!left || !right || right.length > 20) return undefined;
  return [left, right];
}

export function splitSeriesLabel(raw: string): {
  series?: string;
  position?: string;
} {
  const head =
    raw.normalize("NFC").replace(/\s+/g, " ").split(" / ")[0]?.trim() ?? "";
  if (!head) return {};
  const split = splitSeriesComma(head);
  if (split) {
    const pos = seriesPosition(split[1]);
    const series = cleanTitle(split[0], { suffixes: [] }).value;
    if (pos && series) return { series, position: pos };
  }
  const series = cleanTitle(head, { suffixes: [] }).value;
  return series ? { series } : {};
}

export function addUniqueContributor(
  target: Contributor[],
  name: string,
  role: ContributorRole,
) {
  if (!name || isPlaceholder(name)) return;
  if (!target.some((item) => item.name === name && item.role === role))
    target.push({ name, role });
}

export const directChildren = (
  parent: Element,
  localName: string,
  namespace?: string,
) =>
  Array.from(parent.childNodes).filter(
    (node): node is Element =>
      node.nodeType === 1 &&
      (node as Element).localName === localName &&
      (!namespace || (node as Element).namespaceURI === namespace),
  );

export const childText = (
  parent: Element,
  localName: string,
  namespace?: string,
) => {
  const node = directChildren(parent, localName, namespace)[0];
  return node ? textContent(node) : "";
};
