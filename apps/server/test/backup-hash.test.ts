/**
 * Hashing backup files in chunks (#504). The expected digests are published SHA-256 test vectors (FIPS 180-4 examples
 * and the empty message), not values computed here.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256File } from "../src/backup.ts";

const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const ABC = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const MILLION_A = "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vigil-hash-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function file(content: string): string {
  const path = join(dir, "file");
  writeFileSync(path, content);
  return path;
}

describe("sha256File", () => {
  test("a file smaller than one chunk, and an empty one", () => {
    expect(sha256File(file("abc"))).toBe(ABC);
    expect(sha256File(file(""))).toBe(EMPTY);
  });

  test("a file of many chunks: ends inside a chunk, on its edge, and one byte past it", () => {
    const path = file("a".repeat(1_000_000));
    for (const chunk of [1_000, 4_096, 999_999, 1_000_000, 1_000_001]) expect(sha256File(path, chunk)).toBe(MILLION_A);
  });

  test("a missing file is an error, not a digest", () => {
    expect(() => sha256File(join(dir, "missing"))).toThrow("ENOENT");
  });
});
