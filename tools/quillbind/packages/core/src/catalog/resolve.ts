import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { comparable, type Contributor } from "../bibliography-normalize.js";
import {
  catalogEntrySchema,
  catalogProviders,
  catalogQuerySchema,
  catalogRequestSchema,
  selectCatalogProviders,
  type CatalogDiagnostic,
  type CatalogEntry,
  type CatalogLock,
  type CatalogMetadata,
  type CatalogProvider,
  type CatalogQuery,
  type CatalogRequestRecord,
} from "../catalog-model.js";
import { checkAbort, fail } from "../errors.js";
import { readSourceFile } from "../files.js";
import { sha256 } from "../hash.js";
import { stable } from "../json.js";
import { queryFrom, queryProvider, type CatalogOptions } from "./providers.js";

function matchesQuery(entry: CatalogEntry, query: CatalogQuery): boolean {
  if (query.isbn) {
    return (
      entry.printIsbns.includes(query.isbn) ||
      entry.electronicIsbns.includes(query.isbn)
    );
  }
  const wantedTitle = comparable(query.title ?? "");
  const entryTitle = comparable(entry.title);
  const fullTitle = comparable(
    entry.subtitle ? `${entry.title} ${entry.subtitle}` : entry.title,
  );
  if (
    !wantedTitle ||
    (entryTitle !== wantedTitle &&
      fullTitle !== wantedTitle &&
      !entryTitle.startsWith(wantedTitle) &&
      !fullTitle.startsWith(wantedTitle))
  )
    return false;
  if (query.author && entry.contributors.length) {
    const wantedAuthor = comparable(query.author);
    const authorMatch = entry.contributors.some((c) => {
      const candidate = comparable(c.name);
      return (
        candidate.includes(wantedAuthor) || wantedAuthor.includes(candidate)
      );
    });
    if (!authorMatch) return false;
  }
  if (query.publisher && entry.publisher) {
    const wantedPublisher = comparable(query.publisher);
    const entryPublisher = comparable(entry.publisher);
    if (
      !entryPublisher.includes(wantedPublisher) &&
      !wantedPublisher.includes(entryPublisher)
    )
      return false;
  }
  return true;
}

type CatalogTextField =
  | "title"
  | "subtitle"
  | "originalTitle"
  | "publisher"
  | "imprint"
  | "series"
  | "position"
  | "language"
  | "description";

function pickCatalogTextField(
  ordered: CatalogEntry[],
  field: CatalogTextField,
  provenance: Record<string, CatalogProvider>,
  diagnostics: CatalogDiagnostic[],
) {
  const entries = ordered
    .map((record) => ({ provider: record.provider, value: record[field] }))
    .filter((item): item is { provider: CatalogProvider; value: string } =>
      Boolean(item.value),
    );
  if (!entries.length) return undefined;
  if (field !== "description") {
    const distinct = [
      ...new Map(
        entries.map((item) => [comparable(item.value), item.value]),
      ).values(),
    ];
    if (distinct.length > 1)
      diagnostics.push({
        code: "CATALOG_CONFLICT",
        severity: "warning",
        field,
        message: `Catalog providers disagree on ${field}; the highest-priority value was adopted`,
        values: distinct,
      });
  }
  provenance[field] = entries[0].provider;
  return entries[0].value;
}

function mergeCatalogContributors(
  ordered: CatalogEntry[],
  provenance: Record<string, CatalogProvider>,
) {
  const contributors: Contributor[] = [];
  const roleOwners = new Map<string, CatalogProvider>();
  for (const record of ordered) {
    for (const person of record.contributors) {
      const owner = roleOwners.get(person.role);
      if (owner !== undefined && owner !== record.provider) continue;
      roleOwners.set(person.role, record.provider);
      if (
        !contributors.some(
          (item) => item.name === person.name && item.role === person.role,
        )
      )
        contributors.push(person);
    }
  }
  for (const [role, provider] of roleOwners)
    provenance[`contributor:${role}`] = provider;
  return contributors;
}

