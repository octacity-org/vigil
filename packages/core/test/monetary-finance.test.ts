/**
 * Net monetary position shown side by side with finance expense (#64, #475, financial rule 8).
 *
 * Inputs are the visible cell values (decision 0005) of `KATMR_1651411_2026_2.xls`, read by hand, in TL.
 * Income statement role 310003: row 50 Finansman Gelirleri, row 51 Finansman Giderleri, row 52 Net Parasal Pozisyon
 * Kazançları (Kayıpları). Columns: col-4 = 6M 2026, col-5 = 6M 2025, col-6 = Q2 2026, col-7 = Q2 2025.
 *
 * Expected values do not come from the code under test. They are checked against `docs/VIGIL.md` §7:
 * - net finance 6M 2026 = 13,490,505 − 202,392,391 = −188,901,886 (−188.9 mn TL);
 * - net finance 6M 2025 = 89,047,410 − 257,355,327 = −168,307,917 (−168.3 mn TL);
 * - net monetary position 6M 2026 = 60.0, 6M 2025 = 145.5, Q2 2026 = −260.2 mn TL;
 * - Q1 2026 (derived) = 60,011,766 − (−260,187,220) = 320,198,986 (+320.2 mn TL);
 * - Q2 2025 finance expense is filed positive, +13,477,621 (+13.5 mn TL).
 */
import { describe, expect, test } from "bun:test";
import { monetaryPositionAndFinance, monetaryPositionAndFinanceFromFiling } from "../src/metrics.ts";
import { notReported, ok } from "../src/result.ts";
import { pyRound } from "../src/text.ts";
import { fact, filing } from "./helpers.ts";

const KATMR = {
  "col-order-class-4": {
    period: ["YTD_CUMULATIVE", "2026-01-01", "2026-06-30"],
    finance_income: 13_490_505n,
    finance_expenses: -202_392_391n,
    net_monetary_position: 60_011_766n,
  },
  "col-order-class-5": {
    period: ["YTD_CUMULATIVE", "2025-01-01", "2025-06-30"],
    finance_income: 89_047_410n,
    finance_expenses: -257_355_327n,
    net_monetary_position: 145_459_365n,
  },
  "col-order-class-6": {
    period: ["Q_STANDALONE", "2026-04-01", "2026-06-30"],
    finance_income: 4_977_550n,
    finance_expenses: -70_813_416n,
    net_monetary_position: -260_187_220n,
  },
  "col-order-class-7": {
    period: ["Q_STANDALONE", "2025-04-01", "2025-06-30"],
    finance_income: 17_270_411n,
    finance_expenses: 13_477_621n,
    net_monetary_position: -198_698_307n,
  },
} as const;
type Column = keyof typeof KATMR;

const mn = (v: bigint) => pyRound(Number(v) / 1e6, 1);

const ROWS = [
  [50, "Finansman Gelirleri", "finance_income"],
  [51, "Finansman Giderleri", "finance_expenses"],
  [52, "Net Parasal Pozisyon Kazançları (Kayıpları)", "net_monetary_position"],
] as const;

/** KATMR's income statement rows 50-52 as parsed facts, for the given columns. */
function katmrFiling(columns: Column[], skip: (row: number, column: Column) => boolean = () => false) {
  const facts = columns.flatMap((column) => {
    const c = KATMR[column];
    return ROWS.filter(([row]) => !skip(row, column)).map(([row, label, key]) =>
      fact({
        role_code: "310003",
        statement_type: "INCOME_STATEMENT",
        row_id: `general_role_310003-row-${row}`,
        label_tr: label,
        column_class: column,
        period_type: c.period[0],
        period_start: c.period[1],
        period_end: c.period[2],
        raw_value: c[key],
        normalized_value_tl: c[key],
      }),
    );
  });
  return filing({ role_codes: ["310003"], facts });
}

