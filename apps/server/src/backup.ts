/**
 * Back up and restore the data volume (#193). A backup holds the Zova archive (`vigil.zova`), the settings file when
 * there is one, and a manifest (`backup.json`) with their SHA-256. DuckDB is derived (decision 0009), so it is not
 * copied: a restore builds it again from the restored archive.
 *
 * Both directions need an idle data folder: they take the same lock file as `openStore`. The source archive of a
 * backup is never opened as a database (which could upgrade or write it), only probed and copied.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type RebuildSummary, rebuildDatabase } from "./rebuild.ts";
import { DEFAULT_SETTINGS_FILE } from "./settings.ts";
import { migrateStore } from "./store-schema.ts";
import { backupPath, type FormatUpgrade, lockStoreFile, openStore, probeStoreFormat, STORE_FILE } from "./zova.ts";

export const MANIFEST_FILE = "backup.json";
const DATABASE_FILE = "vigil.duckdb";
/** Files SQLite keeps next to the archive; they belong to that exact file. */
const SIDECARS = ["-wal", "-shm", "-journal"];

export interface BackupManifest {
  version: 1;
  created_at: string;
  store_file: string;
  sha256: string;
  bytes: number;
  format_version: number;
  settings_sha256: string | null;
}

export interface BackupOptions {
  /** Replace an existing output directory. Default false (refuses to overwrite). */
  overwrite?: boolean;
}

export interface BackupSummary {
  outDir: string;
  sha256: string;
  bytes: number;
  formatVersion: number;
  settingsIncluded: boolean;
}

export interface RestoreOptions {
  /** Replace the data already in the target folder. Default false (refuses). */
  overwrite?: boolean;
  cpiFile?: string;
  onProgress?: (done: number, total: number) => void;
  onUpgrade?: (upgrade: FormatUpgrade) => void;
}

export interface RestoreSummary {
  dataDir: string;
  backupDir: string;
  /** Of the archive as it is in the backup. */
  sha256: string;
  bytes: number;
  settingsRestored: boolean;
  rebuild: RebuildSummary;
}

const HASH_CHUNK_BYTES = 8 * 1024 * 1024;

