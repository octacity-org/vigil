/**
 * Working capital day counts on both period-end and average bases (#59, #476, decision 0014).
 *
 * Day counts use TTM flows (decision 0014), never 6-month flows × 2. Inputs are the visible cell values
 * (decision 0005) of the raw KAP files, read by hand, in TL:
 * - KATMR_1651411_2026_2.xls, balance sheet role 210015, col-4 = 30.06.2026, col-5 = 31.12.2025 (restated):
 *   row 22 Ticari Alacaklar, row 40 Stoklar, row 158 Ticari Borçlar (the non-current rows 73 and 90 are empty);
 *   income statement role 310003, col-4 = 6M 2026, col-5 = 6M 2025: row 3 Hasılat, row 4 Satışların Maliyeti.
 * - KATMR_1557851_2025_4.xls, income statement role 310003, col-4 = full year 2025: rows 3 and 4.
 * - TÜİK CPI (2025=100): December 2025 110.386963, June 2026 129.99.
 *
 * Expected values were worked out by hand, not with the code under test:
 * - revenue: 2,248,296,379 × 129990000 / 110386963 = 2,647,559,443.285 → 2,647,559,443;
 *   TTM = 1,558,895,376 + 2,647,559,443 − 1,434,008,001 = 2,772,446,818.
 * - cost of sales: −1,229,239,568 × 129990000 / 110386963 = −1,447,533,722.296 → −1,447,533,722;
 *   TTM = −1,040,627,917 − 1,447,533,722 + 771,926,023 = −1,716,235,616.
 * - receivables 1,681,862,381 / 2,772,446,818 × 365 = 221.42; average (… + 2,045,633,995) / 2 → 245.37.
 * - inventory 8,989,077,539 / 1,716,235,616 × 365 = 1,911.75; average (… + 9,190,993,330) / 2 → 1,933.22.
 * - payables 543,923,932 / 1,716,235,616 × 365 = 115.68; average (… + 812,548,109) / 2 → 144.24.
 * These are the figures in `docs/VIGIL.md` §7.
 */
import { describe, expect, test } from "bun:test";
import { type CpiSeries, ttmFlow } from "../src/index.ts";
import { inventoryDays, payablesDays, receivablesDays, workingCapitalDays } from "../src/metrics.ts";
import { notReported, type Result } from "../src/result.ts";
import { pyRound } from "../src/text.ts";

const okValue = (r: { status: string; value?: number }) => {
  expect(r.status).toBe("ok");
  return r.value as number;
};
function val<T>(r: Result<T>): T {
  if (r.status !== "ok") throw new Error(`expected a value, got ${JSON.stringify(r)}`);
  return r.value;
}

function cpiValue(month: string, index: string) {
  return { month, index, base: "2025=100", source: "TÜİK", series_code: "DF_TUFE_SDMX_TT10", retrieved_at: "" };
}
const cpi: CpiSeries = {
  base: "2025=100",
  values: new Map([
    ["2025-12", cpiValue("2025-12", "110.386963")],
    ["2026-06", cpiValue("2026-06", "129.99")],
  ]),
};

const half = { start: "2026-01-01", end: "2026-06-30" } as const;
const ttm = (name: string, current: bigint, priorYearToDate: bigint, priorFullYear: bigint) =>
  val(ttmFlow({ name, current, period: half, priorYearToDate, priorFullYear, priorFullYearEnd: "2025-12-31", cpi }));

