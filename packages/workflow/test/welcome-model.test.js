import { test } from "node:test"
import assert from "node:assert/strict"
import { WELCOME_TEAM } from "../src/ui/welcome-model.js"
import { ACTIVITIES, avatarFrame } from "../src/ui/avatars.js"
import { DEFAULT_COUNCIL } from "../src/council-defaults.js"
import { cellWidth } from "../src/ui/cells.js"

test("the welcome introduces every role in the order they work, each with one short line", () => {
  assert.deepEqual(WELCOME_TEAM.map((item) => item.title), ["Main", "Coders", "Code reviewers", ...DEFAULT_COUNCIL.map((member) => `${member.name[0].toUpperCase()}${member.name.slice(1)}`)])
  assert.deepEqual(WELCOME_TEAM.map((item) => item.tag), ["coordinator", "build", "check", ...DEFAULT_COUNCIL.map(() => "council")])
  for (const item of WELCOME_TEAM) {
    assert.ok(cellWidth(item.line) <= 64 && !item.line.includes("\n"), `${item.title}: one line beside its avatar`)
    assert.doesNotMatch(item.line, /opencode/i)
  }
})

test("each role looks as the app draws it at work: its role's avatar, icon and color, and the default council's own", () => {
  const byTitle = Object.fromEntries(WELCOME_TEAM.map((item) => [item.title, item]))
  assert.deepEqual([byTitle.Main.pack, byTitle.Main.icon, byTitle.Main.color], ["eye", "●", "primary"])
  assert.deepEqual([byTitle.Coders.pack, byTitle.Coders.icon, byTitle.Coders.color], ["bot", "⚒", "warning"])
  assert.deepEqual([byTitle["Code reviewers"].pack, byTitle["Code reviewers"].icon, byTitle["Code reviewers"].color], ["critter", "◎", "info"])
  for (const member of DEFAULT_COUNCIL) {
    const shown = WELCOME_TEAM.find((item) => item.title.toLowerCase() === member.name)
    assert.deepEqual([shown.pack, shown.color, shown.icon], [member.avatar, member.color, "❖"], member.name)
  }
  assert.ok(!WELCOME_TEAM.some((item) => item.tag === "helper"), "the image helpers are not on a new team")
  // The council never looks like a role at work: no member shares a role's avatar, and no two members one.
  const roles = WELCOME_TEAM.filter((item) => item.tag !== "council")
  const council = WELCOME_TEAM.filter((item) => item.tag === "council")
  assert.ok(council.every((member) => roles.every((role) => role.pack !== member.pack && role.icon !== member.icon)), "council looks apart from every role's")
  assert.equal(new Set(council.map((member) => member.pack)).size, council.length, "and from each other")
})

test("every role moves, and draws in ASCII glyphs too", () => {
  for (const item of WELCOME_TEAM) {
    assert.ok(ACTIVITIES.includes(item.activity) && !["idle", "off", "error", "waiting"].includes(item.activity), `${item.title} moves as at work`)
    const frames = [0, 1, 2, 3, 4, 5, 6, 7].map((tick) => JSON.stringify(avatarFrame(item.pack, item.activity, tick, { icon: item.icon })))
    assert.ok(new Set(frames).size > 1, `${item.title} animates`)
    const ascii = avatarFrame(item.pack, item.activity, 0, { icon: item.icon, ascii: true })
    assert.ok(ascii.rows.every((row) => /^[\x20-\x7e]+$/.test(row)), `${item.title}: ${ascii.rows}`)
  }
})
