import { test } from "node:test"
import assert from "node:assert/strict"
import { foldFilter } from "../src/thinking-continuity.js"

test("literal brackets in one reasoning chunk do not consume the JavaScript call stack", () => {
  const text = "⟦literal⟧ ".repeat(8192)
  assert.equal(foldFilter()(text), text)
})

test("many folds in one reasoning chunk skip their memory without consuming the call stack", () => {
  const marker = `⟦nurel-fold v2 n=1 len=1 kid=1a2b3c4d mac=${"0123456789abcdef".repeat(2)}⟧\n`
  assert.equal(foldFilter()(`a${marker}😀`.repeat(8192)), "a".repeat(8192))
})

test("literal brackets and a fold's Unicode memory retain their meaning at every tested chunk width", () => {
  const marker = `⟦nurel-fold v2 n=1 len=3 kid=1a2b3c4d mac=${"0123456789abcdef".repeat(2)}⟧\n`
  const text = `before ⟦literal⟧ ${marker}a😀b after`
  for (const width of [1, 2, 7, 64]) {
    const filter = foldFilter()
    assert.equal(Array.from({ length: Math.ceil(text.length / width) }, (_, index) => filter(text.slice(index * width, (index + 1) * width))).join(""),
      "before ⟦literal⟧  after")
  }
})
