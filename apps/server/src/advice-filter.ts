/**
 * Filter investment-advice and directive language from LLM explanations (#88, docs/legal.md §4).
 *
 * `ADVICE_RULES` mirrors the Turkish and English table in `docs/legal.md` §4 phrase for phrase, including which
 * phrases may take suffixes (marked `*` there, `allowSuffix` here, #495), so the documentation and code stay a
 * single list (enforced by `apps/server/test/advice-filter.test.ts`).
 *
 * Callers must pass only the generated explanation body — never the static UI disclaimer from
 * `docs/legal.md` §3 ("Vigil yatırım tavsiyesi vermez..." / "Vigil does not give investment advice..."),
 * because the disclaimer itself mentions forbidden terms such as `hedef fiyat`, `buy`, `sell`, and `hold`.
 *
 * Provider-agnostic: callers pass a generation callback (from any provider configured in settings, #253)
 * and this module checks the output, optionally regenerating on match or blocking with `AdviceFilterError`.
 */

export type AdviceLanguage = "tr" | "en";
export type AdviceCategory =
  | "buy_sell_hold"
  | "target_or_forecast"
  | "valuation_judgment"
  | "recommendation"
  | "directive_warning"
  | "signal_framing"
  | "promise_or_safety";

export interface AdviceRule {
  phrase: string;
  language: AdviceLanguage;
  category: AdviceCategory;
  /** Letters (optionally after an apostrophe) may follow the last word, e.g. "hedef fiyatı" (#495). */
  allowSuffix: boolean;
  pattern: RegExp;
}

export interface AdviceMatch {
  phrase: string;
  language: AdviceLanguage;
  category: AdviceCategory;
  matchedText: string;
}

export type AdviceCheckResult = { ok: true; matches: [] } | { ok: false; matches: AdviceMatch[] };

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build a Unicode word-bounded regex where internal spaces match any whitespace run. With `allowSuffix`, letters
 * (optionally after a straight or curly apostrophe) may follow the last word: "hedef fiyatı", "hedef fiyat'ı".
 */
function phrasePattern(phrase: string, allowSuffix: boolean): RegExp {
  const body = phrase
    .split(" ")
    .map((part) => escapeRegex(part))
    .join("\\s+");
  const suffix = allowSuffix ? "(?:['’]?\\p{L}+)?" : "";
  return new RegExp(`(?<![\\p{L}\\p{N}_])${body}${suffix}(?![\\p{L}\\p{N}_])`, "u");
}

/** A rule for `spec`; a trailing `*` (as in `docs/legal.md` §4) lets the phrase take suffixes. */
function rule(language: AdviceLanguage, category: AdviceCategory, spec: string): AdviceRule {
  const allowSuffix = spec.endsWith("*");
  const phrase = allowSuffix ? spec.slice(0, -1) : spec;
  return { phrase, language, category, allowSuffix, pattern: phrasePattern(phrase, allowSuffix) };
}

/**
 * Exact Turkish and English phrases from `docs/legal.md` §4 ("Words and phrases to avoid in user-facing text").
 * A trailing `*` marks a phrase that may take suffixes ("sinyaller", "kaçınılmalı", "avoided"). Unmarked phrases
 * match whole words only, so neutral accounting terms (e.g. "satışların maliyeti", "ticari alacaklar", "tutar",
 * "holding", "satın alma", "cost of sales", "buyback") do not trigger false positives.
 */
