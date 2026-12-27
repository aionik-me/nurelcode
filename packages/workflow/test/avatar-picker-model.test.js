import { test } from "node:test"
import assert from "node:assert/strict"
import { avatarTargets, optionLine, optionStrip, pickerRows, previewTeam, stepChoice } from "../src/ui/avatar-picker-model.js"
import { councilCards } from "../src/ui/council-model.js"
import { COUNCIL_PACKS, EXTRA_PACKS } from "../src/ui/avatars.js"

const specialists = [
  { id: "coder-a", enabled: true, kind: "agent", role: "coder" },
  { id: "coder-b", enabled: true, kind: "agent", role: "coder" },
  { id: "code-review", enabled: true, kind: "agent", role: "reviewer" },
  { id: "image-to-text", enabled: false, kind: "vision" },
]
const council = councilCards({ rows: [{ name: "skeptic", enabled: true, avatar: "sage" }, { name: "inventor", enabled: true, avatar: null }] })
const blob = { name: "blob", width: 3, height: 3, states: { idle: { every: 1, frames: [["(.)", "(_)", "   "]] } } }

test("the picker lists main, each role, the enabled agents and the council, each drawn as it is at work", () => {
  const rows = avatarTargets({ specialists, council })
  assert.deepEqual(rows.map((row) => [row.key, row.title, row.pack, row.activity]), [
    ["nurel", "Main", "eye", "thinking"], ["@coder", "Coders", "bot", "writing"], ["@reviewer", "Reviewers", "critter", "reviewing"],
    ["coder-a", "coder a", "bot", "writing"], ["coder-b", "coder b", "bot", "writing"], ["code-review", "Code review", "critter", "reviewing"],
    ["council:skeptic", "skeptic", "sage", "thinking"], ["council:inventor", "inventor", "gear", "thinking"]])
  // The Themes list previews main, the roles and the council; agents follow their role.
  assert.deepEqual(previewTeam(rows).map((row) => row.key), ["nurel", "@coder", "@reviewer", "council:skeptic", "council:inventor"])
  assert.deepEqual(rows.map((row) => row.options[0].label), ["default · eye", "default · bot", "default · critter", "as its role · bot", "as its role · bot", "as its role · critter", "auto · sage", "auto · gear"])
})

test("an agent may wear any pack but the council's, a member the council's and the extra ones, either a user's file", () => {
  const rows = avatarTargets({ specialists, council, avatars: new Map([["blob", blob]]) })
  const agent = rows[0].options.map((option) => option.choice)
  const member = rows.at(-1).options.map((option) => option.choice)
  assert.equal(agent[0], undefined)
  assert.ok(EXTRA_PACKS.every((pack) => agent.includes(pack) && member.includes(pack)))
  assert.ok(COUNCIL_PACKS.every((pack) => !agent.includes(pack) && member.includes(pack)))
  assert.ok(["eye", "bot", "critter"].every((pack) => agent.includes(pack) && !member.includes(pack)))
  assert.deepEqual([agent.at(-1), member.at(-1)], ["blob", "blob"])
  const file = rows[0].options.at(-1)
  assert.deepEqual([file.label, file.custom, file.pack], ["blob (yours)", blob, "eye"])
})

test("a role's avatar dresses its agents without their own, and a choice being saved shows at once", () => {
  const looks = { "@coder": { avatar: "knight" }, "coder-b": { avatar: "skull" } }
  const rows = avatarTargets({ looks, specialists, council })
  const byKey = Object.fromEntries(rows.map((row) => [row.key, row]))
  assert.deepEqual([byKey["@coder"].pack, byKey["@coder"].choice], ["knight", "knight"])
  assert.deepEqual([byKey["coder-a"].pack, byKey["coder-a"].choice, byKey["coder-a"].options[0].label], ["knight", undefined, "as its role · knight"])
  assert.equal(byKey["coder-b"].pack, "skull")
  const chosen = avatarTargets({ looks, specialists, council, chosen: new Map([["@coder", undefined], ["nurel", "saucer"], ["council:inventor", "delta"]]) })
  assert.deepEqual(chosen.map((row) => row.pack), ["saucer", "bot", "critter", "bot", "skull", "critter", "sage", "delta"])
})

