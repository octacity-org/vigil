import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { GOLDEN_DIR, katmrFromGolden, RAW_DIR, REPO, readCsv } from "../../../packages/core/test/helpers.ts";
import { backupData, restoreData } from "../src/backup.ts";
import { close, connectReadOnly, rows } from "../src/db.ts";
import { storeRawFile } from "../src/raw-files.ts";
import { rebuildDatabase } from "../src/rebuild.ts";
import { migrateStore } from "../src/store-schema.ts";
import { openStore, probeStoreFormat, StoreError } from "../src/zova.ts";
import { type FixtureRow, kapHtml } from "./fixtures/index.ts";

const disclosureId = 1651411;
const fileName = "KATMR_1651411_2026_2.xls";
const rawPath = join(RAW_DIR, "2026_2", fileName);
const goldenPath = join(GOLDEN_DIR, "2026_2", "KATMR_1651411.csv");
const archiveFile = "vigil.zova";
const databaseFile = "vigil.duckdb";
const settingsFile = "vigil.settings.json";
const manifestFile = "backup.json";
const settingsJson = `{
  "quarters": ["2026-2"],
  "llm": {
    "provider": "openai",
    "model": "test-model",
    "base_url": null,
    "api_key": "backup-test-secret"
  }
}
`;

let root: string;
let source: string;
let backup: string;
let target: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vigil-independent-backup-"));
  source = join(root, "source");
  backup = join(root, "backup");
  target = join(root, "target");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function syntheticKATMR(): Uint8Array {
  const filing = katmrFromGolden();
  const tables = filing.role_codes.map((role) => {
    const headers: string[] = [];
    const byRow = new Map<string, FixtureRow>();
    for (const fact of filing.facts.filter((f) => f.role_code === role)) {
      const column = Number(fact.column_class.split("-").at(-1));
      headers[column - 4] = fact.period_label;
      const row = byRow.get(fact.row_id) ?? {
        row: Number(fact.row_id.split("-").at(-1)),
        label: fact.label_tr,
        values: {},
      };
      row.values[column] = Number(fact.raw_value);
      byRow.set(fact.row_id, row);
    }
    return { role, headers, rows: [...byRow.values()] };
  });
  return new TextEncoder().encode(
    kapHtml({
      ticker: "KATMR",
      disclosureId,
      year: 2026,
      quarter: 2,
      family: "general",
      unit: "TL",
      multiplier: 1n,
      consolidation: "Konsolide",
      published: "17.08.2026 19:05:18",
      tables,
    }),
  );
}

async function seedArchive(dataDir: string, filing?: Uint8Array): Promise<void> {
  const store = openStore(dataDir);
  try {
    migrateStore(store);
    if (filing) {
      storeRawFile(store, filing, {
        fileName,
        sourceUrl: `file:///fixtures/${fileName}`,
        downloadedAt: new Date("2026-08-18T00:00:00Z"),
      });
      const rebuilt = await rebuildDatabase(store, join(dataDir, databaseFile));
      expect(rebuilt).toMatchObject({ loaded: 1, failed: [] });
    }
  } finally {
    store.close();
  }
}

async function expectGoldenDatabase(dataDir: string, fixture: "raw" | "synthetic"): Promise<void> {
  const golden = readCsv(goldenPath).filter((cell) => cell.value_tl !== "");
  expect(golden).toHaveLength(64);
  const db = await connectReadOnly(join(dataDir, databaseFile));
  try {
    const facts = await rows(
      db,
      `SELECT row_id, column_class, normalized_value_tl::VARCHAR AS normalized_value_tl, label_tr
       FROM facts WHERE disclosure_id = $1`,
      [disclosureId],
    );
    if (fixture === "synthetic") expect(facts).toHaveLength(64);
    for (const cell of golden) {
      expect(
        facts.filter((fact) => fact.row_id === cell.row_id && fact.column_class === cell.column),
        `${cell.row_id} ${cell.column}`,
      ).toEqual([
        {
          row_id: cell.row_id,
          column_class: cell.column,
          normalized_value_tl: cell.value_tl,
          label_tr: cell.row_label,
        },
      ]);
    }
    expect(facts).toContainEqual({
      row_id: "general_role_310003-row-5",
      column_class: "col-order-class-6",
      normalized_value_tl: "189492068",
      label_tr: "TİCARİ FAALİYETLERDEN BRÜT KAR (ZARAR)",
    });
    expect(
      await rows(
        db,
        `SELECT status, value, unit FROM metrics
         WHERE disclosure_id = $1 AND metric_code = 'gross_margin_change' AND period_type = 'three_month'`,
        [disclosureId],
      ),
    ).toEqual([{ status: "ok", value: "-2596", unit: "bps" }]);
    if (fixture === "raw") {
      const checks = await rows(db, "SELECT name, severity, status FROM check_results WHERE disclosure_id = $1", [
        disclosureId,
      ]);
      expect(checks.some((check) => check.severity === "blocking" && check.status === "pass")).toBe(true);
      expect(checks.filter((check) => check.severity === "blocking" && check.status === "fail")).toEqual([]);
    }
  } finally {
    close(db);
  }
}

