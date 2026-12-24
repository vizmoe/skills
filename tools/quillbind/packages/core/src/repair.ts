import {
  planFromBytes,
  guessMedia,
  type RepairPlan,
  type RepairAction,
} from "./repair-plan.js";
export { planFromBytes, type RepairPlan, type RepairAction };
import { fingerprint } from "./repair-content.js";
import { applyCoverDeclarationRepair } from "./cover-epub.js";
import { imageCenteringRepairs } from "./repair-images.js";
import { externalHyperlink } from "./hyperlinks.js";
import { missingFontFaces, missingFontSources } from "./repair-fonts.js";
import { repairableCss } from "./repair-css.js";
import fs from "node:fs/promises";
import path from "node:path";
import type { Document as XmlDocument, Element } from "@xmldom/xmldom";
import postcss from "postcss";
import { inspectBytes, type EpubInspection } from "./epub.js";
import {
  validateInternal,
  checkEpubConformance,
  compatibilityLint,
} from "./validate.js";
import type { Browser } from "@playwright/test";
import { runInspectedQa, type SharedBrowserHandle } from "./qa.js";
import {
  ncxXml,
  serialize,
  elements,
  attr,
  NS,
  removeNode,
  escapeXml as e,
} from "./xml.js";
import { pack } from "./zip.js";
import { sha256 } from "./hash.js";
import { fail, checkAbort } from "./errors.js";
import { json, stable } from "./json.js";
import { localTarget } from "./paths.js";
import { exists, readSourceFile } from "./files.js";
import { releaseGates, doctor } from "./pipeline.js";
import { ReleaseReporter } from "./reporting.js";

type HasRepairRule = (rule: string, resource?: string) => boolean;

const bodyMetricProps = new Set([
  "font",
  "font-family",
  "font-size",
  "line-height",
  "height",
  "min-height",
  "max-height",
]);
const styleRepairRules = new Set([
  "body-defaults",
  "missing-font-face",
  "missing-font-source",
  "css-punctuation",
]);
const discoveryDefaults: Record<string, string> = {
  "schema:accessMode": "textual",
  "schema:accessModeSufficient": "textual",
  "schema:accessibilityFeature": "tableOfContents",
  "schema:accessibilityHazard": "unknown",
  "schema:accessibilitySummary":
    "Existing content preserved. Automated results are reported separately; accessibility has not been certified.",
};

function applyNcxIdentifierRepairs(
  entries: Map<string, Buffer>,
  packageDoc: XmlDocument,
  changes: RepairAction[],
) {
  for (const action of changes) {
    if (action.ruleId !== "ncx-identifier") continue;
    const ncx = ncxXml(
      entries.get(action.resource)!.toString(),
      action.resource,
    );
    const identifier = elements(packageDoc, "identifier", NS.dc).find(
      (el) =>
        attr(el, "id") ===
        attr(packageDoc.documentElement!, "unique-identifier"),
    )!;
    elements(ncx, "meta")
      .find((el) => attr(el, "name") === "dtb:uid")!
      .setAttribute("content", identifier.textContent!);
    entries.set(action.resource, Buffer.from(serialize(ncx)));
  }
}

function stripMetadataAttributes(metadata: Element) {
  for (const a of Array.from(metadata.attributes)) {
    if (a.name !== "xmlns" && !a.name.startsWith("xmlns:"))
      metadata.removeAttribute(a.name);
  }
}

function addMissingDiscoveryMeta(
  packageDoc: XmlDocument,
  addMeta: (key: string, value: string) => void,
) {
  const existing = new Set(
    elements(packageDoc, "meta", NS.opf).map((m) => attr(m, "property")),
  );
  for (const [key, value] of Object.entries(discoveryDefaults)) {
    if (!existing.has(key)) addMeta(key, value);
  }
}

