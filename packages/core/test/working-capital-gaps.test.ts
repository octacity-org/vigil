/**
 * Balance sheet change against cash flow effect (#63). Worked out by hand from the raw cells of 2026/2, in TL;
 * change = 31.12.2025 − 30.06.2026 for an asset, the other way round for a liability.
 *
 * KATMR (1651411):
 *   receivables  2,045,633,995 − 1,681,862,381 = 363,771,614; cash flow 289,461,740; gap 74,309,874
 *                = impairment 61,760,349 (row 9) + 12,549,525 (row 34)
 *   payables     543,923,932 − 812,548,109 = −268,624,177; cash flow −241,256,975; gap −27,367,202 = row 35
 *   inventories  9,190,993,330 − 8,989,077,539 = 201,915,791 = cash flow
 *   prepaid      (2,496,589,005 + 170,101,575) − (2,057,328,674 + 240,527,343) = 368,834,563 = cash flow
 *   advances     1,076,524,092 − 2,133,495,535 = −1,056,971,443 = cash flow
 *
 * SDTTR (1651800), where the financing lines are on the items their labels suggest:
 *   receivables  819,012,623 − 771,693,278 = 47,319,345; cash flow 67,838,174; gap −20,518,829
 *                = impairment 1,061,596 − 21,580,425 (row 35)
 *   inventories  1,795,207,351 − 1,997,477,955 = −202,270,604; cash flow −204,261,102; gap 1,990,498 = row 11
 *   payables     297,279,729 − 242,374,829 = 54,904,900; cash flow 40,954,636; gap 13,950,264 = row 34
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { type ParsedFiling, parseKapXls } from "../src/parser.ts";
import { type WorkingCapitalGap, workingCapitalGaps } from "../src/working-capital.ts";
import { fact, filing, rawFile } from "./helpers.ts";

interface Brief {
  gap: bigint | string;
  lines: [row: number, basis: string][];
  unexplained: bigint | string;
  explained: boolean | null;
}
const brief = (g: WorkingCapitalGap | undefined): Brief | undefined =>
  g && {
    gap: g.gap.status === "ok" ? g.gap.value : g.gap.status,
    lines: g.attributions.map((a) => [Number(a.line.row_id.split("-").pop()), a.basis]),
    unexplained: g.unexplained.status === "ok" ? g.unexplained.value : g.unexplained.status,
    explained: g.explained,
  };
const gapsOf = (f: ParsedFiling) => Object.fromEntries(workingCapitalGaps(f).map((g) => [g.code, brief(g)]));
const MATCHES: Brief = { gap: 0n, lines: [], unexplained: 0n, explained: true };
const NOT_HELD: Brief = { gap: "not_computable", lines: [], unexplained: "not_computable", explained: null };

const KATMR = rawFile("2026_2", "KATMR_1651411_2026_2.xls");
const SDTTR = rawFile("2026_2", "SDTTR_1651800_2026_2.xls");
const load = (path: string | null) => parseKapXls(readFileSync(path as string), basename(path as string));

describe.skipIf(KATMR === null || SDTTR === null)("2026/2 (raw files)", () => {
  test("done when: every KATMR gap is explained", () => {
    expect(gapsOf(load(KATMR))).toEqual({
      trade_receivables: {
        gap: 74_309_874n,
        lines: [
          [9, "label"],
          [34, "closes_gap"],
        ],
        unexplained: 0n,
        explained: true,
      },
      inventories: MATCHES,
      trade_payables: { gap: -27_367_202n, lines: [[35, "closes_gap"]], unexplained: 0n, explained: true },
      contract_assets: NOT_HELD,
      prepaid_expenses: MATCHES,
      contract_liabilities: NOT_HELD,
      customer_advances: MATCHES,
    });
  });

  test("SDTTR: the financing lines are on the other items than at KATMR", () => {
    expect(gapsOf(load(SDTTR))).toMatchObject({
      trade_receivables: {
        gap: -20_518_829n,
        lines: [
          [9, "label"],
          [35, "closes_gap"],
        ],
        unexplained: 0n,
      },
      inventories: { gap: 1_990_498n, lines: [[11, "label"]], unexplained: 0n },
      trade_payables: { gap: 13_950_264n, lines: [[34, "closes_gap"]], unexplained: 0n },
    });
  });
});

type Cell = [role: "210015" | "520003", row: number, label: string, now: bigint | null, before?: bigint | null];
const RECEIVABLES = (now: bigint | null, before: bigint | null): Cell => [
  "210015",
  22,
  "Ticari Alacaklar",
  now,
  before,
];
const CASH = (v: bigint): Cell => ["520003", 68, "Ticari Alacaklardaki Azalış (Artış) ile İlgili Düzeltmeler", v];
const IMPAIRMENT = (v: bigint): Cell => ["520003", 9, "Alacaklarda Değer Düşüklüğü (İptali) ile İlgili Düzeltmeler", v];
const PURCHASES = (v: bigint): Cell => ["520003", 34, "Vadeli Alımlardan Kaynaklanan Ertelenmiş Finansman Gideri", v];
const SALES = (v: bigint): Cell => ["520003", 35, "Vadeli Satışlardan Kaynaklanan Kazanılmamış Finansman Geliri", v];

/** A 2026/2 report with these cells; `opening` is the date of the comparative balance sheet. */
function report(cells: Cell[], unit = 1n, opening = "2025-12-31"): ParsedFiling {
  return filing({
    year: 2026,
    quarter: 2,
    scale_multiplier: unit,
    role_codes: ["210015", "520003"],
    period_start: "2026-01-01",
    period_end: "2026-06-30",
    facts: cells.flatMap(([role_code, row, label_tr, ...values]) =>
      values.flatMap((value, i) =>
        value === null || value === undefined
          ? []
          : [
              fact({
                year: 2026,
                quarter: 2,
                role_code,
                statement_type: role_code === "210015" ? "BALANCE_SHEET" : "CASH_FLOW_INDIRECT",
                row_id: `general_role_${role_code}-row-${row}`,
                label_tr,
                column_class: `col-order-class-${4 + i}`,
                raw_value: value,
                normalized_value_tl: value * unit,
                period_start: role_code === "210015" ? null : "2026-01-01",
                period_end: i === 0 ? "2026-06-30" : opening,
              }),
            ],
      ),
    ),
  });
}
const receivables = (cells: Cell[], unit?: bigint, opening?: string) =>
  brief(workingCapitalGaps(report(cells, unit, opening)).find((g) => g.code === "trade_receivables"));