function expectRestoredSettings(dataDir: string): void {
  const path = join(dataDir, settingsFile);
  expect(readFileSync(path, "utf8")).toBe(settingsJson);
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
}

test.skipIf(!existsSync(rawPath))(
  "real KATMR filing survives backup and a fresh DuckDB rebuild",
  async () => {
    await seedArchive(source, readFileSync(rawPath));
    const sourceArchive = join(source, archiveFile);
    const originalHash = sha256(sourceArchive);

    await backupData(source, backup);
    expect(sha256(sourceArchive)).toBe(originalHash);
    expect(sha256(join(backup, archiveFile))).toBe(originalHash);
    expect(existsSync(join(backup, databaseFile))).toBe(false);

    const restored = await restoreData(backup, target);
    expect(restored.rebuild).toMatchObject({ loaded: 1, failed: [], blocked: 0 });
    await expectGoldenDatabase(target, "raw");
  },
  30_000,
);

test("golden HTML rebuilds the expected data and preserves private settings", async () => {
  await seedArchive(source, syntheticKATMR());
  const sourceSettings = join(source, settingsFile);
  writeFileSync(sourceSettings, settingsJson, { mode: 0o600 });
  const sourceArchive = join(source, archiveFile);
  const expectedManifest = {
    version: 1,
    store_file: archiveFile,
    sha256: sha256(sourceArchive),
    bytes: statSync(sourceArchive).size,
    format_version: Number(probeStoreFormat(sourceArchive).formatVersion),
    settings_sha256: sha256(sourceSettings),
  };

  await backupData(source, backup);
  expect(readdirSync(backup).sort()).toEqual([manifestFile, settingsFile, archiveFile]);
  expect(JSON.parse(readFileSync(join(backup, manifestFile), "utf8"))).toMatchObject(expectedManifest);
  expect(sha256(join(backup, archiveFile))).toBe(expectedManifest.sha256);
  const backedUpSettings = join(backup, settingsFile);
  expect(sha256(backedUpSettings)).toBe(expectedManifest.settings_sha256);
  if (process.platform !== "win32") {
    expect(statSync(backedUpSettings).mode & 0o777).toBe(0o600);
    // A backup may have broader permissions after being copied to another filesystem.
    chmodSync(backedUpSettings, 0o644);
  }

  const restored = await restoreData(backup, target);
  expect(restored.settingsRestored).toBe(true);
  expectRestoredSettings(target);
  await expectGoldenDatabase(target, "synthetic");
}, 30_000);