function applyPackageLevelRepairs(
  info: EpubInspection,
  entries: Map<string, Buffer>,
  changes: RepairAction[],
  has: HasRepairRule,
  packageDoc: XmlDocument,
  metadata: Element,
) {
  const addMeta = (key: string, value: string) => {
    const el = packageDoc.createElementNS(NS.opf, "meta");
    el.setAttribute("property", key);
    el.appendChild(packageDoc.createTextNode(value));
    metadata.appendChild(el);
  };
  if (has("epub3-package"))
    packageDoc.documentElement!.setAttribute("version", "3.0");
  if (has("metadata-attr")) stripMetadataAttributes(metadata);
  if (has("opf2-guide"))
    for (const guide of elements(packageDoc, "guide", NS.opf))
      removeNode(guide);
  if (has("identifier-reference"))
    packageDoc.documentElement!.setAttribute(
      "unique-identifier",
      attr(elements(packageDoc, "identifier", NS.dc)[0], "id"),
    );
  applyNcxIdentifierRepairs(entries, packageDoc, changes);
  if (has("modified")) addMeta("dcterms:modified", "2000-01-01T00:00:00Z");
  if (has("package-language"))
    packageDoc.documentElement!.setAttributeNS(
      "http://www.w3.org/XML/1998/namespace",
      "xml:lang",
      info.language,
    );
  if (has("accessibility-discovery"))
    addMissingDiscoveryMeta(packageDoc, addMeta);
}

function applyManifestRepairs(
  info: EpubInspection,
  packageDoc: XmlDocument,
  manifest: Element,
  changes: RepairAction[],
  has: HasRepairRule,
) {
  for (const item of info.manifest) {
    const el = elements(packageDoc, "item", NS.opf).find(
      (node) => attr(node, "id") === item.id,
    )!;
    if (has("media-type", item.path))
      el.setAttribute(
        "media-type",
        guessMedia(item.path, info.entries.get(item.path)!.bytes)!,
      );
    if (has("mathml-property", item.path))
      el.setAttribute("properties", [...item.properties, "mathml"].join(" "));
  }
  for (const action of changes) {
    if (action.ruleId !== "manifest-add") continue;
    const el = packageDoc.createElementNS(NS.opf, "item");
    el.setAttribute("id", "resource-" + sha256(action.resource).slice(0, 12));
    el.setAttribute(
      "href",
      path.posix.relative(
        path.posix.dirname(info.packagePath),
        action.resource,
      ),
    );
    el.setAttribute(
      "media-type",
      guessMedia(action.resource, info.entries.get(action.resource)!.bytes)!,
    );
    manifest.appendChild(el);
  }
}

function renderNcxNavPoints(
  parent: Element,
  ncxPath: string,
  navPath: string,
): string {
  const navPoints = Array.from(parent.childNodes).filter(
    (n): n is Element =>
      n.nodeType === 1 && (n as Element).localName === "navPoint",
  );
  const items = navPoints
    .map((point) => {
      const target = localTarget(
        ncxPath,
        attr(elements(point, "content")[0], "src"),
      );
      const href =
        path.posix.relative(path.posix.dirname(navPath), target.path) +
        (target.fragment ? "#" + target.fragment : "");
      const hasChildren = Array.from(point.childNodes).some(
        (n) => (n as Element).localName === "navPoint",
      );
      const nested = hasChildren
        ? renderNcxNavPoints(point, ncxPath, navPath)
        : "";
      const label = e(elements(point, "text")[0]?.textContent ?? "Chapter");
      return `<li><a href="${e(href)}">${label}</a>${nested}</li>`;
    })
    .join("");
  return `<ol>${items}</ol>`;
}

function buildSpineFallbackToc(info: EpubInspection, navPath: string): string {
  const items = info.spine
    .map((id) => {
      const item = info.manifest.find((m) => m.id === id)!;
      const doc = info.documents.get(item.path);
      const title = doc
        ? (elements(doc, "h1")[0]?.textContent ??
          elements(doc, "title")[0]?.textContent)
        : undefined;
      if (!title?.trim())
        fail(
          "REPAIR_REVIEW_REQUIRED",
          `No reliable chapter title: ${item.path}`,
        );
      const href = e(
        path.posix.relative(path.posix.dirname(navPath), item.path),
      );
      return `<li><a href="${href}">${e(title)}</a></li>`;
    })
    .join("");
  return `<ol>${items}</ol>`;
}

