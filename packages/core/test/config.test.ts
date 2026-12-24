/**
 * The configuration file (#69). Expected values are those of decisions 0011 (EBITDA A), 0015 (X = 1,000 bps, Z = 1%
 * of total assets) and the S1/S2 prototype floors (100 mn TL); "done when": no threshold literal in the rule code.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ConfigError,
  detectCashProfitQualityDivergence,
  detectGrossMarginDeviation,
  isRealSectorFiling,
  parseConfig,
} from "../src/index.ts";
import { accrualCase, CONFIG, fact, filing, katmrFromGolden, MANUFACTURING, REPO } from "./helpers.ts";

const TEXT = readFileSync(join(REPO, "config", "vigil.json"), "utf8");
const raw = () => JSON.parse(TEXT);
const parse = (o: unknown) => parseConfig(JSON.stringify(o), "test.json");

describe("the repository's config/vigil.json", () => {
  test("holds the decided values", () => {
    expect(CONFIG).toEqual({
      version: "2026-12-25",
      ebitda_definition: "A",
      real_sector: { max_financial_row_share_of_revenue: 0.05 },
      s1_gross_margin: {
        x_min_abs_delta_bps: 1000,
        z_min_share_of_denominator: 0.01,
        denominator: "total_assets",
        min_three_month_revenue_tl: 100_000_000n,
      },
      s2_profit_cash: { min_accrual_ratio: 0.075, min_revenue_ytd_tl: 100_000_000n },
    });
  });
});

describe("parseConfig refuses, naming the key", () => {
  test.each([
    ["not JSON", "{", "not valid JSON"],
    [
      "a missing key",
      (() => {
        const o = raw();
        delete o.s1_gross_margin.x_min_abs_delta_bps;
        return o;
      })(),
      's1_gross_margin: missing "x_min_abs_delta_bps"',
    ],
    ["an unknown key (a typo)", { ...raw(), s1_gross_margn: {} }, 'unknown key "s1_gross_margn"'],
    ["an empty version", { ...raw(), version: " " }, "version must be a non-empty string"],
    ["another EBITDA definition", { ...raw(), ebitda_definition: "C" }, "ebitda_definition must be one of"],
    [
      "another denominator",
      { ...raw(), s1_gross_margin: { ...raw().s1_gross_margin, denominator: "revenue" } },
      "denominator",
    ],
    [
      "X as text",
      { ...raw(), s1_gross_margin: { ...raw().s1_gross_margin, x_min_abs_delta_bps: "1000" } },
      "x_min_abs_delta_bps must be a positive whole number",
    ],
    [
      "Z as a percentage",
      { ...raw(), s1_gross_margin: { ...raw().s1_gross_margin, z_min_share_of_denominator: 1 } },
      "z_min_share_of_denominator must be a number between 0 and 1",
    ],
    [
      "a fractional amount",
      { ...raw(), s2_profit_cash: { ...raw().s2_profit_cash, min_revenue_ytd_tl: 1.5 } },
      "min_revenue_ytd_tl",
    ],
    [
      "an accrual ratio as a percentage",
      { ...raw(), s2_profit_cash: { ...raw().s2_profit_cash, min_accrual_ratio: 7.5 } },
      "min_accrual_ratio must be a number between 0 and 1",
    ],
    ["a section that is not an object", { ...raw(), real_sector: [] }, "real_sector must be an object"],
  ])("%s", (_name, input, message) => {
    const text = typeof input === "string" ? input : JSON.stringify(input);
    expect(() => parseConfig(text, "test.json")).toThrow(ConfigError);
    expect(() => parseConfig(text, "test.json")).toThrow(message);
  });
});

describe("the detectors use the configured values", () => {
  const katmr = katmrFromGolden(); // -2596 bps on 2026/2

  test("S1 fires on KATMR at X = 1,000 bps but not at X = 3,000", () => {
    expect(detectGrossMarginDeviation(katmr, CONFIG, MANUFACTURING)?.summary_metrics.delta_bps).toBe(-2596);
    const strict = parse({ ...raw(), s1_gross_margin: { ...raw().s1_gross_margin, x_min_abs_delta_bps: 3000 } });
    expect(detectGrossMarginDeviation(katmr, strict, MANUFACTURING)).toBeNull();
    const at = parse({ ...raw(), s1_gross_margin: { ...raw().s1_gross_margin, x_min_abs_delta_bps: 2596 } });
    expect(detectGrossMarginDeviation(katmr, at, MANUFACTURING)).not.toBeNull();
  });

  test("S1's revenue floor comes from the config", () => {
    const high = parse({
      ...raw(),
      s1_gross_margin: { ...raw().s1_gross_margin, min_three_month_revenue_tl: 1_000_000_000_000 },
    });
    expect(detectGrossMarginDeviation(katmr, high, MANUFACTURING)).toBeNull();
  });

  test("S2's ratio and revenue floor come from the config", () => {
    // Profit 75 mn TL over average assets of 1,000 mn TL: 7.5%; revenue 500 mn TL.
    const { filing: f, context } = accrualCase({
      profit: [75_000_000n, 0n, 0n],
      cash: [0n, 0n, 0n],
      assets: [1_000_000_000n, 1_000_000_000n],
    });
    const s2 = raw().s2_profit_cash;
    const found = (change: object) =>
      detectCashProfitQualityDivergence(
        f,
        parse({ ...raw(), s2_profit_cash: { ...s2, ...change } }),
        MANUFACTURING,
        context,
      ) !== null;
    expect(found({})).toBe(true);
    expect(found({ min_accrual_ratio: 0.0751 })).toBe(false);
    expect(found({ min_revenue_ytd_tl: 500_000_001 })).toBe(false);
  });

  test("the financial-row share deciding a real-sector filing comes from the config", () => {
    // Revenue 1,000; financial-sector revenue 60 (6%).
    const role = "310003";
    const f = filing({
      role_codes: [role],
      facts: [
        fact({
          role_code: role,
          statement_type: "INCOME_STATEMENT",
          row_id: `general_role_${role}-row-3`,
          label_tr: "Hasılat",
          normalized_value_tl: 1_000n,
        }),
        fact({
          role_code: role,
          statement_type: "INCOME_STATEMENT",
          row_id: `general_role_${role}-row-6`,
          label_tr: "Finans Sektörü Faaliyetleri Hasılatı",
          normalized_value_tl: 60n,
        }),
      ],
    });
    expect(isRealSectorFiling(f, CONFIG, MANUFACTURING)).toEqual([false, "material_financial_sector_revenue_row_6"]);
    const loose = parse({ ...raw(), real_sector: { max_financial_row_share_of_revenue: 0.1 } });
    expect(isRealSectorFiling(f, loose, MANUFACTURING)).toEqual([true, "real_sector"]);
  });
});

test("done when: no threshold literals in the rule code", () => {
  // Code lines only. TL amounts would be bigint literals: only 0n (a sign test) may remain. No detector parameter has
  // a default value. The rank scores' scaling (/ 1000, / 1e9) orders findings and triggers nothing (decision 0015).
  const code = readFileSync(join(REPO, "packages", "core", "src", "signals.ts"), "utf8")
    .split("\n")
    .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
    .map((l) => l.replace(/\/\/.*$/, ""))
    .join("\n");
  expect(code.match(/\b(?!0n\b)\d[\d_]*n\b/g)).toBeNull();
  expect(code).not.toContain("0.05");
  expect(code).not.toMatch(/\b(min|max)[A-Za-z]*\s*=\s*-?\d/);
});
