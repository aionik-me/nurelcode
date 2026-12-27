import { test } from "node:test"
import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { fileURLToPath } from "node:url"
import { loadDesigns, resolveDesign } from "../src/design.js"
import { designGlyphs, measureGlyphs, fontReport } from "../src/font-check.js"
import { loadThemes } from "../src/theme.js"

const { designs } = await loadDesigns(fileURLToPath(new URL("../designs", import.meta.url)))
// NurelCode's themes, and one of yours drawn in ASCII alone.
const ascii = resolveDesign({ motion: "calm", glyphs: { ascii: true, border: "ascii", spinner: ["|", "/", "-", "\\"], bar: ["#", "-"], spark: "_.-=+*#", line: "=", dash: "-", head: ">", back: "<", lane: "|", packet: "*", ellipsis: "~", slot: { busy: "#", read: "+", free: "." }, logo: "//", chart: "ascii" } })
const themes = new Map([...(await loadThemes()).themes, ["plain", { name: "plain", label: "Plain", group: "Yours", design: ascii }]])

// A terminal on a pair of streams: it draws each glyph `widths` columns wide (one by default)
// and answers each cursor position request, unless it is silent.
function terminal(widths = {}, { silent = false } = {}) {
  const input = Object.assign(new PassThrough(), { isTTY: true, modes: [], setRawMode(on) { this.modes.push(on) } })
  const written = []
  const output = {
    isTTY: true,
    write(text) {
      written.push(text)
      const probe = /^\r(.+)\x1b\[6n$/su.exec(text)
      if (probe && !silent) setImmediate(() => input.write(`\x1b[12;${1 + (widths[probe[1]] ?? 1)}R`))
    },
  }
  return { input, output, written }
}

test("a design's glyphs are every non-ASCII character it draws, grouped by use", () => {
  const groups = Object.fromEntries(designGlyphs(designs.get("mint")))
  assert.deepEqual(Object.keys(groups), ["borders", "spinner", "bars", "charts", "graph", "slots", "logo", "avatars", "symbols"])
  assert.deepEqual(groups.logo, ["◢", "◤"])
  assert.ok(groups.avatars.includes("◔"), "avatar frames are included")
  assert.ok(Object.values(groups).flat().every((glyph) => /[^\x20-\x7e]/.test(glyph)))
  assert.deepEqual(designGlyphs(ascii), [], "an ASCII design draws nothing to check")
})

test("widths come from the terminal's cursor reports, and raw mode is restored", async () => {
  const screen = terminal({ "◢": 2 })
  const widths = await measureGlyphs(["◢", "◤"], { input: screen.input, output: screen.output })
  assert.deepEqual([...widths], [["◢", 2], ["◤", 1]])
  assert.deepEqual(screen.input.modes, [true, false])
  assert.equal(screen.written.at(-1), "\r\x1b[2K", "the probe line is cleared")
  const silent = terminal({}, { silent: true })
  assert.deepEqual([...await measureGlyphs(["◢"], { input: silent.input, output: silent.output, waitMs: 20 })], [["◢", undefined]], "no answer leaves it unmeasured")
  assert.deepEqual([...await measureGlyphs(["◢"], { input: new PassThrough(), output: { write() {} } })], [], "not a terminal: nothing is measured")
})

test("a reply that comes after its glyph timed out is not taken as the next glyph's width", async () => {
  // A terminal that answers in order, the first answer only after the wait: ◢ is 2 columns, ◤ 1.
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} })
  const answers = { "◢": { column: 3, after: 60 }, "◤": { column: 2, after: 70 }, "●": { column: 2, after: 0 } }
  const queue = { last: Promise.resolve() }
  const output = {
    isTTY: true,
    write(text) {
      const probe = /^\r(.+)\x1b\[6n$/su.exec(text)
      if (!probe) return
      const answer = answers[probe[1]]
      // In order: an answer never overtakes the one asked before it.
      queue.last = queue.last.then(() => new Promise((resolve) => setTimeout(() => { input.write(`\x1b[12;${answer.column}R`); resolve() }, answer.after)))
    },
  }
  const widths = await measureGlyphs(["◢", "◤", "●"], { input, output, waitMs: 40 })
  assert.equal(widths.get("◢"), undefined, "timed out")
  assert.notEqual(widths.get("◤"), 2, "◢'s late answer is not ◤'s")
  assert.ok([undefined, 1].includes(widths.get("◤")))
  assert.ok([undefined, 1].includes(widths.get("●")), "nor does any answer shift onto a later glyph")
})

test("the report names wide glyphs, the themes that line up and fonts, and never offers to change the terminal", () => {
  const all = [...new Set([...themes.values()].flatMap((theme) => designGlyphs(theme.design).flatMap(([, glyphs]) => glyphs)))]
  const fine = fontReport(themes, "nurelcode", new Map(all.map((glyph) => [glyph, 1])))
  assert.match(fine, /^Theme nurelcode: in each pair of rows the bars should line up\.$/m)
  assert.match(fine, /Every glyph of nurelcode draws one column here/)
  const wide = fontReport(themes, "nurelcode", new Map(all.map((glyph) => [glyph, glyph === "◢" ? 2 : 1])))
  // The delta avatar draws the logo's ◢ too, so it is named under both.
  assert.match(wide, /2 glyphs of nurelcode draw wider than one column here/)
  assert.match(wide, /logo ◢ \(2 columns\)/)
  assert.match(wide, /avatars ◢ \(2 columns\)/)
  const fitting = /Themes that line up in this terminal: (.+) \(nurelcode theme set THEME\)\./.exec(wide)[1].split(", ")
  assert.ok(fitting.includes("plain") && !fitting.includes("nurelcode"))
  assert.match(wide, /Menlo and SF Mono/)
  assert.match(wide, /never changes your terminal settings/)
  assert.doesNotMatch(wide, /skin/i)
  assert.match(fontReport(themes, "nurelcode", new Map()), /did not report glyph widths, so check the bars by eye/)
  assert.equal(fontReport(themes, "plain", new Map()), "Theme plain uses only ASCII characters; it lines up in every terminal.\n")
})
