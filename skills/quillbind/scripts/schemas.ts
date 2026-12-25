import {
  BIBLIOGRAPHY_RULES,
  DELIVERY_RULES,
  NAMING_RULES,
  ORGANIZATION_RULES,
} from "./rules.ts";
import { DEFAULT_WORK_KINDS } from "./tag-vocabulary.ts";

export function namingSchema() {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Quillbind naming.ts plan input",
    type: "object",
    additionalProperties: false,
    required: ["schemaVersion", "series", "coverage", "chronology", "books"],
    properties: {
      schemaVersion: { const: 1 },
      series: {
        type: "object",
        required: ["name", "edition", "evidence"],
        properties: {
          name: { type: "string" },
          edition: { type: "string" },
          evidence: { type: "array", items: { type: "string" } },
        },
      },
      coverage: {
        type: "object",
        required: ["mainComplete", "extrasComplete", "evidence"],
        properties: {
          mainComplete: { type: "boolean" },
          extrasComplete: { type: "boolean" },
          evidence: { type: "array", items: { type: "string" } },
        },
      },
      chronology: {
        type: ["object", "null"],
        description:
          "Optional {order: string[], evidence: string[]} or null when dates suffice.",
      },
      books: {
        type: "array",
        items: {
          type: "object",
          required: [
            "id",
            "edition",
            "kind",
            "originalTitle",
            "volumeTitle",
            "firstPublished",
            "source",
            "evidence",
            "official",
          ],
          properties: {
            id: { type: "string" },
            edition: { type: "string" },
            kind: { enum: NAMING_RULES.kinds },
            originalTitle: { type: "string" },
            volumeTitle: { type: ["string", "null"] },
            firstPublished: { type: ["string", "null"] },
            source: {
              type: ["object", "null"],
              properties: {
                path: { type: "string" },
                sha256: { type: "string" },
              },
            },
            evidence: { type: "array", items: { type: "string" } },
            official: {
              type: "object",
              required: ["unified", "subseries", "unavailableEvidence"],
            },
          },
        },
      },
    },
  };
}

export function tagsSchema(
  workKinds: Record<string, unknown> = DEFAULT_WORK_KINDS,
) {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Quillbind tags.ts audit inputs",
    type: "object",
    properties: {
      inventory: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "title", "tags"],
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
          },
        },
      },
      decisions: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "evidence"],
          properties: {
            id: { type: "string" },
            kind: { enum: Object.keys(workKinds) },
            add: { type: "array", items: { type: "string" } },
            remove: { type: "array", items: { type: "string" } },
            evidence: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
  };
}

