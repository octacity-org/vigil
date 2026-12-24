/**
 * S1 for year-end reports (#507): the fourth quarter is 12 months − 9 months × CPI, for this year and, from the
 * comparative columns of the same two reports, for last year.
 *
 * Worked out by hand from the raw cells, in TL. The factor is TÜİK's CPI, December / September 2025 =
 * 110.386963 / 105.780006; KOPOL does not restate for inflation (total assets at 31.12.2024 are 6,719.57 mn TL in both
 * reports), so its quarters are plain differences:
 *
 * | | 12M | 9M | Q4 | 12M a year earlier | 9M a year earlier | Q4 a year earlier |
 * |---|---:|---:|---:|---:|---:|---:|
 * | SANFM gross profit | 265,575,104 | 286,802,672 | −33,718,469 | 136,392,490 | 86,669,019 | 45,948,840 |
 * | SANFM revenue | 1,150,867,542 | 816,543,455 | 298,761,784 | 1,131,416,684 | 858,131,532 | 235,911,595 |
 * | KOPOL gross profit | 706,403,688 | 688,838,971 | 17,564,717 | 806,879,717 | 625,548,358 | 181,331,359 |
 * | KOPOL revenue | 5,464,987,136 | 4,039,250,579 | 1,425,736,557 | 4,866,812,838 | 3,815,729,070 | 1,051,083,768 |
 * | KATMR gross profit | 1,019,056,811 | 750,526,771 | 235,842,912 | 747,462,836 | 541,919,316 | 181,941,716 |
 * | KATMR revenue | 2,248,296,379 | 1,755,644,366 | 416,189,755 | 1,753,332,940 | 1,370,483,274 | 323,162,039 |
 *
 * SANFM: −11.29% against 19.48% = −3,076 bps, worth −91,908,731 TL, 5.86% of 1,567,999,403.
 * KOPOL: 1.23% against 17.25% = −1,602 bps, worth −228,401,166 TL, 2.43% of 9,398,421,873.
 * KATMR: 56.67% against 56.30% = +37 bps: no finding.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type ParsedFiling, parseKapXls } from "../src/parser.ts";
import { samePresentation } from "../src/price-basis.ts";
import { detectGrossMarginDeviation, type FindingContext } from "../src/signals.ts";
import { CONFIG, cpiSeries, fact, filing, MANUFACTURING, periodFromLabel, rawFile } from "./helpers.ts";

const TUIK = cpiSeries({ "2025-09": "105.780006", "2025-12": "110.386963" });

type Amounts = [now: bigint, prior: bigint];
interface Report {
  grossProfit: Amounts;
  revenue: Amounts;
  /** Total assets at the report's period end, and at the previous year end. */
  assets: Amounts;
}

/** A 2025 report with the cells S1 reads; cost of sales is gross profit − revenue. */
function report(months: 9 | 12, r: Report): ParsedFiling {
  const end = months === 9 ? "30.09" : "31.12";
  const flows = [`Cari Dönem 01.01.2025 - ${end}.2025`, `Önceki Dönem 01.01.2024 - ${end}.2024`];
  const balances = [`Cari Dönem ${end}.2025`, "Önceki Dönem 31.12.2024"];
  const id = months === 9 ? 1 : 2;
  const row = (role_code: string, n: number, label_tr: string, values: Amounts, labels: string[]) =>
    values.map((value, i) =>
      fact({
        disclosure_id: id,
        year: 2025,
        quarter: months / 3,
        role_code,
        statement_type: role_code === "210015" ? "BALANCE_SHEET" : "INCOME_STATEMENT",
        row_id: `general_role_${role_code}-row-${n}`,
        label_tr,
        column_class: `col-order-class-${4 + i}`,
        raw_value: value,
        normalized_value_tl: value,
        period_label: labels[i],
        ...periodFromLabel(labels[i] as string),
      }),
    );
  const cost = r.grossProfit.map((g, i) => g - (r.revenue[i] as bigint)) as Amounts;
  return filing({
    disclosure_id: id,
    year: 2025,
    quarter: months / 3,
    role_codes: ["210015", "310003"],
    period_start: "2025-01-01",
    period_end: months === 9 ? "2025-09-30" : "2025-12-31",
    facts: [
      ...row("210015", 129, "TOPLAM VARLIKLAR", r.assets, balances),
      ...row("310003", 3, "Hasılat", r.revenue, flows),
      ...row("310003", 4, "Satışların Maliyeti", cost, flows),
      ...row("310003", 5, "TİCARİ FAALİYETLERDEN BRÜT KAR (ZARAR)", r.grossProfit, flows),
    ],
  });
}
const context = (nineMonths: ParsedFiling | null, cpi = TUIK): FindingContext => ({
  priorYearEnd: null,
  nineMonths,
  cpi,
});
const detect = (f: ParsedFiling, c?: FindingContext, config = CONFIG) =>
  detectGrossMarginDeviation(f, config, MANUFACTURING, c);

