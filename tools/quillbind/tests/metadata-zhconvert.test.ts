import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  collectMetadataZhconvert,
  readMetadataZhconvertLock,
  resolveMetadataZhconvert,
} from "../packages/core/src/metadata-zhconvert.js";
import { recordedZhconvert } from "./zhconvert-fixture.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const toSimplifiedFixture = (text: string) =>
  text
    .replaceAll("狼與辛香料", "狼与辛香料")
    .replaceAll("劉慈欣", "刘慈欣")
    .replaceAll(
      "這本書講述了軟體與網路時代的故事。",
      "这本书讲述了软件与网络时代的故事。",
    );

describe("metadata zhconvert lock workflow", () => {
  it("converts Traditional Chinese metadata fields to zh-cn (china) via zhconvert.org and replays offline", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-meta-zhconv-"),
    );
    tempDirs.push(root);

    const inputPath = path.join(root, "fields.json");
    const lockPath = path.join(root, "fields.zhconvert.lock.json");
    await fs.writeFile(
      inputPath,
      JSON.stringify(
        {
          fields: {
            title: "狼與辛香料",
            description: "這本書講述了軟體與網路時代的故事。",
            author_cn: "劉慈欣",
            author_en: "George Orwell",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const fetcher = recordedZhconvert({ convert: toSimplifiedFixture });
    const onlineRes = await resolveMetadataZhconvert(inputPath, {
      output: lockPath,
      online: true,
      fetcher,
    });

    expect(onlineRes.status).toBe("pass");
    expect(onlineRes.operation).toBe("metadata-zhconvert");
    expect(onlineRes.provider).toBe("https://zhconvert.org/");
    expect(onlineRes.target).toBe("china");
    expect(onlineRes.converter).toBe("China");
    expect(onlineRes.language).toBe("zh-Hans-CN");
    expect(onlineRes.mode).toBe("online");
    expect(onlineRes.fields).toEqual({
      author_cn: "刘慈欣",
      author_en: "George Orwell",
      description: "这本书讲述了软件与网络时代的故事。",
      title: "狼与辛香料",
    });

    // Refuses overwriting existing immutable lock
    await expect(
      resolveMetadataZhconvert(inputPath, {
        output: lockPath,
        online: true,
        fetcher,
      }),
    ).rejects.toMatchObject({ code: "OUTPUT_EXISTS" });

    // Offline replay verifies digest without network
    const offlineRes = await resolveMetadataZhconvert(inputPath, {
      output: lockPath,
    });
    expect(offlineRes.mode).toBe("offline");
    expect(offlineRes.digest).toBe(onlineRes.digest);
    expect(offlineRes.fields).toEqual(onlineRes.fields);

    // Offline CLI invocation works end-to-end
    const cliPath = path.resolve(
      import.meta.dirname,
      "../packages/cli/src/index.ts",
    );
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--import",
        "tsx",
        cliPath,
        "metadata",
        "zhconvert",
        inputPath,
        "--to",
        "china",
        "--output",
        lockPath,
        "--json",
      ],
      { encoding: "utf8" },
    );
    const cliPayload = JSON.parse(stdout) as {
      operation: string;
      mode: string;
      target: string;
      fields: Record<string, string>;
    };
    expect(cliPayload.operation).toBe("metadata-zhconvert");
    expect(cliPayload.mode).toBe("offline");
    expect(cliPayload.target).toBe("china");
    expect(cliPayload.fields.title).toBe("狼与辛香料");
  });

  it("rejects stale target/input and tampered metadata zhconvert locks", async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "quillbind-meta-zhconv-err-"),
    );
    tempDirs.push(root);

    const inputPath = path.join(root, "fields.json");
    const lockPath = path.join(root, "fields.zhconvert.lock.json");
    await fs.writeFile(
      inputPath,
      JSON.stringify({ fields: { title: "狼與辛香料" } }),
      "utf8",
    );

    const lock = await collectMetadataZhconvert(
      { fields: { title: "狼與辛香料" } },
      { fetcher: recordedZhconvert({ convert: toSimplifiedFixture }) },
    );
    await fs.writeFile(lockPath, JSON.stringify(lock, null, 2), "utf8");

    // Stale target mismatch
    await expect(
      resolveMetadataZhconvert(inputPath, {
        output: lockPath,
        target: "simplified",
      }),
    ).rejects.toMatchObject({ code: "ZHCONVERT_LOCK_STALE" });

    // Tampered converted field fails digest check
    const tampered = { ...lock, fields: { title: "篡改标题" } };
    expect(() => readMetadataZhconvertLock(JSON.stringify(tampered))).toThrow(
      /digest mismatch/i,
    );
  });
});
