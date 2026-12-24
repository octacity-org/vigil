/**
 * Stored metrics follow the definitions of the running release (#518). A release that changes a definition touches no
 * report, so the server computes values stored under another version again after its start, without a rebuild.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseKapXls } from "@vigil/core";
import { close, connect, type Database, loadFiling, readerOf, rows } from "../src/db.ts";
import { METRIC_DEFINITIONS_VERSION, reportsWithStaleMetrics } from "../src/metrics-store.ts";
import { computeAndStore } from "../src/report-metrics.ts";
import { startServer, type VigilServer } from "../src/server.ts";
import { type FixtureFiling, fileName, kapHtml } from "./fixtures/index.ts";

/** A first quarter: gross margin 25% = 50,000 / 200,000. */
const report = (disclosureId: number, year: number, gross = 50_000): FixtureFiling => ({
  ticker: "TSTMD",
  disclosureId,
  year,
  quarter: 1,
  family: "general",
  unit: "1.000 TL",
  multiplier: 1_000n,
  consolidation: "Konsolide",
  published: `10.05.${year} 18:00:00`,
  tables: [
    {
      role: "310003",
      headers: [
        `Cari Dönem <br>01.01.${year} - 31.03.${year}`,
        `Önceki Dönem <br>01.01.${year - 1} - 31.03.${year - 1}`,
      ],
      rows: [
        { row: 3, label: "Hasılat", values: { 4: 200_000, 5: 150_000 } },
        { row: 31, label: "BRÜT KAR (ZARAR)", values: { 4: gross, 5: 30_000 } },
      ],
    },
  ],
});
const [OLD, NEW] = [9_518_001, 9_518_002];
const load = async (db: Database) => {
  for (const f of [report(OLD, 2025), report(NEW, 2026)]) {
    await loadFiling(db, parseKapXls(kapHtml(f), fileName(f)));
    await computeAndStore(db, f.disclosureId);
  }
};
/** As the previous release left it: another version, and a value this release does not compute. */
const age = (db: Database, id: number) =>
  db.con.run(`UPDATE metrics SET definition_version = '2026-11-01',
    value = CASE WHEN metric_code = 'gross_margin' AND status = 'ok' THEN '0.99' ELSE value END
    WHERE disclosure_id = ${id}`);
const MARGIN = `SELECT DISTINCT disclosure_id, value, definition_version AS version FROM metrics
  WHERE metric_code = 'gross_margin' AND status = 'ok' AND period_type = 'three_month'
    AND period_end = make_date(CASE WHEN disclosure_id = ${OLD} THEN 2025 ELSE 2026 END, 3, 31)
  ORDER BY disclosure_id`;
const margins = async (db: Database) =>
  (await rows(db, MARGIN)).map((r) => [Number(r.disclosure_id), r.value, r.version]);

test("reportsWithStaleMetrics: other versions only, newest period first", async () => {
  const db = await connect(":memory:");
  try {
    await load(db);
    expect(await reportsWithStaleMetrics(db)).toEqual([]);
    await age(db, OLD);
    expect(await reportsWithStaleMetrics(db)).toEqual([OLD]);
    expect(await reportsWithStaleMetrics(db, "2027-01-01")).toEqual([NEW, OLD]);
    await computeAndStore(db, OLD);
    expect(await reportsWithStaleMetrics(db)).toEqual([]);
  } finally {
    close(db);
  }
});

describe("after a new release", () => {
  let dataDir: string;
  let server: VigilServer | null = null;
  let logs: string[] = [];
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "vigil-definitions-"));
  });
  afterEach(async () => {
    await server?.stop({ timeoutMs: 5_000 });
    server = null;
    rmSync(dataDir, { recursive: true, force: true });
  });
  const start = async () => {
    logs = [];
    server = await startServer({ dataDir, port: 0, collect: false, log: (_level, message) => logs.push(message) });
    return server;
  };
  const written = async (change: (db: Database) => Promise<unknown>) => {
    const db = await connect(join(dataDir, "vigil.duckdb"));
    try {
      await load(db);
      await change(db);
    } finally {
      close(db);
    }
  };

  test("done when: old values are replaced without a rebuild, and a second start computes nothing", async () => {
    await written(async (db) => {
      await age(db, OLD);
      await age(db, NEW);
      expect((await margins(db)).map((m) => m[1])).toEqual(["0.99", "0.99"]);
    });
    let s = await start();
    expect((await fetch(`${s.url}/v1/ready`)).ok).toBe(true);
    await s.processed();
    expect(logs).toContain("metrics computed again");
    expect(await margins(readerOf(s.db))).toEqual([
      [OLD, "0.25", METRIC_DEFINITIONS_VERSION],
      [NEW, "0.25", METRIC_DEFINITIONS_VERSION],
    ]);

    await s.stop({ timeoutMs: 5_000 });
    s = await start();
    await s.processed();
    expect(logs).not.toContain("computing metrics again");
  }, 30_000);

  test("a server stopped during the run goes on at the next start", async () => {
    await written((db) => age(db, OLD)); // as if stopped after the newer report
    const s = await start();
    await s.processed();
    expect((await margins(readerOf(s.db))).map((m) => m[1])).toEqual(["0.25", "0.25"]);
  }, 30_000);
});