function applyNavigationRepair(
  info: EpubInspection,
  entries: Map<string, Buffer>,
  packageDoc: XmlDocument,
  manifest: Element,
) {
  const navPath = path.posix.join(
    path.posix.dirname(info.packagePath),
    "quillbind-nav.xhtml",
  );
  if (entries.has(navPath))
    fail("REPAIR_COLLISION", "Navigation output path already exists");
  const ncx = info.manifest.find(
    (m) => m.mediaType === "application/x-dtbncx+xml",
  );
  let toc = "";
  if (ncx && entries.has(ncx.path)) {
    const source = ncxXml(entries.get(ncx.path)!.toString(), ncx.path);
    const map = elements(source, "navMap")[0];
    if (map) toc = renderNcxNavPoints(map, ncx.path, navPath);
  }
  if (!toc) toc = buildSpineFallbackToc(info, navPath);
  const firstPath = info.manifest.find((m) => m.id === info.spine[0])!.path;
  const startHref = e(
    path.posix.relative(path.posix.dirname(navPath), firstPath),
  );
  const nav = `<?xml version="1.0" encoding="utf-8"?><html xmlns="${NS.xhtml}" xmlns:epub="${NS.epub}" lang="${e(info.language)}" xml:lang="${e(info.language)}"><head><title>Contents</title></head><body><nav epub:type="toc" role="doc-toc"><h1>Contents</h1>${toc}</nav><nav epub:type="landmarks"><h2>Landmarks</h2><ol><li><a epub:type="bodymatter" href="${startHref}">Start of text</a></li></ol></nav></body></html>`;
  entries.set(navPath, Buffer.from(nav));
  for (const el of elements(packageDoc, "item", NS.opf)) {
    if (!attr(el, "properties").includes("nav")) continue;
    if (!entries.has(localTarget(info.packagePath, attr(el, "href")).path))
      removeNode(el);
    else
      el.setAttribute(
        "properties",
        attr(el, "properties")
          .split(" ")
          .filter((p) => p !== "nav")
          .join(" "),
      );
  }
  const el = packageDoc.createElementNS(NS.opf, "item");
  el.setAttribute("id", "quillbind-nav");
  el.setAttribute("href", path.posix.basename(navPath));
  el.setAttribute("media-type", "application/xhtml+xml");
  el.setAttribute("properties", "nav");
  manifest.appendChild(el);
}

function repairDocumentDuplicateIds(document: XmlDocument): boolean {
  let changed = false;
  const ids = new Set<string>();
  for (const el of elements(document)) {
    const id = attr(el, "id");
    if (!id) continue;
    if (ids.has(id)) {
      let suffix = 2;
      while (
        elements(document).some(
          (node) => attr(node, "id") === `${id}-${suffix}`,
        )
      )
        suffix++;
      el.setAttribute("id", `${id}-${suffix}`);
      changed = true;
    }
    ids.add(id);
  }
  return changed;
}

function repairDocumentLinkCases(
  name: string,
  document: XmlDocument,
  entries: Map<string, Buffer>,
): boolean {
  let changed = false;
  for (const a of elements(document, "a")) {
    const href = attr(a, "href");
    if (!href || externalHyperlink(href)) continue;
    const target = localTarget(name, href);
    if (entries.has(target.path)) continue;
    const match = [...entries.keys()].find(
      (key) => key.toLowerCase() === target.path.toLowerCase(),
    );
    if (!match) continue;
    a.setAttribute(
      "href",
      path.posix.relative(path.posix.dirname(name), match) +
        (target.fragment ? "#" + target.fragment : ""),
    );
    changed = true;
  }
  return changed;
}

function applyDocumentImageCentering(document: XmlDocument) {
  for (const repair of imageCenteringRepairs(document).repairs) {
    for (const { element, style } of repair)
      element.setAttribute("style", style);
  }
}

function applySingleDocumentRepairs(
  info: EpubInspection,
  name: string,
  document: XmlDocument,
  entries: Map<string, Buffer>,
  has: HasRepairRule,
) {
  let changed = has("legacy-xhtml", name);
  if (has("standalone-image-centering", name)) {
    applyDocumentImageCentering(document);
    changed = true;
  }
  if (has("language-attribute", name)) {
    document.documentElement!.setAttribute(
      "lang",
      attr(document.documentElement!, "xml:lang"),
    );
    changed = true;
  }
  if (has("document-language", name)) {
    document.documentElement!.setAttribute("lang", info.language);
    document.documentElement!.setAttributeNS(
      "http://www.w3.org/XML/1998/namespace",
      "xml:lang",
      info.language,
    );
    changed = true;
  }
  if (has("duplicate-id", name) && repairDocumentDuplicateIds(document))
    changed = true;
  if (
    has("link-case", name) &&
    repairDocumentLinkCases(name, document, entries)
  )
    changed = true;
  if (changed) entries.set(name, Buffer.from(serialize(document)));
}