function chooseCatalogDate(
  ordered: CatalogEntry[],
  provenance: Record<string, CatalogProvider>,
  diagnostics: CatalogDiagnostic[],
) {
  const dateEntries = ordered
    .filter((record): record is CatalogEntry & { date: string } =>
      Boolean(record.date),
    )
    .map((record) => ({ provider: record.provider, value: record.date }));
  let chosenDate = dateEntries[0];
  for (const entry of dateEntries.slice(1)) {
    if (
      chosenDate &&
      entry.value.length > chosenDate.value.length &&
      entry.value.startsWith(chosenDate.value)
    )
      chosenDate = entry;
  }
  if (!chosenDate) return undefined;
  provenance.date = chosenDate.provider;
  const incompatible = dateEntries.filter(
    (entry) =>
      !chosenDate.value.startsWith(entry.value) &&
      !entry.value.startsWith(chosenDate.value),
  );
  if (incompatible.length)
    diagnostics.push({
      code: "CATALOG_CONFLICT",
      severity: "warning",
      field: "date",
      message:
        "Catalog providers disagree on date; the highest-priority value was adopted",
      values: [
        chosenDate.value,
        ...new Set(incompatible.map((item) => item.value)),
      ],
    });
  return chosenDate.value;
}

function chooseSingleCatalogIsbn(
  set: Set<string>,
  field: "printIsbn" | "electronicIsbn",
  expected: string | undefined,
  diagnostics: CatalogDiagnostic[],
) {
  if (expected && set.has(expected)) return expected;
  if (set.size === 1) return [...set][0];
  if (set.size > 1)
    diagnostics.push({
      code: "CATALOG_ISBN_AMBIGUOUS",
      severity: "warning",
      field,
      message:
        "Matched catalog records list multiple ISBNs; supply an expected isbn or edition publisher to disambiguate",
      values: [...set],
    });
  return undefined;
}

function chooseCatalogIsbns(
  ordered: CatalogEntry[],
  query: CatalogQuery,
  provenance: Record<string, CatalogProvider>,
  diagnostics: CatalogDiagnostic[],
) {
  const allPrint = new Set(ordered.flatMap((record) => record.printIsbns));
  const allElectronic = new Set(
    ordered.flatMap((record) => record.electronicIsbns),
  );
  for (const e of allElectronic) allPrint.delete(e);
  const printIsbn = chooseSingleCatalogIsbn(
    allPrint,
    "printIsbn",
    query.isbn,
    diagnostics,
  );
  const electronicIsbn = chooseSingleCatalogIsbn(
    allElectronic,
    "electronicIsbn",
    query.isbn,
    diagnostics,
  );
  if (printIsbn)
    provenance.printIsbn = ordered.find(
      (r) =>
        r.printIsbns.includes(printIsbn) ||
        r.electronicIsbns.includes(printIsbn),
    )!.provider;
  if (electronicIsbn)
    provenance.electronicIsbn = ordered.find((r) =>
      r.electronicIsbns.includes(electronicIsbn),
    )!.provider;
  return { printIsbn, electronicIsbn };
}

