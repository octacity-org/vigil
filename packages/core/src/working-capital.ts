/**
 * Balance sheet change against cash flow effect, for each working capital item of decision 0013 (#63).
 *
 * The two differ by non-cash adjustments: an impairment lowers receivables without any cash coming in, and the cash
 * flow statement shows it among the adjustments to profit instead. So for every item
 *
 *   change on the balance sheet = cash flow effect + the non-cash adjustments that belong to the item
 *
 * with an asset's decrease and a liability's increase as positive amounts. What the filing's own lines do not explain
 * is reported as the remainder, without a guess at its cause (acquisitions, exchange rates, reclassifications).
 *
 * Which line belongs to which item, measured on the 654 indirect cash flow statements of 2026/2:
 *
 * - The impairment of receivables (row 9) and of inventories (row 11) name their item, and are attributed to it.
 * - The two deferred financing lines (rows 34 and 35) do not tell reliably. Row 34 is about purchases on credit and row
 *   35 about sales on credit, yet where one of them closes a gap to the lira, 47 times it is the item its label suggests
 *   (34 payables, 35 receivables) and 26 times the other one, KATMR among them. So they are attributed only when they
 *   close the gap, and are otherwise left in the remainder.
 */
import { CASH_FLOW_ROLE } from "./cashflow.ts";
import type { ParsedFiling, ParsedFinancialFact } from "./parser.ts";
import { notComputable, ok, type Result } from "./result.ts";
import { canonicalFact, defaultRowMaps, resolveRows } from "./row-map.ts";

const BALANCE_SHEET_ROLE = "210015";
const CURRENT = "col-order-class-4";
const COMPARATIVE = "col-order-class-5";

/** A row by canonical item, or by number and label where `packages/core/maps/` has no item yet (#410). */
type RowRef = { item: string } | { row: number; label: string };

const PREPAID = "Peşin Ödenmiş Giderler";
const CONTRACT_ASSETS = "Müşteri Sözleşmelerinden Doğan Varlıklar";
const CONTRACT_LIABILITIES = "Müşteri Sözleşmelerinden Doğan Yükümlülükler";
const DEFERRED_INCOME = "Ertelenmiş Gelirler (Müşteri Sözleşmelerinden Doğan Yükümlülüklerin Dışında Kalanlar)";

const IMPAIRMENT_OF_RECEIVABLES = { row: 9, label: "Alacaklarda Değer Düşüklüğü (İptali) ile İlgili Düzeltmeler" };
const IMPAIRMENT_OF_INVENTORIES = { row: 11, label: "Stok Değer Düşüklüğü (İptali) ile İlgili Düzeltmeler" };
const FINANCING_OF_PURCHASES = { row: 34, label: "Vadeli Alımlardan Kaynaklanan Ertelenmiş Finansman Gideri" };
const FINANCING_OF_SALES = { row: 35, label: "Vadeli Satışlardan Kaynaklanan Kazanılmamış Finansman Geliri" };

interface ItemRows {
  code: string;
  side: "asset" | "liability";
  /** Current and non-current balances. */
  balances: RowRef[];
  cashFlow: RowRef;
  /** The non-cash line that names the item. */
  impairment?: RowRef;
  /** Financing lines that may belong to the item, the one its label suggests first. */
  financing?: RowRef[];
}

const ITEMS: readonly ItemRows[] = [
  {
    code: "trade_receivables",
    side: "asset",
    balances: [{ item: "trade_receivables_current" }, { item: "trade_receivables_noncurrent" }],
    cashFlow: { item: "change_trade_receivables" },
    impairment: IMPAIRMENT_OF_RECEIVABLES,
    financing: [FINANCING_OF_SALES, FINANCING_OF_PURCHASES],
  },
  {
    code: "inventories",
    side: "asset",
    balances: [{ item: "inventories" }, { row: 90, label: "Stoklar" }],
    cashFlow: { item: "change_inventories" },
    impairment: IMPAIRMENT_OF_INVENTORIES,
  },
  {
    code: "trade_payables",
    side: "liability",
    balances: [{ item: "trade_payables_current" }, { item: "trade_payables_noncurrent" }],
    cashFlow: { item: "change_trade_payables" },
    financing: [FINANCING_OF_PURCHASES, FINANCING_OF_SALES],
  },
  {
    code: "contract_assets",
    side: "asset",
    balances: [{ item: "contract_assets_current" }, { row: 82, label: CONTRACT_ASSETS }],
    cashFlow: { row: 75, label: "Müşteri Sözleşmelerinden Doğan Varlıklardaki Azalış (Artış) İle İlgili Düzeltmeler" },
  },
  {
    code: "prepaid_expenses",
    side: "asset",
    balances: [{ item: "prepaid_expenses_current" }, { row: 119, label: PREPAID }],
    cashFlow: { row: 83, label: "Peşin Ödenmiş Giderlerdeki Azalış (Artış)" },
  },
  {
    code: "contract_liabilities",
    side: "liability",
    balances: [{ item: "contract_liabilities_current" }, { row: 218, label: CONTRACT_LIABILITIES }],
    cashFlow: {
      row: 89,
      label: "Müşteri Sözleşmelerinden Doğan Yükümlülüklerdeki Artış (Azalış) İle İlgili Düzeltmeler",
    },
  },
  {
    code: "customer_advances",
    side: "liability",
    balances: [
      { row: 177, label: DEFERRED_INCOME },
      { row: 227, label: DEFERRED_INCOME },
    ],
    cashFlow: {
      row: 98,
      label: "Ertelenmiş Gelirlerdeki (Müşteri Sözleşmelerinden Doğan Yükümlülüklerin Dışında Kalanlar) Artış (Azalış)",
    },
  },
];