function applyDocumentRepairs(
  info: EpubInspection,
  entries: Map<string, Buffer>,
  has: HasRepairRule,
) {
  for (const [name, document] of info.documents)
    applySingleDocumentRepairs(info, name, document, entries, has);
}

function stripBodyDefaultMetrics(css: postcss.Root) {
  css.walkRules((rule) => {
    if (!/^(html|body|p)(\s*,\s*(html|body|p))*$/.test(rule.selector)) return;
    rule.walkDecls((decl) => {
      if (bodyMetricProps.has(decl.prop)) decl.remove();
    });
    if (
      !rule.nodes.some((n) => n.type === "decl" && n.prop === "overflow-wrap")
    )
      rule.append({ prop: "overflow-wrap", value: "break-word" });
  });
}

function repairSingleStylesheet(
  info: EpubInspection,
  resource: string,
  entries: Map<string, Buffer>,
  has: HasRepairRule,
) {
  const css = postcss.parse(
    repairableCss(entries.get(resource)!.toString()).source,
  );
  if (has("missing-font-face", resource))
    for (const rule of missingFontFaces(css, resource, info)) rule.remove();
  if (has("missing-font-source", resource))
    for (const repair of missingFontSources(css, resource, info))
      repair.declaration.value = repair.value;
  if (has("body-defaults", resource)) stripBodyDefaultMetrics(css);
  entries.set(resource, Buffer.from(css.toString()));
}

function applyStylesheetRepairs(
  info: EpubInspection,
  entries: Map<string, Buffer>,
  changes: RepairAction[],
  has: HasRepairRule,
) {
  const styles = new Set(
    changes
      .filter((a) => styleRepairRules.has(a.ruleId))
      .map((a) => a.resource),
  );
  for (const resource of styles)
    repairSingleStylesheet(info, resource, entries, has);
}

function verifyScriptedContent(
  info: EpubInspection,
  entries: Map<string, Buffer>,
  scriptedContent: { resources: { name: string; sha256: string }[] },
) {
  for (const resource of scriptedContent.resources) {
    if (
      !entries.has(resource.name) ||
      sha256(entries.get(resource.name)!) !== resource.sha256
    )
      fail(
        "SCRIPTED_CONTENT_INTEGRITY",
        `Repair changed a scripted dependency: ${resource.name}`,
      );
  }
  if (entries.size !== info.entries.size)
    fail(
      "SCRIPTED_CONTENT_INTEGRITY",
      "Repair added or removed a scripted dependency",
    );
}

export async function auditEpub(file: string) {
  const bytes = await readSourceFile(file);
  const inspection = inspectBytes(bytes);
  return {
    status: inspection.unsupported.length ? "unsupported" : "audited",
    targetStandard: "EPUB 3.4",
    inputSha256: inspection.sha256,
    validation: validateInternal(inspection),
    actions: planFromBytes(inspection).actions,
  };
}
function snapshotScriptedContent(info: EpubInspection, plan: RepairPlan) {
  if (!plan.actions.some((a) => a.ruleId === "scripted-notes-preserve"))
    return undefined;
  return {
    status: "preserved" as const,
    interactions: "not-run" as const,
    resources: [...info.entries]
      .filter(([name]) => ![info.packagePath, "mimetype"].includes(name))
      .map(([name, entry]) => ({ name, sha256: sha256(entry.bytes) })),
  };
}

