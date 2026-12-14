/**
 * Backup and restore of the data folder (#193). Files are the synthetic fixtures. Done when a restore into an empty
 * folder gives the same database, the source archive is never changed, and a damaged backup or a folder in use is
 * refused with nothing touched.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupData, MANIFEST_FILE, restoreData } from "../src/backup.ts";
import { close, connectReadOnly, rows } from "../src/db.ts";
import { storeRawFile } from "../src/raw-files.ts";
import { rebuildDatabase } from "../src/rebuild.ts";
import { DEFAULT_SETTINGS_FILE, writeSettings } from "../src/settings.ts";
import { migrateStore } from "../src/store-schema.ts";
import { openStore, STORE_FILE } from "../src/zova.ts";
import { FIXTURES, fileName, kapHtml } from "./fixtures/index.ts";

const BACKUP_CLI = join(import.meta.dir, "..", "src", "cli", "backup.ts");
const RESTORE_CLI = join(import.meta.dir, "..", "src", "cli", "restore.ts");

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

let dir: string;
let data: string;
let out: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vigil-backup-test-"));
  data = join(dir, "data");
  out = join(dir, "backups", "vigil");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A data folder with every fixture filing, its database and a settings file. */
async function seed(): Promise<void> {
  const store = openStore(data);
  try {
    migrateStore(store);
    for (const f of FIXTURES) {
      storeRawFile(store, new TextEncoder().encode(kapHtml(f)), {
        fileName: fileName(f),
        sourceUrl: `file:///raw/${fileName(f)}`,
        downloadedAt: new Date("2026-10-20T08:00:00Z"),
      });
    }
    await rebuildDatabase(store, join(data, "vigil.duckdb"));
  } finally {
    store.close();
  }
  writeSettings(join(data, DEFAULT_SETTINGS_FILE), { quarters: ["2026-2"] });
}

/** The derived rows, without the times they were computed. */
async function contents(dataDir: string) {
  const db = await connectReadOnly(join(dataDir, "vigil.duckdb"));
  try {
    const all = async (table: string) => {
      const columns = await rows(
        db,
        `SELECT column_name FROM information_schema.columns
         WHERE table_name = $1 AND data_type NOT LIKE 'TIMESTAMP%' ORDER BY ordinal_position`,
        [table],
      );
      return rows(db, `SELECT ${columns.map((c) => `"${c.column_name}"`).join(", ")} FROM ${table} ORDER BY ALL`);
    };
    return {
      reports: await all("reports"),
      facts: await all("facts"),
      metrics: await all("metrics"),
      findings: await all("findings"),
    };
  } finally {
    close(db);
  }
}

