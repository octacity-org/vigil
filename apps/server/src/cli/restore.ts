/**
 * Restore a backup into the data folder and rebuild DuckDB from the restored archive (#193). Stop Vigil first.
 *
 *   bun run restore --from backups/vigil
 *   bun run restore --from backups/vigil --data data --overwrite
 *
 * Exits 1 when the restore fails, or when a stored report could not be parsed or checked (the data is restored without
 * it); 2 for wrong arguments.
 */
import { parseArgs } from "node:util";
import { restoreData } from "../backup.ts";
import { DEFAULT_DATA_DIR } from "../settings.ts";
import { upgradeMessage } from "../zova.ts";

const usage = "Usage: bun run restore --from backups/vigil [--data data] [--overwrite]";

let parsed: ReturnType<typeof parseArgs>;
try {
  parsed = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      from: { type: "string" },
      data: { type: "string", default: DEFAULT_DATA_DIR },
      overwrite: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
    strict: true,
  });
} catch (err) {
  console.error((err as Error).message);
  console.error(usage);
  process.exit(2);
}

if (parsed.values.help) {
  console.log(usage);
  process.exit(0);
}
if (!parsed.values.from) {
  console.error("--from is required");
  console.error(usage);
  process.exit(2);
}

try {
  let shown = 0;
  const summary = await restoreData(String(parsed.values.from), String(parsed.values.data), {
    overwrite: Boolean(parsed.values.overwrite),
    onUpgrade: (u) => console.log(upgradeMessage(u)),
    onProgress: (done, total) => {
      if (done === total || done - shown >= 100) {
        console.log(`  ${done} / ${total}`);
        shown = done;
      }
    },
  });
  const r = summary.rebuild;
  console.log(`Restored ${summary.backupDir} into ${summary.dataDir}`);
  console.log(`  vigil.zova: ${summary.bytes} bytes, SHA-256 ${summary.sha256}`);
  console.log(`  vigil.settings.json: ${summary.settingsRestored ? "restored" : "not in the backup"}`);
  console.log(`Rebuilt DuckDB: loaded ${r.loaded} | failed ${r.failed.length} | facts ${r.facts}`);
  for (const f of r.failed) console.log(`  ${f.file_name}: ${f.reason}`);
  console.log(`Reports blocked by a failing check: ${r.blocked} | findings: ${r.findings}`);
  console.log("Company metadata is not in the backup: run bun run companies, then bun run rebuild.");
  process.exit(r.failed.length > 0 ? 1 : 0);
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
