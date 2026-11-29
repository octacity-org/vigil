/**
 * The finding card shows its rule as a link to the methodology and the definition version (#249). Read from the
 * page source, as wording.test.ts does, because the page cannot be rendered without the web app's dependencies.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PAGE = join(import.meta.dir, "..", "src", "app", "bulgular", "[id]", "page.tsx");

test("the finding card links the rule to its methodology", () => {
  expect(readFileSync(PAGE, "utf8")).toMatch(/<Link href=\{data\.methodology_url\}>\{data\.rule\}<\/Link>/);
});

test("the finding card shows the definition version", () => {
  expect(readFileSync(PAGE, "utf8")).toMatch(/\{data\.calculation\.definition\.version\}/);
});
