export interface NamingRules {
  scope: Record<string, string>;
  kinds: string[];
  bases: string[];
}

export interface IsbnDispositionRule {
  requiresIsbn: boolean;
  requiresAttemptedSources: boolean;
}

export interface EditionClassRule {
  requiresIdentification: boolean;
}

export interface AuthorNamingRule {
  target: string;
  exception: string;
}

export interface ChineseMetadataScriptRule {
  target: string;
  converter: string;
}

export interface SynopsisPolicyRule {
  allowedOrigins: readonly string[];
  forbidSelfAuthored: boolean;
  forbidRewrite: boolean;
  missingFallback: string;
  allowOriginalEditionTranslationWhenTargetMissing: boolean;
  allowedTransforms: readonly string[];
}

export interface CreditElementsRule {
  primaryAuthorElement: "dc:creator";
  primaryAuthorRoles: readonly string[];
  secondaryContributorElement: "dc:contributor";
  secondaryContributorRoles: readonly string[];
  roleEncoding: {
    epub3: {
      property: "role";
      scheme: "marc:relators";
    };
    epub2: {
      attribute: "opf:role";
    };
  };
  forbidTranslatorInCreator: boolean;
}

export interface TranslatorDispositionRule {
  requiresEvidence: boolean;
  requiresAttemptedSources: boolean;
}

export interface SubtitleDispositionRule {
  requiresReason: boolean;
}

export interface SubtitlePolicyRule {
  cjkSeparator: "：";
  latinSeparator: ": ";
  excludeSeries: boolean;
  excludedSubtitleKinds: readonly string[];
}

export interface BibliographyRules {
  isbnDispositions: Record<string, IsbnDispositionRule>;
  editionClasses: Record<string, EditionClassRule>;
  authorNaming: Record<string, AuthorNamingRule>;
  chineseMetadataScript: Record<string, ChineseMetadataScriptRule>;
  synopsisPolicy: SynopsisPolicyRule;
  creditElements: CreditElementsRule;
  translatorDispositions: Record<string, TranslatorDispositionRule>;
  subtitlePolicy: SubtitlePolicyRule;
  subtitleDispositions: Record<string, SubtitleDispositionRule>;
}

export interface DeliveryStatusRule {
  filesWritten: boolean;
}

export interface ProtectedSidecarRule {
  filename: string;
  inspection: string;
}

export interface DeliveryRules {
  statuses: Record<string, DeliveryStatusRule>;
  protectedSidecars: ProtectedSidecarRule[];
  originalDispositions: Record<string, string>;
}

export interface PdfFrontmatterRule {
  order: number;
  role: string;
  path: string;
  spinePosition: string;
  tocInclusion: string;
}

export interface ImageOperationRule {
  allowed: boolean;
}

export interface PdfRules {
  frontmatter: PdfFrontmatterRule[];
  imageOperations: Record<string, ImageOperationRule>;
  routes: readonly string[];
  forbidRawLocalOcrAssembly: boolean;
}

export interface BilingualTranslationRules {
  rules: Record<string, string>;
}

export interface ImageLayoutRule {
  scope: string;
}

export interface ImageLayoutRules {
  hazards: Record<string, ImageLayoutRule>;
}

export interface AdScreeningRules {
  textFields: readonly string[];
  imageChecks: readonly string[];
  removalPolicy: Record<string, string>;
  issueCodes: readonly string[];
}

export type OrganizationActionPolicy = "required" | "required-when-applicable";

export interface OrganizationActionRule {
  order: number;
  action: string;
  defaultPolicy: OrganizationActionPolicy;
}

export interface AnthologyScreeningRule {
  requiresEvidence: boolean;
  blocksCompleted: boolean;
}

export interface OrganizationRules {
  actions: OrganizationActionRule[];
  optInActions: Record<string, string>;
  anthologyDispositions: Record<string, AnthologyScreeningRule>;
}

export const NAMING_RULES: NamingRules = {
  scope: {
    "book-types": "all-series",
    "standalone-books": "keep-edition-title",
  },
  kinds: ["main", "side-story", "short-story-collection", "extra"],
  bases: ["official-unified", "official-subseries", "local-insertion"],
};