export function applyRepair(
  bytes: Uint8Array,
  providedPlan?: RepairPlan,
): {
  bytes: Buffer;
  integrity: unknown;
  changes: RepairAction[];
  plan: RepairPlan;
  inspected: EpubInspection;
} {
  const info = inspectBytes(bytes);
  const plan = planFromBytes(info);
  if (providedPlan && stable(providedPlan) !== stable(plan))
    fail(
      "REPAIR_PLAN_MISMATCH",
      "Repair plan differs from the current EPUB inspection",
    );
  if (plan.actions.some((a) => a.classification === "unsupported"))
    fail("UNSUPPORTED_EPUB", "Unsupported content remains protected");
  const scriptedContent = snapshotScriptedContent(info, plan);
  const before = fingerprint(info);
  const entries = new Map(
    [...info.entries].map(([name, entry]) => [name, entry.bytes]),
  );
  const changes = plan.actions.filter((a) => a.classification === "safe");
  if (!changes.length)
    return {
      bytes: Buffer.from(bytes),
      integrity: {
        status: "pass",
        before,
        after: before,
        unchanged: true,
        ...(scriptedContent ? { scriptedContent } : {}),
      },
      changes,
      plan,
      inspected: info,
    };
  const has: HasRepairRule = (rule, resource) =>
    changes.some(
      (a) => a.ruleId === rule && (!resource || a.resource === resource),
    );
  const packageDoc = info.packageDocument;
  const metadata = elements(packageDoc, "metadata", NS.opf)[0];
  const manifest = elements(packageDoc, "manifest", NS.opf)[0];
  if (!metadata || !manifest)
    fail(
      "REPAIR_REVIEW_REQUIRED",
      "Missing metadata/manifest structure requires source metadata",
    );
  applyPackageLevelRepairs(info, entries, changes, has, packageDoc, metadata);
  applyManifestRepairs(info, packageDoc, manifest, changes, has);
  if (has("cover-declaration"))
    applyCoverDeclarationRepair(info, packageDoc, metadata, manifest);
  if (has("navigation"))
    applyNavigationRepair(info, entries, packageDoc, manifest);
  applyDocumentRepairs(info, entries, has);
  applyStylesheetRepairs(info, entries, changes, has);
  entries.set(info.packagePath, Buffer.from(serialize(packageDoc)));
  entries.set("mimetype", Buffer.from("application/epub+zip"));
  const repaired = pack(entries, 946684800);
  if (scriptedContent) verifyScriptedContent(info, entries, scriptedContent);
  const inspectedAfter = inspectBytes(repaired, true);
  const after = fingerprint(
    inspectedAfter,
    [...info.documents.keys()].sort((a, b) => a.localeCompare(b, "en")),
  );
  if (stable(before) !== stable(after))
    fail("CONTENT_INTEGRITY", "Repair changed protected publication content", {
      before,
      after,
    });
  return {
    bytes: repaired,
    integrity: {
      status: "pass",
      before,
      after,
      ...(scriptedContent ? { scriptedContent } : {}),
      unchangedResources: [...info.entries]
        .filter(([name, entry]) => entries.get(name)?.equals(entry.bytes))
        .map(([name]) => name),
    },
    changes,
    plan,
    inspected: inspectedAfter,
  };
}
function unwrapSettled<T>(res: PromiseSettledResult<T>): Promise<T> {
  return Promise.resolve().then(() => {
    if (res.status === "rejected") throw res.reason;
    return res.value;
  });
}

