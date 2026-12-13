/**
 * The data export (#192) checked against the hand-copied KATMR 2026/2 golden file, apart from its author
 * (CONTRIBUTING rule 5). The CSVs are read with the test helper's own RFC 4180 reader, not with DuckDB, so a
 * quoting or encoding mistake in the export shows up here the way it would in a spreadsheet.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { detectGrossMarginDeviation, type SignalObject } from "@vigil/core";
import { CONFIG, GOLDEN_DIR, katmrFromGolden, MANUFACTURING, readCsv } from "../../../packages/core/test/helpers.ts";
import { close, connect, loadFiling } from "../src/db.ts";
import { exportUserData } from "../src/export.ts";
import { writeFindings } from "../src/findings-store.ts";
import { refreshMetrics } from "../src/report-metrics.ts";

const KATMR = 1651411;
/** Golden cells with a value: an empty cell (README rule 4) is recorded in the golden file but is not a fact. */
const golden = readCsv(join(GOLDEN_DIR, "2026_2", "KATMR_1651411.csv")).filter((g) => g.value_tl !== "");

describe("export of KATMR 2026/2 (#192)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vigil-export-katmr-"));
  const dbPath = join(dir, "vigil.duckdb");
  const db = await connect(dbPath);
  try {
    const katmr = katmrFromGolden();
    await loadFiling(db, katmr);
    await refreshMetrics(db, KATMR);
    const s1 = detectGrossMarginDeviation(katmr, CONFIG, MANUFACTURING) as SignalObject;
    await writeFindings(db, [KATMR], [s1], { configVersion: CONFIG.version });
  } finally {
    close(db);
  }
  const out = join(dir, "export");
  const summary = await exportUserData(dbPath, out);
  const facts = readCsv(summary.files.factsCsv);

  test("every golden cell is in facts.csv with its exact TL value and its Turkish label", () => {
    expect(facts).toHaveLength(golden.length);
    for (const g of golden) {
      const f = facts.find((x) => x.row_id === g.row_id && x.column_class === g.column);
      expect(f, `${g.row_id} ${g.column}`).toBeDefined();
      expect(f?.normalized_value_tl).toBe(g.value_tl);
      expect(f?.label_tr).toBe(g.row_label);
      expect(f?.disclosure_id).toBe(String(KATMR));
    }
    expect(golden.length).toBeGreaterThan(60);
    // Turkish capitals and a label with parentheses survive as written.
    expect(facts.map((f) => f.label_tr)).toContain("TİCARİ FAALİYETLERDEN BRÜT KAR (ZARAR)");
  });

  test("each CSV starts with one UTF-8 byte-order mark and no other", () => {
    for (const file of [summary.files.factsCsv, summary.files.metricsCsv, summary.files.findingsCsv]) {
      const bytes = readFileSync(file);
      expect(Array.from(bytes.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      expect(Array.from(bytes.subarray(3, 6))).not.toEqual([0xef, 0xbb, 0xbf]);
    }
  });

  test("findings.csv holds the S1 finding at −2596 bps, without a title column", () => {
    const findings = readCsv(summary.files.findingsCsv);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      id: "2026-2-KATMR-gross_margin_change",
      rule: "gross_margin_change",
      size_value: "-2596",
      size_unit: "bps",
    });
    expect(findings[0]).not.toHaveProperty("title");
    // The summary is JSON with commas and quotes inside one field: it must come back whole.
    expect(JSON.parse(findings[0]?.summary as string)).toMatchObject({ delta_bps: -2596 });
  });

  test("metrics.csv has the 3-month gross margin change as the same whole −2596 bps", () => {
    const metrics = readCsv(summary.files.metricsCsv);
    const change = metrics.find((m) => m.metric_code === "gross_margin_change" && m.period_type === "three_month");
    expect(change).toMatchObject({ unit: "bps", value: "-2596" });
  });

  test("the DuckDB copy answers the same golden cell", async () => {
    const instance = await DuckDBInstance.create(summary.files.duckdb, { access_mode: "READ_ONLY" });
    const con = await instance.connect();
    try {
      const reader = await con.runAndReadAll(
        "SELECT normalized_value_tl::VARCHAR AS v FROM facts WHERE row_id = $1 AND column_class = $2",
        ["general_role_310003-row-5", "col-order-class-6"],
      );
      expect(reader.getRowObjectsJS()).toEqual([{ v: "189492068" }]);
    } finally {
      con.closeSync();
      instance.closeSync();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