test("left and right step around a row's options, and a choice no longer offered counts as the default", () => {
  const row = avatarTargets({ specialists, council })[0]
  assert.equal(stepChoice(row, 1), "eye")
  assert.equal(stepChoice(row, -1), row.options.at(-1).choice)
  assert.equal(stepChoice({ ...row, choice: row.options.at(-1).choice }, 1), undefined)
  assert.equal(stepChoice({ ...row, choice: "gone-file" }, 1), "eye")
})

const rowsOf = (count) => Array.from({ length: count }, (_, i) => ({ key: `row-${i}` }))
const glyphs = { ellipsis: "…", back: "◀", head: "▶" }

test("a click selects exactly the row drawn under the pointer, after scrolling too, and the list holds still", () => {
  const rows = rowsOf(10)
  // The fourth row drawn, clicked, is selected and stays the fourth row drawn.
  const top = pickerRows(rows, undefined, 0, 4)
  const fourth = pickerRows(rows, top.rows[3].key, top.first, 4)
  assert.deepEqual([fourth.at, fourth.rows[3].key, fourth.rows], [3, "row-3", top.rows])
  // Down arrow to the seventh row scrolls the list as little as it takes.
  const scrolled = rows.slice(1, 7).reduce((view, row) => pickerRows(rows, row.key, view.first, 4), pickerRows(rows, undefined, 0, 4))
  assert.deepEqual([scrolled.at, scrolled.first, scrolled.rows.map((row) => row.key)], [6, 3, ["row-3", "row-4", "row-5", "row-6"]])
  // Each slot clicked selects the row it shows, and every row stays where it was drawn.
  scrolled.rows.forEach((row, slot) => {
    const clicked = pickerRows(rows, row.key, scrolled.first, 4)
    assert.deepEqual([clicked.at, clicked.first, clicked.rows], [scrolled.first + slot, scrolled.first, scrolled.rows])
  })
})

test("the selection follows its row by key when the list changes under it", () => {
  const rows = rowsOf(6)
  const view = pickerRows(rows, "row-4", 2, 4)
  // A row added before it (an agent turned on meanwhile) leaves the same row selected.
  const grown = pickerRows([{ key: "new" }, ...rows], "row-4", view.first, 4)
  assert.equal(grown.rows[grown.at - grown.first].key, "row-4")
  // A row gone selects the first.
  assert.equal(pickerRows(rows, "gone", 0, 4).at, 0)
})

test("a gallery option clicked is the one chosen, and the gallery holds still around it", () => {
  const row = avatarTargets({ specialists, council })[0]
  const strip = optionStrip(row, 5)
  strip.options.forEach((option, column) => {
    const chosen = optionStrip({ ...row, choice: option.choice }, 5, strip)
    // The option clicked is still in the column it was clicked in, now the current one.
    assert.deepEqual(chosen.options.map((item) => item.choice), strip.options.map((item) => item.choice))
    assert.equal(chosen.options.findIndex((item) => item.current), column)
  })
  // Stepping right moves the mark along the gallery; its avatars move only once the mark is at its edge.
  const steps = [1, 2, 3, 4, 5].reduce((list) => {
    const choice = stepChoice({ ...row, choice: list.at(-1).choice }, 1)
    return [...list, { choice, strip: optionStrip({ ...row, choice }, 5, list.at(-1).strip) }]
  }, [{ choice: row.choice, strip }])
  assert.deepEqual(steps.map((item) => [item.strip.first, item.strip.options.findIndex((option) => option.current)]), [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4], [1, 4]])
})

test("the arrows sit in the same cells whatever the name between them", () => {
  const short = optionLine("eye", 30, glyphs)
  const long = optionLine("as its role · a very long avatar name", 30, glyphs)
  assert.deepEqual([short.back.column, short.head.column], [long.back.column, long.head.column])
  assert.equal(short.head.column + short.head.width, 30)
  // The name fills a field of its own: centred, cut with the ellipsis when long.
  assert.equal(short.name.width, long.name.width)
  assert.equal(short.name.text.trim(), "eye")
  assert.ok(long.name.text.endsWith("…") && long.name.text.length === long.name.width)
  const pad = short.name.text.length - short.name.text.trimStart().length
  assert.ok(Math.abs(pad - (short.name.width - 3 - pad)) <= 1, short.name.text)
})