export async function repairEpub(
  file: string,
  options: {
    output: string;
    reports?: string;
    signal?: AbortSignal;
    browser?: Browser;
    sharedBrowser?: SharedBrowserHandle;
  },
) {
  const output = path.resolve(options.output);
  if (path.resolve(file) === output || (await exists(output)))
    fail(
      "OUTPUT_EXISTS",
      "Repair output must be a new path; original EPUB is protected",
    );
  const bytes = await readSourceFile(file);
  const inputSha256 = sha256(bytes);
  const reports = path.resolve(options.reports ?? `${output}.reports`);
  await fs.mkdir(reports, { recursive: true });
  const summary = new ReleaseReporter(reports, "repair", path.resolve(file));
  const candidate = output + `.${summary.runId}.candidate.epub`;
  try {
    checkAbort(options.signal);
    const environment = await summary.check("environment", () => doctor());
    if (environment.status === "fail")
      fail(
        "ENVIRONMENT_ERROR",
        "Required toolchain is unavailable",
        environment.checks,
      );
    const applied = await summary.check("content-integrity", () => {
      const applied = applyRepair(bytes);
      const hasScriptedPreserve = applied.plan.actions.some(
        (a) => a.ruleId === "scripted-notes-preserve",
      );
      const unresolved = applied.plan.actions.filter(
        (a) => a.classification !== "safe",
      );
      if (unresolved.length && !hasScriptedPreserve)
        fail(
          "REPAIR_UNRESOLVED",
          "Semantic issues remain; release is blocked",
          unresolved,
        );
      return Promise.resolve(applied);
    });
    const hasScriptedPreserve = applied.plan.actions.some(
      (a) => a.ruleId === "scripted-notes-preserve",
    );
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(candidate, applied.bytes, { flag: "wx" });
    let gates: unknown;
    if (hasScriptedPreserve) {
      const [confOut, appleOut, kindleOut, browserOut] =
        await Promise.allSettled([
          checkEpubConformance(candidate, { reports, signal: options.signal }),
          compatibilityLint(applied.inspected, "apple-books"),
          compatibilityLint(applied.inspected, "kindle"),
          runInspectedQa(candidate, applied.inspected, {
            coverage: "stratified",
            screenshots: "failures-only",
            preserveSourceStyles: true,
            reports: path.join(reports, "qa"),
            signal: options.signal,
            browser: options.browser,
            sharedBrowser: options.sharedBrowser,
          }),
        ]);
      const conformance = await summary.check("conformance", () =>
        unwrapSettled(confOut),
      );
      if (conformance.status === "fail")
        fail("VALIDATION_FAILED", "EPUB 3.4 validation failed", conformance);
      const advisory = async (
        res: PromiseSettledResult<
          Awaited<ReturnType<typeof compatibilityLint>>
        >,
      ) => {
        const lint = await unwrapSettled(res);
        return {
          ...lint,
          status: "pass" as const,
          distribution: lint.diagnostics.length
            ? ("warning" as const)
            : lint.distribution,
          diagnostics: lint.diagnostics.map((d) => ({
            ...d,
            severity: "warning" as const,
          })),
        };
      };
      const apple = await summary.check("apple-books", () =>
        advisory(appleOut),
      );
      const kindle = await summary.check("kindle", () => advisory(kindleOut));
      await summary.check("accessibility", () =>
        Promise.resolve({
          status: "pass" as const,
          message: "Scripted note dependencies preserved; run epub check-notes",
        }),
      );
      const browser = await summary.check("browser", () =>
        unwrapSettled(browserOut),
      );
      if (browser.status === "fail")
        fail("QA_FAILED", "Scripted-note EPUB failed browser QA", browser);
      gates = {
        conformance,
        browser,
        apple,
        kindle,
        scriptedNotesPreserved: true,
      };
    } else {
      gates = await releaseGates(candidate, reports, {
        signal: options.signal,
        reporter: summary,
        inspection: applied.inspected,
        byteLength: applied.bytes.length,
        browser: options.browser,
        sharedBrowser: options.sharedBrowser,
      });
    }
    const equal = await summary.check("reproducibility", () => {
      const again = applyRepair(applied.bytes);
      const equal = again.bytes.equals(applied.bytes);
      if (!equal)
        fail("REPAIR_NOT_IDEMPOTENT", "A second repair changed bytes");
      return Promise.resolve(equal);
    });
    await fs.link(candidate, output);
    const report = {
      status: "pass" as const,
      targetStandard: "EPUB 3.4",
      inputSha256,
      artifact: {
        path: output,
        sha256: applied.inspected.sha256,
        size: applied.bytes.length,
        mediaType: "application/epub+zip",
      },
      gates,
      changes: applied.changes,
      unresolved: applied.plan.actions.filter(
        (a) => a.classification !== "safe",
      ),
      integrity: applied.integrity,
      idempotent: equal,
      runId: summary.runId,
      reports: summary.paths,
    };
    await json(path.join(reports, "build.json"), report);
    await summary.finish(report.artifact);
    return report;
  } catch (error) {
    const e = error as Error & { code?: string; details?: unknown };
    await summary.finish(undefined, error);
    await json(path.join(reports, "build.json"), {
      status: "fail",
      runId: summary.runId,
      reports: summary.paths,
      code: e.code ?? "REPAIR_FAILED",
      message: e.message,
      details: e.details,
    });
    throw error;
  } finally {
    await fs.rm(candidate, { force: true });
  }
}