const SANFM = {
  year: {
    grossProfit: [265_575_104n, 136_392_490n],
    revenue: [1_150_867_542n, 1_131_416_684n],
    assets: [1_567_999_403n, 1_043_552_324n],
  },
  nine: {
    grossProfit: [286_802_672n, 86_669_019n],
    revenue: [816_543_455n, 858_131_532n],
    assets: [1_500_000_000n, 1_000_000_000n],
  },
} satisfies Record<string, Report>;

describe("the derived fourth quarter", () => {
  // Total assets at 31.12.2024 in the nine-month report are a round 1,000 mn TL; × the factor = 1,043,552,247.
  const year = report(12, { ...SANFM.year, assets: [1_567_999_403n, 1_043_552_247n] });
  const nine = report(9, SANFM.nine);

  test("SANFM's cells: −3,076 bps, worth 5.86% of total assets", () => {
    expect(detect(year, context(nine))?.summary_metrics).toMatchObject({
      delta_bps: -3076,
      current_q_revenue_tl: 298_761_784n,
      prior_year_q_revenue_restated_tl: 235_911_595n,
      margin_effect_tl: -91_908_731n,
      effect_share_of_total_assets: -0.058615,
    });
  });

  test("every quarter is a step over the cells of both reports, so it can be redone", () => {
    const steps = detect(year, context(nine))?.calculation.steps ?? [];
    expect(steps.map((s) => s.id)).toEqual([
      "cpi_factor",
      ...["gross_profit", "revenue"].flatMap((x) => [
        `${x}_12m`,
        `${x}_9m`,
        `${x}_q`,
        `${x}_12m_prior`,
        `${x}_9m_prior`,
        `${x}_q_prior`,
      ]),
      "margin_q",
      "margin_q_prior",
      "change_bps",
      "margin_effect",
      "total_assets",
      "effect_share",
    ]);
    const step = (id: string) => steps.find((s) => s.id === id);
    const q = step("gross_profit_q");
    expect(q && "formula" in q && [q.formula, q.result]).toEqual([
      "gross_profit_12m - gross_profit_9m * 110.386963 / 105.780006",
      "-33718469",
    ]);
    const sources = ["revenue_12m", "revenue_9m", "revenue_12m_prior", "revenue_9m_prior"].map((id) => {
      const s = step(id);
      return s && "value" in s ? [s.value.source.document_id, s.value.source.column, s.value.value] : null;
    });
    expect(sources).toEqual([
      ["2", "col-order-class-4", "1150867542"],
      ["1", "col-order-class-4", "816543455"],
      ["2", "col-order-class-5", "1131416684"],
      ["1", "col-order-class-5", "858131532"],
    ]);
  });

  test("never from the cumulative columns: no nine-month report or no CPI month, no finding", () => {
    expect(detect(year)).toBeNull();
    expect(detect(year, context(null))).toBeNull();
    expect(detect(year, context(nine, cpiSeries({ "2025-12": "110.386963" })))).toBeNull();
  });

  test("a report of another period is not taken for the nine months", () => {
    const half = { ...nine, period_end: "2025-06-30" };
    expect(detect(year, context(half))).toBeNull();
  });

  test("KATMR: +37 bps is no finding, and is what a low threshold shows", () => {
    // Total assets at 31.12.2024: 11,039,954,370 in the year-end report, 10,579,206,162 in the nine-month report.
    const katmr = report(12, {
      grossProfit: [1_019_056_811n, 747_462_836n],
      revenue: [2_248_296_379n, 1_753_332_940n],
      assets: [13_645_633_757n, 11_039_954_370n],
    });
    const c = context(
      report(9, {
        grossProfit: [750_526_771n, 541_919_316n],
        revenue: [1_755_644_366n, 1_370_483_274n],
        assets: [12_863_129_143n, 10_579_206_162n],
      }),
    );
    expect(detect(katmr, c)).toBeNull();
    const low = {
      ...CONFIG,
      s1_gross_margin: { ...CONFIG.s1_gross_margin, x_min_abs_delta_bps: 1, z_min_share_of_denominator: 0.0001 },
    };
    expect(detect(katmr, c, low)?.summary_metrics.delta_bps).toBe(37);
  });
});

