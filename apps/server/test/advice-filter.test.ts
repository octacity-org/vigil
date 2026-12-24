import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ADVICE_RULES, AdviceFilterError, checkInvestmentAdvice, generateWithoutAdvice } from "../src/advice-filter.ts";

const LEGAL_MD = join(import.meta.dir, "..", "..", "..", "docs", "legal.md");

interface DocPhrase {
  phrase: string;
  allowSuffix: boolean;
}

/**
 * Parse the `docs/legal.md` §4 table into its Turkish and English phrases. A trailing `*` (written `\*` in the
 * Markdown) marks a phrase that may take suffixes (#495).
 */
function parseLegalSection4(): { tr: DocPhrase[]; en: DocPhrase[] } {
  const text = readFileSync(LEGAL_MD, "utf8");
  const start = text.indexOf("## 4.");
  expect(start).toBeGreaterThan(-1);
  const section = text.slice(start);
  const end = section.indexOf("\n## ", 5);
  const body = end === -1 ? section : section.slice(0, end);

  const expandCell = (cell: string): string[] => {
    const out: string[] = [];
    for (const raw of cell.split(",")) {
      const cleaned = raw.replace(/\([^)]*\)/g, "").trim();
      if (!cleaned) continue;
      if (!cleaned.includes("/")) {
        out.push(cleaned);
        continue;
      }
      // Expand "düşer/yükselir" -> ["düşer", "yükselir"] and "will rise/fall" -> ["will rise", "will fall"].
      const parts = cleaned.split("/").map((p) => p.trim());
      const firstWords = (parts[0] ?? "").split(/\s+/);
      const prefix = firstWords.length > 1 ? `${firstWords.slice(0, -1).join(" ")} ` : "";
      out.push(parts[0] ?? "");
      for (const rest of parts.slice(1)) {
        out.push(rest.includes(" ") ? rest : `${prefix}${rest}`);
      }
    }
    return out;
  };

  const toDocPhrase = (spec: string): DocPhrase => {
    const unescaped = spec.replace(/\\\*/g, "*");
    const allowSuffix = unescaped.endsWith("*");
    return { phrase: allowSuffix ? unescaped.slice(0, -1) : unescaped, allowSuffix };
  };

  const tr: DocPhrase[] = [];
  const en: DocPhrase[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const cols = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cols.length !== 2) continue;
    const [trCol, enCol] = cols as [string, string];
    if (trCol === "Turkish" || /^-+$/.test(trCol)) continue;
    tr.push(...expandCell(trCol).map(toDocPhrase));
    en.push(...expandCell(enCol).map(toDocPhrase));
  }
  return { tr, en };
}

const key = (p: DocPhrase) => `${p.phrase}${p.allowSuffix ? "*" : ""}`;

const blocked = (text: string) => {
  const r = checkInvestmentAdvice(text);
  return r.ok ? [] : r.matches.map((m) => m.phrase);
};

