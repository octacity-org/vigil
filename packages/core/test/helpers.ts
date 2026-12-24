/** Shared test helpers: hand-built facts and filings, golden files, raw file paths. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CompanyClassification,
  type CpiSeries,
  type DivergenceContext,
  daysBetween,
  MAX_QUARTER_DAYS,
  type ParsedFiling,
  type ParsedFinancialFact,
  parseConfig,
  periodDates,
  type VigilConfig,
} from "../src/index.ts";

export const REPO = join(import.meta.dir, "..", "..", "..");
export const GOLDEN_DIR = join(REPO, "tests", "golden");
export const RAW_DIR = join(REPO, "data", "raw");

/** The repository's configuration file (`config/vigil.json`, #69): the thresholds the detectors run with. */
export const CONFIG: VigilConfig = parseConfig(
  readFileSync(join(REPO, "config", "vigil.json"), "utf8"),
  "config/vigil.json",
);

/** First line of every synthetic KAP file: the publication time (#157). */
export const PUBLISHED = "<div> Gönderim Tarihi:17.08.2026 19:05:18 </div>";

export function fact(fields: Partial<ParsedFinancialFact> = {}): ParsedFinancialFact {
  return {
    company_code: "TEST",
    raw_ticker_group: "TEST",
    disclosure_id: 1,
    year: 2026,
    quarter: 2,
    consolidation_type: "Konsolide",
    template_family: "general",
    role_code: "210015",
    statement_type: "BALANCE_SHEET",
    row_id: "general_role_210015-row-4",
    label_tr: "Nakit ve Nakit Benzerleri",
    footnote_ref: null,
    column_class: "col-order-class-4",
    period_type: "POINT_IN_TIME",
    period_label: "",
    is_restated_comparative: false,
    raw_value: 0n,
    scale_unit: "TL",
    scale_multiplier: 1n,
    normalized_value_tl: 0n,
    period_start: null,
    period_end: null,
    ...fields,
  };
}

export function filing(fields: Partial<ParsedFiling> = {}): ParsedFiling {
  return {
    file_name: "TEST_1_2026_2.xls",
    company_code: "TEST",
    raw_ticker_group: "TEST",
    disclosure_id: 1,
    year: 2026,
    quarter: 2,
    scale_unit: "TL",
    scale_multiplier: 1n,
    consolidation_type: "Konsolide",
    template_family: "general",
    role_codes: [],
    has_tms29_monetary_item: false,
    facts: [],
    published_at: null,
    period_start: null,
    period_end: null,
    title_disagreements: 0,
    titles_without_text: 0,
    ...fields,
  };
}

/** Parse a CSV with a header row (golden files: UTF-8, comma-separated, quoted fields). */
export function readCsv(path: string): Record<string, string>[] {
  const text = readFileSync(path, "utf8").replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  const [header, ...body] = rows;
  return body
    .filter((r) => r.length > 1 || r[0])
    .map((r) => Object.fromEntries((header ?? []).map((h, i) => [h, r[i] ?? ""])));
}

/** Every golden CSV: [quarter folder, file name, rows]. */
export function goldenFiles(): [string, string, Record<string, string>[]][] {
  const out: [string, string, Record<string, string>[]][] = [];
  for (const quarter of readdirSync(GOLDEN_DIR).sort()) {
    const dir = join(GOLDEN_DIR, quarter);
    if (!existsSync(dir) || quarter.includes(".")) continue;
    for (const name of readdirSync(dir).sort())
      if (name.endsWith(".csv")) out.push([quarter, name, readCsv(join(dir, name))]);
  }
  return out;
}

/** Path of a raw KAP file under data/raw, or null when it has not been downloaded. */
export function rawFile(quarter: string, name: string): string | null {
  const path = join(RAW_DIR, quarter, name);
  return existsSync(path) ? path : null;
}

/** Period type and dates from a column header, as the parser takes them (#36): one date is a point in time. */
export function periodFromLabel(
  label: string,
): Pick<ParsedFinancialFact, "period_type" | "period_start" | "period_end"> {
  const [period_start, period_end] = periodDates(label);
  if (period_end === null) return { period_type: "UNKNOWN", period_start, period_end };
  if (period_start === null) return { period_type: "POINT_IN_TIME", period_start, period_end };
  const quarter = daysBetween(period_start, period_end) + 1 <= MAX_QUARTER_DAYS;
  return { period_type: quarter ? "Q_STANDALONE" : "YTD_CUMULATIVE", period_start, period_end };
}

/** The KATMR 2026/2 filing built from its golden file, not from the parser, so tests run without KAP data. */
export function katmrFromGolden(): ParsedFiling {
  const facts = readCsv(join(GOLDEN_DIR, "2026_2", "KATMR_1651411.csv"))
    .filter((line) => line.raw_value !== "")
    .map((line) =>
      fact({
        company_code: line.company,
        raw_ticker_group: line.company,
        disclosure_id: Number(line.disclosure_id),
        year: Number(line.year),
        quarter: Number(line.quarter),
        consolidation_type: line.consolidation,
        template_family: line.template,
        role_code: (line.table_id as string).split("_").pop() as string,
        statement_type: line.statement as ParsedFinancialFact["statement_type"],
        row_id: line.row_id,
        label_tr: line.row_label,
        column_class: line.column,
        ...periodFromLabel(line.period_label as string),
        period_label: line.period_label,
        // "Önceki Dönem …" and "Bir Önceki Dönem …" are comparative columns, as the parser marks them.
        is_restated_comparative: (line.period_label as string).includes("Önceki Dönem"),
        raw_value: BigInt(line.raw_value as string),
        scale_unit: line.scale_unit,
        normalized_value_tl: BigInt(line.value_tl as string),
      }),
    );
  return filing({
    company_code: "KATMR",
    raw_ticker_group: "KATMR",
    disclosure_id: 1651411,
    role_codes: ["210015", "310003", "520003"],
    has_tms29_monetary_item: true,
    published_at: "2026-08-17T19:05:18",
    period_start: "2026-01-01",
    period_end: "2026-06-30",
    facts,
  });
}