describe("working capital day counts on TTM flows (KATMR 2026/2)", () => {
  const revenue = ttm("revenue", 1_558_895_376n, 1_434_008_001n, 2_248_296_379n);
  const costOfSales = ttm("cost_of_sales", -1_040_627_917n, -771_926_023n, -1_229_239_568n);
  const katmr = {
    trade_receivables: 1_681_862_381n,
    trade_receivables_prior_year_end: 2_045_633_995n,
    inventories: 8_989_077_539n,
    inventories_prior_year_end: 9_190_993_330n,
    trade_payables: 543_923_932n,
    trade_payables_prior_year_end: 812_548_109n,
    revenue_ttm: revenue.value,
    cost_of_sales_ttm: costOfSales.value,
  };

  test("TTM revenue and cost of sales: 6M 2026 + full year 2025 in June 2026 prices − 6M 2025", () => {
    expect(revenue.prior_full_year_adjusted).toBe(2_647_559_443n);
    expect(revenue.value).toBe(2_772_446_818n);
    expect(costOfSales.prior_full_year_adjusted).toBe(-1_447_533_722n);
    expect(costOfSales.value).toBe(-1_716_235_616n);
  });

  test("receivables 221 / 245, inventory 1,912 / 1,933, payables 116 / 144 days (period end / average)", () => {
    const days = workingCapitalDays(katmr);
    const two = (r: Result<number>) => pyRound(okValue(r), 2);
    expect([two(days.receivables.period_end), two(days.receivables.average)]).toEqual([221.42, 245.37]);
    expect([two(days.inventory.period_end), two(days.inventory.average)]).toEqual([1911.75, 1933.22]);
    expect([two(days.payables.period_end), two(days.payables.average)]).toEqual([115.68, 144.24]);
  });

  test("the 6M × 2 flows give different day counts, so the test pins the TTM method", () => {
    const multiplied = workingCapitalDays({
      ...katmr,
      revenue_ttm: 1_558_895_376n * 2n,
      cost_of_sales_ttm: -1_040_627_917n * 2n,
    });
    // 1,576 days; the old docs/VIGIL.md figure 1,577 used the same method on amounts rounded to 0.1 mn TL.
    expect(Math.round(okValue(multiplied.inventory.period_end))).toBe(1576);
    expect(Math.round(okValue(workingCapitalDays(katmr).inventory.period_end))).toBe(1912);
  });

  test("cash conversion cycle equals receivables + inventory - payables on both bases", () => {
    const days = workingCapitalDays(katmr);
    expect(okValue(days.cash_conversion_cycle.period_end)).toBeCloseTo(
      okValue(days.receivables.period_end) + okValue(days.inventory.period_end) - okValue(days.payables.period_end),
      10,
    );
    expect(okValue(days.cash_conversion_cycle.average)).toBeCloseTo(
      okValue(days.receivables.average) + okValue(days.inventory.average) - okValue(days.payables.average),
      10,
    );
  });

  test("accepts positive cost_of_sales magnitude identically to negative as-filed cost_of_sales", () => {
    const neg = inventoryDays(katmr.inventories, katmr.inventories_prior_year_end, katmr.cost_of_sales_ttm);
    const pos = inventoryDays(katmr.inventories, katmr.inventories_prior_year_end, -katmr.cost_of_sales_ttm);
    expect(pos).toEqual(neg);
  });
});

describe("not computable and edge cases (#65, decision 0014)", () => {
  test("missing prior year-end balance still computes period_end, while average is not_computable", () => {
    const rec = receivablesDays(1_000n, notReported(), 10_000n);
    expect(okValue(rec.period_end)).toBeCloseTo(36.5, 10);
    expect(rec.average.status).toBe("not_computable");
    if (rec.average.status === "not_computable") {
      expect(rec.average.reason.needs).toContain("trade_receivables:prior_year_end");
    }
  });

  test("missing TTM flow makes both bases not_computable and names the missing TTM input", () => {
    const pay = payablesDays(500n, 600n, undefined);
    expect(pay.period_end.status).toBe("not_computable");
    expect(pay.average.status).toBe("not_computable");
    if (pay.period_end.status === "not_computable") {
      expect(pay.period_end.reason.needs).toContain("cost_of_sales_ttm");
    }
  });

  test("zero denominator returns zero_denominator, never Infinity or NaN", () => {
    const rec = receivablesDays(1_000n, 1_200n, 0n);
    expect(rec.period_end.status).toBe("not_computable");
    expect(rec.average.status).toBe("not_computable");
    if (rec.period_end.status === "not_computable") {
      expect(rec.period_end.reason.code).toBe("zero_denominator");
      expect(rec.period_end.reason.message).toContain("revenue_ttm");
    }

    const inv = inventoryDays(1_000n, 1_200n, 0n);
    expect(inv.period_end.status).toBe("not_computable");
    if (inv.period_end.status === "not_computable") {
      expect(inv.period_end.reason.code).toBe("zero_denominator");
      expect(inv.period_end.reason.message).toContain("cost_of_sales_ttm");
    }
  });
});
