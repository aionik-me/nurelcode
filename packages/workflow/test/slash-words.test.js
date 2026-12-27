import assert from "node:assert/strict"
import test from "node:test"
import { typedWord, wordCommands } from "../src/ui/slash-words.js"

const ran = []
const groups = [
  { command: "thinking", category: "Session", words: [
    { word: "expand", title: "Thinking: expand", description: "Show every thought in full", run: () => ran.push("expand") },
    { word: "collapse", title: "Thinking: collapse", description: "One line per thought", run: () => ran.push("collapse") },
  ] },
  { command: "view", category: "Session", words: [
    { word: "wide", title: "View: wide", run: () => ran.push("wide") },
    { word: "wider", title: "View: wider", run: () => ran.push("wider") },
    { word: "narrow", title: "View: narrow", run: () => ran.push("narrow") },
  ] },
]

test("each word of a command is offered in the slash list under its full form", () => {
  const items = wordCommands(groups)
  assert.deepEqual(items.map((item) => [item.id, item.slash, item.title, item.category]).slice(0, 2),
    [["nurel.thinking.expand", "thinking expand", "Thinking: expand", "Session"], ["nurel.thinking.collapse", "thinking collapse", "Thinking: collapse", "Session"]])
  assert.equal(items.length, 5)
  assert.equal(items[0].description, "Show every thought in full")
  items[1].run()
  assert.deepEqual(ran.splice(0), ["collapse"])
})

test("a typed word runs, in full, in capitals or by a beginning only it has", () => {
  for (const [line, word] of [["/thinking expand", "expand"], ["  /thinking   Collapse  ", "collapse"], ["/thinking e", "expand"], ["/thinking col", "collapse"],
    ["/view wide", "wide"], ["/view wider", "wider"], ["/view n", "narrow"]]) {
    const typed = typedWord(groups, line)
    assert.equal(typed.word, word, line)
    typed.run()
    assert.deepEqual(ran.splice(0), [word], line)
  }
})

test("anything else after the command is refused with the words it takes, and runs nothing", () => {
  assert.deepEqual(typedWord(groups, "/thinking sideways"), { command: "thinking", refused: '"sideways" is not a /thinking word. Use /thinking expand or /thinking collapse.' })
  assert.deepEqual(typedWord(groups, "/thinking expand now"), { command: "thinking", refused: '"expand now" is not a /thinking word. Use /thinking expand or /thinking collapse.' })
  assert.deepEqual(typedWord(groups, "/view wi"), { command: "view", refused: '"wi" starts wide and wider. Use /view wide, /view wider or /view narrow.' })
  assert.match(typedWord(groups, `/thinking ${"x".repeat(200)}`).refused, /^"x{40}" is not/)
  assert.deepEqual(ran, [])
})

test("a line that is not a word command's is left alone, a pasted one with a line break at either end too", () => {
  for (const line of ["/thinking", "/thinking ", "/thinkingexpand", "/goal ship it", "thinking expand", "say /thinking expand", "/thinking expand\nand more",
    "/thinking expand\n", "\n/thinking expand", "/thinking expand\r\n", "/thinking\nexpand", ""])
    assert.equal(typedWord(groups, line), undefined, JSON.stringify(line))
})

test("a long pasted draft is read once, whatever its spaces", () => {
  const started = performance.now()
  for (const paste of [`/thinking ${" \t".repeat(200000)}\nmore`, `/other x${" ".repeat(400000)}\n`, `/thinking x${" ".repeat(400000)}y`, " ".repeat(400000)])
    assert.notEqual(typedWord(groups, paste)?.run, groups[0].words[0].run)
  assert.equal(typedWord(groups, `/thinking x${" ".repeat(400000)}y`).refused.startsWith('"x'), true)
  assert.ok(performance.now() - started < 2000, `took ${Math.round(performance.now() - started)} ms`)
})
