/**
 * TRMEN-TVM 2026/3 (#370) on its real filing, tested apart from the author of the known-error entry (CONTRIBUTING
 * rule 5). The values are the visible cells of `TRMEN-TVM_1695410_2026_3.xls` (decision 0005), read by hand:
 *
 * - balance sheet `general_role_210015-row-294` (Net Dönem Karı veya Zararı), col-4: −101,012,967
 * - income statement `general_role_310003-row-62` (Ana Ortaklık Payları), col-4: −100,626,067 (row 59 the same)
 * - income statement `general_role_310003-row-73` (an OCI item), col-4: −386,900
 *
 * −100,626,067 + (−386,900) = −101,012,967: the error is in the filing, so the check fails, the report stays
 * blocked, and the quality report names it as a known error instead of a failure.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { blockingFailures, checkFiling, filingQuality, parseKapXls } from "../src/index.ts";
import { rawFile } from "./helpers.ts";

const NAME = "TRMEN-TVM_1695410_2026_3.xls";
const path = rawFile("2026_3", NAME);
const load = () => parseKapXls(readFileSync(path as string), NAME);

describe.skipIf(path === null)("TRMEN-TVM 2026/3 known filing error (#370)", () => {
  test("the parent-profit check compares the hand-read cells and fails by the OCI item", () => {
    const check = checkFiling(load()).find((c) => c.name === "balance_sheet_profit_equals_parent_profit");
    expect(check?.status).toBe("fail");
    expect(check?.severity).toBe("blocking");
    expect([check?.left, check?.right].sort()).toEqual([-101_012_967n, -100_626_067n].sort());
    expect(-100_626_067n + -386_900n).toBe(-101_012_967n);
  });

  test("it is the only blocking failure, and it is marked as known", () => {
    const blocking = blockingFailures(checkFiling(load()));
    expect(blocking.map((c) => c.name)).toEqual(["balance_sheet_profit_equals_parent_profit"]);
    expect(blocking[0]?.known_error).toContain("TRMEN-TVM 2026/3");
  });

  test("the quality report shows a known error, not a failure", () => {
    const q = filingQuality(load());
    expect(q.status).toBe("known_error");
    expect(q.failed).toBe(0);
    expect(q.known_errors).toBe(1);
  });
});
