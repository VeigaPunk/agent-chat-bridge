import assert from "node:assert/strict";
import { test } from "node:test";

import { splitText } from "../src/text.ts";

test("short text is returned as one chunk", () => {
  assert.deepEqual(splitText("hello"), ["hello"]);
});

test("blank text produces no chunks", () => {
  assert.deepEqual(splitText("  \n "), []);
});

test("prefers a blank line, then a line break, then a space", () => {
  assert.deepEqual(splitText("aaaa\n\nbbbb cc", 8), ["aaaa", "bbbb cc"]);
  assert.deepEqual(splitText("aaaa\nbbbb cc", 8), ["aaaa", "bbbb cc"]);
  assert.deepEqual(splitText("aaaa bbbb cc", 8), ["aaaa", "bbbb cc"]);
});

test("uses a separator that sits exactly at the limit", () => {
  assert.deepEqual(splitText("abcd efgh", 4), ["abcd", "efgh"]);
});

test("hard-cuts unbroken text and loses nothing", () => {
  const chunks = splitText("x".repeat(25), 10);
  assert.deepEqual(chunks.map((chunk) => chunk.length), [10, 10, 5]);
  assert.equal(chunks.join(""), "x".repeat(25));
});

test("never splits a surrogate pair", () => {
  const chunks = splitText("😀".repeat(5), 5);
  assert.equal(chunks.join(""), "😀".repeat(5));
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 5);
    assert.equal(chunk.isWellFormed(), true);
  }
});

test("every chunk respects the limit on mixed text", () => {
  const text = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
  const chunks = splitText(text, 64);
  assert.ok(chunks.every((chunk) => chunk.length <= 64));
  assert.equal(chunks.join(" "), text);
});

test("rejects a non-positive limit", () => {
  assert.throws(() => splitText("abc", 0), RangeError);
});
