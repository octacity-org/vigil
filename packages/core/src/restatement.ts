/**
 * What changed in a restated opening balance (S3, #68): each line of the third balance sheet column against what the
 * previous year-end report showed for the same date, in current prices.
 */
import { type CpiSeries, cpiFactor, monthEnding } from "./cpi.ts";
import type { ParsedFiling, ParsedFinancialFact } from "./parser.ts";
import { balancesOf, restatesForInflation } from "./price-basis.ts";
import { notComputable, ok, type Result } from "./result.ts";
import type { FindingContext } from "./signals.ts";
import { applyFactor } from "./ttm.ts";

const CURRENT = "col-order-class-4";
const COMPARATIVE = "col-order-class-5";
const OPENING = "col-order-class-6";

/** One balance sheet line of the opening balance (third column) against the same date in the previous report. */
export interface RestatedLine {
  /** The restated value; undefined when the line is now empty. */
  restated: ParsedFinancialFact | undefined;
  /** The value of the same date in the previous year-end report; undefined when that report left it empty. */
  previous: ParsedFinancialFact | undefined;
  /** restated − previous × CPI, in whole TL of the current report's prices. An empty cell adds no term. */
  change: bigint;
  /** False when the change is only what rounding explains (`RESTATEMENT_TOLERANCE`). */
  changed: boolean;
}

/**
 * Under IAS 29 every comparative is restated for inflation, so a restated value normally equals the earlier one times
 * the CPI factor. What is left is rounding: up to two units of the reporting scale (each report rounds its own value),
 * and 0.01% because companies use a factor rounded in their own way. On the third columns of 2026/2 and 2025/4 no line
 * lies between 0.01% and 0.02%: lines are either the same or clearly different.
 */
const RESTATEMENT_TOLERANCE = { share: 0.0001, units: 2n } as const;

const CAPITAL_LINES: readonly string[] = ["Ödenmiş Sermaye", "Sermaye Düzeltme Farkları"];

/**
 * The opening balance (third column) line by line against what the previous year-end report showed for the same date,
 * brought to current prices with the CPI. "Not computable" without that report, when it shows another date, or without
 * a CPI month.
 */
export function restatedLines(filing: ParsedFiling, context: FindingContext): Result<RestatedLine[]> {
  const column = (f: ParsedFiling, name: string) =>
    f.facts.filter((x) => x.statement_type === "BALANCE_SHEET" && x.column_class === name && x.raw_value !== 0n);
  const restated = column(filing, OPENING);
  const date = restated[0]?.period_end;
  const end = filing.facts.find((x) => x.statement_type === "BALANCE_SHEET" && x.column_class === CURRENT)?.period_end;
  const prior = context.priorYearEnd;
  if (!date || !end || prior === null) {
    return notComputable("missing_input", "Önceki yıl sonu raporu yok; değişim tutarı hesaplanamaz.", [
      "balance_sheet:prior_year_report",
    ]);
  }
  const previous = column(prior, COMPARATIVE);
  const priorEnd = prior.facts.find(
    (x) => x.statement_type === "BALANCE_SHEET" && x.column_class === CURRENT,
  )?.period_end;
  if (!priorEnd || previous[0]?.period_end !== date) {
    return notComputable("period_mismatch", `Önceki yıl sonu raporunda ${date} tarihli sütun yok.`, [
      "balance_sheet:prior_year_report",
    ]);
  }
  // A company that does not restate for inflation shows its earlier figures as filed (#514).
  const cpi = restatesForInflation(balancesOf(filing), balancesOf(prior)) ? context.cpi : null;
  const factor = cpi === null ? null : cpiFactor(cpi, end, priorEnd);
  if (factor !== null && factor.status !== "ok") return { status: "not_computable", reason: factor.reason };

  // A line is the same row with the same label; a row that changed meaning is not compared.
  const key = (f: ParsedFinancialFact) => `${f.row_id}|${f.label_tr}`;
  const before = new Map(previous.map((f) => [key(f), f]));
  const now = new Set(restated.map(key));
  const line = (r: ParsedFinancialFact | undefined, p: ParsedFinancialFact | undefined): RestatedLine => {
    const filed = p?.normalized_value_tl ?? 0n;
    const expected = factor === null ? filed : applyFactor(filed, factor.factor);
    const change = (r?.normalized_value_tl ?? 0n) - expected;
    const unit = [r, p].reduce((u, f) => (f && f.scale_multiplier > u ? f.scale_multiplier : u), 1n);
    const slack = Number(RESTATEMENT_TOLERANCE.units * unit) + RESTATEMENT_TOLERANCE.share * Math.abs(Number(expected));
    return { restated: r, previous: p, change, changed: !r || !p || Math.abs(Number(change)) > slack };
  };
  const lines = [
    ...restated.map((f) => line(f, before.get(key(f)))),
    ...previous.filter((f) => !now.has(key(f))).map((f) => line(undefined, f)),
  ];
  // Paid-in capital is always shown at its nominal amount and its inflation goes to the capital adjustment line, so
  // the two move against each other in every report. They changed only if their sum did.
  const capital = lines.filter((l) => CAPITAL_LINES.includes((l.restated ?? l.previous)?.label_tr ?? ""));
  if (capital.length === CAPITAL_LINES.length && capital.every((l) => l.restated && l.previous)) {
    const sum = (of: (l: RestatedLine) => bigint) => capital.reduce((t, l) => t + of(l), 0n);
    const both = {
      ...(capital[0] as RestatedLine).restated,
      normalized_value_tl: sum((l) => l.restated?.normalized_value_tl ?? 0n),
    } as ParsedFinancialFact;
    const earlier = { ...both, normalized_value_tl: sum((l) => l.previous?.normalized_value_tl ?? 0n) };
    const { changed } = line(both, earlier);
    for (const l of capital) l.changed = changed;
  }
  return ok(lines);
}

/**
 * The CPI factor between two balance sheets, as a step and as the text other formulas use; both null when the company
 * does not restate for inflation (`cpi` null, #514).
 */
export function restatementCpi(filing: ParsedFiling, prior: ParsedFiling, cpi: CpiSeries | null) {
  if (cpi === null) return { formula: null, step: null };
  const month = (f: ParsedFiling) => {
    const end = f.facts.find((x) => x.statement_type === "BALANCE_SHEET" && x.column_class === CURRENT)?.period_end;
    return monthEnding(end ?? "") ?? "";
  };
  const [to, from] = [month(filing), month(prior)];
  const [a, b] = [cpi.values.get(to)?.index, cpi.values.get(from)?.index];
  const formula = `${a} / ${b}`;
  const step = {
    id: "cpi_factor",
    label: `TÜFE katsayısı (TÜİK), ${to} / ${from}`,
    formula,
    result: (Number(a) / Number(b)).toFixed(6),
  };
  return { formula, step };
}
