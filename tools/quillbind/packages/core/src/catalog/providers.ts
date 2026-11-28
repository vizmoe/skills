import { normalizeIsbn, normalizeLanguage } from "../bibliography-normalize.js";
import {
  catalogAddress,
  catalogQuerySchema,
  redactCatalogUrl,
  type CatalogEntry,
  type CatalogProvider,
  type CatalogQuery,
  type CatalogRequestRecord,
} from "../catalog-model.js";
import { checkAbort, fail } from "../errors.js";
import { sha256 } from "../hash.js";
import { fetchNovel, type NovelFetcher } from "../novel-http.js";
import { parseCiniiJson } from "./cinii.js";
import { parseGoogleBooks } from "./google-books.js";
import { parseLocSruMods } from "./loc.js";
import { parseNdlOpenSearch } from "./ndl.js";
import { parseOpenBd } from "./openbd.js";
import {
  parseOpenLibraryBooks,
  parseOpenLibrarySearch,
} from "./openlibrary.js";

export interface CatalogOptions {
  online?: boolean;
  signal?: AbortSignal;
  fetcher?: NovelFetcher;
  now?: () => Date;
  googleBooksApiKey?: string;
}

const maxBytes = 2 * 1024 * 1024;

export function queryFrom(value: unknown): CatalogQuery {
  const parsed = catalogQuerySchema.safeParse(value);
  if (!parsed.success)
    fail(
      "CATALOG_QUERY",
      "Supply isbn and/or title, matchEvidence, and optional author, publisher, language or providers",
      parsed.error.issues,
    );
  const query = { ...parsed.data };
  if (query.isbn) query.isbn = normalizeIsbn(query.isbn)!;
  if (query.language) query.language = normalizeLanguage(query.language)!;
  return query;
}

async function requestCatalog(
  provider: CatalogProvider,
  rawUrl: string,
  accept: string,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
) {
  let current = catalogAddress(provider, rawUrl);
  for (let redirects = 0; redirects <= 3; redirects++) {
    checkAbort(options.signal);
    const response = await (options.fetcher ?? fetchNovel)({
      url: current.href,
      method: "GET",
      signal: options.signal,
      timeout: 15000,
      maxBytes,
      headers: {
        "user-agent": "Quillbind/0.1 (public book metadata)",
        accept,
        "accept-encoding": "gzip, deflate, br",
      },
    });
    checkAbort(options.signal);
    if (response.bytes.length > maxBytes)
      fail("CATALOG_LIMIT", `Catalog response from ${provider} exceeds 2 MiB`);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.headers.location)
        fail("CATALOG_REDIRECT", `Missing redirect location from ${provider}`);
      current = catalogAddress(
        provider,
        new URL(response.headers.location, current).href,
      );
      continue;
    }
    requests.push({
      provider,
      url: redactCatalogUrl(current.href),
      retrievedAt: (options.now?.() ?? new Date()).toISOString(),
      status: response.status,
      sha256: sha256(response.bytes),
    });
    return response;
  }
  fail("CATALOG_REDIRECT", `Too many redirects from ${provider}`);
}

const parseJsonBody = (provider: CatalogProvider, bytes: Buffer): unknown => {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    fail("CATALOG_PARSE", `Invalid JSON response from ${provider}`);
  }
};

