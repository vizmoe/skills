import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

interface FontAsset {
  file: string;
  url: string;
  sha256: string;
}

interface QaFontsLock {
  fonts: FontAsset[];
  licenses: FontAsset[];
}

const directory = process.argv[2];
if (process.platform !== "linux" || !directory) {
  throw new Error("Run inside the Linux QA container with a font directory");
}
const lock = JSON.parse(
  await fs.readFile(
    new URL("../standards/qa-fonts.lock.json", import.meta.url),
    "utf8",
  ),
) as QaFontsLock;
async function fetchAssetWithRetry(asset: FontAsset): Promise<Buffer> {
  const maxAttempts = 5;
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(asset.url, {
        signal: AbortSignal.timeout(120000),
      });
      if (response.ok) {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) {
          throw new Error(`Font checksum mismatch: ${asset.file}`);
        }
        return bytes;
      }
      lastError = new Error(
        `Font download failed: ${asset.file}: ${response.status}`,
      );
      if (response.status !== 429 && response.status < 500) {
        throw lastError;
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("Font checksum mismatch:")
      ) {
        throw error;
      }
      lastError = error instanceof Error ? error : new Error(String(error));
    }
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
  throw lastError ?? new Error(`Font download failed: ${asset.file}`);
}

await fs.mkdir(directory, { recursive: true });
for (const asset of [...lock.fonts, ...lock.licenses]) {
  const bytes = await fetchAssetWithRetry(asset);
  await fs.writeFile(path.join(directory, asset.file), bytes);
}
execFileSync("/usr/bin/fc-cache", ["-f", directory], { stdio: "inherit" });
console.log("Installed checksum-verified fonts for Linux browser QA");
