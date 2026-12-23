import { afterEach, expect, it } from "vitest";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { runAce } from "../packages/core/src/ace.js";
import { repoRoot } from "../packages/core/src/runtime.js";
import { pack } from "../packages/core/src/zip.js";

interface ParsedSmilRef {
  src: string;
  full: string;
  epubType: string | undefined;
}

interface ParsedSpineItem {
  relpath: string;
  filepath: string;
  title: string;
  url: string;
  targetIDs: Array<{
    id: string;
    epubType: string | undefined;
    role: string | undefined;
  }>;
  mediaOverlay?: {
    smilRelPath: string;
    smilFilePath: string;
    smilRefs: ParsedSmilRef[];
  };
  notInReadingOrder?: boolean;
}

interface ParsedEpub {
  version?: string;
  opfLang?: string;
  contentDocs: ParsedSpineItem[];
  navDoc?: {
    src: string;
    relpath: string;
    filepath: string;
    tocHrefs?: string[];
  };
  hasGuide?: boolean;
  hasBindings?: boolean;
  hasManifestFallbacks?: boolean;
  hasSVGContentDocuments?: boolean;
}

interface EpubParserCtor {
  new (): { parse(epubDir: string): Promise<ParsedEpub> };
}

const coreRequire = createRequire(
  path.join(repoRoot, "packages/core/package.json"),
);
const aceCoreRequire = createRequire(
  coreRequire.resolve("@daisy/ace-core/package.json"),
);
const epubParse = aceCoreRequire("@daisy/epub-utils/lib/epub-parse.js") as {
  EpubParser: EpubParserCtor;
};

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

interface FixtureOptions {
  imageCount: number;
  spineCount: number;
  navInSpine?: boolean;
  navProperties?: string;
  withMediaOverlay?: boolean;
  withFallback?: boolean;
  withSvgSpineItem?: boolean;
  withDuplicateId?: boolean;
}

