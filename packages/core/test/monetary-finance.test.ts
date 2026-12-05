/**
 * Net monetary position reported side by side with finance expense (#64, financial rule 8).
 * Expected values include KATMR's worked example from docs/VIGIL.md (Q1/Q2 2026 monetary position swings,
 * 6M 2026 vs 6M 2025, and Q2 2025 unusual positive finance expense).
 */
import { describe, expect, test } from "bun:test";
import { monetaryPositionAndFinance, monetaryPositionAndFinanceFromFiling } from "../src/metrics.ts";
import { notReported, ok } from "../src/result.ts";
import { fact, filing } from "./helpers.ts";

describe("monetaryPositionAndFinance", () => {
  test("reports net monetary position and finance expense side by side with exact bigint sum", () => {
    // KATMR Q1 2026 (+320.2 mn TL) and Q2 2026 (-260.2 mn TL) swing from docs/VIGIL.md
    const q1 = monetaryPositionAndFinance({
      net_monetary_position: 320_200_000n,
      finance_expenses: -100_000_000n,
      finance_income: 12_500_000n,
    });
    expect(q1.net_monetary_position).toEqual(ok(320_200_000n));
    expect(q1.finance_expenses).toEqual(ok(-100_000_000n));
    expect(q1.finance_income).toEqual(ok(12_500_000n));
    expect(q1.net_finance).toEqual(ok(-87_500_000n));
    expect(q1.combined).toEqual(ok(220_200_000n));

    const q2 = monetaryPositionAndFinance({
      net_monetary_position: -260_200_000n,
      finance_expenses: -101_400_000n,
    });
    expect(q2.net_monetary_position).toEqual(ok(-260_200_000n));
    expect(q2.finance_expenses).toEqual(ok(-101_400_000n));
    expect(q2.finance_income.status).toBe("not_computable");
    expect(q2.net_finance.status).toBe("not_computable");
    expect(q2.combined).toEqual(ok(-361_600_000n));
  });

  test("preserves unusual positive finance expense as filed (KATMR Q2 2025 +13.5 mn TL)", () => {
    const q2Prior = monetaryPositionAndFinance({
      net_monetary_position: 145_500_000n,
      finance_expenses: 13_500_000n,
    });
    expect(q2Prior.finance_expenses).toEqual(ok(13_500_000n));
    expect(q2Prior.combined).toEqual(ok(159_000_000n));
  });

  test("missing or unreported inputs stay not_computable / not_reported, never 0", () => {
    const missingMonetary = monetaryPositionAndFinance({
      net_monetary_position: notReported(),
      finance_expenses: -188_900_000n,
    });
    expect(missingMonetary.net_monetary_position.status).toBe("not_reported");
    expect(missingMonetary.finance_expenses).toEqual(ok(-188_900_000n));
    expect(missingMonetary.combined.status).toBe("not_computable");
    if (missingMonetary.combined.status === "not_computable") {
      expect(missingMonetary.combined.reason.needs).toContain("net_monetary_position_gain");
    }

    const missingFinance = monetaryPositionAndFinance({
      net_monetary_position: 60_000_000n,
    });
    expect(missingFinance.net_monetary_position).toEqual(ok(60_000_000n));
    expect(missingFinance.finance_expenses.status).toBe("not_computable");
    expect(missingFinance.combined.status).toBe("not_computable");
    if (missingFinance.combined.status === "not_computable") {
      expect(missingFinance.combined.reason.needs).toContain("finance_expenses");
    }
  });
});

