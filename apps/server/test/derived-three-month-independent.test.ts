/**
 * Independent tests of the derived 3-month values in stored metrics (#357), written apart from the implementation
 * (CONTRIBUTING.md Rule 5). Every expected number is worked out by hand in the comments here.
 *
 * The rule under test (decision 0014): 3 months = year to date − round(previous year to date × CPI factor), where the
 * factor is CPI(period end) / CPI(previous period end) and the rounding is half away from zero. A reported 3-month
 * column always wins.
 *
 * TÜİK CPI (2025=100), copied from `reference/cpi-tr.csv`:
 *
 * | Month | Index |   | Month | Index |
 * |---|---|---|---|---|
 * | 2025-09 | 105.780006 | | 2026-06 | 129.99 |
 * | 2025-12 | 110.386963 | | 2026-09 | 137.23 |
 * | 2026-03 | 121.47 | | | |
 *
 * Factors as reduced fractions:
 * - Q4 2025: 110386963 / 105780006
 * - Q2 2026: 129.99 / 121.47 = 12999 / 12147 = 4333 / 4049 (divided by 3)
 * - Q3 2026: 137.23 / 129.99 = 13723 / 12999
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Metric, MetricsResponse } from "@vigil/api-types";
import { parseKapXls } from "@vigil/core";
import { katmrFromGolden } from "../../../packages/core/test/helpers.ts";
import { metricRoutes } from "../src/api/metrics.ts";
import { CPI_FILE, readCpiFile } from "../src/cpi.ts";
import { close, connect, type Database, loadFiling } from "../src/db.ts";
import { readMetrics } from "../src/metrics-store.ts";
import { refreshMetrics } from "../src/report-metrics.ts";
import { type ApiHarness, apiHarness } from "./api-harness.ts";
import { type FixtureFiling, type FixtureRow, fileName, kapHtml } from "./fixtures/index.ts";

/** The series that ships with Vigil: real TÜİK values. */
const CPI = readCpiFile(CPI_FILE);

const END = { 1: "31.03", 2: "30.06", 3: "30.09", 4: "31.12" } as const;
type Quarter = keyof typeof END;

interface Spec {
  ticker: string;
  id: number;
  year: number;
  quarter: Quarter;
  /** Income statement: columns 4 and 5 are year to date, 6 and 7 the 3-month columns of a Q2 or Q3 report. */
  income: FixtureRow[];
  /** Cash flow statement: year to date only. */
  cash?: FixtureRow[];
  consolidation?: FixtureFiling["consolidation"];
}

const LABELS: Record<number, string> = {
  2: "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI",
  3: "Hasılat",
  7: "Amortisman ve İtfa Gideri İle İlgili Düzeltmeler",
  31: "BRÜT KAR (ZARAR)",
  32: "Genel Yönetim Giderleri",
  33: "Pazarlama Giderleri",
  34: "Araştırma ve Geliştirme Giderleri",
  38: "ESAS FAALİYET KARI (ZARARI)",
};

const line = (row: number, values: Record<number, number>): FixtureRow => ({
  row,
  label: LABELS[row] as string,
  values,
});