export interface GapAttribution {
  /** The non-cash adjustment line of the cash flow statement. */
  line: ParsedFinancialFact;
  /** `label`: the line names the item. `closes_gap`: it does not, but leaves nothing unexplained. */
  basis: "label" | "closes_gap";
}

export interface WorkingCapitalGap {
  code: string;
  /** Change over the period, signed as a cash effect: an asset's decrease and a liability's increase are positive. */
  balance_change: Result<bigint>;
  cash_flow_effect: Result<bigint>;
  /** balance_change − cash_flow_effect. */
  gap: Result<bigint>;
  attributions: GapAttribution[];
  /** The part of the gap no line of the filing explains. */
  unexplained: Result<bigint>;
  /** True when what is left is only rounding; null when the gap is not computable. */
  explained: boolean | null;
  /** The cells read, for the source of every figure. */
  balances: ParsedFinancialFact[];
  cash_flow: ParsedFinancialFact | null;
}

const abs = (v: bigint) => (v < 0n ? -v : v);

/** The day before an ISO date. */
const dayBefore = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** The gaps of all seven items for the year to date, in decision 0013's order. */
export function workingCapitalGaps(filing: ParsedFiling): WorkingCapitalGap[] {
  const resolved = resolveRows(filing, defaultRowMaps());
  const read = (ref: RowRef, role: string, column: string) =>
    "item" in ref
      ? canonicalFact(filing, resolved, ref.item, column, [role])
      : filing.facts.find(
          (f) =>
            f.role_code === role &&
            f.column_class === column &&
            f.row_id.endsWith(`-row-${ref.row}`) &&
            f.label_tr === ref.label,
        );
  const adjustment = (ref: RowRef) => read(ref, CASH_FLOW_ROLE, CURRENT);
  const unit = BigInt(filing.scale_multiplier);

  const gapOf = (item: ItemRows): WorkingCapitalGap => {
    const cash = read(item.cashFlow, CASH_FLOW_ROLE, CURRENT) ?? null;
    const pairs = item.balances
      .map((b) => [read(b, BALANCE_SHEET_ROLE, CURRENT), read(b, BALANCE_SHEET_ROLE, COMPARATIVE)] as const)
      .filter(([now, before]) => now !== undefined || before !== undefined);
    const balances = pairs.flat().filter((f) => f !== undefined);
    const balance_change = changeOf(item, pairs, cash);
    const cash_flow_effect: Result<bigint> =
      cash === null
        ? notComputable("missing_input", "Nakit akış tablosunda bu kalemin değişimi yok.", [`${item.code}:cash_flow`])
        : ok(cash.normalized_value_tl);
    const base = { code: item.code, balance_change, cash_flow_effect, balances, cash_flow: cash };
    if (balance_change.status !== "ok" || cash_flow_effect.status !== "ok") {
      const reason = balance_change.status !== "ok" ? balance_change : cash_flow_effect;
      return { ...base, gap: reason, attributions: [], unexplained: reason, explained: null };
    }

    const gap = balance_change.value - cash_flow_effect.value;
    const attributions: GapAttribution[] = [];
    // Each cell is rounded to the reporting unit, so a sum of n cells can be off by n / 2 units.
    const closed = (rest: bigint, lines: number) => 2n * abs(rest) <= unit * BigInt(balances.length + 1 + lines);
    let rest = gap;
    if (!closed(rest, 0)) {
      const impairment = item.impairment && adjustment(item.impairment);
      if (impairment) {
        attributions.push({ line: impairment, basis: "label" });
        rest -= impairment.normalized_value_tl;
      }
      if (!closed(rest, attributions.length)) {
        const lines = (item.financing ?? []).map(adjustment).filter((f) => f !== undefined);
        const options = [...lines.map((f) => [f]), ...(lines.length === 2 ? [lines] : [])];
        const sum = (o: ParsedFinancialFact[]) => o.reduce((s, f) => s + f.normalized_value_tl, 0n);
        const match = options.find((o) => closed(rest - sum(o), attributions.length + o.length));
        if (match) {
          attributions.push(...match.map((line) => ({ line, basis: "closes_gap" as const })));
          rest -= sum(match);
        }
      }
    }
    return {
      ...base,
      gap: ok(gap),
      attributions,
      unexplained: ok(rest),
      explained: closed(rest, attributions.length),
    };
  };
  return ITEMS.map(gapOf);
}

type Pair = readonly [now: ParsedFinancialFact | undefined, before: ParsedFinancialFact | undefined];

/** The change of an item's balances over the period of its cash flow cell. */
function changeOf(item: ItemRows, pairs: readonly Pair[], cash: ParsedFinancialFact | null): Result<bigint> {
  const needs = [`${item.code}:balance_sheet`];
  if (pairs.length === 0) return notComputable("missing_input", "Bilançoda bu kalem yok.", needs);
  let change = 0n;
  for (const [now, before] of pairs) {
    // An empty cell is not a zero balance (#65).
    if (now === undefined || before === undefined) {
      return notComputable("missing_input", "Kalemin bilanço değeri iki tarihten yalnızca birinde var.", needs);
    }
    if (
      cash?.period_start &&
      (now.period_end !== cash.period_end || before.period_end !== dayBefore(cash.period_start))
    ) {
      return notComputable("period_mismatch", "Bilanço tarihleri nakit akış dönemiyle aynı değil.", needs);
    }
    change += before.normalized_value_tl - now.normalized_value_tl;
  }
  return ok(item.side === "asset" ? change : -change);
}