describe("the rules", () => {
  // Change 1,000,000 − 700,000 = 300,000; cash flow 250,000; gap 50,000.
  const base = [RECEIVABLES(700_000n, 1_000_000n), CASH(250_000n)];

  test("what no line explains is the remainder, and the financing lines are not named for it", () => {
    expect(receivables([...base, IMPAIRMENT(20_000n), PURCHASES(9_000n), SALES(-4_000n)])).toEqual({
      gap: 50_000n,
      lines: [[9, "label"]],
      unexplained: 30_000n,
      explained: false,
    });
    expect(receivables(base)).toEqual({ gap: 50_000n, lines: [], unexplained: 50_000n, explained: false });
  });

  test("both financing lines together", () => {
    expect(receivables([...base, PURCHASES(65_000n), SALES(-15_000n)])).toMatchObject({
      lines: [
        [35, "closes_gap"],
        [34, "closes_gap"],
      ],
      unexplained: 0n,
    });
  });

  test("a cash flow line already net of the impairment leaves nothing to attribute", () => {
    expect(receivables([RECEIVABLES(700_000n, 1_000_000n), CASH(300_000n), IMPAIRMENT(20_000n)])).toEqual(MATCHES);
  });

  test("rounding: three cells in thousands may be 1.5 thousand off, not 2", () => {
    const at = (cash: bigint) => receivables([RECEIVABLES(700n, 1_000n), CASH(cash)], 1_000n);
    expect(at(299n)).toEqual({ gap: 1_000n, lines: [], unexplained: 1_000n, explained: true });
    expect(at(298n)).toMatchObject({ gap: 2_000n, explained: false });
  });

  test("a missing input is not computable, never 0", () => {
    expect(receivables([RECEIVABLES(700_000n, null), CASH(250_000n)])).toEqual(NOT_HELD);
    expect(receivables([RECEIVABLES(null, 1_000_000n), CASH(250_000n)])).toEqual(NOT_HELD);
    expect(receivables([RECEIVABLES(700_000n, 1_000_000n)])).toEqual(NOT_HELD);
    expect(receivables([CASH(250_000n)])).toEqual(NOT_HELD);
  });

  test("balances of another date than the start of the cash flow period are not compared", () => {
    expect(receivables(base, 1n, "2025-06-30")).toEqual(NOT_HELD);
  });

  test("contract items and non-current balances, with the labels of KAP's template", () => {
    const f = report([
      ["210015", 32, "Müşteri Sözleşmelerinden Doğan Varlıklar", 50n, 80n],
      ["210015", 82, "Müşteri Sözleşmelerinden Doğan Varlıklar", 10n, 30n],
      ["520003", 75, "Müşteri Sözleşmelerinden Doğan Varlıklardaki Azalış (Artış) İle İlgili Düzeltmeler", 50n],
      ["210015", 168, "Müşteri Sözleşmelerinden Doğan Yükümlülükler", 90n, 40n],
      ["210015", 218, "Müşteri Sözleşmelerinden Doğan Yükümlülükler", 5n, 15n],
      ["520003", 89, "Müşteri Sözleşmelerinden Doğan Yükümlülüklerdeki Artış (Azalış) İle İlgili Düzeltmeler", 40n],
    ]);
    // (80 + 30) − (50 + 10) = 50 and (90 + 5) − (40 + 15) = 40.
    expect(gapsOf(f)).toMatchObject({ contract_assets: MATCHES, contract_liabilities: MATCHES });
  });
});