function report(s: Spec): FixtureFiling {
  const end = END[s.quarter];
  const headers = [
    `Cari Dönem <br>01.01.${s.year} - ${end}.${s.year}`,
    `Önceki Dönem <br>01.01.${s.year - 1} - ${end}.${s.year - 1}`,
  ];
  const incomeHeaders = [...headers];
  if (s.quarter === 2 || s.quarter === 3) {
    const start = s.quarter === 2 ? "01.04" : "01.07";
    incomeHeaders.push(
      `Cari Dönem 3 Aylık <br>${start}.${s.year} - ${end}.${s.year}`,
      `Önceki Dönem 3 Aylık <br>${start}.${s.year - 1} - ${end}.${s.year - 1}`,
    );
  }
  const tables = [{ role: "310003", headers: incomeHeaders, rows: s.income }];
  if (s.cash) tables.push({ role: "520003", headers, rows: s.cash });
  return {
    ticker: s.ticker,
    disclosureId: s.id,
    year: s.year,
    quarter: s.quarter,
    family: "general",
    unit: "TL",
    multiplier: 1n,
    consolidation: s.consolidation ?? "Konsolide",
    published: "15.11.2026 18:00:00",
    tables,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// TSTDV: the 2025 year end and its 9-month report.
//
// Q4 2024, from the comparative columns of the same two reports (#516), so with the same factor as Q4 2025. The
// 9-month amounts are multiples of the September index, so the adjusted amounts are the same multiples of December's:
//   revenue      9M = 4 × 105,780,006 = 423,120,024 → 4 × 110,386,963 = 441,547,852
//   gross profit 9M = 1 × 105,780,006               →                   110,386,963
//   Q4 revenue 320,000,000 → 12M = 761,547,852
//   Q4 gross profit 50,000,000 → 12M = 160,386,963
//   Q4 margin = 50 / 320 = 0.15625
//
// Q4 2025 (factor 110386963 / 105780006):
//   revenue      9M =  528,900,030 (5 × 105,780,006)    →  551,934,815 (5 × 110,386,963)
//   gross profit 9M =  158,670,009 (1.5 ×)              →  165,580,444.5 → 165,580,445 (half away from zero)
//   g&a          9M =  −17,630,001 (−1/6 ×)             →  −18,397,827.17 → −18,397,827
//   selling      9M =  −52,890,003 (−0.5 ×)             →  −55,193,481.5 → −55,193,482
//   r&d          9M =  −35,260,002 (−1/3 ×)             →  −36,795,654.33 → −36,795,654
//   op. profit   9M =  105,780,006 (1 ×)                →  110,386,963
//   d&a          9M =  158,670,009 (1.5 ×)              →  165,580,445
//   cfo          9M = −158,670,009 (−1.5 ×)             → −165,580,445
// Q4 amounts wanted, and the 12M cell = Q4 + adjusted 9M:
//   revenue      400,000,000 → 951,934,815
//   gross profit 100,000,000 → 265,580,445
//   g&a          −10,000,000 → −28,397,827
//   selling      −20,000,000 → −75,193,482
//   r&d           −5,000,000 → −41,795,654
//   op. profit    70,000,000 → 180,386,963
//   d&a           15,000,000 → 180,580,445
//   cfo           42,000,000 → −123,580,445
//   margin = 100 / 400 = 0.25
//   EBITDA A = 100 − 10 − 20 − 5 + 15 = 80 million; EBITDA B = 70 + 15 = 85 million
//
// Change = (0.25 − 0.15625) × 10,000 = 937.5 bps exactly (both margins are binary fractions) → 938 (half to even).
// The Q3 3-month columns hold unrelated amounts that must not be used, and so do 2024's own reports.
// ---------------------------------------------------------------------------------------------------------------------
const ID = { q3_2024: 8_357_001, q4_2024: 8_357_002, q3_2025: 8_357_003, q4_2025: 8_357_004 };
const junk = { 5: 7_777_777 };

/** 2024's own reports: in the database, but not used. */
const Q3_2024 = report({
  ticker: "TSTDV",
  id: ID.q3_2024,
  year: 2024,
  quarter: 3,
  income: [line(3, { 4: 317_433_632, ...junk, 6: 1_000 }), line(31, { 4: 200_000_000, ...junk, 6: 900 })],
});
const Q4_2024 = report({
  ticker: "TSTDV",
  id: ID.q4_2024,
  year: 2024,
  quarter: 4,
  income: [line(3, { 4: 657_336_692, ...junk }), line(31, { 4: 134_334_173, ...junk })],
});
const Q3_2025 = report({
  ticker: "TSTDV",
  id: ID.q3_2025,
  year: 2025,
  quarter: 3,
  income: [
    line(3, { 4: 528_900_030, 5: 423_120_024, 6: 1_000, 7: 7_777_777 }),
    line(31, { 4: 158_670_009, 5: 105_780_006, 6: 900, 7: 7_777_777 }),
    line(32, { 4: -17_630_001, 6: -1 }),
    line(33, { 4: -52_890_003, 6: -1 }),
    line(34, { 4: -35_260_002, 6: -1 }),
    line(38, { 4: 105_780_006, 6: 800 }),
  ],
  cash: [line(2, { 4: -158_670_009 }), line(7, { 4: 158_670_009 })],
});
const Q4_2025 = report({
  ticker: "TSTDV",
  id: ID.q4_2025,
  year: 2025,
  quarter: 4,
  income: [
    line(3, { 4: 951_934_815, 5: 761_547_852 }),
    line(31, { 4: 265_580_445, 5: 160_386_963 }),
    line(32, { 4: -28_397_827 }),
    line(33, { 4: -75_193_482 }),
    line(34, { 4: -41_795_654 }),
    line(38, { 4: 180_386_963 }),
  ],
  cash: [line(2, { 4: -123_580_445 }), line(7, { 4: 180_580_445 })],
});
// ---------------------------------------------------------------------------------------------------------------------
// TSTDW: Q1 to Q3 of 2026.
//
// Q1 (reported; the cumulative columns cover three months):
//   revenue 48,588,000, gross profit 12,147,000 → margin 0.25; a year earlier 2 / 10 million = 0.2
//   EBITDA A = 12,147,000 − 2,429,400 − 1,214,700 − 607,350 + 3,644,100 = 11,539,650
//   EBITDA B = 6,073,500 + 3,644,100 = 9,717,600
//   cfo = −5,000,000
//
// Q2 (factor 4333 / 4049):
//   d&a: 3,644,100 = 0.3 × 12,147,000 → 0.3 × 12,999,000 = 3,899,700; 3 months = 9,000,000 − 3,899,700 = 5,100,300
//   cfo: −5,000,000 × 4333 / 4049 = −5,350,703.88 → −5,350,704; 3 months = 2,000,000 + 5,350,704 = 7,350,704
//   3-month columns: gross profit 14 / revenue 40 million = 0.35 (a year earlier 6 / 30 = 0.2 → 1500 bps)
//   EBITDA A = 14,000,000 − 3,000,000 − 2,000,000 − 1,000,000 + 5,100,300 = 13,100,300
//   EBITDA B = 7,000,000 + 5,100,300 = 12,100,300
//
// Q3 (factor 13723 / 12999):
//   d&a: 9,000,000 × 13723 / 12999 = 9,501,269.33 → 9,501,269; 3 months = 15,000,000 − 9,501,269 = 5,498,731
//   cfo: 2,000,000 × 13723 / 12999 = 2,111,393.18 → 2,111,393; 3 months = 1,000,000 − 2,111,393 = −1,111,393
//   3-month columns: gross profit 9 / revenue 45 million = 0.2
//   EBITDA A = 9,000,000 − 2,500,000 − 1,500,000 − 500,000 + 5,498,731 = 9,998,731
//   EBITDA B = 4,000,000 + 5,498,731 = 9,498,731
// ---------------------------------------------------------------------------------------------------------------------
const W = { q1: 8_357_101, q2: 8_357_102, q3: 8_357_103 };

const W1 = report({
  ticker: "TSTDW",
  id: W.q1,
  year: 2026,
  quarter: 1,
  income: [
    line(3, { 4: 48_588_000, 5: 10_000_000 }),
    line(31, { 4: 12_147_000, 5: 2_000_000 }),
    line(32, { 4: -2_429_400 }),
    line(33, { 4: -1_214_700 }),
    line(34, { 4: -607_350 }),
    line(38, { 4: 6_073_500 }),
  ],
  cash: [line(2, { 4: -5_000_000 }), line(7, { 4: 3_644_100 })],
});
/** A new object each time, so a test may remove a cell. */
const w2 = () =>
  report({
    ticker: "TSTDW",
    id: W.q2,
    year: 2026,
    quarter: 2,
    income: [
      line(3, { 4: 100_000_000, 6: 40_000_000, 7: 30_000_000 }),
      line(31, { 4: 30_000_000, 6: 14_000_000, 7: 6_000_000 }),
      line(32, { 4: -7_000_000, 6: -3_000_000 }),
      line(33, { 4: -5_000_000, 6: -2_000_000 }),
      line(34, { 4: -2_000_000, 6: -1_000_000 }),
      line(38, { 4: 15_000_000, 6: 7_000_000 }),
    ],
    cash: [line(2, { 4: 2_000_000 }), line(7, { 4: 9_000_000 })],
  });
const W3 = report({
  ticker: "TSTDW",
  id: W.q3,
  year: 2026,
  quarter: 3,
  income: [
    line(3, { 4: 170_000_000, 6: 45_000_000 }),
    line(31, { 4: 45_000_000, 6: 9_000_000 }),
    line(32, { 4: -11_000_000, 6: -2_500_000 }),
    line(33, { 4: -8_000_000, 6: -1_500_000 }),
    line(34, { 4: -3_000_000, 6: -500_000 }),
    line(38, { 4: 22_000_000, 6: 4_000_000 }),
  ],
  cash: [line(2, { 4: 1_000_000 }), line(7, { 4: 15_000_000 })],
});

let db: Database;
beforeEach(async () => {
  db = await connect(":memory:");
});
afterEach(() => close(db));

async function load(...filings: FixtureFiling[]) {
  for (const f of filings) await loadFiling(db, parseKapXls(kapHtml(f), fileName(f)));
}
const refresh = (id: number) => refreshMetrics(db, id, { cpi: CPI });

async function metric(id: number, code: string, type = "three_month", end?: string) {
  const all = await readMetrics(db, id);
  return all.find((m) => m.metric_code === code && m.period_type === type && (!end || m.period_end === end));
}
type Stored = Awaited<ReturnType<typeof metric>>;
const inputsOf = (m: Stored) => (m?.inputs ?? []) as Record<string, unknown>[];
const needsOf = (m: Stored) => [...((m?.needs ?? []) as string[])].sort();
/** [input, value, disclosure, row, column] of the inputs that were read from a cell. */
const cellInputs = (m: Stored) =>
  inputsOf(m)
    .filter((i) => i.source_disclosure_id !== null)
    .map((i) => [
      i.input_code,
      i.value,
      Number(i.source_disclosure_id),
      Number(String(i.source_row_id).split("-").pop()),
      i.source_column_class,
    ]);
const C4 = "col-order-class-4";
const C5 = "col-order-class-5";

describe("Q4 gross margin with TÜİK CPI", () => {
  beforeEach(async () => {
    await load(Q3_2024, Q4_2024, Q3_2025, Q4_2025);
    await refresh(ID.q4_2025);
  });

  test("current Q4: 0.25, derived, from the 12-month and 9-month cells", async () => {
    const m = await metric(ID.q4_2025, "gross_margin", "three_month", "2025-12-31");
    expect(m).toMatchObject({ status: "ok", value: "0.25", derived: true, period_start: "2025-10-01" });
    expect(String(m?.formula)).toContain("110386963/105780006");
    expect(String(m?.formula)).toContain("derived_with_cpi");
    expect(cellInputs(m)).toEqual([
      ["gross_profit", "265580445", ID.q4_2025, 31, C4],
      ["gross_profit:previous_year_to_date", "158670009", ID.q3_2025, 31, C4],
      ["revenue", "951934815", ID.q4_2025, 3, C4],
      ["revenue:previous_year_to_date", "528900030", ID.q3_2025, 3, C4],
    ]);
  });

  test("prior-year Q4: 0.15625, from the comparative columns of the 2025 reports", async () => {
    const m = await metric(ID.q4_2025, "gross_margin", "three_month", "2024-12-31");
    expect(m).toMatchObject({ status: "ok", value: "0.15625", derived: true, period_start: "2024-10-01" });
    expect(String(m?.formula)).toContain("110386963/105780006");
    expect(cellInputs(m)).toEqual([
      ["gross_profit:prior_year", "160386963", ID.q4_2025, 31, C5],
      ["gross_profit:previous_year_to_date:prior_year", "105780006", ID.q3_2025, 31, C5],
      ["revenue:prior_year", "761547852", ID.q4_2025, 3, C5],
      ["revenue:previous_year_to_date:prior_year", "423120024", ID.q3_2025, 3, C5],
    ]);
  });

  test("change: exactly 937.5 bps rounds half to even to 938, from the two reports", async () => {
    const m = await metric(ID.q4_2025, "gross_margin_change");
    expect(m).toMatchObject({ status: "ok", value: "938", unit: "bps", derived: true });
    expect(String(m?.formula)).not.toContain("84334173");
    expect(cellInputs(m).map((i) => [i[2], i[4]])).toEqual([
      ...[C4, C4].flatMap((c) => [
        [ID.q4_2025, c],
        [ID.q3_2025, c],
      ]),
      ...[C5, C5].flatMap((c) => [
        [ID.q4_2025, c],
        [ID.q3_2025, c],
      ]),
    ]);
  });

  test("Q4 EBITDA A, EBITDA B and CFO, with ties rounded away from zero", async () => {
    for (const [code, value] of [
      ["ebitda_a", "80000000"],
      ["ebitda_b", "85000000"],
      ["cfo", "42000000"],
    ] as const) {
      const m = await metric(ID.q4_2025, code);
      expect(m).toMatchObject({ status: "ok", value, derived: true, period_start: "2025-10-01", unit: "TRY" });
      expect(cellInputs(m).map((i) => i[2])).toContain(ID.q3_2025);
    }
  });
});

describe("a tie whose even neighbour is below", () => {
  // Prior-year Q4 gross profit 70,000,000 → 12M = 70,000,000 + 110,386,963 = 180,386,963; margin 70 / 320 = 0.21875.
  // Change = (0.25 − 0.21875) × 10,000 = 312.5 bps exactly → 312 (half to even); rounding half up would give 313.
  test("change: exactly 312.5 bps rounds down to 312", async () => {
    const q4_2025 = report({
      ticker: "TSTDV",
      id: ID.q4_2025,
      year: 2025,
      quarter: 4,
      income: [line(3, { 4: 951_934_815, 5: 761_547_852 }), line(31, { 4: 265_580_445, 5: 180_386_963 })],
    });
    await load(Q3_2025, q4_2025);
    await refresh(ID.q4_2025);
    expect(await metric(ID.q4_2025, "gross_margin", "three_month", "2024-12-31")).toMatchObject({
      value: "0.21875",
      derived: true,
    });
    expect(await metric(ID.q4_2025, "gross_margin_change")).toMatchObject({
      status: "ok",
      value: "312",
      unit: "bps",
      derived: true,
    });
  });
});

describe("a missing report is not computable, never 0 or NaN", () => {
  test("Q4 without its 9-month report", async () => {
    await load(Q3_2024, Q4_2024, Q4_2025);
    await refresh(ID.q4_2025);
    for (const code of ["gross_margin", "gross_margin_change", "ebitda_a", "ebitda_b", "cfo"]) {
      const m = await metric(ID.q4_2025, code, "three_month", code === "gross_margin" ? "2025-12-31" : undefined);
      expect(m).toMatchObject({ status: "not_computable", value: null, derived: false });
      expect(m?.reason_code).toBe("missing_input");
      expect(String(m?.reason_message)).toContain("2025-09-30");
    }
    const previous = (...names: string[]) => names.map((n) => `${n}:previous_year_to_date`).sort();
    expect(needsOf(await metric(ID.q4_2025, "gross_margin", "three_month", "2025-12-31"))).toEqual(
      previous("gross_profit", "revenue"),
    );
    expect(needsOf(await metric(ID.q4_2025, "gross_margin_change"))).toEqual(
      [
        ...previous("gross_profit", "revenue"),
        ...previous("gross_profit", "revenue").map((n) => `${n}:prior_year`),
      ].sort(),
    );
    expect(needsOf(await metric(ID.q4_2025, "ebitda_a"))).toEqual(
      previous("gross_profit", "g_and_a", "selling_expenses", "r_and_d", "d_and_a"),
    );
    expect(needsOf(await metric(ID.q4_2025, "ebitda_b"))).toEqual(previous("operating_profit", "d_and_a"));
    expect(needsOf(await metric(ID.q4_2025, "cfo"))).toEqual(previous("cfo"));
    // Last year's quarter needs the same 9-month report; 2024's own reports do not stand in for it.
    const prior = await metric(ID.q4_2025, "gross_margin", "three_month", "2024-12-31");
    expect(prior).toMatchObject({ status: "not_computable", value: null });
    expect(needsOf(prior)).toEqual([
      "gross_profit:previous_year_to_date:prior_year",
      "revenue:previous_year_to_date:prior_year",
    ]);
  });

  test("last year restated between the two reports: its quarter and the change are not computable", async () => {
    // Total assets at 31.12.2024: 1,000 mn in the 9-month report, so 1,043.6 mn is expected in the year end, not 900.
    const assets = (f: FixtureFiling, opening: number): FixtureFiling => ({
      ...f,
      tables: [
        {
          role: "210015",
          headers: [`Cari Dönem <br>${f.quarter === 3 ? "30.09" : "31.12"}.2025`, "Önceki Dönem <br>31.12.2024"],
          rows: [{ row: 129, label: "TOPLAM VARLIKLAR", values: { 4: 2_000_000_000, 5: opening } }],
        },
        ...f.tables,
      ],
    });
    const result = async (opening: number) => {
      await load(assets(Q3_2025, 1_000_000_000), assets(Q4_2025, opening));
      await refresh(ID.q4_2025);
      return [
        await metric(ID.q4_2025, "gross_margin", "three_month", "2025-12-31"),
        await metric(ID.q4_2025, "gross_margin", "three_month", "2024-12-31"),
        await metric(ID.q4_2025, "gross_margin_change"),
      ];
    };
    const [now, prior, change] = await result(900_000_000);
    expect(now).toMatchObject({ status: "ok", value: "0.25" });
    expect(prior).toMatchObject({ status: "not_computable", value: null });
    expect(String(prior?.reason_message)).toContain("yeniden düzenlenmiş");
    expect(change).toMatchObject({ status: "not_computable", value: null });
    // 1,000,000,000 × 110386963 / 105780006 = 1,043,552,247: the same presentation.
    expect((await result(1_043_552_247))[2]).toMatchObject({ status: "ok", value: "938" });
  });
});

describe("Q1 to Q3: reported columns first, cumulative statements derived", () => {
  beforeEach(async () => {
    await load(W1, w2(), W3);
    for (const id of [W.q1, W.q2, W.q3]) await refresh(id);
  });

  test("Q1 is the cumulative figure, not derived", async () => {
    for (const [code, value] of [
      ["ebitda_a", "11539650"],
      ["ebitda_b", "9717600"],
      ["cfo", "-5000000"],
    ] as const) {
      expect(await metric(W.q1, code)).toMatchObject({ value, derived: false, period_start: "2026-01-01" });
    }
    expect(await metric(W.q1, "gross_margin", "three_month", "2026-03-31")).toMatchObject({
      value: "0.25",
      derived: false,
    });
    expect(await metric(W.q1, "gross_margin_change")).toMatchObject({ value: "500", derived: false });
  });

  test("Q2: margin from the 3-month column; CFO and EBITDA derived with 4333/4049", async () => {
    expect(await metric(W.q2, "gross_margin", "three_month", "2026-06-30")).toMatchObject({
      value: "0.35",
      derived: false,
    });
    expect(await metric(W.q2, "gross_margin_change")).toMatchObject({ value: "1500", derived: false });
    for (const [code, value] of [
      ["ebitda_a", "13100300"],
      ["ebitda_b", "12100300"],
      ["cfo", "7350704"],
    ] as const) {
      const m = await metric(W.q2, code);
      expect(m).toMatchObject({ value, derived: true, period_start: "2026-04-01" });
      expect(String(m?.formula)).toContain("4333/4049");
    }
    expect(cellInputs(await metric(W.q2, "cfo"))).toEqual([
      ["cfo", "2000000", W.q2, 2, C4],
      ["cfo:previous_year_to_date", "-5000000", W.q1, 2, C4],
    ]);
  });

  test("Q3: the same rule with 13723/12999 against the 6-month report", async () => {
    expect(await metric(W.q3, "gross_margin", "three_month", "2026-09-30")).toMatchObject({
      value: "0.2",
      derived: false,
    });
    for (const [code, value] of [
      ["ebitda_a", "9998731"],
      ["ebitda_b", "9498731"],
      ["cfo", "-1111393"],
    ] as const) {
      const m = await metric(W.q3, code);
      expect(m).toMatchObject({ value, derived: true, period_start: "2026-07-01" });
      expect(String(m?.formula)).toContain("13723/12999");
      expect(cellInputs(m).map((i) => i[2])).toContain(W.q2);
    }
  });

  test("an empty cell in a 3-month column is not derived from the cumulative amounts", async () => {
    const amended = w2();
    const gross = amended.tables[0]?.rows.find((r) => r.row === 31);
    delete gross?.values[6];
    amended.disclosureId = 8_357_110;
    amended.published = "16.11.2026 18:00:00";
    await load(amended);
    await refresh(amended.disclosureId);
    for (const code of ["gross_margin", "ebitda_a"]) {
      const m = await metric(amended.disclosureId, code, "three_month", "2026-06-30");
      expect(m).toMatchObject({ status: "not_computable", value: null, derived: false });
      expect(needsOf(m)).toEqual(["gross_profit:three_month"]);
    }
    // What does not use gross profit is unaffected.
    expect(await metric(amended.disclosureId, "ebitda_b")).toMatchObject({ value: "12100300", derived: true });
    expect(await metric(amended.disclosureId, "cfo")).toMatchObject({ value: "7350704", derived: true });
  });
});

describe("KATMR 2026/2 from the golden file", () => {
  // 3-month columns: 189,492,068 / 879,599,263 ≈ 0.2154299986; a year earlier 330,145,727 / 694,991,758 ≈ 0.4750354565.
  // Unrounded difference ≈ −2596.054579 bps → −2596 bps.
  //
  // A synthetic Q1 cash flow of −121,470,000 → × 129.99 / 121.47 = −129,990,000 exactly.
  // Q2 CFO = −40,878,967 (golden 6-month cell) + 129,990,000 = 89,111,033.
  const Q1 = report({
    ticker: "KATMR",
    id: 8_357_201,
    year: 2026,
    quarter: 1,
    income: [line(3, { 4: 1_000 })],
    cash: [line(2, { 4: -121_470_000 })],
  });

  test("margin and change are reported; the Q1 report enables a derived CFO", async () => {
    const katmr = katmrFromGolden();
    await loadFiling(db, katmr);
    await refresh(katmr.disclosure_id);
    const reported = async () => {
      expect(await metric(katmr.disclosure_id, "gross_margin", "three_month", "2026-06-30")).toMatchObject({
        status: "ok",
        derived: false,
      });
      const margin = await metric(katmr.disclosure_id, "gross_margin", "three_month", "2026-06-30");
      expect(Number(margin?.value)).toBeCloseTo(189_492_068 / 879_599_263, 12);
      expect(await metric(katmr.disclosure_id, "gross_margin_change")).toMatchObject({
        value: "-2596",
        derived: false,
      });
    };
    await reported();
    const before = await metric(katmr.disclosure_id, "cfo");
    expect(before).toMatchObject({ status: "not_computable", value: null, derived: false });
    expect(needsOf(before)).toEqual(["cfo:previous_year_to_date"]);

    await load(Q1);
    // The refreshed report comes first, then its dependents.
    expect(await refresh(Q1.disclosureId)).toEqual([Q1.disclosureId, katmr.disclosure_id]);
    expect(await metric(katmr.disclosure_id, "cfo")).toMatchObject({ value: "89111033", derived: true });
    await reported();
  });
});

describe("dependent reports are recomputed", () => {
  test("a 9-month report loaded late updates its year end, for both years", async () => {
    await load(Q4_2025);
    await refresh(ID.q4_2025);
    const at = (end: string) => metric(ID.q4_2025, "gross_margin", "three_month", end);
    expect(await at("2025-12-31")).toMatchObject({ status: "not_computable", value: null });
    expect(await at("2024-12-31")).toMatchObject({ status: "not_computable", value: null });

    await load(Q3_2025);
    expect(await refresh(ID.q3_2025)).toEqual([ID.q3_2025, ID.q4_2025]);
    expect(await at("2025-12-31")).toMatchObject({ value: "0.25", derived: true });
    expect(await at("2024-12-31")).toMatchObject({ value: "0.15625", derived: true });
    expect(await metric(ID.q4_2025, "cfo")).toMatchObject({ value: "42000000", derived: true });
  });

  test("an unconsolidated 9-month report does not feed or refresh consolidated year ends", async () => {
    const solo: FixtureFiling = { ...Q3_2025, disclosureId: 8_357_020, consolidation: "Konsolide Olmayan" };
    await load(Q4_2025, solo);
    await refresh(ID.q4_2025);
    expect(await refresh(solo.disclosureId)).toEqual([solo.disclosureId]);
    expect(await metric(ID.q4_2025, "cfo")).toMatchObject({ status: "not_computable", value: null });
  });

  test("the consolidated 9-month report does not refresh an unconsolidated year end", async () => {
    const solo: FixtureFiling = { ...Q4_2025, disclosureId: 8_357_021, consolidation: "Konsolide Olmayan" };
    await load(Q3_2025, Q4_2025, solo);
    expect(await refresh(ID.q3_2025)).toEqual([ID.q3_2025, ID.q4_2025]);
    expect(await readMetrics(db, solo.disclosureId)).toEqual([]);
  });
});

describe("GET /v1/companies/:code/metrics", () => {
  let api: ApiHarness;
  beforeAll(async () => {
    api = await apiHarness({
      filings: [Q3_2024, Q4_2024, Q3_2025, Q4_2025, W1, w2()],
      routes: (d) => [metricRoutes(d)],
    });
  });
  afterAll(() => api.close());

  async function metrics(path: string): Promise<Metric[]> {
    const r = await api.get<MetricsResponse>(path);
    expect(r.status).toBe(200);
    return r.body.metrics;
  }
  const three = (all: Metric[], code: string, end?: string) =>
    all.find((m) => m.id === code && m.value.period?.type === "three_month" && (!end || m.value.period.end === end));

  test("period.derived marks derived and reported 3-month values, and nothing else", async () => {
    const q4 = await metrics("/v1/companies/TSTDV/metrics?period=2025-4");
    for (const code of ["gross_margin", "gross_margin_change", "ebitda_a", "ebitda_b", "cfo"]) {
      expect(three(q4, code)?.value.period?.derived).toBe(true);
    }
    expect(three(q4, "gross_margin", "2024-12-31")?.value.period?.derived).toBe(true);

    const q1 = await metrics("/v1/companies/TSTDW/metrics?period=2026-1");
    for (const code of ["gross_margin", "ebitda_a", "ebitda_b", "cfo"]) {
      expect(three(q1, code)?.value.period?.derived).toBe(false);
    }

    const q2 = await metrics("/v1/companies/TSTDW/metrics?period=2026-2");
    expect(three(q2, "gross_margin", "2026-06-30")?.value.period?.derived).toBe(false);
    for (const code of ["ebitda_a", "ebitda_b", "cfo"]) expect(three(q2, code)?.value.period?.derived).toBe(true);

    const others = [...q4, ...q1, ...q2].filter((m) => m.value.period?.type !== "three_month");
    expect(new Set(others.map((m) => m.value.period?.type))).toEqual(new Set(["cumulative", "ttm", "point_in_time"]));
    for (const m of others) expect(m.value.period?.derived).toBeUndefined();
    expect(api.internalErrors).toEqual([]);
  });

  test("calculation steps resolve cells of the previous quarter's report", async () => {
    const q4 = await metrics("/v1/companies/TSTDV/metrics?period=2025-4");
    const m = three(q4, "gross_margin", "2025-12-31");
    expect(m?.value).toMatchObject({ status: "ok", value: "0.25" });
    const steps = m?.value.status === "ok" ? (m.value.calculation?.steps ?? []) : [];
    for (const [id, value, document_id, row] of [
      ["gross_profit", "265580445", ID.q4_2025, 31],
      ["gross_profit:previous_year_to_date", "158670009", ID.q3_2025, 31],
      ["revenue", "951934815", ID.q4_2025, 3],
      ["revenue:previous_year_to_date", "528900030", ID.q3_2025, 3],
    ] as const) {
      expect(steps.find((s) => s.id === id)).toMatchObject({
        value: {
          status: "ok",
          value,
          source: { document_id: String(document_id), row: `general_role_310003-row-${row}`, column: C4 },
        },
      });
    }
    expect(steps.at(-1)).toMatchObject({ id: "result", result: "0.25" });
    expect(api.internalErrors).toEqual([]);
  });
});