async function createUnpackedEpub(options: FixtureOptions): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "quillbind-ace-parse-"));
  roots.push(root);
  const ops = path.join(root, "OEBPS");
  await fs.mkdir(path.join(root, "META-INF"), { recursive: true });
  await fs.mkdir(path.join(ops, "text"), { recursive: true });

  await fs.writeFile(
    path.join(root, "META-INF/container.xml"),
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
  );

  const manifestLines: string[] = [];
  const spineLines: string[] = [];
  const navEntries: string[] = [];

  const navProps = options.navProperties ?? "nav";
  manifestLines.push(
    `<item id="nav" href="nav%20doc.xhtml" media-type="application/xhtml+xml" properties="${navProps}"/>`,
  );
  if (options.navInSpine) {
    spineLines.push('<itemref idref="nav"/>');
  }

  for (let i = 1; i <= options.spineCount; i += 1) {
    const id = `ch-${i}`;
    const href = `text/ch-${i}.xhtml`;
    const moAttr =
      options.withMediaOverlay && i === 1 ? ' media-overlay="mo-1"' : "";
    manifestLines.push(
      `<item id="${id}" href="${href}" media-type="application/xhtml+xml"${moAttr}/>`,
    );
    if (options.withDuplicateId && i === 1) {
      manifestLines.push(
        `<item id="${id}" href="text/shadow-ch-1.xhtml" media-type="application/xhtml+xml"/>`,
      );
    }
    spineLines.push(`<itemref idref="${id}"/>`);
    navEntries.push(`<li><a href="${href}#sec-${i}">Chapter ${i}</a></li>`);
    await fs.writeFile(
      path.join(ops, href),
      `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en" lang="en">
  <head><title>Chapter ${i}</title></head>
  <body><section id="sec-${i}" epub:type="chapter" role="doc-chapter"><h1>Chapter ${i}</h1><p>Body ${i}.</p></section></body>
</html>`,
    );
  }

  if (options.withMediaOverlay) {
    manifestLines.push(
      '<item id="mo-1" href="text/ch-1.smil" media-type="application/smil+xml"/>',
    );
    await fs.writeFile(
      path.join(ops, "text/ch-1.smil"),
      `<?xml version="1.0" encoding="UTF-8"?>
<smil xmlns="http://www.w3.org/ns/SMIL" xmlns:epub="http://www.idpf.org/2007/ops" version="3.0">
  <body><par epub:type="bodymatter"><text src="ch-1.xhtml#sec-1"/></par></body>
</smil>`,
    );
  }

  if (options.withSvgSpineItem) {
    manifestLines.push(
      '<item id="svg-page" href="text/plate.svg" media-type="image/svg+xml"/>',
    );
    spineLines.push('<itemref idref="svg-page"/>');
  }

  for (let i = 1; i <= options.imageCount; i += 1) {
    const fallback = options.withFallback && i === 1 ? ' fallback="ch-1"' : "";
    manifestLines.push(
      `<item id="img-${i}" href="images/g-${i}.jpeg" media-type="image/jpeg"${fallback}/>`,
    );
  }

  await fs.writeFile(
    path.join(ops, "nav doc.xhtml"),
    `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en" lang="en">
  <head><title>Contents</title></head>
  <body><nav epub:type="toc"><ol>${navEntries.join("")}</ol></nav></body>
</html>`,
  );

  await fs.writeFile(
    path.join(ops, "package.opf"),
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="en">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:11111111-2222-3333-4444-555555555555</dc:identifier>
    <dc:title>Synthetic Large Manifest</dc:title>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
  </metadata>
  <manifest>
    ${manifestLines.join("\n    ")}
  </manifest>
  <spine>
    ${spineLines.join("\n    ")}
  </spine>
</package>`,
  );

  return root;
}

it("preserves EpubParser spine, nav, media-overlay, SVG, and fallback semantics", async () => {
  const dir = await createUnpackedEpub({
    imageCount: 25,
    spineCount: 3,
    navInSpine: false,
    navProperties: "  scripted\tnav\nmathml ",
    withMediaOverlay: true,
    withFallback: true,
    withSvgSpineItem: true,
    withDuplicateId: true,
  });
  const parsed = await new epubParse.EpubParser().parse(dir);

  expect(parsed.version).toBe("3.0");
  expect(parsed.opfLang).toBe("en");
  expect(parsed.hasManifestFallbacks).toBe(true);
  expect(parsed.hasSVGContentDocuments).toBe(true);
  expect(parsed.navDoc?.relpath).toBe("nav doc.xhtml");
  expect(parsed.navDoc?.tocHrefs).toEqual([
    "text/ch-1.xhtml#sec-1",
    "text/ch-2.xhtml#sec-2",
    "text/ch-3.xhtml#sec-3",
  ]);
  expect(parsed.contentDocs).toHaveLength(4);
  expect(parsed.contentDocs.slice(0, 3).map((d) => d.relpath)).toEqual([
    "text/ch-1.xhtml",
    "text/ch-2.xhtml",
    "text/ch-3.xhtml",
  ]);
  expect(parsed.contentDocs[0]?.mediaOverlay?.smilRelPath).toBe(
    "text/ch-1.smil",
  );
  expect(parsed.contentDocs[0]?.mediaOverlay?.smilRefs).toHaveLength(1);
  expect(parsed.contentDocs[0]?.mediaOverlay?.smilRefs[0]?.src).toBe(
    "ch-1.xhtml#sec-1",
  );
  expect(parsed.contentDocs[3]?.relpath).toBe("nav doc.xhtml");
  expect(parsed.contentDocs[3]?.notInReadingOrder).toBe(true);

  const inSpineDir = await createUnpackedEpub({
    imageCount: 10,
    spineCount: 2,
    navInSpine: true,
    withFallback: false,
  });
  const inSpineParsed = await new epubParse.EpubParser().parse(inSpineDir);
  expect(inSpineParsed.hasManifestFallbacks).toBe(false);
  expect(inSpineParsed.contentDocs).toHaveLength(3);
  expect(inSpineParsed.contentDocs[0]?.relpath).toBe("nav doc.xhtml");
  expect(inSpineParsed.contentDocs[0]?.notInReadingOrder).toBeUndefined();
});

it("parses a 7,000-item manifest without O(N^2) XPath degradation", async () => {
  const dir = await createUnpackedEpub({
    imageCount: 7000,
    spineCount: 15,
    navInSpine: false,
    withFallback: false,
  });
  const started = performance.now();
  const parsed = await new epubParse.EpubParser().parse(dir);
  const elapsedMs = performance.now() - started;

  expect(parsed.contentDocs).toHaveLength(16);
  expect(parsed.navDoc?.relpath).toBe("nav doc.xhtml");
  expect(parsed.hasManifestFallbacks).toBe(false);
  expect(elapsedMs).toBeLessThan(2000);
}, 15000);

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

async function createLargeManifestEpubFile(
  missingAlt: boolean,
): Promise<{ dir: string; epubPath: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "quillbind-ace-e2e-"));
  roots.push(dir);
  const entries = new Map<string, Buffer>();
  entries.set("mimetype", Buffer.from("application/epub+zip"));
  entries.set(
    "META-INF/container.xml",
    Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`),
  );
  entries.set("OEBPS/images/g-1.png", ONE_PIXEL_PNG);

  const manifest: string[] = [
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
  ];
  const spine: string[] = [];
  const toc: string[] = [];

  for (let i = 1; i <= 15; i += 1) {
    manifest.push(
      `<item id="ch-${i}" href="text/ch-${i}.xhtml" media-type="application/xhtml+xml"/>`,
    );
    spine.push(`<itemref idref="ch-${i}"/>`);
    toc.push(`<li><a href="text/ch-${i}.xhtml">Chapter ${i}</a></li>`);
    const imgTag =
      i === 1 && missingAlt
        ? '<img src="../images/g-1.png"/>'
        : '<img src="../images/g-1.png" alt="glyph 1"/>';
    entries.set(
      `OEBPS/text/ch-${i}.xhtml`,
      Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en" lang="en">
  <head><title>Chapter ${i}</title></head>
  <body><main><h1>Chapter ${i}</h1><p>Glyph ${imgTag}.</p></main></body>
</html>`),
    );
  }
  for (let i = 1; i <= 7000; i += 1) {
    manifest.push(
      `<item id="img-${i}" href="images/g-1.png" media-type="image/png"/>`,
    );
  }

  entries.set(
    "OEBPS/nav.xhtml",
    Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="en" lang="en">
  <head><title>Table of Contents</title></head>
  <body><nav epub:type="toc" role="doc-toc"><h1>Contents</h1><ol>${toc.join("")}</ol></nav></body>
</html>`),
  );
  entries.set(
    "OEBPS/package.opf",
    Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="en">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:11111111-2222-3333-4444-555555555555</dc:identifier>
    <dc:title>Large Manifest Synthetic Test</dc:title>
    <dc:language>en</dc:language>
    <meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
    <meta property="schema:accessMode">textual</meta>
    <meta property="schema:accessModeSufficient">textual</meta>
    <meta property="schema:accessibilityFeature">tableOfContents</meta>
    <meta property="schema:accessibilityHazard">none</meta>
    <meta property="schema:accessibilitySummary">Synthetic test fixture.</meta>
  </metadata>
  <manifest>${manifest.join("\n")}</manifest>
  <spine>${spine.join("\n")}</spine>
</package>`),
  );

  const epubPath = path.join(dir, missingAlt ? "bad.epub" : "valid.epub");
  await fs.writeFile(epubPath, pack(entries, 946684800));
  return { dir, epubPath };
}

it("runs DAISY Ace end-to-end on a 7,000-manifest-item EPUB without weakening violation checks", async () => {
  const valid = await createLargeManifestEpubFile(false);
  const validStarted = performance.now();
  const validResult = await runAce(
    valid.epubPath,
    path.join(valid.dir, "reports-valid"),
  );
  expect(performance.now() - validStarted).toBeLessThan(30_000);
  expect(validResult).toMatchObject({
    status: "pass",
    exitCode: 0,
    failures: 0,
  });

  const invalid = await createLargeManifestEpubFile(true);
  const invalidResult = await runAce(
    invalid.epubPath,
    path.join(invalid.dir, "reports-invalid"),
  );
  expect(invalidResult.status).toBe("fail");
  expect(invalidResult.failures).toBeGreaterThan(0);
}, 60_000);