test("samePresentation: last year's total assets, times the factor, must match", () => {
  const at = (value: bigint) => [{ item: "total_assets", date: "2024-12-31", value, unit: 1n }];
  const factor = { numerator: 110386963n, denominator: 105780006n };
  // BIOEN: 11,740,223,632 × 1.04355 = 12,251.5 mn TL against 11,451,498,811 in the year-end report.
  expect(samePresentation(at(11_451_498_811n), at(11_740_223_632n), factor)).toBe(false);
  expect(samePresentation(at(11_039_954_370n), at(10_579_206_162n), factor)).toBe(true); // KATMR
  expect(samePresentation(at(6_719_573_817n), at(6_719_573_807n), null)).toBe(true); // KOPOL, as filed
  expect(samePresentation([], at(1n), factor)).toBe(true);
});

const NAMES = {
  SANFM: ["SANFM_1561011_2025_4.xls", "SANFM_1510662_2025_3.xls"],
  KOPOL: ["KOPOL_1557717_2025_4.xls", "KOPOL_1509235_2025_3.xls"],
  BIOEN: ["BIOEN_1570921_2025_4.xls", "BIOEN_1513423_2025_3.xls"],
} as const;
const present = Object.values(NAMES).every(([y, n]) => rawFile("2025_4", y) !== null && rawFile("2025_3", n) !== null);

describe.skipIf(!present)("2025/4 (raw files)", () => {
  const load = (quarter: string, name: string) => parseKapXls(readFileSync(rawFile(quarter, name) as string), name);
  const found = (t: keyof typeof NAMES) => detect(load("2025_4", NAMES[t][0]), context(load("2025_3", NAMES[t][1])));

  test("SANFM, with the CPI", () => {
    expect(found("SANFM")?.summary_metrics).toMatchObject({ delta_bps: -3076, margin_effect_tl: -91_908_731n });
  });

  test("KOPOL does not restate for inflation: plain differences, no CPI step", () => {
    const s = found("KOPOL");
    expect(s?.summary_metrics).toMatchObject({
      delta_bps: -1602,
      current_q_revenue_tl: 1_425_736_557n,
      margin_effect_tl: -228_401_166n,
    });
    expect(s?.calculation.steps.map((x) => x.id)).not.toContain("cpi_factor");
  });

  test("BIOEN restated 2024 between its two reports, so last year's quarter cannot be derived", () => {
    // 9M 2024 gross profit 129.7 mn TL in one report, −24.5 mn for all of 2024 in the other.
    expect(found("BIOEN")).toBeNull();
  });
});