export const BIBLIOGRAPHY_RULES: BibliographyRules = {
  isbnDispositions: {
    retained: { requiresIsbn: true, requiresAttemptedSources: false },
    added: { requiresIsbn: true, requiresAttemptedSources: false },
    corrected: { requiresIsbn: true, requiresAttemptedSources: false },
    "skipped-format": { requiresIsbn: false, requiresAttemptedSources: false },
    unresolved: { requiresIsbn: false, requiresAttemptedSources: true },
    "out-of-scope": { requiresIsbn: false, requiresAttemptedSources: false },
  },
  editionClasses: {
    retail: { requiresIdentification: false },
    "self-made": { requiresIdentification: true },
    compilation: { requiresIdentification: true },
    doujin: { requiresIdentification: true },
    "scan-derived": { requiresIdentification: true },
  },
  authorNaming: {
    "chinese-sphere": { target: "zh-cn", exception: "foreign-pen-name" },
    japanese: { target: "ja", exception: "none" },
    other: { target: "en", exception: "none" },
  },
  chineseMetadataScript: {
    title: { target: "zh-cn", converter: "zhconvert:china" },
    description: { target: "zh-cn", converter: "zhconvert:china" },
    "chinese-sphere-author": { target: "zh-cn", converter: "zhconvert:china" },
  },
  synopsisPolicy: {
    allowedOrigins: [
      "embedded-opf",
      "catalog-lock",
      "edition-lock",
      "bookwalker-lock",
      "verified-upstream",
      "translated-from-original-lock",
      "none",
    ],
    forbidSelfAuthored: true,
    forbidRewrite: true,
    missingFallback: "leave-empty",
    allowOriginalEditionTranslationWhenTargetMissing: true,
    allowedTransforms: [
      "mechanical-clean",
      "zhconvert-china",
      "original-edition-translation-when-target-missing",
    ],
  },
  creditElements: {
    primaryAuthorElement: "dc:creator",
    primaryAuthorRoles: ["aut"],
    secondaryContributorElement: "dc:contributor",
    secondaryContributorRoles: ["trl", "ill", "edt", "ant", "art", "pht"],
    roleEncoding: {
      epub3: { property: "role", scheme: "marc:relators" },
      epub2: { attribute: "opf:role" },
    },
    forbidTranslatorInCreator: true,
  },
  translatorDispositions: {
    unresolved: { requiresEvidence: true, requiresAttemptedSources: true },
    "not-applicable": {
      requiresEvidence: true,
      requiresAttemptedSources: false,
    },
  },
  subtitlePolicy: {
    cjkSeparator: "：",
    latinSeparator: ": ",
    excludeSeries: true,
    excludedSubtitleKinds: [
      "marketing-or-obi",
      "series-or-collection",
      "award-or-edition-tag",
    ],
  },
  subtitleDispositions: {
    "marketing-or-obi": { requiresReason: true },
    "series-or-collection": { requiresReason: true },
    "variant-or-not-on-edition": { requiresReason: true },
  },
};

export const DELIVERY_RULES: DeliveryRules = {
  statuses: {
    partial: { filesWritten: false },
    completed: { filesWritten: true },
    blocked: { filesWritten: false },
  },
  protectedSidecars: [
    { filename: "metadata.db", inspection: "stat-only" },
    { filename: "metadata.opf", inspection: "sha256" },
    { filename: "cover.jpg", inspection: "sha256" },
  ],
  originalDispositions: {
    "deleted-after-verification": "replacement-workflows",
    "preserved-by-user": "explicit-override",
    "retained-manuscript-or-readonly": "non-replacement",
  },
};

export const PDF_RULES: PdfRules = {
  frontmatter: [
    {
      order: 1,
      role: "cover",
      path: "EPUB/cover.xhtml",
      spinePosition: "first",
      tocInclusion: "optional",
    },
    {
      order: 2,
      role: "titlepage",
      path: "EPUB/titlepage.xhtml",
      spinePosition: "after-cover",
      tocInclusion: "optional",
    },
    {
      order: 3,
      role: "colophon",
      path: "EPUB/colophon.xhtml",
      spinePosition: "after-titlepage",
      tocInclusion: "forbidden",
    },
    {
      order: 4,
      role: "toc",
      path: "EPUB/toc.xhtml",
      spinePosition: "after-colophon",
      tocInclusion: "landmarks-only",
    },
  ],
  imageOperations: {
    deskew: { allowed: true },
    dewarp: { allowed: true },
    denoise: { allowed: true },
    deblur: { allowed: true },
    "super-resolution": { allowed: true },
    "background-clean": { allowed: true },
    "generative-redraw": { allowed: false },
    "content-alteration": { allowed: false },
    "style-transfer": { allowed: false },
    "text-hallucination": { allowed: false },
  },
  routes: ["born-digital", "scanned-visual"],
  forbidRawLocalOcrAssembly: true,
};