export function deriveCatalog(
  query: CatalogQuery,
  providers: CatalogProvider[],
  records: CatalogEntry[],
  seedDiagnostics: CatalogDiagnostic[] = [],
): { metadata: CatalogMetadata; diagnostics: CatalogDiagnostic[] } {
  const diagnostics: CatalogDiagnostic[] = [...seedDiagnostics];
  const rank = (provider: CatalogProvider) => {
    const index = providers.indexOf(provider);
    return index === -1 ? catalogProviders.indexOf(provider) + 100 : index;
  };
  const ordered = [...records].sort(
    (a, b) => rank(a.provider) - rank(b.provider),
  );
  if (!ordered.length) {
    diagnostics.push({
      code: "CATALOG_NO_MATCH",
      severity: "warning",
      message: "No matching book record was found across the selected catalogs",
    });
    return {
      metadata: { contributors: [], sources: [], provenance: {} },
      diagnostics,
    };
  }

  const provenance: Record<string, CatalogProvider> = {};
  const contributors = mergeCatalogContributors(ordered, provenance);
  const date = chooseCatalogDate(ordered, provenance, diagnostics);
  const { printIsbn, electronicIsbn } = chooseCatalogIsbns(
    ordered,
    query,
    provenance,
    diagnostics,
  );
  const coverRecord = ordered.find((r) => Boolean(r.coverUrl));
  if (coverRecord?.coverUrl) provenance.coverUrl = coverRecord.provider;

  const sources = ordered.map((record) => ({
    provider: record.provider,
    recordId: record.recordId,
    recordUrl: record.recordUrl,
  }));
  const pick = (field: CatalogTextField) =>
    pickCatalogTextField(ordered, field, provenance, diagnostics);
  const metadata: CatalogMetadata = {
    contributors,
    sources,
    provenance,
  };
  const optional = {
    title: pick("title"),
    subtitle: pick("subtitle"),
    originalTitle: pick("originalTitle"),
    publisher: pick("publisher"),
    imprint: pick("imprint"),
    date,
    printIsbn,
    electronicIsbn,
    series: pick("series"),
    position: pick("position"),
    language: pick("language"),
    description: pick("description"),
    coverUrl: coverRecord?.coverUrl,
  };
  for (const [key, value] of Object.entries(optional))
    if (value !== undefined) Object.assign(metadata, { [key]: value });

  return { metadata, diagnostics };
}

function lockFrom(
  query: CatalogQuery,
  providers: CatalogProvider[],
  requests: CatalogRequestRecord[],
  records: CatalogEntry[],
  seedDiagnostics: CatalogDiagnostic[] = [],
): CatalogLock {
  const { metadata, diagnostics } = deriveCatalog(
    query,
    providers,
    records,
    seedDiagnostics,
  );
  const content = {
    schemaVersion: 1 as const,
    query,
    providers,
    requests,
    records,
    metadata,
    diagnostics,
  };
  return { ...content, digest: sha256(stable(content)) };
}

interface CatalogCollectState {
  requests: CatalogRequestRecord[];
  records: CatalogEntry[];
  providerDiagnostics: CatalogDiagnostic[];
  succeeded: number;
}

async function collectSingleProvider(
  provider: CatalogProvider,
  query: CatalogQuery,
  options: CatalogOptions,
  state: CatalogCollectState,
) {
  checkAbort(options.signal);
  try {
    const fetched = await queryProvider(
      provider,
      query,
      options,
      state.requests,
    );
    state.succeeded += 1;
    for (const entry of fetched) {
      if (matchesQuery(entry, query)) state.records.push(entry);
    }
  } catch (error) {
    checkAbort(options.signal);
    const code = (error as { code?: string }).code;
    if (code === "SSRF_BLOCKED" || code === "CANCELLED") throw error;
    const rawMessage = error instanceof Error ? error.message : String(error);
    const safeMessage = rawMessage.replace(/([?&]key=)[^&\s]+/gi, "$1REDACTED");
    state.providerDiagnostics.push({
      code: "CATALOG_PROVIDER_FAILED",
      severity: "warning",
      provider,
      message: safeMessage,
    });
  }
}

export async function collectCatalog(
  input: unknown,
  options: CatalogOptions = {},
): Promise<CatalogLock> {
  const query = queryFrom(input);
  if (!options.online)
    fail(
      "CATALOG_OFFLINE",
      "Use a saved catalog lock or explicitly request --online",
    );
  if (process.env.CI && !options.fetcher)
    fail("CI_NETWORK_DISABLED", "Live catalog requests are disabled in CI");

  const hasGoogleBooksKey = Boolean(
    options.googleBooksApiKey ?? process.env.GOOGLE_BOOKS_API_KEY?.trim(),
  );
  const providers = selectCatalogProviders(query, { hasGoogleBooksKey });
  if (!providers.length)
    fail(
      "CATALOG_PROVIDERS_EMPTY",
      "No selected catalog provider supports the supplied query",
    );

  const slots: CatalogCollectState[] = providers.map(() => ({
    requests: [],
    records: [],
    providerDiagnostics: [],
    succeeded: 0,
  }));
  const settled = await Promise.allSettled(
    providers.map((provider, index) =>
      collectSingleProvider(provider, query, options, slots[index]!),
    ),
  );
  for (const outcome of settled) {
    if (outcome.status === "rejected") throw outcome.reason;
  }
  const state: CatalogCollectState = {
    requests: slots.flatMap((slot) => slot.requests),
    records: slots.flatMap((slot) => slot.records),
    providerDiagnostics: slots.flatMap((slot) => slot.providerDiagnostics),
    succeeded: slots.reduce((total, slot) => total + slot.succeeded, 0),
  };

  if (state.succeeded === 0)
    fail(
      "CATALOG_UNAVAILABLE",
      "Every selected catalog provider failed",
      state.providerDiagnostics,
    );

  return lockFrom(
    query,
    providers,
    state.requests,
    state.records,
    state.providerDiagnostics,
  );
}

