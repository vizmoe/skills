import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  openMetadata,
  metadataFormat,
  deliverMetadata,
  children,
  type MetadataFile,
  type MetadataFormat,
} from "./metadata-file.js";
import { patchZip } from "./zip-patch.js";
import { coverImage, type CoverImage } from "./cover-image.js";
import {
  coverClaims,
  epubCover,
  inspectCoverDeclarations,
  type CoverDeclarationReport,
} from "./cover-epub.js";
import {
  inspectCoverQuality,
  type CoverQualityReport,
} from "./cover-quality.js";
import { coverQa } from "./cover-qa.js";
import { encodePage, jxlTools } from "./manga-jxl.js";
import { boundedRead, mangaLimits } from "./manga-sources.js";
import { attr, elements, serialize } from "./xml.js";
import { readSourceFile } from "./files.js";
import { sha256 } from "./hash.js";
import { stable } from "./json.js";
import { fail } from "./errors.js";

const review = z.string().trim().min(1);
const planSchema = z
  .object({
    schemaVersion: z.literal(1),
    operation: z.literal("cover"),
    format: z.enum(["epub", "cbz"]),
    sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
    metadataSha256: z.string().regex(/^[a-f0-9]{64}$/),
    modified: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
      .refine(
        (value) =>
          !Number.isNaN(Date.parse(value)) &&
          new Date(value).toISOString().replace(".000Z", "Z") === value,
      ),
    inventory: z.unknown(),
    image: z.unknown(),
    target: z
      .object({ image: z.string().nullable(), document: z.string().nullable() })
      .strict(),
    pageOrder: z.array(z.string()),
    evidence: z
      .object({
        source: review,
        edition: review,
        visual: review,
        reason: review,
        pageOrder: review.nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type CoverPlan = z.infer<typeof planSchema>;
interface CoverAuditFinding {
  scope: "package" | "existing" | "candidate";
  code: string;
  severity: "error" | "warning";
  message: string;
}

async function inspectExistingCoverQuality(
  file: MetadataFile,
  format: MetadataFormat,
  declarations: CoverDeclarationReport | null,
): Promise<CoverQualityReport | null> {
  if (format !== "epub" || !declarations?.primaryImagePath) return null;
  const entry = file.entries.get(declarations.primaryImagePath);
  if (!entry) return null;
  try {
    return await inspectCoverQuality(entry.bytes);
  } catch {
    return null;
  }
}

export async function auditCover(
  bytes: Buffer,
  format: MetadataFormat,
  options: { image?: Buffer; modified?: string } = {},
): Promise<CoverPlan> {
  const file = openMetadata(bytes, format),
    claims =
      format === "epub" ? coverClaims(bytes) : { images: [], documents: [] },
    declarations = format === "epub" ? inspectCoverDeclarations(bytes) : null,
    existingQuality = await inspectExistingCoverQuality(
      file,
      format,
      declarations,
    ),
    candidateQuality = options.image
      ? await inspectCoverQuality(options.image)
      : null;
  const findings: CoverAuditFinding[] = [
    ...(declarations?.findings.map((f) => ({
      scope: "package" as const,
      ...f,
    })) ?? []),
    ...(existingQuality?.findings.map((f) => ({
      scope: "existing" as const,
      ...f,
    })) ?? []),
    ...(candidateQuality?.findings.map((f) => ({
      scope: "candidate" as const,
      ...f,
    })) ?? []),
  ];
  return {
    schemaVersion: 1,
    operation: "cover",
    format,
    sourceSha256: sha256(bytes),
    metadataSha256: sha256(file.entries.get(file.location)!.bytes),
    modified:
      options.modified ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    inventory: {
      claims,
      ...(declarations ? { declarations } : {}),
      quality: {
        existing: existingQuality,
        candidate: candidateQuality,
      },
      findings,
      members: [...file.entries].map(([name, entry]) => ({
        name,
        sha256: sha256(entry.bytes),
        bytes: entry.bytes.length,
      })),
    },
    image: options.image ? await coverImage(options.image) : null,
    target: {
      image:
        claims.images.length === 1 &&
        !claims.images[0].startsWith("missing-id:")
          ? claims.images[0]
          : null,
      document: claims.documents.length === 1 ? claims.documents[0] : null,
    },
    pageOrder: [],
    evidence: null,
  };
}
interface CoverEdits {
  replacements: Map<string, Buffer>;
  additions: Map<string, Buffer>;
  imagePath: string;
  documentPath: string | null;
}

type CoverConversion = Awaited<ReturnType<typeof encodePage>>["evidence"];

async function validateCoverPlan(bytes: Buffer, image: Buffer, value: unknown) {
  const parsed = planSchema.safeParse(value);
  if (!parsed.success)
    fail("COVER_PLAN", "Invalid cover plan", parsed.error.issues);
  const plan = parsed.data;
  if (sha256(bytes) !== plan.sourceSha256)
    fail("COVER_STALE", "Source hash differs from the cover plan");
  if (!plan.evidence)
    fail(
      "COVER_REVIEW",
      "Cover source, edition and visual review evidence are required",
    );
  const actual = await auditCover(bytes, plan.format, {
    image,
    modified: plan.modified,
  });
  const details = await coverImage(image);
  if (stable(actual.image) !== stable(plan.image))
    fail(
      "COVER_STALE",
      "Candidate image hash or dimensions differ from the plan",
    );
  if (
    actual.metadataSha256 !== plan.metadataSha256 ||
    stable(actual.inventory) !== stable(plan.inventory)
  )
    fail("COVER_STALE", "Cover inventory must not be edited");
  return { plan, details };
}

function matchesCbzRasterExtension(mediaType: string, extension: string) {
  const isJpeg =
    mediaType === "image/jpeg" &&
    (extension === ".jpg" || extension === ".jpeg");
  const isPng = mediaType === "image/png" && extension === ".png";
  return isJpeg || isPng;
}

async function prepareCbzCoverPayload(
  image: Buffer,
  details: CoverImage,
  extension: string,
  signal?: AbortSignal,
): Promise<{ payload: Buffer; conversion: CoverConversion | null }> {
  if (extension !== ".jxl") {
    if (!matchesCbzRasterExtension(details.mediaType, extension))
      fail(
        "COVER_FORMAT",
        "Selected page format differs from the original cover; supply matching JPEG/PNG or select an existing JXL page",
      );
    return { payload: image, conversion: null };
  }
  const temporary = await fs.mkdtemp(
    path.join(os.tmpdir(), "quillbind-cover-"),
  );
  try {
    const encoded = await encodePage(
      { name: `cover${details.extension}`, bytes: image },
      temporary,
      await jxlTools(signal),
      signal,
    );
    return { payload: encoded.bytes, conversion: encoded.evidence };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

function ensureCbzPagesElement(file: MetadataFile) {
  let mapping = elements(file.document, "Pages")[0];
  if (mapping) return mapping;
  mapping = file.document.createElement("Pages");
  const after = children(file.metadata).find((node) =>
    ["CommunityRating", "MainCharacterOrTeam", "Review"].includes(
      node.localName ?? "",
    ),
  );
  file.metadata.insertBefore(mapping, after ?? null);
  return mapping;
}

function updateCbzCoverMapping(
  file: MetadataFile,
  pageCountTotal: number,
  selected: number,
  details: CoverImage,
  payloadLength: number,
) {
  const pageCount = elements(file.document, "PageCount")[0]?.textContent;
  if (pageCount && Number(pageCount) !== pageCountTotal)
    fail(
      "COVER_ORDER",
      "ComicInfo PageCount conflicts with the image inventory",
    );
  const mapping = ensureCbzPagesElement(file);
  const seen = new Set<number>();
  for (const node of elements(mapping, "Page")) {
    const raw = attr(node, "Image");
    const index = Number(raw);
    if (!/^\d+$/.test(raw) || index >= pageCountTotal || seen.has(index))
      fail("COVER_ORDER", "ComicInfo page mapping is invalid or duplicated");
    seen.add(index);
    const types = attr(node, "Type")
      .split(/\s+/)
      .filter((type) => type && type !== "FrontCover");
    if (types.length) node.setAttribute("Type", types.join(" "));
    else node.removeAttribute("Type");
  }
  let node = elements(mapping, "Page").find(
    (entry) => Number(attr(entry, "Image")) === selected,
  );
  if (!node) {
    node = file.document.createElement("Page");
    node.setAttribute("Image", String(selected));
    mapping.appendChild(node);
  }
  node.setAttribute(
    "Type",
    [...attr(node, "Type").split(/\s+/).filter(Boolean), "FrontCover"].join(
      " ",
    ),
  );
  node.setAttribute("ImageWidth", String(details.width));
  node.setAttribute("ImageHeight", String(details.height));
  node.setAttribute("ImageSize", String(payloadLength));
}

async function applyCbzCover(
  file: MetadataFile,
  image: Buffer,
  details: CoverImage,
  plan: CoverPlan,
  signal?: AbortSignal,
): Promise<{ edits: CoverEdits; conversion: CoverConversion | null }> {
  const pages = [...file.entries.keys()].filter((name) =>
    /\.(?:jpe?g|png|gif|webp|tiff?|avif|jxl)$/i.test(name),
  );
  if (
    plan.target.document !== null ||
    !plan.target.image ||
    !pages.includes(plan.target.image) ||
    !plan.evidence?.pageOrder
  )
    fail(
      "COVER_PAGE",
      "Select an explicit CBZ cover page and record reviewed display order",
    );
  if (
    new Set(plan.pageOrder).size !== pages.length ||
    plan.pageOrder.length !== pages.length ||
    pages.some((name) => !plan.pageOrder.includes(name))
  )
    fail(
      "COVER_ORDER",
      "Reviewed page order must contain every image exactly once",
    );
  const selected = plan.pageOrder.indexOf(plan.target.image);
  const extension = path.extname(plan.target.image).toLowerCase();
  const { payload, conversion } = await prepareCbzCoverPayload(
    image,
    details,
    extension,
    signal,
  );
  updateCbzCoverMapping(file, pages.length, selected, details, payload.length);
  return {
    conversion,
    edits: {
      imagePath: plan.target.image,
      documentPath: null,
      replacements: new Map([
        [plan.target.image, payload],
        [file.location, Buffer.from(serialize(file.document))],
      ]),
      additions: new Map(),
    },
  };
}

function verifyCoverReadback(
  output: Buffer,
  plan: CoverPlan,
  edits: CoverEdits,
) {
  const readback = openMetadata(output, plan.format);
  for (const [name, content] of [...edits.replacements, ...edits.additions]) {
    if (!readback.entries.get(name)?.bytes.equals(content))
      fail("COVER_READBACK", `Cover readback failed: ${name}`);
  }
  if (plan.format !== "epub") return;
  const claims = coverClaims(output);
  const declarations = inspectCoverDeclarations(output);
  if (
    stable(claims.images) !== stable([edits.imagePath]) ||
    stable(claims.documents) !== stable([edits.documentPath]) ||
    !declarations.dualDeclared
  )
    fail(
      "COVER_READBACK",
      "Cover declarations do not select the adopted image and page with dual cover declaration parity",
    );
}

export async function applyCover(
  bytes: Buffer,
  image: Buffer,
  value: unknown,
  signal?: AbortSignal,
) {
  const { plan, details } = await validateCoverPlan(bytes, image, value);
  const file = openMetadata(bytes, plan.format);
  let edits: CoverEdits;
  let conversion: CoverConversion | null = null;
  if (plan.format === "epub") {
    if (plan.pageOrder.length) fail("COVER_PLAN", "pageOrder is only for CBZ");
    edits = epubCover(bytes, image, details, plan.target, plan.modified);
  } else {
    ({ edits, conversion } = await applyCbzCover(
      file,
      image,
      details,
      plan,
      signal,
    ));
  }
  const output = patchZip(bytes, edits.replacements, edits.additions);
  verifyCoverReadback(output, plan, edits);
  const changedMembers = [
    ...edits.replacements.keys(),
    ...edits.additions.keys(),
  ];
  const preserved = [...file.entries]
    .filter(([name]) => !changedMembers.includes(name))
    .map(([name, entry]) => ({ name, sha256: sha256(entry.bytes) }));
  return {
    bytes: output,
    report: {
      format: plan.format,
      sourceSha256: plan.sourceSha256,
      image: details,
      imagePath: edits.imagePath,
      documentPath: edits.documentPath,
      changedMembers,
      preserved,
      evidence: plan.evidence,
      pageOrder: plan.pageOrder,
      conversion,
    },
  };
}
export async function auditFileCover(
  file: string,
  options: { image?: string; output?: string } = {},
) {
  const plan = await auditCover(
    await readSourceFile(file),
    metadataFormat(file),
    {
      image: options.image
        ? await boundedRead(options.image, mangaLimits.pageBytes)
        : undefined,
    },
  );
  if (options.output)
    await fs.writeFile(options.output, stable(plan), { flag: "wx" });
  return plan;
}
export async function adoptCover(
  file: string,
  options: {
    image: string;
    plan: unknown;
    output: string;
    signal?: AbortSignal;
  },
) {
  const bytes = await readSourceFile(file),
    image = await boundedRead(options.image, mangaLimits.pageBytes),
    result = await applyCover(bytes, image, options.plan, options.signal),
    format = metadataFormat(file);
  if (format !== result.report.format)
    fail("COVER_FORMAT", "Source extension and cover plan format differ");
  const delivered = await deliverMetadata(file, {
    ...options,
    ...result,
    format,
    sourceSha256: sha256(bytes),
    verify: async (candidate, reports) =>
      coverQa(
        candidate,
        result.report,
        path.join(reports, "cover"),
        options.signal,
      ),
  });
  return { ...delivered, verification: delivered.verification! };
}
