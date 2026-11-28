export type ContributorRole =
  "aut" | "trl" | "ill" | "edt" | "ant" | "art" | "pht";

export interface Contributor {
  name: string;
  role: ContributorRole;
}

export interface ParsedContributors {
  contributors: Contributor[];
  /** Text removed while cleaning: nationality/era prefixes, "et al." markers and placeholders. */
  removed: string[];
}

export const space = (value: string) =>
  value
    .normalize("NFC")
    .replace(/[\u00a0\u3000\u2002-\u200b]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export const fold = (value: string) =>
  value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");

const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export function stripTrailingChars(value: string, chars: string): string {
  let end = value.length;
  while (end > 0 && chars.includes(value[end - 1])) end -= 1;
  return value.slice(0, end);
}

function stripEdgeChars(value: string, chars: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && chars.includes(value[start])) start += 1;
  while (end > start && chars.includes(value[end - 1])) end -= 1;
  return value.slice(start, end);
}

/** Multi-character markers are unambiguous; weak single characters also end ordinary names. */
const strongMarkers: [string, ContributorRole][] = [
  ["编著", "aut"],
  ["編著", "aut"],
  ["著者", "aut"],
  ["作者", "aut"],
  ["撰文", "aut"],
  ["原著", "ant"],
  ["原作", "ant"],
  ["翻译", "trl"],
  ["翻譯", "trl"],
  ["翻訳", "trl"],
  ["译者", "trl"],
  ["譯者", "trl"],
  ["訳者", "trl"],
  ["插画", "ill"],
  ["插畫", "ill"],
  ["插图", "ill"],
  ["插圖", "ill"],
  ["绘图", "ill"],
  ["繪圖", "ill"],
  ["绘者", "ill"],
  ["繪者", "ill"],
  ["イラスト", "ill"],
  ["挿絵", "ill"],
  ["主编", "edt"],
  ["主編", "edt"],
  ["编者", "edt"],
  ["編者", "edt"],
  ["编选", "edt"],
  ["編選", "edt"],
  ["編集", "edt"],
  ["摄影", "pht"],
  ["攝影", "pht"],
  ["写真", "pht"],
  ["漫画", "art"],
  ["漫畫", "art"],
  ["作画", "art"],
  ["著", "aut"],
  ["译", "trl"],
  ["譯", "trl"],
  ["訳", "trl"],
  ["绘", "ill"],
  ["繪", "ill"],
  ["编", "edt"],
  ["編", "edt"],
];
const weakMarkers: [string, ContributorRole][] = [
  ["作", "aut"],
  ["撰", "aut"],
  ["文", "aut"],
  ["画", "ill"],
  ["畫", "ill"],
  ["图", "ill"],
  ["圖", "ill"],
];
const englishRoles: [RegExp, ContributorRole][] = [
  [/^(?:author|writer|written by|by)$/i, "aut"],
  [/^(?:translator|translated by|trans\.?)$/i, "trl"],
  [/^(?:illustrator|illustrated by|illustrations? by)$/i, "ill"],
  [/^(?:editor|edited by|ed\.)$/i, "edt"],
  [/^(?:photographer|photographs by|photography by)$/i, "pht"],
];
const markerRole = (value: string): ContributorRole | undefined => {
  const key = space(value);
  return (
    [...strongMarkers, ...weakMarkers].find(
      ([marker]) => marker === key,
    )?.[1] ?? englishRoles.find(([pattern]) => pattern.test(key))?.[1]
  );
};
const placeholders = new Set(
  [
    "unknown",
    "unknown author",
    "unknownauthor",
    "未知",
    "未知作者",
    "不详",
    "不詳",
    "n/a",
    "na",
    "none",
    "null",
    "undefined",
    "作者",
    "author",
  ].map(fold),
);
export const isPlaceholder = (value: string) =>
  !fold(value) || placeholders.has(fold(value));

const prefix =
  /^[[［【〔(（]\s*(\p{Script=Han}{1,4})\s*[\]］】〕)）]\s*(?=\S)/u;
