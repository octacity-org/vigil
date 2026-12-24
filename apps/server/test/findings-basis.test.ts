/**
 * Stored findings follow the company types and the thresholds of the running release (#403). A release that only
 * changes `company-types.json` or `config/vigil.json` touches no report, so the server compares what each company's
 * findings were computed under with what is in force, at every start.
 *
 * The report has only S1 inputs: margin 20% against 40% a year earlier (−2,000 bps) on 200 mn TL of revenue, worth
 * 40 mn TL, 4% of 1,000 mn TL of total assets, so it is an S1 finding for a real-sector company and only for one.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseKapXls } from "@vigil/core";
import { CONFIG } from "../../../packages/core/test/helpers.ts";
import { close, connect, loadFiling, readerOf, rows } from "../src/db.ts";
import { emit } from "../src/events.ts";
import { storeRawFile } from "../src/raw-files.ts";
import {
  companiesWithStaleFindings,
  computeAndStoreFindings,
  recomputeCompanyFindings,
} from "../src/report-findings.ts";
import { startServer, type VigilServer } from "../src/server.ts";
import { migrateStore } from "../src/store-schema.ts";
import { openStore } from "../src/zova.ts";
import { type FixtureFiling, fileName, kapHtml } from "./fixtures/index.ts";

const report = (disclosureId = 9_403_001, quarter = 2): FixtureFiling => ({
  ticker: "TSTTY",
  disclosureId,
  year: 2026,
  quarter,
  family: "general",
  unit: "1.000 TL",
  multiplier: 1_000n,
  consolidation: "Konsolide",
  published: "17.08.2026 19:05:18",
  tables: [
    {
      role: "210015",
      headers: ["Cari Dönem <br>30.06.2026", "Önceki Dönem <br>31.12.2025"],
      rows: [{ row: 129, label: "TOPLAM VARLIKLAR", values: { 4: 1_000_000, 5: 900_000 } }],
    },
    {
      role: "310003",
      headers: [
        "Cari Dönem <br>01.01.2026 - 30.06.2026",
        "Önceki Dönem <br>01.01.2025 - 30.06.2025",
        "Cari Dönem 3 Aylık <br>01.04.2026 - 30.06.2026",
        "Önceki Dönem 3 Aylık <br>01.04.2025 - 30.06.2025",
      ],
      rows: [
        { row: 3, label: "Hasılat", values: { 4: 400_000, 5: 300_000, 6: 200_000, 7: 150_000 } },
        { row: 4, label: "Satışların Maliyeti", values: { 4: -300_000, 5: -200_000, 6: -160_000, 7: -90_000 } },
        {
          row: 5,
          label: "TİCARİ FAALİYETLERDEN BRÜT KAR (ZARAR)",
          values: { 4: 100_000, 5: 100_000, 6: 40_000, 7: 60_000 },
        },
      ],
    },
  ],
});
const MEMBER = "c".repeat(32);
const typed = (type: "real_sector" | "financial") => new Map([[MEMBER, { type }]]);

describe("companiesWithStaleFindings", () => {
  test("a changed type or configuration version is stale until the findings are computed again", async () => {
    const db = await connect(":memory:");
    try {
      const f = report();
      await loadFiling(db, parseKapXls(kapHtml(f), fileName(f)));
      await db.con.run(`UPDATE companies SET mkk_member_oid = '${MEMBER}'`);
      const stale = (config = CONFIG, type: "real_sector" | "financial" = "real_sector") =>
        companiesWithStaleFindings(db, config, typed(type));

      expect(await stale()).toEqual(["TSTTY"]); // nothing recorded yet
      await computeAndStoreFindings(db, f.disclosureId, { config: CONFIG, companyTypes: typed("real_sector") });
      expect(await stale()).toEqual([]);
      expect(await stale(CONFIG, "financial")).toEqual(["TSTTY"]);
      const next = { ...CONFIG, version: "2027-01-01" };
      expect(await stale(next)).toEqual(["TSTTY"]);
      await recomputeCompanyFindings(db, ["TSTTY"], { config: next, companyTypes: typed("real_sector") });
      expect(await stale(next)).toEqual([]);
    } finally {
      close(db);
    }
  });

  test("one report computed again does not speak for a company's other reports", async () => {
    const db = await connect(":memory:");
    try {
      const [first, second] = [report(), report(9_403_002, 1)];
      for (const f of [first, second]) await loadFiling(db, parseKapXls(kapHtml(f), fileName(f)));
      await computeAndStoreFindings(db, second.disclosureId, { config: CONFIG });
      expect(await companiesWithStaleFindings(db, CONFIG)).toEqual(["TSTTY"]);
      await recomputeCompanyFindings(db, ["TSTTY"], { config: CONFIG });
      expect(await companiesWithStaleFindings(db, CONFIG)).toEqual([]);
    } finally {
      close(db);
    }
  });
});

describe("between two server starts", () => {
  let dataDir: string;
  let server: VigilServer | null = null;
  let logs: string[] = [];
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "vigil-basis-"));
  });
  afterEach(async () => {
    await server?.stop({ timeoutMs: 5_000 });
    rmSync(dataDir, { recursive: true, force: true });
  });

  const restart = async (type: "real_sector" | "financial") => {
    await server?.stop({ timeoutMs: 5_000 });
    logs = [];
    server = await startServer({
      dataDir,
      port: 0,
      collect: false,
      companyTypes: typed(type),
      log: (_level, message) => logs.push(message),
    });
    return server;
  };
  const until = async (done: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 200; i++) {
      if (await done()) return;
      await Bun.sleep(25);
    }
    throw new Error(`not reached; log: ${logs.join(", ")}`);
  };
  // The server writes meanwhile, so the test reads on connections of its own (#483).
  const read = (s: VigilServer, sql: string) => rows(readerOf(s.db), sql);
  const rules = async (s: VigilServer) => (await read(s, "SELECT rule FROM findings")).map((r) => r.rule);

  test("done when: a changed type makes the company's S1 finding appear or disappear, without a rebuild", async () => {
    const store = openStore(dataDir);
    migrateStore(store);
    const f = report();
    storeRawFile(
      store,
      new TextEncoder().encode(kapHtml(f)),
      { fileName: fileName(f), sourceUrl: "file:///raw", downloadedAt: new Date("2026-10-20T08:00:00Z") },
      {
        onStored: (s, x) =>
          emit(s, "report_stored", x.object_id, { disclosure_id: x.disclosure_id, file_name: x.file_name }),
      },
    );
    store.close();

    let s = await restart("financial");
    await until(async () => (await read(s, "SELECT 1 FROM reports")).length === 1);
    await until(() => logs.includes("processed reports"));
    await s.queue.add("member id", () => s.db.con.run(`UPDATE companies SET mkk_member_oid = '${MEMBER}'`));
    expect(await rules(s)).toEqual([]);

    s = await restart("real_sector");
    await until(() => logs.includes("findings computed again"));
    expect(await rules(s)).toEqual(["gross_margin_change"]);

    s = await restart("real_sector");
    await until(async () => (await fetch(`${s.url}/v1/ready`)).ok);
    expect(await companiesWithStaleFindings(readerOf(s.db), CONFIG, typed("real_sector"))).toEqual([]);
    expect(logs).not.toContain("computing findings again"); // nothing changed, nothing computed

    s = await restart("financial");
    await until(() => logs.includes("findings computed again"));
    expect(await rules(s)).toEqual([]);
  }, 30_000);
});
