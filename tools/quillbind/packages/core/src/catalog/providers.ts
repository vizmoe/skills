import {
  comparable,
  normalizeIsbn,
  normalizeLanguage,
} from "../bibliography-normalize.js";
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
import { parseAppleBooks, selectAppleBooksCountry } from "./apple-books.js";
import { parseCiniiJson } from "./cinii.js";
import {
  parseDoubanHtml,
  parseDoubanRexxarBook,
  parseDoubanRexxarSearch,
} from "./douban.js";
import {
  parseEsliteProduct,
  parseEsliteSearch,
  type EsliteSearchHit,
} from "./eslite.js";
import { parseGoogleBooks } from "./google-books.js";
import { parseLocSruMods } from "./loc.js";
import { parseNdlOpenSearch } from "./ndl.js";
import { parseOpenBd } from "./openbd.js";
import {
  parseOpenLibraryBooks,
  parseOpenLibrarySearch,
} from "./openlibrary.js";
import { parseWeReadDetailHtml, parseWeReadSearch } from "./weread.js";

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
  extraHeaders?: Record<string, string>,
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
        ...extraHeaders,
      },
    });
    checkAbort(options.signal);
    if (response.bytes.length > maxBytes)
      fail("CATALOG_LIMIT", `Catalog response from ${provider} exceeds 2 MiB`);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      if (!response.headers.location)
        fail("CATALOG_REDIRECT", `Missing redirect location from ${provider}`);
      const nextUrl = new URL(response.headers.location, current);
      if (
        provider === "douban" &&
        nextUrl.protocol === "https:" &&
        nextUrl.hostname === "sec.douban.com"
      )
        fail(
          "CATALOG_BLOCKED",
          "Douban redirected to an anti-bot verification page",
        );
      current = catalogAddress(provider, nextUrl.href);
      continue;
    }
    requests.push({
      provider,
      url: redactCatalogUrl(current.href),
      retrievedAt: (options.now?.() ?? new Date()).toISOString(),
      status: response.status,
      sha256: sha256(response.bytes),
    });
    return { response, finalUrl: current.href };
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
  const { response: res } = await requestCatalog(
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
  const { response: res } = await requestCatalog(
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
  const { response: res } = await requestCatalog(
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
  const { response: res } = await requestCatalog(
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
  const { response: booksRes } = await requestCatalog(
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
  const { response: editionRes } = await requestCatalog(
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
      const { response: workRes } = await requestCatalog(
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
  const { response: searchRes } = await requestCatalog(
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
  const { response: res } = await requestCatalog(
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

function titleMatchesPrefix(
  candidateTitle: string,
  wantedTitle: string,
): boolean {
  const wanted = comparable(wantedTitle);
  const candidate = comparable(candidateTitle);
  return Boolean(
    wanted &&
    candidate &&
    (candidate === wanted || candidate.startsWith(wanted)),
  );
}

async function fetchDoubanSubject(
  id: string,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  const subjectUrl = `https://book.douban.com/subject/${id}/`;
  const { response, finalUrl } = await requestCatalog(
    "douban",
    subjectUrl,
    "text/html,application/xhtml+xml",
    options,
    requests,
  );
  if (response.status === 200) {
    const parsed = parseDoubanHtml(response.bytes.toString("utf8"), finalUrl);
    if (parsed.length) return parsed;
  }
  const { response: apiRes } = await requestCatalog(
    "douban",
    `https://m.douban.com/rexxar/api/v2/book/${id}`,
    "application/json",
    options,
    requests,
    { referer: `https://m.douban.com/book/subject/${id}/` },
  );
  if (apiRes.status !== 200) return [];
  const entry = parseDoubanRexxarBook(parseJsonBody("douban", apiRes.bytes));
  return entry ? [entry] : [];
}

async function queryDouban(
  query: CatalogQuery,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  if (query.isbn) {
    const { response, finalUrl } = await requestCatalog(
      "douban",
      `https://book.douban.com/isbn/${query.isbn}/`,
      "text/html,application/xhtml+xml",
      options,
      requests,
    );
    if (response.status === 404) return [];
    if (response.status !== 200)
      fail("CATALOG_HTTP", `Douban returned HTTP ${response.status}`);
    return parseDoubanHtml(response.bytes.toString("utf8"), finalUrl);
  }
  const searchUrl = new URL("https://m.douban.com/rexxar/api/v2/search");
  searchUrl.searchParams.set(
    "q",
    [query.title, query.author].filter(Boolean).join(" "),
  );
  searchUrl.searchParams.set("type", "book");
  const { response } = await requestCatalog(
    "douban",
    searchUrl.href,
    "application/json",
    options,
    requests,
    { referer: "https://m.douban.com/search/" },
  );
  if (response.status !== 200)
    fail("CATALOG_HTTP", `Douban search returned HTTP ${response.status}`);
  const hits = parseDoubanRexxarSearch(parseJsonBody("douban", response.bytes));
  const preferred = query.title
    ? hits.filter((hit) => titleMatchesPrefix(hit.title, query.title!))
    : hits;
  const targets = (preferred.length ? preferred : hits).slice(0, 3);
  const entries: CatalogEntry[] = [];
  for (const hit of targets) {
    entries.push(...(await fetchDoubanSubject(hit.id, options, requests)));
  }
  return entries;
}

async function queryWeRead(
  query: CatalogQuery,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  if (!query.title) return [];
  const searchUrl = new URL("https://weread.qq.com/web/search/global");
  searchUrl.searchParams.set("keyword", query.title);
  searchUrl.searchParams.set("maxIdx", "0");
  searchUrl.searchParams.set("fragmentSize", "120");
  searchUrl.searchParams.set("count", "10");
  const { response } = await requestCatalog(
    "weread",
    searchUrl.href,
    "application/json",
    options,
    requests,
    { referer: "https://weread.qq.com/" },
  );
  if (response.status !== 200)
    fail("CATALOG_HTTP", `WeRead returned HTTP ${response.status}`);
  const hits = parseWeReadSearch(parseJsonBody("weread", response.bytes));
  const preferred = hits.filter((hit) =>
    titleMatchesPrefix(hit.entry.title, query.title!),
  );
  const targets = (preferred.length ? preferred : hits).slice(0, 3);
  const entries: CatalogEntry[] = [];
  for (const hit of targets) {
    if (hit.detailHash) {
      const detailUrl = `https://weread.qq.com/web/bookDetail/${hit.detailHash}`;
      const { response: detailRes, finalUrl } = await requestCatalog(
        "weread",
        detailUrl,
        "text/html,application/xhtml+xml",
        options,
        requests,
        { referer: "https://weread.qq.com/" },
      );
      if (detailRes.status === 200) {
        const enriched = parseWeReadDetailHtml(
          detailRes.bytes.toString("utf8"),
          finalUrl,
        );
        if (enriched) {
          entries.push(enriched);
          continue;
        }
      }
    }
    entries.push(hit.entry);
  }
  return entries;
}

function titleMatchesExact(
  candidateTitle: string,
  wantedTitle: string,
): boolean {
  const wanted = comparable(wantedTitle);
  const candidate = comparable(candidateTitle);
  return Boolean(wanted && candidate && candidate === wanted);
}

function selectEsliteTargets(
  hits: EsliteSearchHit[],
  query: CatalogQuery,
): EsliteSearchHit[] {
  if (query.isbn) {
    const matched = hits.filter(
      (hit) =>
        hit.entry.printIsbns.includes(query.isbn!) ||
        hit.entry.electronicIsbns.includes(query.isbn!),
    );
    const printMatched = matched.filter((hit) => !hit.isEbook);
    return (printMatched.length ? printMatched : matched).slice(0, 2);
  }
  const exact = query.title
    ? hits.filter((hit) => titleMatchesExact(hit.entry.title, query.title!))
    : [];
  const preferred = exact.length
    ? exact
    : query.title
      ? hits.filter((hit) => titleMatchesPrefix(hit.entry.title, query.title!))
      : hits;
  const pool = [...(preferred.length ? preferred : hits)].sort(
    (a, b) => Number(a.isEbook) - Number(b.isEbook),
  );
  return pool.slice(0, 3);
}

async function queryEslite(
  query: CatalogQuery,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  const term =
    query.isbn ?? [query.title, query.author].filter(Boolean).join(" ");
  if (!term) return [];
  const searchUrl = new URL("https://athena.eslite.com/api/v2/search");
  searchUrl.searchParams.set("q", term);
  const { response } = await requestCatalog(
    "eslite",
    searchUrl.href,
    "application/json",
    options,
    requests,
  );
  if (response.status !== 200)
    fail("CATALOG_HTTP", `Eslite returned HTTP ${response.status}`);
  const hits = parseEsliteSearch(parseJsonBody("eslite", response.bytes));
  const targets = selectEsliteTargets(hits, query);
  const entries: CatalogEntry[] = [];
  for (const hit of targets) {
    const detailUrl = `https://athena.eslite.com/api/v1/products/${hit.esliteSn}`;
    const { response: detailRes } = await requestCatalog(
      "eslite",
      detailUrl,
      "application/json",
      options,
      requests,
    );
    if (detailRes.status === 200) {
      const enriched = parseEsliteProduct(
        parseJsonBody("eslite", detailRes.bytes),
        hit.entry.recordUrl,
      );
      if (enriched) {
        entries.push(enriched);
        continue;
      }
    }
    entries.push(hit.entry);
  }
  return entries;
}

async function queryAppleBooks(
  query: CatalogQuery,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  const country = selectAppleBooksCountry(query);
  if (query.isbn) {
    const lookupUrl = new URL("https://itunes.apple.com/lookup");
    lookupUrl.searchParams.set("isbn", query.isbn);
    lookupUrl.searchParams.set("country", country);
    const { response } = await requestCatalog(
      "apple-books",
      lookupUrl.href,
      "application/json",
      options,
      requests,
    );
    if (response.status !== 200)
      fail("CATALOG_HTTP", `Apple Books returned HTTP ${response.status}`);
    return parseAppleBooks(parseJsonBody("apple-books", response.bytes), {
      country,
      lookupIsbn: query.isbn,
    });
  }
  const term = [query.title, query.author].filter(Boolean).join(" ");
  if (!term) return [];
  const searchUrl = new URL("https://itunes.apple.com/search");
  searchUrl.searchParams.set("media", "ebook");
  searchUrl.searchParams.set("country", country);
  searchUrl.searchParams.set("limit", "10");
  searchUrl.searchParams.set("term", term);
  const { response } = await requestCatalog(
    "apple-books",
    searchUrl.href,
    "application/json",
    options,
    requests,
  );
  if (response.status !== 200)
    fail("CATALOG_HTTP", `Apple Books returned HTTP ${response.status}`);
  const entries = parseAppleBooks(
    parseJsonBody("apple-books", response.bytes),
    { country },
  );
  if (!query.title) return entries;
  const exact = entries.filter((entry) =>
    titleMatchesExact(entry.title, query.title!),
  );
  return exact.length ? exact : entries;
}

export async function queryProvider(
  provider: CatalogProvider,
  query: CatalogQuery,
  options: CatalogOptions,
  requests: CatalogRequestRecord[],
): Promise<CatalogEntry[]> {
  switch (provider) {
    case "douban":
      return queryDouban(query, options, requests);
    case "weread":
      return queryWeRead(query, options, requests);
    case "eslite":
      return queryEslite(query, options, requests);
    case "apple-books":
      return queryAppleBooks(query, options, requests);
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