describe("checkInvestmentAdvice (#88, docs/legal.md §4)", () => {
  test("stays in 1:1 sync with every Turkish and English phrase in docs/legal.md §4", () => {
    const doc = parseLegalSection4();
    expect(doc.tr.length).toBeGreaterThan(0);
    expect(doc.en.length).toBeGreaterThan(0);

    const ruleTr = ADVICE_RULES.filter((r) => r.language === "tr").map(key);
    const ruleEn = ADVICE_RULES.filter((r) => r.language === "en").map(key);

    expect(ruleTr.sort()).toEqual(doc.tr.map(key).sort());
    expect(ruleEn.sort()).toEqual(doc.en.map(key).sort());

    for (const { phrase } of doc.tr) {
      const res = checkInvestmentAdvice(`Açıklama içinde ${phrase} ifadesi geçiyor.`);
      expect(res.ok).toBe(false);
      expect(res.matches.some((m) => m.phrase === phrase && m.language === "tr")).toBe(true);
    }
    for (const { phrase } of doc.en) {
      const res = checkInvestmentAdvice(`The explanation mentions ${phrase} here.`);
      expect(res.ok).toBe(false);
      expect(res.matches.some((m) => m.phrase === phrase && m.language === "en")).toBe(true);
    }
  });

  test("phrases marked * take suffixes; unmarked phrases match whole words only (#495)", () => {
    for (const r of ADVICE_RULES) {
      const sample = r.language === "tr" ? `Metinde ${r.phrase}lar geçiyor.` : `It mentions ${r.phrase}xs here.`;
      const hit = checkInvestmentAdvice(sample).matches.some((m) => m.phrase === r.phrase);
      expect({ phrase: r.phrase, hit }).toEqual({ phrase: r.phrase, hit: r.allowSuffix });
    }
  });

  test("catches the inflected forms listed in #495", () => {
    const cases: [string, string][] = [
      ["Hedef fiyatı 50 TL.", "hedef fiyat"],
      ["Hedef fiyat'ı 50 TL.", "hedef fiyat"],
      ["Hedef fiyat’ı 50 TL.", "hedef fiyat"],
      ["HEDEF FİYATI 50 TL.", "hedef fiyat"],
      ["Hisse ucuza işlem görüyor.", "ucuz"],
      ["Hisse ucuz.", "ucuz"],
      ["Sinyaller güçlü.", "sinyal"],
      ["SİNYALLER güçlü.", "sinyal"],
      ["Hissenin potansiyel getirisi yüksek.", "potansiyel getiri"],
      ["Bu hisseden kaçınılmalı.", "kaçın"],
      ["Bu hisseden kaçının.", "kaçın"],
      ["Hisse pahalılaştı.", "pahalı"],
      ["Bilançoda kırmızı alarmı var.", "kırmızı alarm"],
      ["Bu tablo tehlikeli.", "tehlike"],
      ["Hisse iskontoludur.", "iskontolu"],
      ["Güvenli limana dönüş.", "güvenli liman"],
      ["Riskli hisseler arasında.", "riskli hisse"],
      ["Alım fırsatları doğdu.", "alım fırsat"],
      ["Satış fırsatını kaçırmayın.", "satış fırsat"],
      ["Hisseyi şimdi alın.", "alın"],
      ["Hisseyi tutun.", "tutun"],
      ["Last quarter we recommended the stock.", "we recommend"],
      ["Investors avoided the sector.", "avoid"],
      ["Avoiding the stock is wise.", "avoid"],
      ["Several risky stocks.", "risky stock"],
      ["Two red flags.", "red flag"],
      ["The dangers are clear.", "danger"],
      ["Trading signals point up.", "trading signal"],
      ["Analyst target prices rose.", "target price"],
      ["Buying opportunities abound.", "buying opportunities"],
      ["The stock got cheaper.", "cheap"],
      ["Gold is one of the safe havens.", "safe haven"],
    ];
    for (const [text, phrase] of cases) {
      expect({ text, phrases: blocked(text) }).toEqual({ text, phrases: expect.arrayContaining([phrase]) });
    }
  });

  test("short verbs and neutral accounting terms still pass (#495)", () => {
    const neutral = [
      "Satış hasılatı arttı.",
      "Satışların maliyeti 690.107.195 TL.",
      "Tutar değişmedi.",
      "Alacak ve alacaklar azaldı.",
      "Ticari alacaklar dipnot 7'de yer alır.",
      "Holding şirketi konsolide tablolar yayımladı.",
      "threshold and household",
      "The share buyback program continued.",
      "Brüt marj yükseldi.",
      "Brüt marj düşerek %21,54'e geriledi.",
      "Bağlı ortaklıkların satın alınması nakit çıkışı yarattı.",
      "Maddi duran varlıkların satın alımı arttı.",
      "Satın alma bedeli 120 mn TL.",
      "Dönem içinde alınan krediler arttı.",
      "Kredi alındı ve geri ödendi.",
    ];
    for (const text of neutral) {
      expect({ text, phrases: blocked(text) }).toEqual({ text, phrases: [] });
    }
  });

  test("allows neutral Turkish and English financial statement text without false positives", () => {
    const neutralTexts = [
      "Şirketin 3 aylık brüt kâr marjı geçen yılın aynı dönemine göre 25,96 yüzde puan geriledi.",
      "Satışların maliyeti 1.250.000 TL, hasılat 1.800.000 TL olarak raporlanmıştır.",
      "Ticari alacaklar ve stok tutarları bilanço dipnotlarında yer almaktadır.",
      "Faaliyetlerden elde edilen nakit akışı negatif iken dönem kârı pozitif gerçekleşmiştir.",
      "Holding şirketi konsolide finansal tablolarında karşılaştırmalı tutarları yeniden düzenlemiştir.",
      "Brüt kâr marjı bir önceki yılın aynı dönemine göre 15 yüzde puan yükseldi.",
      "Cost of sales increased while gross margin fell by 2,596 basis points year over year.",
      "The holding company reported cash reserves and a share buyback program in footnote 14.",
      "Operating cash flow was negative despite positive net profit for the cumulative period.",
    ];

    for (const text of neutralTexts) {
      expect(checkInvestmentAdvice(text)).toEqual({ ok: true, matches: [] });
    }
  });

  test("handles Turkish and English uppercase case folding separately (İ/I)", () => {
    const trUpper = checkInvestmentAdvice("HEDEF FİYAT, SİNYAL, KAÇININ, İSKONTOLU, KIRMIZI ALARM");
    expect(trUpper.ok).toBe(false);
    expect(trUpper.matches.map((m) => m.phrase)).toEqual(
      expect.arrayContaining(["hedef fiyat", "sinyal", "kaçın", "iskontolu", "kırmızı alarm"]),
    );

    const enUpper = checkInvestmentAdvice("TARGET PRICE, TRADING SIGNAL, WILL RISE, BUYING OPPORTUNITY");
    expect(enUpper.ok).toBe(false);
    expect(enUpper.matches.map((m) => m.phrase)).toEqual(
      expect.arrayContaining(["target price", "trading signal", "will rise", "buying opportunity"]),
    );
  });

  test("collapses repeated whitespace and newlines when matching multi-word phrases", () => {
    const res = checkInvestmentAdvice("Analizde\nhedef   fiyat\nbelirtilmiştir.");
    expect(res.ok).toBe(false);
    expect(res.matches.some((m) => m.phrase === "hedef fiyat")).toBe(true);
  });
});

