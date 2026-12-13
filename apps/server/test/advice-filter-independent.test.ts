/**
 * The investment-advice language filter (#88), tested apart from its author (CONTRIBUTING rule 5).
 *
 * Neutral sentences are the kind Vigil writes about a finding (wireframes, `docs/VIGIL.md` §7): they must pass.
 * Forbidden phrases from `docs/legal.md` §4 must be caught however they are cased or spaced. Inflected Turkish forms
 * ("hedef fiyatı", "sinyaller") are not caught yet; that is #495, so nothing here pins it either way.
 */
import { describe, expect, test } from "bun:test";
import { AdviceFilterError, checkInvestmentAdvice, generateWithoutAdvice } from "../src/advice-filter.ts";

const blocked = (text: string) => {
  const r = checkInvestmentAdvice(text);
  return r.ok ? [] : r.matches.map((m) => m.phrase);
};

describe("neutral finding text passes", () => {
  const NEUTRAL = [
    "3 aylık brüt marj %47,50'den %21,54'e geriledi.",
    "Brüt kâr marjı 2026'nın 2. çeyreğinde geçen yılın aynı çeyreğine göre 25,96 yüzde puan azaldı.",
    "Kümülatif net kâr pozitif iken işletme faaliyetlerinden nakit akışı negatif.",
    "Önceki dönem bilançosunda 71 satır yeniden düzenlendi.",
    "Satışların maliyeti 690.107.195 TL, hasılat 879.599.263 TL.",
    "Ticari alacaklar ve stoklar dönem sonunda azaldı; kâr tutarı 318,9 mn TL.",
    "Net parasal pozisyon kaybı finansman gideriyle birlikte okunmalıdır.",
    "Gross margin fell from 47.50% to 21.54% in the three months to June.",
    "Cost of sales rose faster than revenue; the holding company reports consolidated figures.",
  ];
  for (const text of NEUTRAL) {
    test(text, () => expect(blocked(text)).toEqual([]));
  }
});

describe("forbidden phrases are caught however they are written", () => {
  test("Turkish upper case, with dotted and dotless I", () => {
    expect(blocked("HEDEF FİYAT 50 TL")).toContain("hedef fiyat");
    expect(blocked("RİSKLİ HİSSE")).toContain("riskli hisse");
    expect(blocked("KAZANDIRIR")).toContain("kazandırır");
  });

  test("English in any case", () => {
    expect(blocked("Strong BUY")).toContain("buy");
    expect(blocked("A Safe Haven")).toContain("safe haven");
    expect(blocked("UNDERVALUED")).toContain("undervalued");
  });

  test("a phrase split by a line break or several spaces", () => {
    expect(blocked("The target\nprice is 50.")).toContain("target price");
    expect(blocked("güvenli   liman")).toContain("güvenli liman");
  });

  test("next to punctuation", () => {
    expect(blocked("Hisse ucuz.")).toContain("ucuz");
    expect(blocked("(sinyal)")).toContain("sinyal");
    expect(blocked("Red flag!")).toContain("red flag");
  });

  test("only whole words: a longer word that contains a phrase is not caught", () => {
    expect(blocked("Satış hasılatı arttı.")).toEqual([]); // sat
    expect(blocked("Tutar değişmedi.")).toEqual([]); // tut
    expect(blocked("Alacaklar azaldı.")).toEqual([]); // al
    expect(blocked("Shareholders hold-out")).toContain("hold"); // a hyphen is not a letter
    expect(blocked("threshold and household")).toEqual([]);
  });

  test("every match names its phrase, language and category", () => {
    const r = checkInvestmentAdvice("Hedef fiyat yok, but we recommend nothing.");
    expect(r.ok).toBe(false);
    expect(r.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phrase: "hedef fiyat", language: "tr", matchedText: "hedef fiyat" }),
        expect.objectContaining({ phrase: "we recommend", language: "en", matchedText: "we recommend" }),
      ]),
    );
  });
});

describe("generateWithoutAdvice", () => {
  test("returns the first clean text, and hands the previous matches to the next attempt", async () => {
    const seen: string[][] = [];
    const text = await generateWithoutAdvice(async (attempt, previous) => {
      seen.push(previous.map((m) => m.phrase));
      return attempt === 1 ? "Hisse ucuz." : "Brüt marj geriledi.";
    });
    expect(text).toBe("Brüt marj geriledi.");
    expect(seen).toEqual([[], ["ucuz"]]);
  });

  test("blocks after the last attempt with the last matches", async () => {
    let calls = 0;
    const run = generateWithoutAdvice(
      async () => {
        calls += 1;
        return calls === 1 ? "Hisse ucuz." : "Hedef fiyat 50 TL.";
      },
      { maxAttempts: 2 },
    );
    const error = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AdviceFilterError);
    expect((error as AdviceFilterError).attempts).toBe(2);
    expect((error as AdviceFilterError).matches.map((m) => m.phrase)).toEqual(["hedef fiyat"]);
    expect(calls).toBe(2);
  });

  test("maxAttempts 1 blocks without asking again", async () => {
    let calls = 0;
    await expect(
      generateWithoutAdvice(
        async () => {
          calls += 1;
          return "We recommend it.";
        },
        { maxAttempts: 1 },
      ),
    ).rejects.toBeInstanceOf(AdviceFilterError);
    expect(calls).toBe(1);
  });

  test("a maxAttempts that is not a positive whole number is refused before generating", async () => {
    for (const maxAttempts of [0, -1, 1.5, Number.NaN]) {
      let calls = 0;
      await expect(
        generateWithoutAdvice(
          async () => {
            calls += 1;
            return "";
          },
          { maxAttempts },
        ),
      ).rejects.toBeInstanceOf(RangeError);
      expect(calls).toBe(0);
    }
  });
});
