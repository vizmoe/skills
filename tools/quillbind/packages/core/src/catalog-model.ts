import { z } from "zod";
import { fail } from "./errors.js";
import {
  normalizeIsbn,
  normalizeLanguage,
  type ContributorRole,
} from "./bibliography-normalize.js";
import { roleSchema } from "./edition-model.js";

const text = z.string().trim().min(1).max(100000);
export const catalogProviders = [
  "douban",
  "weread",
  "eslite",
  "apple-books",
  "openbd",
  "ndl",
  "cinii",
  "loc",
  "openlibrary",
  "google-books",
] as const;
export type CatalogProvider = (typeof catalogProviders)[number];

export const catalogProviderNames: Record<CatalogProvider, string> = {
  douban: "Douban Books",
  weread: "WeRead",
  eslite: "Eslite Bookstore",
  "apple-books": "Apple Books",
  openbd: "openBD",
  ndl: "National Diet Library Search",
  cinii: "CiNii Books",
  loc: "Library of Congress Online Catalog",
  openlibrary: "Open Library",
  "google-books": "Google Books",
};

export const catalogHosts: Record<CatalogProvider, readonly string[]> = {
  douban: ["book.douban.com", "m.douban.com"],
  weread: ["weread.qq.com"],
  eslite: ["athena.eslite.com"],
  "apple-books": ["itunes.apple.com"],
  openbd: ["api.openbd.jp"],
  ndl: ["ndlsearch.ndl.go.jp"],
  cinii: ["ci.nii.ac.jp"],
  loc: ["lx2.loc.gov"],
  openlibrary: ["openlibrary.org"],
  "google-books": ["www.googleapis.com"],
};

export const catalogQuerySchema = z
  .strictObject({
    isbn: text
      .refine((value) => normalizeIsbn(value) !== undefined, "Invalid ISBN")
      .optional(),
    title: text.optional(),
    author: text.optional(),
    publisher: text.optional(),
    language: text
      .refine(
        (value) => normalizeLanguage(value) !== undefined,
        "Invalid language",
      )
      .optional(),
    providers: z
      .array(z.enum(catalogProviders))
      .min(1)
      .max(catalogProviders.length)
      .optional(),
    matchEvidence: z.array(text).min(1).max(20),
  })
  .refine(
    (value) => Boolean(value.isbn || value.title),
    "Supply isbn, title, or both",
  );
export type CatalogQuery = z.infer<typeof catalogQuerySchema>;

export const catalogEntrySchema = z.strictObject({
  provider: z.enum(catalogProviders),
  recordId: text,
  recordUrl: text,
  title: text,
  subtitle: text.optional(),
  originalTitle: text.optional(),
  contributors: z
    .array(z.strictObject({ name: text, role: roleSchema }))
    .max(100),
  publisher: text.optional(),
  imprint: text.optional(),
  date: text.optional(),
  printIsbns: z.array(text).max(50),
  electronicIsbns: z.array(text).max(50),
  series: text.optional(),
  position: text.optional(),
  language: text.optional(),
  description: text.optional(),
  coverUrl: text.optional(),
});
export type CatalogEntry = z.infer<typeof catalogEntrySchema>;

export const catalogRequestSchema = z.strictObject({
  provider: z.enum(catalogProviders),
  url: text,
  retrievedAt: z.iso.datetime(),
  status: z.number().int(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export type CatalogRequestRecord = z.infer<typeof catalogRequestSchema>;

export interface CatalogDiagnostic {
  code: string;
  severity: "warning" | "error";
  provider?: CatalogProvider;
  field?: string;
  message: string;
  values?: string[];
}

export interface CatalogMetadata {
  title?: string;
  subtitle?: string;
  originalTitle?: string;
  contributors: { name: string; role: ContributorRole }[];
  publisher?: string;
  imprint?: string;
  date?: string;
  printIsbn?: string;
  electronicIsbn?: string;
  series?: string;
  position?: string;
  language?: string;
  description?: string;
  coverUrl?: string;
  sources: {
    provider: CatalogProvider;
    recordId: string;
    recordUrl: string;
  }[];
  provenance: Record<string, CatalogProvider>;
}

export interface CatalogLock {
  schemaVersion: 1;
  query: CatalogQuery;
  providers: CatalogProvider[];
  requests: CatalogRequestRecord[];
  records: CatalogEntry[];
  metadata: CatalogMetadata;
  diagnostics: CatalogDiagnostic[];
  digest: string;
}

const isMainlandChineseIsbn = (isbn: string) => isbn.startsWith("9787");
const isTwHkChineseIsbn = (isbn: string) =>
  /^(?:978957|978986|978626|978962|978988)/.test(isbn);
const isChineseIsbn = (isbn: string) =>
  isMainlandChineseIsbn(isbn) || isTwHkChineseIsbn(isbn);
const isTwHkLanguage = (language: string | undefined) =>
  Boolean(language && /^zh-(?:hant(?:-[a-z]{2})?|tw|hk|mo)$/i.test(language));
const isJapaneseIsbn = (isbn: string) => isbn.startsWith("9784");

export function selectCatalogProviders(
  query: CatalogQuery,
  options: { hasGoogleBooksKey?: boolean } = {},
): CatalogProvider[] {
  const isbn = query.isbn ? normalizeIsbn(query.isbn) : undefined;
  const language = query.language
    ? normalizeLanguage(query.language)
    : undefined;
  if (query.providers) {
    return [...new Set(query.providers)].filter(
      (provider) =>
        (provider !== "openbd" || Boolean(isbn)) &&
        (provider !== "weread" || Boolean(query.title)),
    );
  }
  let selected: CatalogProvider[];
  if (
    (isbn && isJapaneseIsbn(isbn)) ||
    language === "ja" ||
    language?.startsWith("ja-")
  ) {
    selected = isbn
      ? ["openbd", "ndl", "cinii", "apple-books", "openlibrary"]
      : ["ndl", "cinii", "apple-books", "openlibrary"];
  } else if ((isbn && isTwHkChineseIsbn(isbn)) || isTwHkLanguage(language)) {
    selected = query.title
      ? ["eslite", "douban", "weread", "openlibrary", "cinii", "loc", "ndl"]
      : ["eslite", "douban", "openlibrary", "cinii", "loc", "ndl"];
  } else if (
    (isbn && isChineseIsbn(isbn)) ||
    language === "zh" ||
    language?.startsWith("zh-")
  ) {
    selected = query.title
      ? ["douban", "weread", "eslite", "openlibrary", "cinii", "loc", "ndl"]
      : ["douban", "eslite", "openlibrary", "cinii", "loc", "ndl"];
  } else {
    selected = ["loc", "openlibrary", "apple-books", "cinii"];
  }
  if (options.hasGoogleBooksKey && !selected.includes("google-books"))
    selected.push("google-books");
  return selected;
}

export function catalogAddress(provider: CatalogProvider, value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail("CATALOG_URL", "Expected an HTTPS catalog API URL");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.hostname.endsWith(".") ||
    !catalogHosts[provider].includes(url.hostname)
  )
    fail("SSRF_BLOCKED", "Catalog URL is outside the provider allowlist");
  url.hash = "";
  return url;
}

/** Never persist API keys in locks, candidates, or diagnostics. */
export function redactCatalogUrl(value: string): string {
  const url = new URL(value);
  url.searchParams.delete("key");
  return url.href;
}