describe("generateWithoutAdvice", () => {
  test("returns immediately on the first clean output", async () => {
    let calls = 0;
    const out = await generateWithoutAdvice(async (attempt, prev) => {
      calls += 1;
      expect(attempt).toBe(1);
      expect(prev).toEqual([]);
      return "3 aylık brüt kâr marjı yıllık bazda 25,96 yüzde puan geriledi.";
    });
    expect(calls).toBe(1);
    expect(out).toBe("3 aylık brüt kâr marjı yıllık bazda 25,96 yüzde puan geriledi.");
  });

  test("regenerates on match and passes matched phrases to the next attempt", async () => {
    const seen: { attempt: number; phrases: string[] }[] = [];
    const out = await generateWithoutAdvice(async (attempt, prev) => {
      seen.push({ attempt, phrases: prev.map((m) => m.phrase) });
      if (attempt === 1) return "Bu hisse ucuz ve hedef fiyat açısından alım fırsatı sunuyor.";
      return "3 aylık brüt marj bir önceki yılın aynı dönemine göre 15 yüzde puan yükseldi.";
    });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual({ attempt: 1, phrases: [] });
    expect(seen[1]?.attempt).toBe(2);
    expect(seen[1]?.phrases).toContain("ucuz");
    expect(seen[1]?.phrases).toContain("hedef fiyat");
    expect(seen[1]?.phrases).toContain("alım fırsat");
    expect(out).toContain("15 yüzde puan yükseldi");
  });

  test("blocks by throwing AdviceFilterError when all attempts contain advice language", async () => {
    let calls = 0;
    let caught: unknown;
    try {
      await generateWithoutAdvice(
        async () => {
          calls += 1;
          return "You should buy this stock at the current target price.";
        },
        { maxAttempts: 2 },
      );
    } catch (err) {
      caught = err;
    }
    expect(calls).toBe(2);
    expect(caught).toBeInstanceOf(AdviceFilterError);
    const err = caught as AdviceFilterError;
    expect(err.attempts).toBe(2);
    expect(err.matches.some((m) => m.phrase === "buy")).toBe(true);
    expect(err.matches.some((m) => m.phrase === "target price")).toBe(true);
  });

  test("supports block-only mode with maxAttempts: 1", async () => {
    let calls = 0;
    await expect(
      generateWithoutAdvice(
        async () => {
          calls += 1;
          return "Bu riskli hisse için kaçının.";
        },
        { maxAttempts: 1 },
      ),
    ).rejects.toThrow(AdviceFilterError);
    expect(calls).toBe(1);
  });
});