describe("backup and restore (#193)", () => {
  test("a restore into an empty folder gives the same database; the source archive is unchanged", async () => {
    await seed();
    const before = await contents(data);
    expect(before.facts.length).toBeGreaterThan(0);
    expect(before.metrics.length).toBeGreaterThan(0);
    const hash = sha256(join(data, STORE_FILE));

    const backup = await backupData(data, out);
    expect(sha256(join(data, STORE_FILE))).toBe(hash);
    expect(backup).toMatchObject({ sha256: hash, settingsIncluded: true });
    expect(readdirSync(out).sort()).toEqual([MANIFEST_FILE, DEFAULT_SETTINGS_FILE, STORE_FILE]);
    expect(JSON.parse(readFileSync(join(out, MANIFEST_FILE), "utf8"))).toMatchObject({
      version: 1,
      store_file: STORE_FILE,
      sha256: hash,
      settings_sha256: sha256(join(data, DEFAULT_SETTINGS_FILE)),
    });
    expect(existsSync(join(data, `${STORE_FILE}.lock`))).toBe(false);

    const fresh = join(dir, "fresh");
    const restored = await restoreData(out, fresh);
    expect(restored).toMatchObject({ sha256: hash, settingsRestored: true });
    expect(restored.rebuild.loaded).toBe(FIXTURES.length);
    expect(await contents(fresh)).toEqual(before);
    expect(readFileSync(join(fresh, DEFAULT_SETTINGS_FILE))).toEqual(readFileSync(join(data, DEFAULT_SETTINGS_FILE)));
    expect(readdirSync(fresh).filter((n) => n.startsWith(".") || n.endsWith(".lock"))).toEqual([]);
  }, 30_000);

  test("neither direction replaces existing data without overwrite", async () => {
    await seed();
    const before = await contents(data);
    await backupData(data, out);
    writeFileSync(join(out, "keep.txt"), "safe");
    await expect(backupData(data, out)).rejects.toThrow(/already exists/);
    expect(existsSync(join(out, "keep.txt"))).toBe(true);
    await backupData(data, out, { overwrite: true });
    expect(existsSync(join(out, "keep.txt"))).toBe(false);
    expect(readdirSync(join(dir, "backups"))).toEqual(["vigil"]);

    writeFileSync(join(data, "vigil.duckdb"), "damaged");
    await expect(restoreData(out, data)).rejects.toThrow(/already exists/);
    expect(readFileSync(join(data, "vigil.duckdb"), "utf8")).toBe("damaged");
    writeFileSync(join(data, `${STORE_FILE}-journal`), "left over");
    await restoreData(out, data, { overwrite: true });
    expect(existsSync(join(data, `${STORE_FILE}-journal`))).toBe(false);
    expect(await contents(data)).toEqual(before);
  }, 30_000);

  test("an output directory that holds the data folder is refused even with overwrite", async () => {
    await seed();
    for (const target of [data, dir]) {
      await expect(backupData(data, target, { overwrite: true })).rejects.toThrow(/data folder/);
    }
    expect(existsSync(join(data, STORE_FILE))).toBe(true);
  });

  test("an output path inside the data folder is refused without touching it", async () => {
    await seed();
    mkdirSync(join(data, "sub"));
    writeFileSync(join(data, "sub", "keep.txt"), "safe");
    const files = readdirSync(data).sort();
    const hash = sha256(join(data, STORE_FILE));
    const alias = join(dir, "alias");
    symlinkSync(data, alias, "junction");
    const targets = [join(data, STORE_FILE), join(data, "sub"), join(data, "new", "deeper"), join(alias, "sub")];
    for (const target of targets) {
      await expect(backupData(data, target, { overwrite: true })).rejects.toThrow(/data folder/);
    }
    expect(readdirSync(data).sort()).toEqual(files);
    expect(sha256(join(data, STORE_FILE))).toBe(hash);
    expect(readFileSync(join(data, "sub", "keep.txt"), "utf8")).toBe("safe");

    const file = join(dir, "a-file");
    writeFileSync(file, "safe");
    await expect(backupData(data, file, { overwrite: true })).rejects.toThrow(/not a directory/);
    expect(readFileSync(file, "utf8")).toBe("safe");
  }, 30_000);

  test("a link as the output path is never replaced, also one inside the data folder that points out", async () => {
    await seed();
    const outside = join(dir, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep.txt"), "safe");
    // A junction needs no extra rights on Windows; other platforms ignore the type.
    const inner = join(data, "backup");
    symlinkSync(outside, inner, "junction");
    const alias = join(dir, "alias");
    symlinkSync(data, alias, "junction");
    const outer = join(dir, "outer");
    symlinkSync(outside, outer, "junction");
    const dangling = join(dir, "dangling");
    symlinkSync(join(dir, "gone"), dangling, "junction");
    const files = readdirSync(data).sort();

    for (const target of [inner, join(alias, "backup")]) {
      await expect(backupData(data, target, { overwrite: true })).rejects.toThrow(/data folder/);
    }
    for (const link of [outer, dangling]) {
      await expect(backupData(data, link, { overwrite: true })).rejects.toThrow(/not a directory/);
    }

    for (const link of [inner, outer, dangling]) expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readdirSync(data).sort()).toEqual(files);
    expect(readdirSync(outside)).toEqual(["keep.txt"]);
  }, 30_000);

  test("a restore that fails after the old files are set aside puts them back", async () => {
    await seed();
    await backupData(data, out);
    writeSettings(join(data, DEFAULT_SETTINGS_FILE), { quarters: ["2026-1"] });
    writeFileSync(join(data, "vigil.duckdb.wal"), "old wal");
    const snapshot = () =>
      readdirSync(data)
        .sort()
        .map((name) => [name, sha256(join(data, name))]);
    const before = snapshot();

    // The rebuild fails: its CPI file is missing.
    const cpiFile = join(dir, "missing.csv");
    await expect(restoreData(out, data, { overwrite: true, cpiFile })).rejects.toThrow();
    expect(snapshot()).toEqual(before);

    // The migration fails: the backed-up store is from a newer Vigil.
    const newer = join(dir, "newer");
    const store = openStore(newer);
    try {
      migrateStore(store);
      store.run("INSERT INTO store_schema_version VALUES (?1, ?2, ?3)", [9999, "future", "2026-12-01T00:00:00Z"]);
    } finally {
      store.close();
    }
    const newerBackup = join(dir, "backups", "newer");
    await backupData(newer, newerBackup);
    await expect(restoreData(newerBackup, data, { overwrite: true })).rejects.toThrow(/newer than this Vigil/);
    expect(snapshot()).toEqual(before);
  }, 30_000);

  test("a backup without settings or without a manifest still restores", async () => {
    await seed();
    const before = await contents(data);
    rmSync(join(data, DEFAULT_SETTINGS_FILE));
    await backupData(data, out);

    // Settings already in the target stay when the backup has none.
    const target = join(dir, "target");
    mkdirSync(target);
    writeFileSync(join(target, DEFAULT_SETTINGS_FILE), "mine");
    expect(await restoreData(out, target)).toMatchObject({ settingsRestored: false });
    expect(readFileSync(join(target, DEFAULT_SETTINGS_FILE), "utf8")).toBe("mine");
    expect(await contents(target)).toEqual(before);

    rmSync(join(out, MANIFEST_FILE));
    const fresh = join(dir, "fresh");
    const restored = await restoreData(out, fresh);
    expect(restored).toMatchObject({ settingsRestored: false, sha256: sha256(join(out, STORE_FILE)) });
    expect(existsSync(join(fresh, DEFAULT_SETTINGS_FILE))).toBe(false);
    expect(await contents(fresh)).toEqual(before);
  }, 30_000);

  test("a restore leaves no old sidecar or write-ahead log behind", async () => {
    await seed();
    const before = await contents(data);
    await backupData(data, out);
    const stale = [`${STORE_FILE}-wal`, `${STORE_FILE}-shm`, `${STORE_FILE}-journal`, "vigil.duckdb.wal"];
    for (const name of stale) writeFileSync(join(data, name), "left over");
    await restoreData(out, data, { overwrite: true });
    for (const name of stale) expect(existsSync(join(data, name))).toBe(false);
    expect(readdirSync(data).filter((n) => n.startsWith(".") || n.endsWith(".lock"))).toEqual([]);
    expect(await contents(data)).toEqual(before);
  }, 30_000);

  test("a changed archive or settings file in the backup is refused before the target is touched", async () => {
    await seed();
    await backupData(data, out);
    const target = join(dir, "target");
    mkdirSync(target);
    writeFileSync(join(target, STORE_FILE), "old");

    for (const name of [STORE_FILE, DEFAULT_SETTINGS_FILE]) {
      const original = readFileSync(join(out, name));
      writeFileSync(join(out, name), Buffer.concat([original, Buffer.from("x")]));
      await expect(restoreData(out, target, { overwrite: true })).rejects.toThrow(/Checksum mismatch/);
      writeFileSync(join(out, name), original);
    }
    rmSync(join(out, MANIFEST_FILE));
    writeFileSync(join(out, STORE_FILE), "not a zova file at all, just text");
    await expect(restoreData(out, target, { overwrite: true })).rejects.toThrow(/not a Zova file|cannot open/);

    expect(readdirSync(target)).toEqual([STORE_FILE]);
    expect(readFileSync(join(target, STORE_FILE), "utf8")).toBe("old");
  });

  test("a damaged source archive is not backed up and the lock is released", async () => {
    mkdirSync(data);
    writeFileSync(join(data, STORE_FILE), "not a zova file at all, just text");
    await expect(backupData(data, out)).rejects.toThrow(/not a Zova file/);
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(data)).toEqual([STORE_FILE]);
  });

  test.each(["-wal", "-journal"])("unfinished writes in %s are refused before the archive opens", async (suffix) => {
    const store = openStore(data);
    try {
      migrateStore(store);
    } finally {
      store.close();
    }
    const sidecar = join(data, `${STORE_FILE}${suffix}`);
    writeFileSync(sidecar, "unfinished writes");
    const files = readdirSync(data).sort();

    const error = await backupData(data, out).then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toMatch(/Unfinished writes/);
    expect(error?.message).toContain(sidecar);
    expect(readdirSync(data).sort()).toEqual(files);
    // Neither the output directory nor a staging directory was made.
    expect(readdirSync(dir)).toEqual(["data"]);
  });

  test("a data folder in use is refused in both directions", async () => {
    await seed();
    await backupData(data, out);
    const store = openStore(data);
    try {
      await expect(backupData(data, join(dir, "second"))).rejects.toMatchObject({ kind: "locked" });
      await expect(restoreData(out, data, { overwrite: true })).rejects.toMatchObject({ kind: "locked" });
    } finally {
      store.close();
    }
    expect(existsSync(join(dir, "second"))).toBe(false);
    expect(existsSync(join(data, "vigil.duckdb"))).toBe(true);
  });

  test("the commands back up and restore, and exit 2 or 1 on errors", async () => {
    await seed();
    const run = async (cli: string, ...args: string[]) => {
      const proc = Bun.spawn([process.execPath, cli, ...args], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, code };
    };
    const fresh = join(dir, "fresh");

    expect(await run(BACKUP_CLI, "--data", data, "--out", out)).toMatchObject({ code: 0 });
    const restored = await run(RESTORE_CLI, "--from", out, "--data", fresh);
    expect(restored.stderr).toBe("");
    expect(restored.code).toBe(0);
    expect(restored.stdout).toContain(`loaded ${FIXTURES.length}`);

    const again = await run(RESTORE_CLI, "--from", out, "--data", fresh);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("--overwrite");
    expect((await run(RESTORE_CLI)).code).toBe(2);
    expect((await run(BACKUP_CLI, "--nope")).code).toBe(2);
  }, 60_000);
});