/** Agent nouns such as 作者 are labels, and can end pen names; they are not credit suffixes. */
const labelOnly = new Set(["作者", "著者"]);
const strongSuffixMarkers = strongMarkers.filter(
  ([marker]) => !labelOnly.has(marker),
);
const englishPrefixes = [
  "written by",
  "translated by",
  "illustrated by",
  "illustrations by",
  "edited by",
  "photographs by",
  "by",
];

function parseLabelPrefix(value: string): [string, string] | undefined {
  const ascii = value.indexOf(":");
  const full = value.indexOf("：");
  let colon: number;
  if (ascii !== -1 && full !== -1) colon = Math.min(ascii, full);
  else colon = Math.max(ascii, full);
  if (colon <= 0) return undefined;
  const left = value.slice(0, colon).trimEnd();
  if (
    !left ||
    left.length > 16 ||
    !/^[\p{Script=Han}\p{Script=Katakana}A-Za-z ]+$/u.test(left)
  )
    return undefined;
  const right = value.slice(colon + 1).trimStart();
  return right ? [left, right] : undefined;
}

function parseEnglishPrefix(value: string): [string, string] | undefined {
  const lower = value.toLowerCase();
  for (const p of englishPrefixes) {
    if (
      lower.startsWith(p) &&
      value.length > p.length &&
      /\s/.test(value[p.length])
    ) {
      const rest = value.slice(p.length).trimStart();
      if (rest) return [value.slice(0, p.length), rest];
    }
  }
  return undefined;
}

function parseBracketSuffix(value: string): [string, string] | undefined {
  const closing = value.at(-1);
  if (!closing || !")）]］".includes(closing)) return undefined;
  const open = Math.max(
    value.lastIndexOf("("),
    value.lastIndexOf("（"),
    value.lastIndexOf("["),
    value.lastIndexOf("［"),
  );
  if (open <= 0) return undefined;
  const before = value.slice(0, open).trimEnd();
  const inside = value.slice(open + 1, -1).trim();
  if (
    !before ||
    !inside ||
    inside.length > 20 ||
    /[()（）[\]［］]/.test(inside)
  )
    return undefined;
  return [before, inside];
}

function matchStrongCjkSuffix(
  value: string,
): { name: string; role: ContributorRole } | undefined {
  for (const [marker, role] of strongSuffixMarkers) {
    if (!value.endsWith(marker)) continue;
    let base = value.slice(0, -marker.length).trimEnd();
    if (base.length > 1 && base.endsWith("等"))
      base = base.slice(0, -1).trimEnd();
    return base ? { name: base, role } : undefined;
  }
  return undefined;
}

function matchWeakCjkSuffix(
  value: string,
): { name: string; role: ContributorRole } | undefined {
  for (const [marker, role] of weakMarkers) {
    if (!value.endsWith(marker)) continue;
    const before = value.slice(0, -marker.length);
    const beforeLast = before.at(-1);
    if (!beforeLast || !/\s/.test(beforeLast)) continue;
    let base = before.trimEnd();
    const beforeEtAl = base.at(-2);
    if (base.endsWith("等") && beforeEtAl && /\s/.test(beforeEtAl))
      base = base.slice(0, -1).trimEnd();
    return base ? { name: base, role } : undefined;
  }
  return undefined;
}

function matchCjkRoleSuffix(
  value: string,
): { name: string; role: ContributorRole } | undefined {
  return matchStrongCjkSuffix(value) ?? matchWeakCjkSuffix(value);
}

function stripBracketPrefixes(
  input: string,
  initialRole: ContributorRole | undefined,
  initialLeading: boolean,
  removed: string[],
) {
  let value = input;
  let role = initialRole;
  let leading = initialLeading;
  for (let changed = true; changed;) {
    changed = false;
    const match = prefix.exec(value);
    if (!match) continue;
    const marked = markerRole(match[1]);
    if (marked) {
      role = role ?? marked;
      leading = true;
    } else {
      removed.push(match[0].trim());
    }
    value = value.slice(match[0].length);
    changed = true;
  }
  return { value, role, leading };
}