export function deliveryAuditSchema() {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Quillbind delivery-audit.ts audit report input",
    type: "object",
    required: ["schemaVersion", "status", "items"],
    properties: {
      schemaVersion: { const: 1 },
      status: { enum: Object.keys(DELIVERY_RULES.statuses) },
      workflow: { type: "string" },
      actionsExecuted: {
        type: "array",
        items: {
          enum: [
            ...ORGANIZATION_RULES.actions.map((a) => a.action),
            ...Object.keys(ORGANIZATION_RULES.optInActions),
          ],
        },
      },
      explicitlyRequestedActions: {
        type: "array",
        items: { enum: Object.keys(ORGANIZATION_RULES.optInActions) },
      },
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            unitId: { type: "string" },
            format: { type: "string" },
            original: { type: "object" },
            final: { type: "object" },
            originalDisposition: {
              enum: Object.keys(DELIVERY_RULES.originalDispositions),
            },
            isbn: {
              type: "object",
              properties: {
                disposition: {
                  enum: Object.keys(BIBLIOGRAPHY_RULES.isbnDispositions),
                },
              },
            },
            editionClass: {
              enum: Object.keys(BIBLIOGRAPHY_RULES.editionClasses),
            },
            synopsis: {
              type: "object",
              properties: {
                origin: {
                  enum: [...BIBLIOGRAPHY_RULES.synopsisPolicy.allowedOrigins],
                },
                value: { type: "string" },
                sourceUrl: { type: "string" },
                lockPath: { type: "string" },
                sourceLanguage: { type: "string" },
                sourceScript: { type: "string" },
                script: { type: "string" },
                translated: { type: "boolean" },
                translationSource: { type: "string" },
                attemptedTargetSources: {
                  type: "array",
                  items: { type: "string" },
                },
                evidence: { type: "string" },
              },
            },
            pdfRoute: {
              enum: ["born-digital", "scanned-visual"],
              description:
                "PDF conversion route. Raw local OCR assembly is forbidden; scanned/hybrid PDFs must use scanned-visual with signed quillbind-pdf-verification evidence.",
            },
            hasTextLayer: { type: "boolean" },
            pdfImportReport: { type: "string" },
            pdfRepairReport: { type: "string" },
            pdfVerification: { type: "string" },
            verificationReport: { type: "string" },
            anthologyScreening: {
              type: "object",
              properties: {
                disposition: {
                  enum: Object.keys(ORGANIZATION_RULES.anthologyDispositions),
                },
              },
            },
            scriptConversion: { type: "object" },
            layoutConversion: { type: "object" },
            adScreening: {
              type: "object",
              properties: {
                status: { enum: ["pass", "fail"] },
                checkedTextFields: { type: "boolean" },
                checkedImages: { type: "boolean" },
                unresolvedTextAds: { type: "integer", minimum: 0 },
                unresolvedImageAds: { type: "integer", minimum: 0 },
                unresolvedMetadataPollution: { type: "integer", minimum: 0 },
                removedItems: { type: "array", items: { type: "string" } },
                contactSheet: { type: "string" },
              },
            },
            zhconvertLock: { type: "string" },
            catalogLock: { type: "string" },
            editionLock: { type: "string" },
            subtitleDisposition: {
              type: "object",
              required: ["disposition", "reason"],
              properties: {
                disposition: {
                  enum: Object.keys(BIBLIOGRAPHY_RULES.subtitleDispositions),
                },
                reason: { type: "string" },
                evidence: {
                  oneOf: [
                    { type: "string" },
                    { type: "array", items: { type: "string" } },
                  ],
                },
              },
            },
            series: {
              oneOf: [
                { type: "string" },
                {
                  type: "object",
                  properties: {
                    name: { type: "string" },
                    position: { type: ["string", "null"] },
                  },
                },
              ],
            },
            namingBasis: { enum: NAMING_RULES.bases },
            authorSphere: {
              enum: Object.keys(BIBLIOGRAPHY_RULES.authorNaming),
            },
            originalLanguage: { type: "string" },
            translators: {
              type: "array",
              items: {
                oneOf: [
                  { type: "string" },
                  {
                    type: "object",
                    required: ["name"],
                    properties: {
                      name: { type: "string" },
                      role: { const: "trl" },
                    },
                  },
                ],
              },
            },
            translatorDisposition: {
              type: "object",
              required: ["disposition"],
              properties: {
                disposition: {
                  enum: Object.keys(BIBLIOGRAPHY_RULES.translatorDispositions),
                },
                evidence: {
                  oneOf: [
                    { type: "string" },
                    { type: "array", items: { type: "string" } },
                  ],
                },
                reason: { type: "string" },
                attemptedSources: {
                  type: "array",
                  items: { type: "string" },
                },
              },
            },
            coverAudit: { type: "string" },
            coverQa: { type: "string" },
            coverCheck: {
              type: "object",
              properties: {
                disposition: {
                  enum: ["retained-low-res", "confirmed-authentic-cover"],
                },
                attemptedSources: {
                  type: "array",
                  items: { type: "string" },
                },
                reason: { type: "string" },
                visualReview: { type: "string" },
              },
            },
          },
        },
      },
    },
  };
}