/** A manufacturing company by its KAP main sector: eligible for real-sector findings (decision 0017). */
export const MANUFACTURING: CompanyClassification = { source: "kap_sector", main_sector: "İMALAT" };

/** A CPI series with only these months, for tests of a CPI-adjusted flow. */
export function cpiSeries(values: Record<string, string>): CpiSeries {
  return {
    base: "2025=100",
    values: new Map(
      Object.entries(values).map(([month, index]) => [
        month,
        { month, index, base: "2025=100", source: "test", series_code: "TEST", retrieved_at: "2026-11-14T00:00:00Z" },
      ]),
    ),
  };
}

/** S2 without a previous year-end report: not computable for an interim report. */
export const NO_YEAR_END: DivergenceContext = {
  priorYearEnd: null,
  cpi: cpiSeries({ "2025-12": "100", "2026-06": "125" }),
};

/** One flow of an S2 case, in TL: year to date, the same months a year earlier, the full previous year. */
export type FlowCells = [current: bigint | null, priorYtd: bigint | null, priorFullYear: bigint | null];

/**
 * A synthetic 2026/2 filing and its previous year-end report with the cells S2 reads (decision 0018). The CPI is 100 in
 * December 2025 and 125 in June 2026, so the previous year counts 1.25 times. `cashFlow` adds rows to the cash flow
 * statement, by row number.
 */
export function accrualCase(o: {
  profit: FlowCells;
  cash: FlowCells;
  assets: [bigint, bigint];
  revenue?: bigint;
  monetary?: FlowCells;
  cashFlow?: Record<number, [label: string, ...FlowCells]>;
}): { filing: ParsedFiling; context: DivergenceContext } {
  const H1 = "Cari Dönem 01.01.2026 - 30.06.2026";
  const H1_PRIOR = "Önceki Dönem 01.01.2025 - 30.06.2025";
  const FY = "Cari Dönem 01.01.2025 - 31.12.2025";
  const lines: [role: string, row: number, label: string, cells: FlowCells][] = [
    ["310003", 3, "Hasılat", [o.revenue ?? 500_000_000n, null, null]],
    ["310003", 59, "DÖNEM KARI (ZARARI)", o.profit],
    ["520003", 2, "İŞLETME FAALİYETLERİNDEN NAKİT AKIŞLARI", o.cash],
    ...(o.monetary
      ? [["310003", 52, "Net Parasal Pozisyon Kazançları (Kayıpları)", o.monetary] as (typeof lines)[number]]
      : []),
    ...Object.entries(o.cashFlow ?? {}).map(
      ([row, [label, ...cells]]) => ["520003", Number(row), label, cells] as (typeof lines)[number],
    ),
  ];
  const cell = (
    [role, row, label_tr]: (typeof lines)[number],
    column: number,
    value: bigint | null,
    period_label: string,
    disclosure_id: number,
  ) =>
    value === null
      ? []
      : [
          fact({
            disclosure_id,
            role_code: role,
            statement_type: role === "310003" ? "INCOME_STATEMENT" : "CASH_FLOW_INDIRECT",
            row_id: `general_role_${role}-row-${row}`,
            label_tr,
            column_class: `col-order-class-${column}`,
            raw_value: value,
            normalized_value_tl: value,
            period_label,
            ...periodFromLabel(period_label),
          }),
        ];
  const asset = (column: number, value: bigint, period_label: string) =>
    fact({
      disclosure_id: 2,
      statement_type: "BALANCE_SHEET",
      row_id: "general_role_210015-row-129",
      label_tr: "TOPLAM VARLIKLAR",
      column_class: `col-order-class-${column}`,
      raw_value: value,
      normalized_value_tl: value,
      period_label,
      ...periodFromLabel(period_label),
    });
  return {
    filing: filing({
      disclosure_id: 2,
      role_codes: ["210015", "310003", "520003"],
      published_at: "2026-08-17T19:05:18",
      facts: [
        asset(4, o.assets[0], "Cari Dönem 30.06.2026"),
        asset(5, o.assets[1], "Önceki Dönem 31.12.2025"),
        ...lines.flatMap((l) => [...cell(l, 4, l[3][0], H1, 2), ...cell(l, 5, l[3][1], H1_PRIOR, 2)]),
      ],
    }),
    context: {
      priorYearEnd: filing({
        disclosure_id: 1,
        year: 2025,
        quarter: 4,
        role_codes: ["310003", "520003"],
        published_at: "2026-03-10T18:00:00",
        facts: lines.flatMap((l) => cell(l, 4, l[3][2], FY, 1)).map((f) => ({ ...f, year: 2025, quarter: 4 })),
      }),
      cpi: NO_YEAR_END.cpi,
    },
  };
}
