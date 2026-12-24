/**
 * Companies that do not restate for inflation (#514): a balance both reports show for the same date is unchanged, so
 * amounts of the older report are used as filed, without the CPI.
 *
 * The cells are read by hand from the raw files. NETAS files in TL, THYAO in million TL:
 *
 * | | 6M 2026 | 6M 2025 | FY 2025 | TTM = 6M + FY − 6M |
 * |---|---:|---:|---:|---:|
 * | THYAO profit | 18,766 | 24,935 | 118,117 | 111,948 |
 * | THYAO cash flow | 74,326 | 105,659 | 185,813 | 154,480 |
 * | NETAS profit | 112,647,454 | −104,329,695 | −340,551,521 | −123,574,372 |
 * | NETAS cash flow | 497,955,292 | −241,820,234 | −84,041,804 | 655,733,722 |
 *
 * Total assets at 31.12.2025: THYAO 1,996,745 and NETAS 9,367,848,157 in both reports. NETAS revenue: 6M 8,605,410,286
 * − Q1 (2026/1 report) 3,428,846,317 = 5,176,563,969, the 2026/2 report's own Q2 column to the TL.
 */
import { describe, expect, test } from "bun:test";
import type { ParsedFiling } from "../src/parser.ts";
import { type BalanceAt, restatesForInflation } from "../src/price-basis.ts";
import { restatedLines } from "../src/restatement.ts";
import { cpiBetween, detectCashProfitQualityDivergence, type FindingContext, ttmAccrualRatio } from "../src/signals.ts";
import { threeMonthFlow } from "../src/three-month.ts";
import { ttmFlow } from "../src/ttm.ts";
import { accrualCase, CONFIG, cpiSeries, fact, MANUFACTURING, periodFromLabel } from "./helpers.ts";

const TUIK = cpiSeries({ "2025-12": "110.386963", "2026-03": "123.0", "2026-06": "129.99" });
const at = (value: bigint, o: Partial<BalanceAt> = {}): BalanceAt => ({
  item: "total_assets",
  date: "2025-12-31",
  value,
  unit: 1n,
  ...o,
});

describe("restatesForInflation", () => {
  test("KATMR's total assets rose by the CPI factor; NETAS's are unchanged", () => {
    // KATMR: 16,069,085,451 in 2026/2 against 13,645,633,757 in 2025/4: × 1.1776.
    expect(restatesForInflation([at(16_069_085_451n)], [at(13_645_633_757n)])).toBe(true);
    expect(restatesForInflation([at(9_367_848_157n)], [at(9_367_848_157n)])).toBe(false);
  });

  test("one unchanged balance is enough: a reclassified total does not make it a restatement for inflation", () => {
    const cash = (value: bigint) => at(value, { item: "cash_and_equivalents" });
    expect(restatesForInflation([at(1_100n), cash(50_000n)], [at(1_000n), cash(50_000n)])).toBe(false);
  });

  test("rounding is not a restatement: two units and 0.01%", () => {
    const million = { unit: 1_000_000n };
    expect(restatesForInflation([at(102_000_000n, million)], [at(100_000_000n, million)])).toBe(false);
    expect(restatesForInflation([at(103_000_000n, million)], [at(100_000_000n, million)])).toBe(true);
  });

  test("without a common date, item or amount, a company is taken to restate", () => {
    expect(restatesForInflation([at(5n, { date: "2024-12-31" })], [at(5n)])).toBe(true);
    expect(restatesForInflation([at(5n, { item: "total_equity" })], [at(5n)])).toBe(true);
    expect(restatesForInflation([at(0n)], [at(0n)])).toBe(true);
    expect(restatesForInflation([], [])).toBe(true);
  });
});

describe("flows without a factor", () => {
  test("THYAO's last twelve months are plain sums, and need no CPI month", () => {
    const ttm = (current: bigint, priorYearToDate: bigint, priorFullYear: bigint) =>
      ttmFlow({
        name: "x",
        current,
        period: { start: "2026-01-01", end: "2026-06-30" },
        priorYearToDate,
        priorFullYear,
        priorFullYearEnd: "2025-12-31",
        cpi: null,
      });
    expect(ttm(18_766n, 24_935n, 118_117n)).toMatchObject({ value: { value: 111_948n, cpi_factor: null } });
    expect(ttm(74_326n, 105_659n, 185_813n)).toMatchObject({ value: { value: 154_480n, cpi_factor: null } });
  });

  test("NETAS's derived 2nd quarter is its reported one to the TL; with the CPI it would not be", () => {
    const q2 = (cpi: typeof TUIK | null) =>
      threeMonthFlow({
        name: "revenue",
        period: { start: "2026-01-01", end: "2026-06-30" },
        current: 8_605_410_286n,
        previous: 3_428_846_317n,
        previousEnd: "2026-03-31",
        cpi,
      });
    expect(q2(null)).toMatchObject({
      value: { value: 5_176_563_969n, source: "derived_as_filed", derived: true, cpi_factor: null },
    });
    expect(q2(TUIK)).not.toMatchObject({ value: { value: 5_176_563_969n } });
  });
});

