/**
 * Working capital day counts on both period-end and average balance bases (#59, decision 0014).
 * KATMR reference from docs/VIGIL.md: receivables 197 / 218, inventory 1,577 / 1,594, payables 95 / 119.
 */
import { describe, expect, test } from "bun:test";
import { inventoryDays, payablesDays, receivablesDays, workingCapitalDays } from "../src/metrics.ts";
import { notReported } from "../src/result.ts";

const okValue = (r: { status: string; value?: number }) => {
  expect(r.status).toBe("ok");
  return r.value as number;
};

describe("working capital day counts (KATMR reference)", () => {
  // KATMR 2026/2 balances and annualised flows from docs/VIGIL.md §7 (in exact TL bigints)
  const katmr = {
    trade_receivables: 1_681_900_000n,
    trade_receivables_prior_year_end: 2_045_600_000n,
    inventories: 8_989_100_000n,
    inventories_prior_year_end: 9_191_000_000n,
    trade_payables: 543_900_000n,
    trade_payables_prior_year_end: 812_500_000n,
    revenue_ttm: 3_117_800_000n,
    // Cost of sales is filed negative in KAP
    cost_of_sales_ttm: -2_081_200_000n,
  };

  test("receivables, inventory and payables match KATMR period-end / average reference", () => {
    const days = workingCapitalDays(katmr);

    expect(Math.round(okValue(days.receivables.period_end))).toBe(197);
    expect(Math.round(okValue(days.receivables.average))).toBe(218);

    expect(Math.round(okValue(days.inventory.period_end))).toBe(1577);
    expect(Math.round(okValue(days.inventory.average))).toBe(1594);

    expect(Math.round(okValue(days.payables.period_end))).toBe(95);
    expect(Math.round(okValue(days.payables.average))).toBe(119);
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