export const BILINGUAL_TRANSLATION_RULES: BilingualTranslationRules = {
  rules: {
    "external-api-key": "forbidden",
    "default-mode": "bilingual",
    "plan-classification": "coordinator-reviewed",
    "shard-execution": "worker-subagent",
    "independent-verification": "verifier-required",
    "bilingual-css": "lint-compliant",
  },
};

export const IMAGE_LAYOUT_RULES: ImageLayoutRules = {
  hazards: {
    IMAGE_CONTAINER_FLEX_GRID: { scope: "static-css" },
    IMAGE_CONTAINER_VIEWPORT_HEIGHT: { scope: "static-css" },
    IMAGE_ROTATION_TRANSFORM: { scope: "static-css" },
    IMAGE_PLATFORM_SCRIPT: { scope: "static-script" },
    QA_IMAGE_OVERLAP: { scope: "browser-paginated" },
    QA_IMAGE_CLIP: { scope: "browser-paginated" },
  },
};

export const AD_SCREENING_RULES: AdScreeningRules = {
  textFields: [
    "opf:dc:contributor",
    "opf:dc:publisher",
    "opf:dc:description",
    "xhtml:body",
    "nav:toc",
    "ncx:navMap",
  ],
  imageChecks: ["promo-filename", "ad-page-reference", "qr-ocr-vision"],
  removalPolicy: {
    "third-party-ads": "remove-cleanly-from-manifest-spine-and-nav",
    "story-illustrations": "preserve-all-canonical-illustrations",
  },
  issueCodes: [
    "AD_SCREENING_INVALID",
    "AD_UNRESOLVED_TEXT",
    "AD_UNRESOLVED_IMAGE",
    "AD_UNRESOLVED_METADATA",
  ],
};

export const ORGANIZATION_RULES: OrganizationRules = {
  actions: [
    { order: 1, action: "snapshot-and-triage", defaultPolicy: "required" },
    {
      order: 2,
      action: "split-anthologies",
      defaultPolicy: "required-when-applicable",
    },
    {
      order: 3,
      action: "convert-formats",
      defaultPolicy: "required-when-applicable",
    },
    {
      order: 4,
      action: "inspect-and-repair",
      defaultPolicy: "required-when-applicable",
    },
    {
      order: 5,
      action: "convert-traditional-to-simplified",
      defaultPolicy: "required-when-applicable",
    },
    {
      order: 6,
      action: "convert-vertical-to-horizontal",
      defaultPolicy: "required-when-applicable",
    },
    { order: 7, action: "supplement-bibliography", defaultPolicy: "required" },
    { order: 8, action: "clean-ratings", defaultPolicy: "required" },
    { order: 9, action: "align-tags", defaultPolicy: "required" },
    { order: 10, action: "normalize-series", defaultPolicy: "required" },
    {
      order: 11,
      action: "check-and-adopt-covers",
      defaultPolicy: "required-when-applicable",
    },
    { order: 12, action: "standardize-naming", defaultPolicy: "required" },
    {
      order: 13,
      action: "validate-audit-and-cleanup",
      defaultPolicy: "required",
    },
  ],
  optInActions: {
    "non-china-zhconvert": "opt-in-only",
    "bilingual-translation": "opt-in-only",
    "execute-note-scripts": "opt-in-only",
    "markdown-or-novel-authoring": "opt-in-only",
    "pdf-ocr-inplace-repair": "opt-in-only",
    "preserve-originals": "opt-in-only",
  },
  anthologyDispositions: {
    "single-volume": { requiresEvidence: true, blocksCompleted: false },
    "split-completed": { requiresEvidence: true, blocksCompleted: false },
    "preserved-by-user": { requiresEvidence: true, blocksCompleted: false },
    "blocked-unsplittable": { requiresEvidence: true, blocksCompleted: true },
    "not-applicable": { requiresEvidence: false, blocksCompleted: false },
  },
};
