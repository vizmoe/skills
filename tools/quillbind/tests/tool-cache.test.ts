import { afterEach, expect, it } from "vitest";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { sha256 } from "../packages/core/src/hash.js";
import { packArchive } from "../packages/core/src/zip.js";
import { installPinnedTools } from "../scripts/tool-cache.ts";

const exec = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await fs.rm(root, { recursive: true, force: true });
});

const JAVA_URL = "https://example.test/OpenJDK26U-jre_test_hotspot.tar.gz";
const EPUBCHECK_URL = "https://example.test/epubcheck-9.9.9.zip";

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "quillbind-tools-"));
  roots.push(root);
  const staging = path.join(root, "staging");
  await fs.mkdir(path.join(staging, "jdk-test+1-jre/bin"), { recursive: true });
  await fs.writeFile(
    path.join(staging, "jdk-test+1-jre/bin/java"),
    "#!/bin/sh\n",
  );
  const javaArchive = path.join(root, "java.tar.gz");
  await exec("tar", ["-czf", javaArchive, "-C", staging, "jdk-test+1-jre"]);
  const javaBytes = await fs.readFile(javaArchive);
  const epubcheckBytes = packArchive(
    new Map([
      ["epubcheck-9.9.9/epubcheck.jar", Buffer.from("jar-bytes")],
      ["epubcheck-9.9.9/lib/jing.jar", Buffer.from("lib-bytes")],
    ]),
    946684800,
  );
  const directory = path.join(root, "tools");
  await fs.mkdir(directory);
  const bodies = new Map<string, Buffer>([
    [JAVA_URL, javaBytes],
    [EPUBCHECK_URL, epubcheckBytes],
  ]);
  const requested: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    const body = bodies.get(url);
    return body
      ? new Response(new Uint8Array(body))
      : new Response("missing", { status: 404 });
  }) as typeof fetch;
  const lock = {
    epubcheck: {
      version: "9.9.9",
      url: EPUBCHECK_URL,
      sha256: sha256(epubcheckBytes),
    },
    java: {
      url: JAVA_URL,
      sha256: sha256(javaBytes),
      executable: "jdk-test+1-jre/bin/java",
    },
  };
  return { directory, lock, fetchImpl, requested, bodies };
}

it("installs pinned tools, drops verified archives and prunes unlocked versions without touching unrelated files", async () => {
  const { directory, lock, fetchImpl, requested } = await fixture();
  await fs.mkdir(path.join(directory, "epubcheck-5.3.0"));
  await fs.writeFile(path.join(directory, "epubcheck-5.3.0.zip"), "old");
  await fs.mkdir(path.join(directory, "jdk-25.0.1+8-jre"));
  await fs.writeFile(
    path.join(directory, "OpenJDK25U-jre_aarch64_mac_hotspot_25.0.1_8.tar.gz"),
    "old",
  );
  await fs.mkdir(path.join(directory, "node-v26.8.1-darwin-arm64"));
  await fs.writeFile(path.join(directory, "browser.json"), "{}");

  const first = await installPinnedTools({ directory, lock, fetch: fetchImpl });
  expect(first.downloaded).toEqual([JAVA_URL, EPUBCHECK_URL]);
  expect(first.pruned).toEqual([
    "OpenJDK25U-jre_aarch64_mac_hotspot_25.0.1_8.tar.gz",
    "epubcheck-5.3.0",
    "epubcheck-5.3.0.zip",
    "jdk-25.0.1+8-jre",
  ]);
  expect((await fs.readdir(directory)).sort()).toEqual([
    "browser.json",
    "epubcheck-9.9.9",
    "installed.json",
    "jdk-test+1-jre",
    "node-v26.8.1-darwin-arm64",
  ]);
  expect(
    await fs.readFile(
      path.join(directory, "epubcheck-9.9.9/epubcheck.jar"),
      "utf8",
    ),
  ).toBe("jar-bytes");

  requested.length = 0;
  const second = await installPinnedTools({
    directory,
    lock,
    fetch: fetchImpl,
  });
  expect(second).toEqual({ downloaded: [], pruned: [] });
  expect(requested).toEqual([]);
});

it("re-installs only a tampered EPUBCheck and reuses a matching archive left by an older installer", async () => {
  const { directory, lock, fetchImpl, requested, bodies } = await fixture();
  await fs.writeFile(
    path.join(directory, "epubcheck-9.9.9.zip"),
    bodies.get(EPUBCHECK_URL)!,
  );
  const first = await installPinnedTools({ directory, lock, fetch: fetchImpl });
  expect(first.downloaded).toEqual([JAVA_URL]);
  await expect(
    fs.lstat(path.join(directory, "epubcheck-9.9.9.zip")),
  ).rejects.toMatchObject({ code: "ENOENT" });

  await fs.writeFile(
    path.join(directory, "epubcheck-9.9.9/epubcheck.jar"),
    "tampered",
  );
  requested.length = 0;
  const repaired = await installPinnedTools({
    directory,
    lock,
    fetch: fetchImpl,
  });
  expect(repaired.downloaded).toEqual([EPUBCHECK_URL]);
  expect(
    await fs.readFile(
      path.join(directory, "epubcheck-9.9.9/epubcheck.jar"),
      "utf8",
    ),
  ).toBe("jar-bytes");
});

it("rejects a download whose hash differs from the lock and leaves no partial archive", async () => {
  const { directory, lock, fetchImpl } = await fixture();
  await expect(
    installPinnedTools({
      directory,
      lock: { ...lock, java: { ...lock.java, sha256: "0".repeat(64) } },
      fetch: fetchImpl,
    }),
  ).rejects.toMatchObject({ code: "TOOL_INTEGRITY" });
  expect(await fs.readdir(directory)).toEqual([]);
});