describe("monetaryPositionAndFinanceFromFiling", () => {
  test("extracts both lines for every period column in the income statement via row maps", () => {
    const row = (
      rowNum: number,
      label: string,
      col: string,
      periodType: "YTD_CUMULATIVE" | "Q_STANDALONE",
      start: string,
      end: string,
      value: bigint,
    ) =>
      fact({
        role_code: "310003",
        statement_type: "INCOME_STATEMENT",
        row_id: `general_role_310003-row-${rowNum}`,
        label_tr: label,
        column_class: col,
        period_type: periodType,
        period_start: start,
        period_end: end,
        raw_value: value,
        normalized_value_tl: value,
      });

    const f = filing({
      role_codes: ["310003"],
      facts: [
        // 6M 2026 (col-4)
        row(50, "Finansman Gelirleri", "col-order-class-4", "YTD_CUMULATIVE", "2026-01-01", "2026-06-30", 20_000_000n),
        row(
          51,
          "Finansman Giderleri",
          "col-order-class-4",
          "YTD_CUMULATIVE",
          "2026-01-01",
          "2026-06-30",
          -208_900_000n,
        ),
        row(
          52,
          "Net Parasal Pozisyon Kazançları (Kayıpları)",
          "col-order-class-4",
          "YTD_CUMULATIVE",
          "2026-01-01",
          "2026-06-30",
          60_000_000n,
        ),
        // 6M 2025 (col-5)
        row(50, "Finansman Gelirleri", "col-order-class-5", "YTD_CUMULATIVE", "2025-01-01", "2025-06-30", 15_000_000n),
        row(
          51,
          "Finansman Giderleri",
          "col-order-class-5",
          "YTD_CUMULATIVE",
          "2025-01-01",
          "2025-06-30",
          -183_300_000n,
        ),
        row(
          52,
          "Net Parasal Pozisyon Kazançları (Kayıpları)",
          "col-order-class-5",
          "YTD_CUMULATIVE",
          "2025-01-01",
          "2025-06-30",
          145_500_000n,
        ),
        // 3M Q2 2026 (col-6) — finance_income omitted to verify not_reported handling
        row(51, "Finansman Giderleri", "col-order-class-6", "Q_STANDALONE", "2026-04-01", "2026-06-30", -110_000_000n),
        row(
          52,
          "Net Parasal Pozisyon Kazançları (Kayıpları)",
          "col-order-class-6",
          "Q_STANDALONE",
          "2026-04-01",
          "2026-06-30",
          -260_200_000n,
        ),
        // 3M Q2 2025 (col-7) — unusual positive finance expense
        row(51, "Finansman Giderleri", "col-order-class-7", "Q_STANDALONE", "2025-04-01", "2025-06-30", 13_500_000n),
        row(
          52,
          "Net Parasal Pozisyon Kazançları (Kayıpları)",
          "col-order-class-7",
          "Q_STANDALONE",
          "2025-04-01",
          "2025-06-30",
          80_000_000n,
        ),
      ],
    });

    const periods = monetaryPositionAndFinanceFromFiling(f);
    expect(periods.map((p) => p.column)).toEqual([
      "col-order-class-4",
      "col-order-class-5",
      "col-order-class-6",
      "col-order-class-7",
    ]);

    expect(periods[0]?.net_monetary_position).toEqual(ok(60_000_000n));
    expect(periods[0]?.finance_expenses).toEqual(ok(-208_900_000n));
    expect(periods[0]?.net_finance).toEqual(ok(-188_900_000n));
    expect(periods[0]?.combined).toEqual(ok(-148_900_000n));

    expect(periods[1]?.net_monetary_position).toEqual(ok(145_500_000n));
    expect(periods[1]?.net_finance).toEqual(ok(-168_300_000n));

    expect(periods[2]?.period_type).toBe("Q_STANDALONE");
    expect(periods[2]?.net_monetary_position).toEqual(ok(-260_200_000n));
    expect(periods[2]?.finance_expenses).toEqual(ok(-110_000_000n));
    expect(periods[2]?.finance_income.status).toBe("not_reported");
    expect(periods[2]?.combined).toEqual(ok(-370_200_000n));

    expect(periods[3]?.finance_expenses).toEqual(ok(13_500_000n));
    expect(periods[3]?.combined).toEqual(ok(93_500_000n));
  });

  test("returns an empty list when the filing has no income statement", () => {
    expect(monetaryPositionAndFinanceFromFiling(filing({ role_codes: ["210015"], facts: [] }))).toEqual([]);
  });
});
