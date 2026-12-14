/**
 * Back up the data folder (archive and settings) while Vigil is stopped (#193).
 *
 *   bun run backup
 *   bun run backup --data data --out backups/vigil
 *   bun run backup --out backups/vigil --overwrite
 */
import { join } from "node:path";
import { parseArgs } from "node:util";
import { backupData } from "../backup.ts";
import { DEFAULT_DATA_DIR } from "../settings.ts";

const usage = "Usage: bun run backup [--data data] [--out backups/vigil] [--overwrite]";

let parsed: ReturnType<typeof parseArgs>;
try {
  parsed = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      data: { type: "string", default: DEFAULT_DATA_DIR },
      out: { type: "string", default: join("backups", "vigil") },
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

try {
  const summary = await backupData(String(parsed.values.data), String(parsed.values.out), {
    overwrite: Boolean(parsed.values.overwrite),
  });
  console.log(`Backed up to ${summary.outDir}`);
  console.log(`  vigil.zova: ${summary.bytes} bytes, SHA-256 ${summary.sha256}`);
  console.log(`  vigil.settings.json: ${summary.settingsIncluded ? "included (may hold an API key)" : "not present"}`);
  console.log("Note: Backed up KAP data remains subject to KAP's terms of use.");
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