/** NETAS's S2 cells, with total assets at 31.12.2025 as `earlier` in the 2025/4 report. */
function netas(earlier: bigint): { filing: ParsedFiling; context: FindingContext } {
  const c = accrualCase({
    profit: [112_647_454n, -104_329_695n, -340_551_521n],
    cash: [497_955_292n, -241_820_234n, -84_041_804n],
    assets: [12_313_676_027n, 9_367_848_157n],
  });
  const label = "Cari Dönem 31.12.2025";
  const prior = c.context.priorYearEnd as ParsedFiling;
  const assets = fact({
    disclosure_id: 1,
    row_id: "general_role_210015-row-129",
    label_tr: "TOPLAM VARLIKLAR",
    raw_value: earlier,
    normalized_value_tl: earlier,
    period_label: label,
    ...periodFromLabel(label),
  });
  return { filing: c.filing, context: { cpi: TUIK, priorYearEnd: { ...prior, facts: [...prior.facts, assets] } } };
}

describe("S2 and S3", () => {
  test("NETAS: S2's twelve months are the filed amounts", () => {
    const { filing, context } = netas(9_367_848_157n);
    expect(cpiBetween(filing, context.priorYearEnd, context.cpi)).toBeNull();
    const r = ttmAccrualRatio(filing, context);
    if (r.status !== "ok") throw new Error("expected a ratio");
    expect(r.value.netProfit.ttm).toEqual({ status: "ok", value: -123_574_372n });
    expect(r.value.operatingCashFlow.ttm).toEqual({ status: "ok", value: 655_733_722n });
  });

  test("the same cells of a company that restates get the CPI", () => {
    const { filing, context } = netas(7_955_110_000n); // × 1.1776
    expect(cpiBetween(filing, context.priorYearEnd, context.cpi)).toBe(TUIK);
    const r = ttmAccrualRatio(filing, context);
    expect(r.status === "ok" && r.value.netProfit.ttm).not.toEqual({ status: "ok", value: -123_574_372n });
  });

  test("the steps show no factor and say why", () => {
    const { filing, context } = netas(9_367_848_157n);
    const config = { ...CONFIG, s2_profit_cash: { ...CONFIG.s2_profit_cash, min_accrual_ratio: 0.0001 } };
    // Profit above cash flow, so that there is a finding to look at.
    const swapped = accrualCase({
      profit: [497_955_292n, -241_820_234n, -84_041_804n],
      cash: [112_647_454n, -104_329_695n, -340_551_521n],
      assets: [12_313_676_027n, 9_367_848_157n],
    });
    const prior = swapped.context.priorYearEnd as ParsedFiling;
    const assets = context.priorYearEnd?.facts.at(-1);
    if (assets === undefined) throw new Error("no assets");
    const s = detectCashProfitQualityDivergence(swapped.filing, config, MANUFACTURING, {
      cpi: TUIK,
      priorYearEnd: { ...prior, facts: [...prior.facts, assets] },
    });
    expect(filing.facts.length).toBeGreaterThan(0);
    const steps = s?.calculation.steps ?? [];
    expect(steps.map((x) => x.id)).not.toContain("cpi_factor");
    const ttm = steps.find((x) => x.id === "net_profit_ttm");
    expect(ttm && "formula" in ttm && [ttm.formula, ttm.result]).toEqual([
      "net_profit + net_profit_prior_year - net_profit_prior_ytd",
      "655733722",
    ]);
    expect(steps.find((x) => x.id === "net_profit_prior_year")?.label).toContain("enflasyon düzeltmesi yok");
  });

  test("S3: an opening balance shown again as filed has not changed", () => {
    const sheet = (columns: [column: number, label: string, total: bigint, stock: bigint][], id: number) =>
      columns.flatMap(([column, label, total, stock]) =>
        (
          [
            [129, "TOPLAM VARLIKLAR", total],
            [40, "Stoklar", stock],
          ] as const
        ).map(([row, label_tr, value]) =>
          fact({
            disclosure_id: id,
            row_id: `general_role_210015-row-${row}`,
            label_tr,
            column_class: `col-order-class-${column}`,
            raw_value: value,
            normalized_value_tl: value,
            period_label: label,
            ...periodFromLabel(label),
          }),
        ),
      );
    const base = netas(1n);
    const now = sheet(
      [
        [4, "Cari Dönem 30.06.2026", 900_000n, 90_000n],
        [5, "Önceki Dönem 31.12.2025", 800_000n, 80_000n],
        [6, "Bir Önceki Dönem 31.12.2024", 700_000n, 75_000n],
      ],
      2,
    );
    const before = sheet(
      [
        [4, "Cari Dönem 31.12.2025", 800_000n, 80_000n],
        [5, "Önceki Dönem 31.12.2024", 700_000n, 70_000n],
      ],
      1,
    );
    const r = restatedLines(
      { ...base.filing, facts: now },
      { cpi: TUIK, priorYearEnd: { ...(base.context.priorYearEnd as ParsedFiling), facts: before } },
    );
    expect(r.status === "ok" && r.value.map((l) => [l.restated?.label_tr, l.change, l.changed])).toEqual([
      ["TOPLAM VARLIKLAR", 0n, false],
      ["Stoklar", 5_000n, true],
    ]);
  });
});