function stripEtAlSuffix(value: string, removed: string[]): string {
  const lower = value.toLowerCase();
  let suffixLen = 0;
  if (value.endsWith("等")) suffixLen = 1;
  else if (lower.endsWith("et al.")) suffixLen = 6;
  else if (lower.endsWith("et al")) suffixLen = 5;
  if (!suffixLen || value.length <= suffixLen) return value;
  const base = value.slice(0, -suffixLen).trimEnd();
  if (!base) return value;
  removed.push(value.slice(base.length).trim());
  return space(base);
}

interface Token {
  name: string;
  role?: ContributorRole;
  /** A role introduced as a leading label applies to later unmarked names. */
  leading?: boolean;
}

function token(raw: string, removed: string[]): Token {
  let value = stripEdgeChars(space(raw), "\"'“”‘’「」『』");
  let role: ContributorRole | undefined;
  let leading = false;
  const label = [parseLabelPrefix(value), parseEnglishPrefix(value)].find(
    (match) => match && markerRole(match[0]),
  );
  if (label) {
    role = markerRole(label[0]);
    leading = true;
    value = space(label[1]);
  }
  ({ value, role, leading } = stripBracketPrefixes(
    value,
    role,
    leading,
    removed,
  ));
  if (isPlaceholder(value)) return { name: value, role, leading };
  if (!role) {
    const bracket = parseBracketSuffix(value);
    if (bracket && markerRole(bracket[1])) {
      role = markerRole(bracket[1]);
      value = space(bracket[0]);
    }
  }
  if (!role && cjk.test(value)) {
    const match = matchCjkRoleSuffix(value);
    if (match && [...match.name.replace(/\s/g, "")].length >= 2) {
      role = match.role;
      value = space(match.name);
    }
  }
  value = stripEtAlSuffix(value, removed);
  return {
    name: stripTrailingChars(value, ",，、;；:：").trim(),
    role,
    leading,
  };
}

function nameParts(segment: string) {
  if (cjk.test(segment))
    return segment.split(/[、，,&＆]|\band\b/u).map((part) => part.trim());
  const loose = segment.split(/&|\band\b/i).map((part) => part.trim());
  return loose.flatMap((part) => {
    const commas = part.split(",").map((item) => item.trim());
    return commas.every((item) => /\s|[(（]/.test(item)) ? commas : [part];
  });
}

function splitCreditSegments(value: string): string[] {
  return space(value)
    .split(/[;；|｜/／]/u)
    .flatMap((part) => part.trim().split(" - "))
    .map((part) => part.trim());
}

interface SegmentParseState {
  pending: string[];
  current?: ContributorRole;
}

function applyCreditToken(
  item: Token,
  state: SegmentParseState,
  defaultRole: ContributorRole,
  add: (name: string, role: ContributorRole) => void,
) {
  if (item.leading) {
    for (const name of state.pending) add(name, state.current ?? defaultRole);
    state.pending = item.name ? [item.name] : [];
    state.current = item.role;
    return;
  }
  if (item.role) {
    for (const name of [...state.pending, item.name]) add(name, item.role);
    state.pending = [];
    state.current = undefined;
    return;
  }
  state.pending.push(item.name);
}

function parseCreditSegment(
  segment: string,
  defaultRole: ContributorRole,
  add: (name: string, role: ContributorRole) => void,
  removed: string[],
) {
  const state: SegmentParseState = { pending: [] };
  for (const part of nameParts(segment)) {
    if (!part.trim()) continue;
    applyCreditToken(token(part, removed), state, defaultRole, add);
  }
  for (const name of state.pending) add(name, state.current ?? defaultRole);
}

/** Split a credit string into people and MARC relator roles. */
export function parseContributors(
  value: string,
  defaultRole: ContributorRole = "aut",
): ParsedContributors {
  const removed: string[] = [];
  const contributors: Contributor[] = [];
  const add = (name: string, role: ContributorRole) => {
    if (isPlaceholder(name)) {
      if (name) removed.push(name);
      return;
    }
    if (!contributors.some((item) => item.name === name && item.role === role))
      contributors.push({ name, role });
  };
  for (const segment of splitCreditSegments(value))
    parseCreditSegment(segment, defaultRole, add, removed);
  return { contributors, removed };
}
