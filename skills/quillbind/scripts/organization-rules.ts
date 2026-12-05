import fs from "node:fs/promises";
import path from "node:path";
import {
  checkRule,
  defaultReferencesDir,
  parseMarkdownSectionTables,
  singleCode,
} from "./rule-table.ts";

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

const EXPECTED_ORGANIZATION_ACTIONS: ReadonlyArray<{
  action: string;
  defaultPolicy: OrganizationActionPolicy;
}> = [
  { action: "snapshot-and-triage", defaultPolicy: "required" },
  { action: "split-anthologies", defaultPolicy: "required-when-applicable" },
  { action: "convert-formats", defaultPolicy: "required-when-applicable" },
  { action: "inspect-and-repair", defaultPolicy: "required-when-applicable" },
  {
    action: "convert-traditional-to-simplified",
    defaultPolicy: "required-when-applicable",
  },
  {
    action: "convert-vertical-to-horizontal",
    defaultPolicy: "required-when-applicable",
  },
  { action: "supplement-bibliography", defaultPolicy: "required" },
  { action: "clean-ratings", defaultPolicy: "required" },
  { action: "align-tags", defaultPolicy: "required" },
  { action: "normalize-series", defaultPolicy: "required" },
  {
    action: "check-and-adopt-covers",
    defaultPolicy: "required-when-applicable",
  },
  { action: "standardize-naming", defaultPolicy: "required" },
  { action: "validate-audit-and-cleanup", defaultPolicy: "required" },
];

const EXPECTED_OPT_IN_ACTIONS: readonly string[] = [
  "non-china-zhconvert",
  "bilingual-translation",
  "execute-note-scripts",
  "markdown-or-novel-authoring",
  "pdf-ocr-inplace-repair",
  "preserve-originals",
];

const EXPECTED_ANTHOLOGY_DISPOSITIONS: Readonly<
  Record<string, AnthologyScreeningRule>
> = {
  "single-volume": { requiresEvidence: true, blocksCompleted: false },
  "split-completed": { requiresEvidence: true, blocksCompleted: false },
  "preserved-by-user": { requiresEvidence: true, blocksCompleted: false },
  "blocked-unsplittable": { requiresEvidence: true, blocksCompleted: true },
  "not-applicable": { requiresEvidence: false, blocksCompleted: false },
};

export async function readOrganizationRules(
  referencesDir: string = defaultReferencesDir,
): Promise<OrganizationRules> {
  const content = await fs.readFile(
    path.join(referencesDir, "organization.md"),
    "utf8",
  );

  const actionRows = parseMarkdownSectionTables(
    content,
    "Organization actions",
  );
  const actions: OrganizationActionRule[] = [];
  const seenActions = new Set<string>();
  for (const row of actionRows) {
    const order = Number(singleCode(row["Order"], "Order"));
    checkRule(
      Number.isInteger(order) && order === actions.length + 1,
      `Organization actions must have sequential integer order starting at 1, got: ${row["Order"]}`,
    );
    const action = singleCode(row["Action"], "Action");
    checkRule(
      !seenActions.has(action),
      `Duplicate organization action: ${action}`,
    );
    seenActions.add(action);
    const policy = singleCode(row["Default policy"], "Default policy");
    checkRule(
      policy === "required" || policy === "required-when-applicable",
      `Invalid organization action policy for "${action}": ${policy}`,
    );
    actions.push({ order, action, defaultPolicy: policy });
  }
  checkRule(
    actions.length === EXPECTED_ORGANIZATION_ACTIONS.length &&
      EXPECTED_ORGANIZATION_ACTIONS.every(
        (expected, index) =>
          actions[index]?.action === expected.action &&
          actions[index]?.defaultPolicy === expected.defaultPolicy,
      ),
    "organization.md must declare all 13 organization actions in canonical order with expected policies",
  );

  const optInRows = parseMarkdownSectionTables(
    content,
    "Opt-in actions excluded from default organization",
  );
  const optInActions: Record<string, string> = {};
  for (const row of optInRows) {
    const action = singleCode(row["Action"], "Action");
    checkRule(
      !Object.hasOwn(optInActions, action),
      `Duplicate opt-in organization action: ${action}`,
    );
    checkRule(
      !seenActions.has(action),
      `Action "${action}" cannot appear in both default and opt-in organization tables`,
    );
    const policy = singleCode(row["Default policy"], "Default policy");
    checkRule(
      policy === "opt-in-only",
      `Opt-in action "${action}" must have policy "opt-in-only", got: ${policy}`,
    );
    optInActions[action] = policy;
  }
  for (const expected of EXPECTED_OPT_IN_ACTIONS) {
    checkRule(
      optInActions[expected] === "opt-in-only",
      `organization.md must declare opt-in action "${expected}" as "opt-in-only"`,
    );
  }

  const dispositionRows = parseMarkdownSectionTables(
    content,
    "Anthology screening dispositions",
  );
  const anthologyDispositions: Record<string, AnthologyScreeningRule> = {};
  for (const row of dispositionRows) {
    const disposition = singleCode(row["Disposition"], "Disposition");
    checkRule(
      !Object.hasOwn(anthologyDispositions, disposition),
      `Duplicate anthology screening disposition: ${disposition}`,
    );
    const evidenceCode = singleCode(
      row["Requires evidence"],
      "Requires evidence",
    );
    const blocksCode = singleCode(row["Blocks completed"], "Blocks completed");
    checkRule(
      evidenceCode === "yes" || evidenceCode === "no",
      `Requires evidence must be yes or no for "${disposition}"`,
    );
    checkRule(
      blocksCode === "yes" || blocksCode === "no",
      `Blocks completed must be yes or no for "${disposition}"`,
    );
    anthologyDispositions[disposition] = {
      requiresEvidence: evidenceCode === "yes",
      blocksCompleted: blocksCode === "yes",
    };
  }
  for (const [disposition, expected] of Object.entries(
    EXPECTED_ANTHOLOGY_DISPOSITIONS,
  )) {
    const actual = anthologyDispositions[disposition];
    checkRule(
      actual?.requiresEvidence === expected.requiresEvidence &&
        actual?.blocksCompleted === expected.blocksCompleted,
      `organization.md must declare anthology disposition "${disposition}" with expected evidence/blocking rules`,
    );
  }

  return { actions, optInActions, anthologyDispositions };
}