const cqlQuote = (value: string) => {
  const escaped = value.replace(/[\\"]/g, (ch) => `\\${ch}`);
  return `"${escaped}"`;
};

async function queryOpenBd(
  query: CatalogQuery,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  if (!query.isbn) return [];
  const url = new URL("https://api.openbd.jp/v1/get");
  url.searchParams.set("isbn", query.isbn);
  const res = await requestCatalog(
    "openbd",
    url.href,
    "application/json",
    options,
    requests,
  );
  if (res.status !== 200)
    fail("CATALOG_HTTP", `openBD returned HTTP ${res.status}`);
  return parseOpenBd(parseJsonBody("openbd", res.bytes));
}

async function queryNdl(
  query: CatalogQuery,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  const url = new URL("https://ndlsearch.ndl.go.jp/api/opensearch");
  if (query.isbn) {
    url.searchParams.set("isbn", query.isbn);
  } else {
    if (query.title) url.searchParams.set("title", query.title);
    if (query.author) url.searchParams.set("creator", query.author);
    if (query.publisher) url.searchParams.set("publisher", query.publisher);
    url.searchParams.set("mediatype", "books");
  }
  url.searchParams.set("cnt", "10");
  const res = await requestCatalog(
    "ndl",
    url.href,
    "application/xml,text/xml",
    options,
    requests,
  );
  if (res.status !== 200)
    fail("CATALOG_HTTP", `NDL Search returned HTTP ${res.status}`);
  return parseNdlOpenSearch(res.bytes.toString("utf8"));
}

async function queryCinii(
  query: CatalogQuery,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  const url = new URL("https://ci.nii.ac.jp/books/opensearch/search");
  if (query.isbn) {
    url.searchParams.set("isbn", query.isbn);
  } else {
    if (query.title) url.searchParams.set("title", query.title);
    if (query.author) url.searchParams.set("author", query.author);
    if (query.publisher) url.searchParams.set("publisher", query.publisher);
  }
  url.searchParams.set("format", "json");
  url.searchParams.set("count", "10");
  const res = await requestCatalog(
    "cinii",
    url.href,
    "application/json",
    options,
    requests,
  );
  if (res.status !== 200)
    fail("CATALOG_HTTP", `CiNii Books returned HTTP ${res.status}`);
  return parseCiniiJson(parseJsonBody("cinii", res.bytes));
}

async function queryLoc(
  query: CatalogQuery,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  const url = new URL("https://lx2.loc.gov/sru/lcdb");
  url.searchParams.set("version", "1.1");
  url.searchParams.set("operation", "searchRetrieve");
  url.searchParams.set("recordSchema", "mods");
  url.searchParams.set("maximumRecords", query.isbn ? "5" : "10");
  const clauses: string[] = [];
  if (query.isbn) {
    clauses.push(`bath.isbn=${query.isbn}`);
  } else {
    if (query.title) clauses.push(`dc.title=${cqlQuote(query.title)}`);
    if (query.author)
      clauses.push(`bath.personalName=${cqlQuote(query.author)}`);
  }
  url.searchParams.set("query", clauses.join(" and "));
  const res = await requestCatalog(
    "loc",
    url.href,
    "application/xml,text/xml",
    options,
    requests,
  );
  if (res.status !== 200)
    fail("CATALOG_HTTP", `LoC SRU returned HTTP ${res.status}`);
  return parseLocSruMods(res.bytes.toString("utf8"));
}

function extractOpenLibraryWorkKey(editionJson: unknown): string | undefined {
  if (!editionJson || typeof editionJson !== "object") return undefined;
  const works = (editionJson as { works?: unknown }).works;
  if (!Array.isArray(works)) return undefined;
  const key = (works[0] as { key?: unknown } | undefined)?.key;
  return typeof key === "string" && /^\/works\/OL\w+W$/.test(key)
    ? key
    : undefined;
}

async function queryOpenLibraryIsbn(
  isbn: string,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  const booksUrl = new URL("https://openlibrary.org/api/books");
  booksUrl.searchParams.set("bibkeys", `ISBN:${isbn}`);
  booksUrl.searchParams.set("jscmd", "data");
  booksUrl.searchParams.set("format", "json");
  const booksRes = await requestCatalog(
    "openlibrary",
    booksUrl.href,
    "application/json",
    options,
    requests,
  );
  if (booksRes.status !== 200)
    fail("CATALOG_HTTP", `Open Library returned HTTP ${booksRes.status}`);
  const booksJson = parseJsonBody("openlibrary", booksRes.bytes);

  let editionJson: unknown;
  let workJson: unknown;
  const editionRes = await requestCatalog(
    "openlibrary",
    `https://openlibrary.org/isbn/${isbn}.json`,
    "application/json",
    options,
    requests,
  );
  if (editionRes.status === 200) {
    editionJson = parseJsonBody("openlibrary", editionRes.bytes);
    const workKey = extractOpenLibraryWorkKey(editionJson);
    if (workKey) {
      const workRes = await requestCatalog(
        "openlibrary",
        `https://openlibrary.org${workKey}.json`,
        "application/json",
        options,
        requests,
      );
      if (workRes.status === 200)
        workJson = parseJsonBody("openlibrary", workRes.bytes);
    }
  } else if (editionRes.status !== 404) {
    fail("CATALOG_HTTP", `Open Library returned HTTP ${editionRes.status}`);
  }
  return parseOpenLibraryBooks(isbn, booksJson, editionJson, workJson);
}

async function queryOpenLibrary(
  query: CatalogQuery,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  if (query.isbn) return queryOpenLibraryIsbn(query.isbn, options, requests);
  const searchUrl = new URL("https://openlibrary.org/search.json");
  if (query.title) searchUrl.searchParams.set("title", query.title);
  if (query.author) searchUrl.searchParams.set("author", query.author);
  searchUrl.searchParams.set("limit", "10");
  const searchRes = await requestCatalog(
    "openlibrary",
    searchUrl.href,
    "application/json",
    options,
    requests,
  );
  if (searchRes.status !== 200)
    fail("CATALOG_HTTP", `Open Library returned HTTP ${searchRes.status}`);
  return parseOpenLibrarySearch(parseJsonBody("openlibrary", searchRes.bytes));
}

async function queryGoogleBooks(
  query: CatalogQuery,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  const url = new URL("https://www.googleapis.com/books/v1/volumes");
  const terms: string[] = [];
  if (query.isbn) {
    terms.push(`isbn:${query.isbn}`);
  } else {
    if (query.title) terms.push(`intitle:${query.title}`);
    if (query.author) terms.push(`inauthor:${query.author}`);
    if (query.publisher) terms.push(`inpublisher:${query.publisher}`);
  }
  url.searchParams.set("q", terms.join(" "));
  url.searchParams.set("maxResults", "10");
  const apiKey =
    options.googleBooksApiKey ?? process.env.GOOGLE_BOOKS_API_KEY?.trim();
  if (apiKey) url.searchParams.set("key", apiKey);
  const res = await requestCatalog(
    "google-books",
    url.href,
    "application/json",
    options,
    requests,
  );
  if (res.status !== 200)
    fail("CATALOG_HTTP", `Google Books returned HTTP ${res.status}`);
  return parseGoogleBooks(parseJsonBody("google-books", res.bytes));
}

export async function queryProvider(
  provider: CatalogProvider,
  query: CatalogQuery,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  switch (provider) {
    case "openbd":
      return queryOpenBd(query, options, requests);
    case "ndl":
      return queryNdl(query, options, requests);
    case "cinii":
      return queryCinii(query, options, requests);
    case "loc":
      return queryLoc(query, options, requests);
    case "openlibrary":
      return queryOpenLibrary(query, options, requests);
    case "google-books":
      return queryGoogleBooks(query, options, requests);
  }
}
