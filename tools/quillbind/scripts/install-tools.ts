import path from "node:path";
import { readJson, json } from "../packages/core/src/json.js";
import { repoRoot } from "../packages/core/src/runtime.js";
import { run } from "../packages/core/src/process.js";
import { fail } from "../packages/core/src/errors.js";
import { ensurePinnedBrowser, installPinnedTools } from "./tool-cache.ts";
const lock = await readJson<{
  epubcheck: { version: string; url: string; sha256: string };
  java: {
    targets: Record<
      string,
      { url: string; sha256: string; executable: string }
    >;
  };
}>(path.join(repoRoot, "standards/tools.lock.json"));
const directory = path.join(repoRoot, ".cache/tools");
const java = lock.java.targets[`${process.platform}-${process.arch}`];
if (!java)
  fail(
    "TOOL_PLATFORM",
    "Use a supported macOS/Linux x64/arm64 host or the pinned QA container",
  );
const tools = await installPinnedTools({
  directory,
  lock: { epubcheck: lock.epubcheck, java },
});
for (const url of tools.downloaded) console.log(`Downloaded ${url}`);
for (const name of tools.pruned) console.log(`Pruned ${name}`);
const defaultBrowsersDir = path.join(repoRoot, ".cache/ms-playwright");
const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH ?? defaultBrowsersDir;
const browserInfo = await run(
  process.execPath,
  [
    "--input-type=module",
    "-e",
    'import {chromium} from "@playwright/test"; console.log(JSON.stringify({executablePath:chromium.executablePath()}));',
  ],
  { env: { PLAYWRIGHT_BROWSERS_PATH: browsers } },
);
if (browserInfo.exitCode !== 0) fail("BROWSER_INSTALL", browserInfo.stderr);
const defaultExecutablePath = (
  JSON.parse(browserInfo.stdout) as { executablePath: string }
).executablePath;
const browser = await ensurePinnedBrowser({
  browsersDir: browsers,
  defaultExecutablePath,
  pruneBrowsers: !process.env.PLAYWRIGHT_BROWSERS_PATH,
  runInstall: async (args) => {
    const browserInstall = await run(
      process.execPath,
      [path.join(repoRoot, "node_modules/@playwright/test/cli.js"), ...args],
      { timeout: 600000, env: { PLAYWRIGHT_BROWSERS_PATH: browsers } },
    );
    process.stdout.write(browserInstall.stdout);
    process.stderr.write(browserInstall.stderr);
    if (browserInstall.exitCode !== 0)
      fail("BROWSER_INSTALL", "Playwright browser installation failed");
  },
});
for (const name of browser.pruned) console.log(`Pruned browser ${name}`);
await json(path.join(directory, "installed.json"), {
  ...(await readJson<Record<string, unknown>>(
    path.join(directory, "installed.json"),
  )),
  playwrightBrowsersPath: browsers,
});
await json(path.join(directory, "browser.json"), {
  executablePath: browser.executablePath,
});
console.log("EPUBCheck hash verified; pinned Playwright Chromium ready.");
