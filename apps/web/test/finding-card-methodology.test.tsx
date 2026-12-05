/**
 * Finding card methodology link and definition version (#249): the rule code links to its definition on `/metodoloji`,
 * the definition version is shown on the card, and every defined rule resolves to a real anchor on the methodology page.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { FindingDetail } from "@vigil/api-types";
import { renderToStaticMarkup } from "react-dom/server";
import FindingPage from "../src/app/bulgular/[id]/page.tsx";
import MethodologyPage from "../src/app/metodoloji/page.tsx";
import { FINDING_DEFINITIONS, ruleMethodologyHref } from "../src/lib/methodology.ts";
import { handleMockRequest } from "../src/lib/mock-api.ts";
import { findingDetail } from "../src/lib/mock-fixtures.ts";
import { mockApiPath } from "../src/lib/mock-mode.ts";

let fetchSpy: ReturnType<typeof spyOn>;
beforeEach(() => {
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = new URL(String(input));
    return handleMockRequest(new Request(`http://127.0.0.1${mockApiPath}${url.pathname}${url.search}`, init));
  }) as typeof fetch);
});
afterEach(() => fetchSpy.mockRestore());

const ID = "2026-2-KATMR-gross_margin_change";
const card = async (id = ID) => renderToStaticMarkup(await FindingPage({ params: Promise.resolve({ id }) }));

describe("rule link to the methodology page", () => {
  test("the rule code links to its definition anchor on /metodoloji", async () => {
    const html = await card();
    expect(html).toContain('<a href="/metodoloji#gross_margin_change">S1 · <code>gross_margin_change</code></a>');
  });

  test("the footer methodology link also points to the rule definition", async () => {
    const html = await card();
    expect(html).toContain('<a href="/metodoloji#gross_margin_change">Metodoloji: bu bulgu nasıl hesaplanır?</a>');
  });

  test("every defined rule links to an anchor present on the methodology page", () => {
    const methodologyHtml = renderToStaticMarkup(<MethodologyPage />);
    for (const def of FINDING_DEFINITIONS) {
      const href = ruleMethodologyHref(def.id, `/methodology/${def.id}`);
      expect(href).toBe(`/metodoloji#${def.id}`);
      expect(methodologyHtml).toContain(`id="${def.id}"`);
    }
  });

  test("an unknown rule falls back to the finding definitions section", () => {
    const methodologyHtml = renderToStaticMarkup(<MethodologyPage />);
    const href = ruleMethodologyHref("future_rule", "/methodology/future_rule");
    expect(href).toBe("/metodoloji#bulgular");
    expect(methodologyHtml).toContain('id="bulgular"');
  });
});

describe("definition version", () => {
  test("shows the calculation definition version on the card", async () => {
    const custom: FindingDetail = {
      ...findingDetail,
      config_version: "2026-11-01",
      calculation: {
        ...findingDetail.calculation,
        definition: {
          id: "gross_margin_change",
          version: "2026-12-01-def",
          url: "/methodology/gross_margin_change",
        },
      },
    };
    fetchSpy.mockImplementation(
      (async () =>
        new Response(JSON.stringify(custom), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    );

    const html = await card();
    expect(html).toContain("<dt>Tanım sürümü</dt>");
    expect(html).toContain("<code>2026-12-01-def</code>");
  });
});
