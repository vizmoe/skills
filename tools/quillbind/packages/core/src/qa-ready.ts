import type { Page } from "@playwright/test";

export async function ready(
  page: Page,
  options: { settledFrames?: number; skipMediaDecode?: boolean } = {},
) {
  const targetStable = options.settledFrames ?? 3;
  const skipMediaDecode = options.skipMediaDecode ?? false;
  if (!skipMediaDecode) await page.waitForLoadState("load");
  await page.evaluate(
    async ({ target, skipDecode }) => {
      if (!skipDecode) {
        await document.fonts.ready;
        await Promise.all(
          Array.from(document.images).map((image) => image.decode()),
        );
      }
      let previous = "",
        stable = 0;
      for (let i = 0; i < 120; i++) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
        const value = [
          document.documentElement.scrollWidth,
          document.documentElement.scrollHeight,
          document.body.getBoundingClientRect().width,
          document.body.getBoundingClientRect().height,
        ].join(":");
        if (value === previous) stable++;
        else stable = 0;
        previous = value;
        if (stable >= target) return;
      }
      throw new Error("Layout did not stabilize");
    },
    { target: targetStable, skipDecode: skipMediaDecode },
  );
}