export const ADVICE_RULES: readonly AdviceRule[] = [
  // Row 1: buy / sell / hold / buying & selling opportunity. "satın alma" (acquisition) is in NEUTRAL_PHRASES.
  rule("tr", "buy_sell_hold", "al"),
  rule("tr", "buy_sell_hold", "sat"),
  rule("tr", "buy_sell_hold", "tut"),
  rule("tr", "buy_sell_hold", "alın"),
  rule("tr", "buy_sell_hold", "satın"),
  rule("tr", "buy_sell_hold", "tutun"),
  rule("tr", "buy_sell_hold", "alım fırsat*"),
  rule("tr", "buy_sell_hold", "satış fırsat*"),
  rule("en", "buy_sell_hold", "buy"),
  rule("en", "buy_sell_hold", "sell"),
  rule("en", "buy_sell_hold", "hold"),
  rule("en", "buy_sell_hold", "buying opportunity"),
  rule("en", "buy_sell_hold", "buying opportunities"),

  // Row 2: target price / upside / price direction forecasts
  rule("tr", "target_or_forecast", "hedef fiyat*"),
  rule("tr", "target_or_forecast", "potansiyel getiri*"),
  rule("tr", "target_or_forecast", "prim yapar"),
  rule("tr", "target_or_forecast", "düşer"),
  rule("tr", "target_or_forecast", "yükselir"),
  rule("en", "target_or_forecast", "target price*"),
  rule("en", "target_or_forecast", "upside*"),
  rule("en", "target_or_forecast", "will rise"),
  rule("en", "target_or_forecast", "will fall"),

  // Row 3: valuation judgments
  rule("tr", "valuation_judgment", "ucuz*"),
  rule("tr", "valuation_judgment", "pahalı*"),
  rule("tr", "valuation_judgment", "iskontolu*"),
  rule("tr", "valuation_judgment", "değerinin altında"),
  rule("en", "valuation_judgment", "cheap*"),
  rule("en", "valuation_judgment", "expensive"),
  rule("en", "valuation_judgment", "undervalued"),
  rule("en", "valuation_judgment", "overvalued"),

  // Row 4: recommendations & portfolio actions
  rule("tr", "recommendation", "tavsiye ederiz"),
  rule("tr", "recommendation", "öneririz"),
  rule("tr", "recommendation", "portföye ekleyin"),
  rule("en", "recommendation", "we recommend*"),
  rule("en", "recommendation", "add to portfolio"),

  // Row 5: alarming / directive warnings
  rule("tr", "directive_warning", "riskli hisse*"),
  rule("tr", "directive_warning", "tehlike*"),
  rule("tr", "directive_warning", "kırmızı alarm*"),
  rule("tr", "directive_warning", "kaçın*"),
  rule("en", "directive_warning", "risky stock*"),
  rule("en", "directive_warning", "danger*"),
  rule("en", "directive_warning", "red flag*"),
  rule("en", "directive_warning", "avoid*"),

  // Row 6: signal framing
  rule("tr", "signal_framing", "sinyal*"),
  rule("en", "signal_framing", "trading signal*"),

  // Row 7: safety / return promises
  rule("tr", "promise_or_safety", "güvenli liman*"),
  rule("tr", "promise_or_safety", "kazandırır"),
  rule("en", "promise_or_safety", "safe haven*"),
  rule("en", "promise_or_safety", "will make money"),
];

/**
 * Ordinary wording that contains a forbidden phrase or one of its inflected forms, from the list under the table in
 * `docs/legal.md` §4: "satın alma" (acquisition) is a cash flow line, "sinyalizasyon" a line of business. They are
 * taken out of the text before it is checked, so "satın alınan varlıklar" passes and "hisseyi satın" does not.
 */
export const NEUTRAL_PHRASES: readonly string[] = [
  "satın alma*",
  "satın alım*",
  "satın alan*",
  "satın aldı*",
  "satın alınan*",
  "satın alınma*",
  "satın alındı*",
  "sinyalizasyon*",
  "tehlikeli atık*",
  "tehlikeli madde*",
  "kaçınılmaz*",
];
const NEUTRAL_PATTERNS = NEUTRAL_PHRASES.map(
  (spec) => new RegExp(phrasePattern(spec.replace(/\*$/, ""), spec.endsWith("*")).source, "gu"),
);

/** Check text for forbidden Turkish or English investment-advice language from `docs/legal.md` §4. */
export function checkInvestmentAdvice(text: string): AdviceCheckResult {
  // A neutral phrase is replaced by a dash, so the words around it do not join into a new phrase.
  const trText = NEUTRAL_PATTERNS.reduce((t, p) => t.replace(p, "—"), text.toLocaleLowerCase("tr-TR"));
  const enText = text.toLowerCase();
  const matches: AdviceMatch[] = [];

  for (const r of ADVICE_RULES) {
    const haystack = r.language === "tr" ? trText : enText;
    const m = r.pattern.exec(haystack);
    if (m !== null) {
      matches.push({
        phrase: r.phrase,
        language: r.language,
        category: r.category,
        matchedText: m[0],
      });
    }
  }

  return matches.length === 0 ? { ok: true, matches: [] } : { ok: false, matches };
}

export class AdviceFilterError extends Error {
  override name = "AdviceFilterError";
  readonly matches: readonly AdviceMatch[];
  readonly attempts: number;

  constructor(matches: readonly AdviceMatch[], attempts: number) {
    const phrases = matches.map((m) => m.phrase).join(", ");
    super(`Blocked output containing investment-advice language after ${attempts} attempt(s): ${phrases}`);
    this.matches = matches;
    this.attempts = attempts;
  }
}

export interface GenerateWithoutAdviceOptions {
  /** Maximum total generation attempts (1 = block without regenerating; default 2). */
  maxAttempts?: number;
}

/**
 * Run a provider-agnostic generation callback, checking each result with `checkInvestmentAdvice`.
 * Regenerates on match up to `maxAttempts` (passing the previous matches so the caller can tighten
 * its prompt), or throws `AdviceFilterError` if every attempt violates the filter.
 */
export async function generateWithoutAdvice(
  generate: (attempt: number, previousMatches: readonly AdviceMatch[]) => Promise<string>,
  options: GenerateWithoutAdviceOptions = {},
): Promise<string> {
  const maxAttempts = options.maxAttempts ?? 2;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(`maxAttempts must be a positive integer, got ${maxAttempts}`);
  }
  let previousMatches: readonly AdviceMatch[] = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const text = await generate(attempt, previousMatches);
    const check = checkInvestmentAdvice(text);
    if (check.ok) return text;
    previousMatches = check.matches;
  }
  throw new AdviceFilterError(previousMatches, maxAttempts);
}