/** SHA-256 of a file, read in chunks: an archive can be larger than the memory (#504). */
export function sha256File(path: string, chunkBytes = HASH_CHUNK_BYTES): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(chunkBytes);
  const fd = openSync(path, "r");
  try {
    for (let read = readSync(fd, buffer); read > 0; read = readSync(fd, buffer)) hash.update(buffer.subarray(0, read));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** Whether `path` is `dir` or lies inside it. */
function isWithin(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** `path` with links and aliases resolved, as far as it exists. */
function canonical(path: string): string {
  const missing: string[] = [];
  let at = path;
  while (!existsSync(at) && dirname(at) !== at) {
    missing.unshift(basename(at));
    at = dirname(at);
  }
  return join(existsSync(at) ? realpathSync.native(at) : at, ...missing);
}

/** Move `staging` to `target`; an existing target is only removed once the new one is in place. */
function moveIntoPlace(staging: string, target: string): void {
  if (!existsSync(target)) {
    renameSync(staging, target);
    return;
  }
  const old = `${staging}.old`;
  renameSync(target, old);
  try {
    renameSync(staging, target);
  } catch (e) {
    renameSync(old, target);
    throw e;
  }
  rmSync(old, { recursive: true, force: true });
}

export async function backupData(dataDir: string, outDir: string, options: BackupOptions = {}): Promise<BackupSummary> {
  const sourceDir = resolve(dataDir);
  const targetDir = resolve(outDir);
  const sourceStore = join(sourceDir, STORE_FILE);

  if (!existsSync(sourceStore)) {
    throw new Error(`Archive not found: ${sourceStore}`);
  }
  // The output directory is replaced as a whole, so it must be a directory of its own.
  // Compared as written and with links resolved: a link inside the data folder may point out of it, and one outside
  // may point into it. `targetEntry` is what gets replaced: links above it resolved, a link at the path itself not.
  const realSource = canonical(sourceDir);
  const targetEntry = join(canonical(dirname(targetDir)), basename(targetDir));
  const overlaps = (a: string, b: string) => isWithin(a, b) || isWithin(b, a);
  if (
    overlaps(sourceDir, targetDir) ||
    overlaps(realSource, canonical(targetDir)) ||
    overlaps(realSource, targetEntry)
  ) {
    throw new Error(`Output directory must not be inside or contain the data folder: ${targetDir}`);
  }
  // `lstat`, so a link (dangling too) counts as a non-directory and is never replaced.
  const existing = lstatSync(targetDir, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) {
    throw new Error(`Output path exists and is not a directory: ${targetDir}`);
  }
  if (existing && !options.overwrite) {
    throw new Error(`Output directory already exists: ${targetDir} (pass --overwrite to replace it)`);
  }

  const release = lockStoreFile(sourceStore);
  let staging: string | null = null;
  try {
    // Writes that are only in a journal would be missing from a copy of the archive alone. Checked before the probe,
    // which opens the archive: that can create a `-shm` file next to a WAL, or fail on a journal as if damaged.
    for (const suffix of ["-wal", "-journal"]) {
      const sidecar = `${sourceStore}${suffix}`;
      if (existsSync(sidecar) && statSync(sidecar).size > 0) {
        throw new Error(`Unfinished writes in ${sidecar}; start and stop Vigil once, then back up`);
      }
    }
    const format = probeStoreFormat(sourceStore);
    if (format.compatibility !== "current") {
      throw new Error(
        `${sourceStore} uses Zova format ${format.formatVersion}, which this Vigil does not back up as it is; ` +
          "start the matching Vigil release once (it upgrades older files), then back up",
      );
    }

    mkdirSync(dirname(targetDir), { recursive: true });
    staging = mkdtempSync(join(dirname(targetDir), ".vigil-backup-"));

    const copy = (name: string) => {
      const from = join(sourceDir, name);
      const to = join(staging as string, name);
      const hash = sha256File(from);
      copyFileSync(from, to);
      if (sha256File(to) !== hash) throw new Error(`Copy of ${from} does not match its source`);
      return { hash, bytes: statSync(to).size };
    };
    const store = copy(STORE_FILE);
    const settings = existsSync(join(sourceDir, DEFAULT_SETTINGS_FILE)) ? copy(DEFAULT_SETTINGS_FILE) : null;

    const manifest: BackupManifest = {
      version: 1,
      created_at: new Date().toISOString(),
      store_file: STORE_FILE,
      sha256: store.hash,
      bytes: store.bytes,
      format_version: Number(format.formatVersion),
      settings_sha256: settings?.hash ?? null,
    };
    writeFileSync(join(staging, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    moveIntoPlace(staging, targetDir);

    return {
      outDir: targetDir,
      sha256: store.hash,
      bytes: store.bytes,
      formatVersion: manifest.format_version,
      settingsIncluded: settings !== null,
    };
  } catch (e) {
    if (staging !== null) rmSync(staging, { recursive: true, force: true });
    throw e;
  } finally {
    release();
  }
}

function readManifest(backupDir: string): BackupManifest | null {
  const path = join(backupDir, MANIFEST_FILE);
  if (!existsSync(path)) return null;
  let manifest: Partial<BackupManifest> | null;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`Backup manifest is not valid JSON: ${path}: ${(e as Error).message}`);
  }
  if (
    manifest?.version !== 1 ||
    typeof manifest.sha256 !== "string" ||
    (manifest.settings_sha256 !== null && typeof manifest.settings_sha256 !== "string")
  ) {
    throw new Error(`Backup manifest is damaged or from another version: ${path}`);
  }
  return manifest as BackupManifest;
}

function checksum(path: string, expected: string): void {
  if (!existsSync(path) || sha256File(path) !== expected) {
    throw new Error(`Checksum mismatch, the backup is damaged or was changed: ${path}`);
  }
}

/**
 * Set `paths` aside, run `build` to make their replacements, and delete the old files only once it succeeds. On any
 * error the old files are put back, so the previous installation stays usable.
 */
async function replaceWithRollback<T>(targetDir: string, paths: string[], build: () => Promise<T>): Promise<T> {
  const old = mkdtempSync(join(targetDir, ".vigil-restore-old-"));
  const moved: string[] = [];
  let building = false;
  let result: T;
  try {
    for (const path of paths) {
      if (!existsSync(path)) continue;
      renameSync(path, join(old, basename(path)));
      moved.push(path);
    }
    building = true;
    result = await build();
  } catch (e) {
    try {
      // Only once everything was set aside is what is at these paths new.
      if (building) for (const path of paths) rmSync(path, { force: true });
      for (const path of moved) renameSync(join(old, basename(path)), path);
      rmSync(old, { recursive: true, force: true });
    } catch (undo) {
      throw new Error(
        `Restore failed (${(e as Error).message}) and the previous files could not all be put back ` +
          `(${(undo as Error).message}); they are in ${old}`,
        { cause: e },
      );
    }
    throw e;
  }
  rmSync(old, { recursive: true, force: true });
  return result;
}

export async function restoreData(
  backupDir: string,
  dataDir: string,
  options: RestoreOptions = {},
): Promise<RestoreSummary> {
  const sourceDir = resolve(backupDir);
  const targetDir = resolve(dataDir);
  const sourceStore = join(sourceDir, STORE_FILE);
  const sourceSettings = join(sourceDir, DEFAULT_SETTINGS_FILE);
  const targetStore = join(targetDir, STORE_FILE);
  const targetSettings = join(targetDir, DEFAULT_SETTINGS_FILE);
  const targetDb = join(targetDir, DATABASE_FILE);

  if (!existsSync(sourceStore)) {
    throw new Error(`No backup found: ${sourceStore} is missing`);
  }
  if (relative(canonical(sourceDir), canonical(targetDir)) === "") {
    throw new Error(`Backup directory and data folder must differ: ${targetDir}`);
  }

  // Everything about the backup is checked before the data folder is touched.
  const manifest = readManifest(sourceDir);
  if (manifest !== null) {
    checksum(sourceStore, manifest.sha256);
    if (manifest.settings_sha256 !== null) checksum(sourceSettings, manifest.settings_sha256);
  }
  // With a manifest, only the settings it recorded are restored.
  const withSettings = manifest === null ? existsSync(sourceSettings) : manifest.settings_sha256 !== null;
  const format = probeStoreFormat(sourceStore);
  if (format.compatibility === "unsupported_legacy" || format.compatibility === "unsupported_future") {
    throw new Error(`${sourceStore} uses Zova format ${format.formatVersion}, which this Vigil cannot open`);
  }
  const hash = manifest?.sha256 ?? sha256File(sourceStore);
  const bytes = statSync(sourceStore).size;

  const present = [targetStore, targetDb, ...(withSettings ? [targetSettings] : [])].filter((p) => existsSync(p));
  if (present.length > 0 && !options.overwrite) {
    throw new Error(`Data already exists: ${present.join(", ")} (pass --overwrite to replace it)`);
  }

  // What the restore replaces, with the files that belong to it. Existing settings stay when the backup has none.
  const replaced = [
    targetStore,
    ...SIDECARS.map((suffix) => `${targetStore}${suffix}`),
    targetDb,
    `${targetDb}.wal`,
    ...(withSettings ? [targetSettings] : []),
    // Upgrading an older archive writes its pre-upgrade copy here, over one that may already exist.
    ...(format.compatibility === "migratable" ? [backupPath(targetStore, format.formatVersion)] : []),
  ];

  mkdirSync(targetDir, { recursive: true });
  // One lock from the first change to the last, so no other process gets in between.
  const release = lockStoreFile(targetStore);
  try {
    const staging = mkdtempSync(join(targetDir, ".vigil-restore-"));
    let rebuild: RebuildSummary;
    try {
      const stagedStore = join(staging, STORE_FILE);
      const stagedSettings = join(staging, DEFAULT_SETTINGS_FILE);
      copyFileSync(sourceStore, stagedStore);
      checksum(stagedStore, hash);
      if (withSettings) {
        copyFileSync(sourceSettings, stagedSettings);
        checksum(stagedSettings, manifest?.settings_sha256 ?? sha256File(sourceSettings));
        chmodSync(stagedSettings, 0o600); // may hold an API key, as `writeSettings` keeps it
      }

      rebuild = await replaceWithRollback(targetDir, replaced, async () => {
        renameSync(stagedStore, targetStore);
        if (withSettings) renameSync(stagedSettings, targetSettings);
        const store = openStore(targetDir, { onUpgrade: options.onUpgrade, lockHeld: true });
        try {
          migrateStore(store);
          return await rebuildDatabase(store, targetDb, {
            cpiFile: options.cpiFile,
            onProgress: options.onProgress,
          });
        } finally {
          store.close();
        }
      });
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
    return { dataDir: targetDir, backupDir: sourceDir, sha256: hash, bytes, settingsRestored: withSettings, rebuild };
  } finally {
    release();
  }
}
