/**
 * S1's two conditions (#66, decision 0015): |Δmargin| ≥ X and |Δmargin| × revenue ≥ Z × total assets. The amounts are
 * the hand-checked golden cells; the expected shares are worked out by hand from them:
 *
 * - KATMR 2026/2: 189,492,068 / 879,599,263 − 330,145,727 / 694,991,758 = −25.96 points; × 879,599,263 = 228.3 mn TL;
 *   ÷ 14,795,418,421 = 1.543% (docs/VIGIL.md §7: 228.3 mn TL, 1.5% of total assets).
 * - MOGAN 2026/2: gross profit = revenue + cost of sales = −1,830,091,664 and −347,908,669, so
 *   −1,830,091,664 / 2,122,909,327 − (−347,908,669 / 4,078,214,816) = −77.68 points; × 2,122,909,327 = 1,649.0 mn TL;
 *   ÷ 171,526,425,603 = 0.961%. A large margin change, but just under the decided Z of 1%.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { VigilConfig } from "../src/index.ts";
import { type ParsedFiling, parseKapXls } from "../src/parser.ts";
import { detectGrossMarginDeviation } from "../src/signals.ts";
import { CONFIG, katmrFromGolden, MANUFACTURING, rawFile } from "./helpers.ts";

const withS1 = (s1: Partial<VigilConfig["s1_gross_margin"]>): VigilConfig => ({
  ...CONFIG,
  s1_gross_margin: { ...CONFIG.s1_gross_margin, ...s1 },
});
const detect = (f: ParsedFiling, config = CONFIG) => detectGrossMarginDeviation(f, config, MANUFACTURING);

describe("KATMR 2026/2", () => {
  const katmr = katmrFromGolden();

  test("passes both decided conditions, and the finding shows the second one", () => {
    expect(CONFIG.s1_gross_margin).toMatchObject({ x_min_abs_delta_bps: 1000, z_min_share_of_denominator: 0.01 });
    expect(detect(katmr)?.summary_metrics).toMatchObject({
      delta_bps: -2596,
      margin_effect_tl: -228_348_769n,
      total_assets_tl: 14_795_418_421n,
      effect_share_of_total_assets: -0.015434,
    });
  });

  test("each condition alone can stop it", () => {
    expect(detect(katmr, withS1({ x_min_abs_delta_bps: 2596 }))).not.toBeNull();
    expect(detect(katmr, withS1({ x_min_abs_delta_bps: 2597 }))).toBeNull();
    expect(detect(katmr, withS1({ z_min_share_of_denominator: 0.0154 }))).not.toBeNull();
    expect(detect(katmr, withS1({ z_min_share_of_denominator: 0.0155 }))).toBeNull();
  });

  test("a rise in the margin is judged by the same size, with a positive effect", () => {
    const swap: Record<string, string> = {
      "col-order-class-6": "col-order-class-7",
      "col-order-class-7": "col-order-class-6",
    };
    const mirrored = {
      ...katmr,
      facts: katmr.facts.map((f) =>
        f.role_code === "310003" ? { ...f, column_class: swap[f.column_class] ?? f.column_class } : f,
      ),
    };
    // 25.96 points on last year's revenue: 330,145,727 − 189,492,068 / 879,599,263 × 694,991,758 = 180,423,654 TL.
    expect(detect(mirrored)?.summary_metrics).toMatchObject({ delta_bps: 2596, margin_effect_tl: 180_423_654n });
  });

  test("without total assets the second condition is unknown, so there is no finding", () => {
    const without = { ...katmr, facts: katmr.facts.filter((f) => f.row_id !== "general_role_210015-row-129") };
    expect(without.facts.length).toBeLessThan(katmr.facts.length);
    expect(detect(without)).toBeNull();
  });
});

const MOGAN = "MOGAN_1645679_2026_2.xls";
const moganPath = rawFile("2026_2", MOGAN);
describe.skipIf(moganPath === null)("MOGAN 2026/2 (raw file)", () => {
  const load = () => parseKapXls(readFileSync(moganPath as string), MOGAN);

  test("−77.68 points, worth 0.961% of total assets: found at Z = 0.9%, not at the decided 1%", () => {
    expect(detect(load(), withS1({ z_min_share_of_denominator: 0.009 }))?.summary_metrics).toMatchObject({
      delta_bps: -7768,
      total_assets_tl: 171_526_425_603n,
      effect_share_of_total_assets: -0.009614,
    });
    expect(detect(load())).toBeNull();
  });
});
