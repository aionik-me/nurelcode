import { test } from "node:test"
import assert from "node:assert/strict"
import { fencedLines, markdownLine } from "../src/ui/markdown-view.js"

test("Markdown lines read rendered: headings, bullets, tasks, quotes, rules and inline marks", () => {
  assert.deepEqual(markdownLine("## Install it ##"), [{ text: "Install it", kind: "heading" }])
  assert.deepEqual(markdownLine("  - run **npm test** and `npm run typecheck`"), [{ text: "  • ", kind: "keyword" }, { text: "run " }, { text: "npm test", kind: "strong" }, { text: " and " }, { text: "npm run typecheck", kind: "code" }])
  assert.deepEqual(markdownLine("- [x] done"), [{ text: "☑ ", kind: "keyword" }, { text: "done" }])
  assert.deepEqual(markdownLine("- [ ] open"), [{ text: "☐ ", kind: "keyword" }, { text: "open" }])
  assert.deepEqual(markdownLine("> see [the guide](docs/guide.md) *first*"), [{ text: "│ ", kind: "quote" }, { text: "see ", kind: "quote" }, { text: "the guide", kind: "link" }, { text: " ", kind: "quote" }, { text: "first", kind: "emphasis" }])
  assert.deepEqual(markdownLine("---", { width: 5 }), [{ text: "─────", kind: "quote" }])
  assert.deepEqual(markdownLine("snake_case_name and 2*3*4 stay plain"), [{ text: "snake_case_name and 2*3*4 stay plain" }])
  assert.deepEqual(markdownLine("```js", { fenced: true }), [{ text: "```js", kind: "code" }])
  assert.deepEqual(markdownLine(""), [])
})

test("a long line of link starts that never close renders in time linear in the line", () => {
  assert.deepEqual(markdownLine("[a [the guide](x.md)"), [{ text: "[a " }, { text: "the guide", kind: "link" }])
  const fastest = (line) => Math.min(...Array.from({ length: 9 }, () => {
    const started = performance.now()
    markdownLine(line, { width: 80 })
    return performance.now() - started
  }))
  const line = "[a".repeat(2500)
  const tries = []
  // A busy machine can stall any one measurement: one of three attempts must be quick.
  while (tries.length < 3 && !tries.some((ratio) => ratio < 10)) tries.push(fastest(line) / Math.max(0.05, fastest(line.slice(0, 1250))))
  assert.ok(tries.at(-1) < 10, `4 times the line took ${tries.at(-1).toFixed(1)} times as long`)
})

test("fenced code blocks are known line by line, fences included", () => {
  assert.deepEqual(fencedLines(["# Title", "```js", "const a = 1", "```", "after", "~~~", "x"]), [false, true, true, true, false, true, true])
})
