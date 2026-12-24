/**
 * Reads that do not go through the write queue run on connections of their own (#512, #483): a DuckDB connection runs
 * one query at a time, so a read on the writing connection fails at random while a write job runs.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createApp } from "../src/api/app.ts";
import { storageRoutes } from "../src/api/storage.ts";
import { latestReports } from "../src/companies.ts";
import { refreshCompanyMetadata } from "../src/company-refresh.ts";
import { close, connect, type Database } from "../src/db.ts";
import { migrateStore } from "../src/store-schema.ts";
import { memoryStore, type Store } from "../src/zova.ts";

let db: Database;
let store: Store;
beforeEach(async () => {
  db = await connect(":memory:");
  store = memoryStore();
  migrateStore(store);
  await db.con.run("CREATE TABLE busy AS SELECT range AS i, range::VARCHAR AS s FROM range(300000)");
});
afterEach(() => {
  close(db);
  store.close();
});

/** What a write job does: one query after another on the writing connection, until `reads` are done. */
async function whileWriting<T>(reads: Promise<T>): Promise<T> {
  let done = false;
  const writer = (async () => {
    for (let i = 0; !done; i++) await db.con.run("UPDATE busy SET s = $1 WHERE i % 97 = $2", [`v${i}`, i % 97]);
  })();
  try {
    return await reads;
  } finally {
    done = true;
    await writer;
  }
}

test("GET /v1/storage answers 200 every time while a write job runs", async () => {
  const errors: unknown[] = [];
  const app = createApp({ routes: [storageRoutes({ store, db })], onInternalError: (e) => errors.push(String(e)) });
  const statuses = await whileWriting(
    (async () => {
      const out: number[] = [];
      for (let i = 0; i < 30; i++) {
        const answers = await Promise.all(Array.from({ length: 10 }, () => app.request("/v1/storage")));
        out.push(...answers.map((r) => r.status));
      }
      return out;
    })(),
  );
  expect(errors).toEqual([]);
  expect(statuses).toEqual(statuses.map(() => 200));
  expect(statuses).toHaveLength(300);
}, 30_000);

test("the company refresh reads its reports while a write job runs", async () => {
  // With no reports it asks KAP for nothing; the read itself is what is tested.
  const refresh = () =>
    refreshCompanyMetadata(db, store, {
      listDisclosures: async () => [],
      refreshSectors: async () => {
        throw new Error("stop after the read");
      },
    }).catch((e: Error) => e.message);
  const results = await whileWriting(
    (async () => {
      const out: unknown[] = [];
      for (let i = 0; i < 30; i++) out.push(...(await Promise.all(Array.from({ length: 10 }, refresh))));
      return out;
    })(),
  );
  expect(results).toEqual(results.map(() => "stop after the read"));
  expect(await latestReports(db)).toEqual([]);
}, 30_000);
