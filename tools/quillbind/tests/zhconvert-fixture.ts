import { vi } from "vitest";

export const traditionalText = (text: string) =>
  text.replace(
    /[简体书网软录间来这测试]/gu,
    (character) =>
      ({
        简: "簡",
        体: "體",
        书: "書",
        网: "網",
        软: "軟",
        录: "錄",
        间: "間",
        来: "來",
        这: "這",
        测: "測",
        试: "試",
      })[character]!,
  );

function applyReplacePairs(text: string, raw: string | null): string {
  if (!raw) return text;
  let out = text;
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    out = out.split(line.slice(0, eq)).join(line.slice(eq + 1));
  }
  return out;
}

function applyWithProtect(
  text: string,
  protectRaw: string | null,
  converter: (input: string) => string,
): string {
  const terms = (protectRaw ?? "")
    .split("\n")
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!terms.length) return converter(text);
  const placeholders: [string, string][] = [];
  let masked = text;
  for (const [index, term] of terms.entries()) {
    const token = `\uE000PROTECT_${index}\uE001`;
    if (masked.includes(term)) {
      masked = masked.split(term).join(token);
      placeholders.push([token, term]);
    }
  }
  let converted = converter(masked);
  for (const [token, term] of placeholders) {
    converted = converted.split(token).join(term);
  }
  return converted;
}

export function recordedZhconvert(
  options: {
    limit?: number;
    convert?: (text: string) => string;
    revision?: () => string;
  } = {},
) {
  return vi.fn<typeof fetch>(async (input, init) => {
    if (String(input).endsWith("/service-info"))
      return Response.json({
        code: 0,
        data: {
          converters: Object.fromEntries(
            ["Simplified", "Traditional", "China", "Taiwan", "Hongkong"].map(
              (name) => [name, {}],
            ),
          ),
          maxPostBodyBytes: options.limit ?? 11000000,
          allowEmptyApiKey: true,
        },
      });
    const body = new URLSearchParams(String(init?.body));
    const pre = applyReplacePairs(
      body.get("text")!,
      body.get("userPreReplace"),
    );
    const mid = applyWithProtect(
      pre,
      body.get("userProtectReplace"),
      options.convert ?? traditionalText,
    );
    const final = applyReplacePairs(mid, body.get("userPostReplace"));
    return Response.json({
      code: 0,
      data: {
        converter: body.get("converter"),
        text: final,
      },
      revisions: { build: options.revision?.() ?? "recorded-dictionary-v1" },
    });
  });
}
