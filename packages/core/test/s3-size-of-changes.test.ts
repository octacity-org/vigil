/**
 * S3 (#68): every line of a restated opening balance with the size of its change against the previous year-end report,
 * after inflation. The trigger is a filled third column (docs/VIGIL.md: 2026/2 BIOEN 71 lines, BSOKE 65, AYEN 0).
 *
 * Synthetic amounts use a CPI factor of 125 / 100. The BIOEN amounts are read by hand from the raw files, in TL; the
 * factor is TÜİK's CPI, June 2026 / December 2025 = 129.99 / 110.386963:
 *
 * | 31.12.2024 | 2025/4 report, col-5 | 2026/2 report, col-6 | Change after CPI |
 * |---|---:|---:|---:|
 * | Cash (row 4) | 129,019,584 | 151,933,341 | 1,851 |
 * | Total assets (row 129) | 11,451,498,811 | 13,485,274,207 | 164,281 (0.001%) |
 * | Paid-in capital (row 245) | 500,000,000 | 500,000,000 | −88,792,356 |
 * | Capital adjustment (row 246) | 2,951,870,730 | 3,564,919,718 | 88,841,875 |
 *
 * So BIOEN fills 71 lines, but its opening balance is the earlier one in current prices except for reclassifications.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type ParsedFiling, parseKapXls } from "../src/parser.ts";
import { restatedLines } from "../src/restatement.ts";
import { detectRestatementTripwire, type FindingContext, type SignalObject } from "../src/signals.ts";
import { CONFIG, cpiSeries, fact, filing, NO_YEAR_END, periodFromLabel, rawFile } from "./helpers.ts";

type Line = [row: number, label: string, value: bigint];
const CPI = cpiSeries({ "2025-12": "100", "2026-06": "125" });

function balanceSheet(columns: Record<number, [period: string, lines: Line[]]>, fields: Partial<ParsedFiling> = {}) {
  const facts = Object.entries(columns).flatMap(([column, [period_label, lines]]) =>
    lines.map(([row, label_tr, value]) =>
      fact({
        disclosure_id: fields.disclosure_id ?? 2,
        row_id: `general_role_210015-row-${row}`,
        label_tr,
        column_class: `col-order-class-${column}`,
        raw_value: value / (fields.scale_multiplier ?? 1n),
        scale_multiplier: fields.scale_multiplier ?? 1n,
        normalized_value_tl: value,
        period_label,
        ...periodFromLabel(period_label),
      }),
    ),
  );
  return filing({ disclosure_id: 2, role_codes: ["210015"], facts, ...fields });
}

const cash = (v: bigint): Line => [4, "Nakit ve Nakit Benzerleri", v];
const stock = (v: bigint): Line => [40, "Stoklar", v];
const goodwill = (v: bigint): Line => [110, "Şerefiye", v];
const capital = (v: bigint): Line => [245, "Ödenmiş Sermaye", v];
const adjustment = (v: bigint): Line => [246, "Sermaye Düzeltme Farkları", v];
const NOW = "Cari Dönem 30.06.2026";
const OPENING = "Bir Önceki Dönem 31.12.2024";

const current = (opening: Line[], fields: Partial<ParsedFiling> = {}) =>
  balanceSheet({ 4: [NOW, [cash(1n)]], 6: [OPENING, opening] }, fields);
const context = (previous: Line[], label = "Önceki Dönem 31.12.2024"): FindingContext => ({
  priorYearEnd: balanceSheet(
    { 4: ["Cari Dönem 31.12.2025", [cash(1n)]], 5: [label, previous] },
    { disclosure_id: 1, year: 2025, quarter: 4 },
  ),
  cpi: CPI,
});
const changes = (f: ParsedFiling, c: FindingContext) => {
  const r = restatedLines(f, c);
  if (r.status !== "ok") throw new Error(`expected lines, got ${JSON.stringify(r)}`);
  return r.value.map((l) => [(l.restated ?? l.previous)?.label_tr, l.change, l.changed]);
};

describe("the size of each change", () => {
  test("the restated value less the earlier one in current prices", () => {
    // Cash 1,000,000 × 1.25 = 1,250,000: only inflation. Stock 2,000,000 × 1.25 = 2,500,000 against 2,100,000.
    expect(
      changes(current([cash(1_250_000n), stock(2_100_000n)]), context([cash(1_000_000n), stock(2_000_000n)])),
    ).toEqual([
      ["Nakit ve Nakit Benzerleri", 0n, false],
      ["Stoklar", -400_000n, true],
    ]);
  });

  test("a line that is new or no longer there changes by its whole amount", () => {
    expect(changes(current([cash(1_250_000n), stock(7n)]), context([cash(1_000_000n), goodwill(400n)]))).toEqual([
      ["Nakit ve Nakit Benzerleri", 0n, false],
      ["Stoklar", 7n, true],
      ["Şerefiye", -500n, true],
    ]);
  });

  test("rounding is not a change: 0.01% of the value and two units of the reporting scale", () => {
    // Expected 125,000,000 TL; slack 12,500 + 2 TL, or + 2,000 TL for a report in thousands.
    const at = (value: bigint, scale = 1n) =>
      changes(current([cash(value)], { scale_multiplier: scale }), context([cash(100_000_000n)]))[0]?.[2];
    expect([at(125_012_502n), at(125_012_503n)]).toEqual([false, true]);
    expect([at(125_014_000n, 1000n), at(125_015_000n, 1000n)]).toEqual([false, true]);
  });

  test("nominal capital and its adjustment are judged together", () => {
    // 100 nominal + 300 adjustment = 400 → 500: the adjustment takes all the inflation.
    const before = context([capital(100_000n), adjustment(300_000n)]);
    expect(changes(current([capital(100_000n), adjustment(400_000n)]), before)).toEqual([
      ["Ödenmiş Sermaye", -25_000n, false],
      ["Sermaye Düzeltme Farkları", 25_000n, false],
    ]);
    // A real capital increase shows on both.
    expect(changes(current([capital(200_000n), adjustment(400_000n)]), before).map((l) => l[2])).toEqual([true, true]);
  });

  test("not computable without the previous report, its column for that date, or the CPI", () => {
    const f = current([cash(1n)]);
    const code = (c: FindingContext) => {
      const r = restatedLines(f, c);
      return r.status === "not_computable" ? r.reason.code : r.status;
    };
    expect(code(NO_YEAR_END)).toBe("missing_input");
    expect(code(context([cash(1n)], "Önceki Dönem 31.12.2023"))).toBe("period_mismatch");
    expect(code({ ...context([cash(1n)]), cpi: cpiSeries({ "2025-12": "100" }) })).toBe("missing_input");
  });
});

describe("the finding", () => {
  const detect = (f: ParsedFiling, c: FindingContext) => detectRestatementTripwire(f, CONFIG, c);

  test("lists each line with both cells and the change, each cell from its own report", () => {
    const s = detect(current([cash(1_250_000n), stock(2_100_000n)]), context([cash(1_000_000n), stock(2_000_000n)]));
    expect(s?.summary_metrics).toMatchObject({
      restated_balance_sheet_line_count: 2,
      changed_balance_sheet_line_count: 1,
    });
    expect(
      s?.calculation.steps.map((x) =>
        "value" in x ? [x.id, x.value.source.document_id, x.value.value] : [x.id, x.formula, x.result],
      ),
    ).toEqual([
      ["cpi_factor", "125 / 100", "1.250000"],
      ["restated_4", "2", "1250000"],
      ["previous_4", "1", "1000000"],
      ["change_4", "restated_4 - previous_4 * 125 / 100", "0"],
      ["restated_40", "2", "2100000"],
      ["previous_40", "1", "2000000"],
      ["change_40", "restated_40 - previous_40 * 125 / 100", "-400000"],
      ["restated_line_count", "count(restated_*)", "2"],
      ["changed_line_count", "count(change_*)", "1"],
    ]);
  });

  test("a filled column is a finding without the previous report too, with no claim about changes", () => {
    const s = detect(current([cash(5n)]), NO_YEAR_END) as SignalObject;
    expect(s.summary_metrics.restated_balance_sheet_line_count).toBe(1);
    expect(s.summary_metrics).not.toHaveProperty("changed_balance_sheet_line_count");
    expect(s.calculation.steps.map((x) => x.id)).toEqual(["restated_4", "restated_line_count"]);
  });

  test("a third column of zeros is not a finding", () => {
    expect(detect(current([cash(0n)]), context([cash(1n)]))).toBeNull();
  });
});

const load = (quarter: string, name: string) => parseKapXls(readFileSync(rawFile(quarter, name) as string), name);
const BIOEN = ["BIOEN_1652232_2026_2.xls", "BIOEN_1570921_2025_4.xls"] as const;
const BSOKE = "BSOKE_1671640_2026_2.xls";
const AYEN = "AYEN_1650543_2026_2.xls";
const present =
  [BIOEN[0], BSOKE, AYEN].every((n) => rawFile("2026_2", n) !== null) && rawFile("2025_4", BIOEN[1]) !== null;

describe.skipIf(!present)("2026/2 (raw files)", () => {
  const TUIK = cpiSeries({ "2025-12": "110.386963", "2026-06": "129.99" });

  test("BIOEN and BSOKE are findings with 71 and 65 lines, AYEN is not", () => {
    const count = (name: string) =>
      detectRestatementTripwire(load("2026_2", name), CONFIG, NO_YEAR_END)?.summary_metrics
        .restated_balance_sheet_line_count;
    expect([count(BIOEN[0]), count(BSOKE), count(AYEN)]).toEqual([71, 65, undefined]);
  });

  test("BIOEN: 71 lines presented again, 6 changed beyond inflation", () => {
    const s = detectRestatementTripwire(load("2026_2", BIOEN[0]), CONFIG, {
      priorYearEnd: load("2025_4", BIOEN[1]),
      cpi: TUIK,
    });
    expect(s?.summary_metrics.changed_balance_sheet_line_count).toBe(6);
    const change = (row: number) => {
      const step = s?.calculation.steps.find((x) => x.id === `change_${row}`);
      return step && "result" in step ? step.result : undefined;
    };
    expect([change(4), change(129), change(245), change(246)]).toEqual(["1851", "164281", "-88792356", "88841875"]);
  });
});