function runCli(command: "backup" | "restore", ...args: string[]) {
  const result = spawnSync(process.execPath, ["run", command, ...args], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return { code: result.status, output: result.stdout + result.stderr };
}

test("backup and restore CLI validate arguments and require overwrite to replace data", async () => {
  await seedArchive(source, syntheticKATMR());
  writeFileSync(join(source, settingsFile), settingsJson, { mode: 0o600 });
  const backupArgs = ["--data", source, "--out", backup];
  const restoreArgs = ["--from", backup, "--data", target];

  expect(runCli("backup", ...backupArgs)).toEqual({ code: 0, output: expect.stringContaining("Backed up") });
  const marker = join(backup, "keep.txt");
  writeFileSync(marker, "existing backup");
  expect(runCli("backup", ...backupArgs)).toEqual({ code: 1, output: expect.stringContaining("--overwrite") });
  expect(readFileSync(marker, "utf8")).toBe("existing backup");
  expect(runCli("backup", ...backupArgs, "--overwrite")).toEqual({
    code: 0,
    output: expect.stringContaining("Backed up"),
  });
  expect(existsSync(marker)).toBe(false);

  expect(runCli("restore", "--data", target)).toEqual({
    code: 2,
    output: expect.stringContaining("--from is required"),
  });
  expect(runCli("restore", "--data", target, "--from")).toEqual({
    code: 2,
    output: expect.stringContaining("--from"),
  });
  expect(runCli("restore", "--from", join(root, "missing"), "--data", target)).toEqual({
    code: 1,
    output: expect.stringContaining("No backup found"),
  });
  expect(existsSync(target)).toBe(false);
  expect(runCli("restore", ...restoreArgs)).toEqual({
    code: 0,
    output: expect.stringContaining("loaded 1 | failed 0"),
  });
  await expectGoldenDatabase(target, "synthetic");

  writeFileSync(join(target, settingsFile), '{"api_key":"existing-key"}\n');
  expect(runCli("restore", ...restoreArgs)).toEqual({ code: 1, output: expect.stringContaining("--overwrite") });
  expect(readFileSync(join(target, settingsFile), "utf8")).toBe('{"api_key":"existing-key"}\n');
  expect(runCli("restore", ...restoreArgs, "--overwrite")).toEqual({
    code: 0,
    output: expect.stringContaining("loaded 1 | failed 0"),
  });
  expectRestoredSettings(target);
  await expectGoldenDatabase(target, "synthetic");
}, 60_000);

test.each([archiveFile, settingsFile])(
  "a one-byte change to %s fails checksum before touching the target",
  async (file) => {
    await seedArchive(source);
    writeFileSync(join(source, settingsFile), settingsJson);
    await backupData(source, backup);
    await seedArchive(target, syntheticKATMR());
    writeFileSync(join(target, settingsFile), '{"api_key":"keep-existing-key"}\n');
    const targetFiles = readdirSync(target).sort();
    const targetHashes = targetFiles.map((name) => sha256(join(target, name)));
    const targetMtime = statSync(target, { bigint: true }).mtimeNs;
    const changedPath = join(backup, file);
    const bytes = readFileSync(changedPath);
    bytes.writeUInt8(bytes.readUInt8(bytes.length - 1) ^ 1, bytes.length - 1);
    writeFileSync(changedPath, bytes);

    await expect(restoreData(backup, target, { overwrite: true })).rejects.toThrow(/checksum mismatch/i);
    expect(statSync(target, { bigint: true }).mtimeNs).toBe(targetMtime);
    expect(readdirSync(target).sort()).toEqual(targetFiles);
    expect(targetFiles.map((name) => sha256(join(target, name)))).toEqual(targetHashes);
  },
  30_000,
);

async function expectLocked(operation: Promise<unknown>): Promise<void> {
  await expect(operation).rejects.toBeInstanceOf(StoreError);
  await expect(operation).rejects.toMatchObject({ kind: "locked", path: join(source, archiveFile) });
}

test("a separate Bun process holding the store locks out backup and restore", async () => {
  await seedArchive(source);
  await backupData(source, backup);
  const ready = join(root, "ready");
  const script = join(root, "hold-store.ts");
  const zovaModule = join(REPO, "apps", "server", "src", "zova.ts");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";
import { openStore } from ${JSON.stringify(zovaModule)};
const store = openStore(process.argv[2]);
try {
  writeFileSync(process.argv[3], "");
  await Bun.stdin.text();
} finally {
  store.close();
}
`,
  );
  const child = Bun.spawn([process.execPath, script, source, ready], { stdin: "pipe", stderr: "inherit" });
  try {
    const deadline = Date.now() + 5_000;
    while (!existsSync(ready) && child.exitCode === null && Date.now() < deadline) {
      await Bun.sleep(10);
    }
    expect(existsSync(ready), `store holder did not become ready (exit code: ${child.exitCode})`).toBe(true);
    expect(readFileSync(join(source, `${archiveFile}.lock`), "utf8")).toBe(String(child.pid));
    await expectLocked(backupData(source, target));
    await expectLocked(restoreData(backup, source, { overwrite: true }));
    expect(existsSync(target)).toBe(false);
  } finally {
    child.stdin.end();
    const timeout = setTimeout(() => child.kill(), 5_000);
    try {
      await child.exited;
    } finally {
      clearTimeout(timeout);
    }
  }
  expect(child.exitCode).toBe(0);
  expect(existsSync(join(source, `${archiveFile}.lock`))).toBe(false);
  await expect(backupData(source, target)).resolves.toMatchObject({ outDir: target });
}, 30_000);

test.each(["-wal", "-journal"])("backup refuses a non-empty %s without leaving staging files", async (suffix) => {
  await seedArchive(source);
  const archive = join(source, archiveFile);
  const originalHash = sha256(archive);
  const sidecar = archive + suffix;
  writeFileSync(sidecar, "unfinished writes");

  await expect(backupData(source, backup)).rejects.toThrow(archive);
  expect(readdirSync(root)).toEqual([basename(source)]);
  expect(existsSync(`${archive}.lock`)).toBe(false);
  expect(sha256(archive)).toBe(originalHash);
  expect(readFileSync(sidecar, "utf8")).toBe("unfinished writes");
});