describe("monetaryPositionAndFinance", () => {
  test("KATMR 6M 2026: both lines as filed, and net finance −188.9 mn TL as in docs/VIGIL.md", () => {
    const c = KATMR["col-order-class-4"];
    const r = monetaryPositionAndFinance(c);
    expect(r.net_monetary_position).toEqual(ok(60_011_766n));
    expect(r.finance_expenses).toEqual(ok(-202_392_391n));
    expect(r.finance_income).toEqual(ok(13_490_505n));
    expect(r.net_finance).toEqual(ok(-188_901_886n));
    expect(mn(-188_901_886n)).toBe(-188.9);
    expect(mn(60_011_766n)).toBe(60.0);
  });

  test("KATMR 6M 2025: net finance −168.3 and net monetary position 145.5 mn TL", () => {
    const r = monetaryPositionAndFinance(KATMR["col-order-class-5"]);
    expect(r.net_finance).toEqual(ok(-168_307_917n));
    expect(mn(-168_307_917n)).toBe(-168.3);
    expect(mn(145_459_365n)).toBe(145.5);
  });

  test("does not add net monetary position to finance expense", () => {
    const r = monetaryPositionAndFinance(KATMR["col-order-class-6"]);
    expect(Object.keys(r).sort()).toEqual([
      "finance_expenses",
      "finance_income",
      "net_finance",
      "net_monetary_position",
    ]);
  });

  test("keeps the KATMR Q2 2025 finance expense positive, as filed (+13.5 mn TL)", () => {
    const r = monetaryPositionAndFinance(KATMR["col-order-class-7"]);
    expect(r.finance_expenses).toEqual(ok(13_477_621n));
    expect(mn(13_477_621n)).toBe(13.5);
    expect(r.net_finance).toEqual(ok(30_748_032n));
  });

  test("a missing line stays not reported or not computable, never 0", () => {
    const c = KATMR["col-order-class-6"];
    const noIncome = monetaryPositionAndFinance({ ...c, finance_income: notReported() });
    expect(noIncome.finance_income.status).toBe("not_reported");
    expect(noIncome.finance_expenses).toEqual(ok(-70_813_416n));
    expect(noIncome.net_finance).toMatchObject({ status: "not_computable", reason: { needs: ["finance_income"] } });

    const noMonetary = monetaryPositionAndFinance({ finance_expenses: c.finance_expenses });
    expect(noMonetary.net_monetary_position.status).toBe("not_computable");
    expect(noMonetary.finance_income.status).toBe("not_computable");
    expect(noMonetary.net_finance.status).toBe("not_computable");
    if (noMonetary.net_finance.status === "not_computable") {
      expect(noMonetary.net_finance.reason.needs).toContain("finance_income");
    }
  });
});

describe("monetaryPositionAndFinanceFromFiling", () => {
  test("reads both lines for every income statement column of KATMR 2026/2 through the row maps", () => {
    const periods = monetaryPositionAndFinanceFromFiling(katmrFiling(Object.keys(KATMR) as Column[]));
    expect(periods.map((p) => p.column)).toEqual([
      "col-order-class-4",
      "col-order-class-5",
      "col-order-class-6",
      "col-order-class-7",
    ]);
    for (const p of periods) {
      const c = KATMR[p.column as Column];
      expect([p.period_type, p.period_start, p.period_end]).toEqual([...c.period]);
      expect(p.net_monetary_position).toEqual(ok(c.net_monetary_position));
      expect(p.finance_expenses).toEqual(ok(c.finance_expenses));
      expect(p.finance_income).toEqual(ok(c.finance_income));
    }
  });

  test("Q1 2026 net monetary position, derived as 6M − Q2, is +320.2 mn TL as in docs/VIGIL.md", () => {
    const periods = monetaryPositionAndFinanceFromFiling(katmrFiling(["col-order-class-4", "col-order-class-6"]));
    const [ytd, q2] = periods.map((p) => p.net_monetary_position);
    if (ytd?.status !== "ok" || q2?.status !== "ok") throw new Error("expected both values");
    expect(ytd.value - q2.value).toBe(320_198_986n);
    expect(mn(ytd.value - q2.value)).toBe(320.2);
  });

  test("an empty cell is not reported in that column only", () => {
    const periods = monetaryPositionAndFinanceFromFiling(
      katmrFiling(
        ["col-order-class-4", "col-order-class-6"],
        (row, column) => row === 50 && column === "col-order-class-6",
      ),
    );
    expect(periods[0]?.finance_income).toEqual(ok(13_490_505n));
    expect(periods[1]?.finance_income.status).toBe("not_reported");
    expect(periods[1]?.net_finance).toMatchObject({ status: "not_computable", reason: { needs: ["finance_income"] } });
    expect(periods[1]?.net_monetary_position).toEqual(ok(-260_187_220n));
  });

  test("columns are in numeric order, so col-order-class-10 comes after col-order-class-4", () => {
    // Column 10 is synthetic: it only checks the ordering and carries no KATMR value.
    const f = katmrFiling(["col-order-class-4"]);
    f.facts.push({ ...(f.facts[0] as (typeof f.facts)[number]), column_class: "col-order-class-10" });
    expect(monetaryPositionAndFinanceFromFiling(f).map((p) => p.column)).toEqual([
      "col-order-class-4",
      "col-order-class-10",
    ]);
  });

  test("returns an empty list when the filing has no income statement", () => {
    expect(monetaryPositionAndFinanceFromFiling(filing({ role_codes: ["210015"], facts: [] }))).toEqual([]);
  });
});