const providerFailureSchema = z.strictObject({
  code: z.literal("CATALOG_PROVIDER_FAILED"),
  severity: z.enum(["warning", "error"]),
  provider: z.enum(catalogProviders).optional(),
  field: z.string().optional(),
  message: z.string(),
  values: z.array(z.string()).optional(),
});

export function readCatalogLock(source: string): CatalogLock {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    fail("CATALOG_LOCK", "Invalid catalog JSON lock");
  }
  const parsed = z
    .strictObject({
      schemaVersion: z.literal(1),
      query: catalogQuerySchema,
      providers: z
        .array(z.enum(catalogProviders))
        .min(1)
        .max(catalogProviders.length),
      requests: z.array(catalogRequestSchema).max(100),
      records: z.array(catalogEntrySchema).max(200),
      metadata: z.unknown(),
      diagnostics: z.array(z.unknown()),
      digest: z.string(),
    })
    .safeParse(value);
  if (!parsed.success)
    fail("CATALOG_LOCK", "Invalid catalog lock structure", parsed.error.issues);

  const { digest, ...content } = parsed.data;
  const query = queryFrom(content.query);
  const preservedFailures = content.diagnostics
    .map((item) => providerFailureSchema.safeParse(item))
    .filter((res) => res.success)
    .map((res) => res.data);
  const derived = deriveCatalog(
    query,
    content.providers,
    content.records,
    preservedFailures,
  );
  if (
    digest !== sha256(stable(content)) ||
    stable(query) !== stable(content.query) ||
    stable(content.metadata) !== stable(derived.metadata) ||
    stable(content.diagnostics) !== stable(derived.diagnostics)
  )
    fail(
      "CATALOG_LOCK",
      "Catalog lock content or derived metadata changed; query the catalogs again",
    );
  return { ...content, ...derived, query, digest } as CatalogLock;
}

export async function resolveCatalog(
  file: string,
  options: CatalogOptions & { output: string },
) {
  const query = queryFrom(
    JSON.parse((await readSourceFile(file)).toString("utf8")),
  );
  const output = path.resolve(options.output);
  const formatResult = (lock: CatalogLock, mode: "online" | "offline") => ({
    status: "pass" as const,
    operation: "catalog-metadata" as const,
    metadata: lock.metadata,
    records: lock.records,
    diagnostics: lock.diagnostics,
    lock: output,
    digest: lock.digest,
    mode,
  });
  if (!options.online) {
    const lock = readCatalogLock(
      (await readSourceFile(output)).toString("utf8"),
    );
    if (stable(lock.query) !== stable(query))
      fail(
        "CATALOG_LOCK_STALE",
        "Catalog query changed; create a new catalog lock",
      );
    return formatResult(lock, "offline");
  }
  const lock = await collectCatalog(query, options);
  checkAbort(options.signal);
  await fs.mkdir(path.dirname(output), { recursive: true });
  const temporary = `${output}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, stable(lock) + "\n", { flag: "wx" });
    checkAbort(options.signal);
    await fs.link(temporary, output).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST")
        fail(
          "OUTPUT_EXISTS",
          "Catalog locks are immutable; select a new output path for a refreshed lock",
        );
      throw error;
    });
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return formatResult(lock, "online");
}
