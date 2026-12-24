/**
 * S2 and S3 read their rows by canonical item (#409), tested apart from the author (CONTRIBUTING rule 5). A filing
 * whose rows are renumbered gives the same finding, read from the new rows; the evidence keeps the filing's own row
 * ids. The filings are built from golden files, which have an S2 (AKENR 2026/2) and an S3 (BIOEN 2026/2) finding;
 * the expected values come from the unshifted run, by construction.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { ParsedFiling, ParsedFinancialFact } from "../src/parser.ts";
import { detectCashProfitQualityDivergence, detectRestatementTripwire, type SignalObject } from "../src/signals.ts";
import {
  accrualCase,
  CONFIG,
  fact,
  filing,
  GOLDEN_DIR,
  MANUFACTURING,
  NO_YEAR_END,
  periodFromLabel,
  readCsv,
} from "./helpers.ts";

const STATEMENTS: Record<string, ParsedFinancialFact["statement_type"]> = {
  balance_sheet: "BALANCE_SHEET",
  income_statement: "INCOME_STATEMENT",
  cash_flow: "CASH_FLOW_INDIRECT",
};

/** A 2026/2 filing built from its golden file, as the parser would give it. */
function fromGolden(file: string): ParsedFiling {
  const lines = readCsv(join(GOLDEN_DIR, "2026_2", file)).filter((l) => l.raw_value !== "");
  const facts = lines.map((l) =>
    fact({
      company_code: l.company,
      disclosure_id: Number(l.disclosure_id),
      template_family: l.template,
      role_code: (l.table_id as string).split("_").pop() as string,
      statement_type: STATEMENTS[l.statement as string] ?? "OTHER",
      row_id: l.row_id,
      label_tr: l.row_label,
      column_class: l.column,
      ...periodFromLabel(l.period_label as string),
      period_label: l.period_label,
      is_restated_comparative: (l.period_label as string).includes("Önceki Dönem"),
      raw_value: BigInt(l.raw_value as string),
      scale_unit: l.scale_unit,
      normalized_value_tl: BigInt(l.value_tl as string),
    }),
  );
  const first = lines[0] as Record<string, string>;
  return filing({
    company_code: first.company,
    disclosure_id: Number(first.disclosure_id),
    role_codes: [...new Set(facts.map((f) => f.role_code))],
    period_start: "2026-01-01",
    period_end: "2026-06-30",
    facts,
  });
}

const rowOf = (id: string) => Number(id.split("-").pop());
/** The filing with every row of `role` moved down by `by`. */
function shifted(f: ParsedFiling, role: string, by: number): ParsedFiling {
  return {
    ...f,
    facts: f.facts.map((x) =>
      x.role_code === role ? { ...x, row_id: x.row_id.replace(/-row-(\d+)$/, (_m, n) => `-row-${Number(n) + by}`) } : x,
    ),
  };
}
/** The filing with the labels of `role` changed, so no row map knows them. */
const unknownLabels = (f: ParsedFiling, role: string): ParsedFiling => ({
  ...f,
  facts: f.facts.map((x) => (x.role_code === role ? { ...x, label_tr: `${x.label_tr} (yeni)` } : x)),
});
const ids = (s: SignalObject) => s.evidence_chain.map((e) => e.row_id);
const moved = (id: string, role: string, by: number) =>
  id.includes(`_role_${role}-`) ? id.replace(/-row-\d+$/, `-row-${rowOf(id) + by}`) : id;

describe("S2 by canonical item (AKENR 2026/2)", () => {
  const akenr = fromGolden("AKENR_1649474.csv");
  const income = akenr.role_codes.find((r) => r.startsWith("31")) as string;
  // S2 also needs the previous year end (#67). The golden file has none, so a synthetic one is used: profit 1,000 mn and
  // operating cash flow −9,000 mn TL, which puts the ratio above the threshold.
  const yearEnd = accrualCase({
    profit: [null, null, 1_000_000_000n],
    cash: [null, null, -9_000_000_000n],
    assets: [1n, 1n],
  }).context;
  const detect = (f: ParsedFiling) => detectCashProfitQualityDivergence(f, CONFIG, MANUFACTURING, yearEnd);
  const base = detect(akenr) as SignalObject;

  test("the golden filing has an S2 finding", () => {
    expect(base).not.toBeNull();
    expect(base.summary_metrics.profit_minus_ocf_ttm_tl).toBeGreaterThan(0n);
  });

  test.each([
    ["the income statement", () => income, 2],
    ["the cash flow statement", () => "520003", 3],
  ])("rows of %s moved down: the same numbers, evidence on the new rows", (_name, role, by) => {
    const s = detect(shifted(akenr, role(), by)) as SignalObject;
    expect(s).not.toBeNull();
    expect(s.summary_metrics).toEqual(base.summary_metrics);
    expect(s.severity_rank_score).toBe(base.severity_rank_score);
    // The previous year-end report keeps its own rows.
    expect(ids(s)).toEqual(
      base.evidence_chain.map((e) =>
        e.disclosure_id === akenr.disclosure_id ? moved(e.row_id, role(), by) : e.row_id,
      ),
    );
  });

  test("without the labels of the net profit's statement, there is no finding (nothing is guessed by number)", () => {
    expect(detect(unknownLabels(akenr, income))).toBeNull();
  });

  test("without the labels of the cash flow statement, there is no finding", () => {
    expect(detect(unknownLabels(akenr, "520003"))).toBeNull();
  });
});

describe("S3 by canonical item (BIOEN 2026/2)", () => {
  const bioen = fromGolden("BIOEN_1652232.csv");
  const base = detectRestatementTripwire(bioen, CONFIG, NO_YEAR_END) as SignalObject;
  const assetsRow = (s: SignalObject) => s.evidence_chain[0]?.row_id ?? "";

  test("the golden filing has an S3 finding, on total assets", () => {
    expect(base).not.toBeNull();
    const assets = bioen.facts.find((f) => f.row_id === assetsRow(base));
    expect(assets?.label_tr).toBe("TOPLAM VARLIKLAR");
    expect(base.evidence_chain.map((e) => e.column_class)).toEqual(["col-order-class-6", "col-order-class-5"]);
  });

  test("balance sheet rows moved down by 4: the same numbers, evidence on the new rows", () => {
    const s = detectRestatementTripwire(shifted(bioen, "210015", 4), CONFIG, NO_YEAR_END) as SignalObject;
    expect(s.summary_metrics).toEqual(base.summary_metrics);
    expect(ids(s)).toEqual(ids(base).map((id) => moved(id, "210015", 4)));
  });

  test("without total assets known to the maps, the first restated line is used, as documented", () => {
    const s = detectRestatementTripwire(unknownLabels(bioen, "210015"), CONFIG, NO_YEAR_END) as SignalObject;
    const firstC6 = bioen.facts.find(
      (f) => f.statement_type === "BALANCE_SHEET" && f.column_class === "col-order-class-6" && f.raw_value !== 0n,
    );
    expect(firstC6?.row_id).not.toBe(assetsRow(base));
    expect(assetsRow(s)).toBe(firstC6?.row_id as string);
  });
});
