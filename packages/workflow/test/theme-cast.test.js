import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { loadDesigns } from "../src/design.js"
import { checkCustomTheme, loadThemes } from "../src/theme.js"
import { roleAvatar, COUNCIL_PACKS } from "../src/ui/avatars.js"
import { rosterCards } from "../src/ui/loading-model.js"
import { exitTeam } from "../src/exit-logo.js"
import { councilCards, memberLook } from "../src/ui/council-model.js"
import { avatarTargets, pickerLayout, previewTeam, stepChoice } from "../src/ui/avatar-picker-model.js"
import { removeLast } from "./fixtures/remove-last.js"

const { themes } = await loadThemes()
const castle = themes.get("castle-keep").cast
const roster = { main: { id: "nurel" }, coordinator: { id: "nurel" }, specialists: [
  { id: "coder-a", enabled: true, kind: "agent", role: "coder" }, { id: "coder-b", enabled: true, kind: "agent", role: "coder" },
  { id: "code-review", enabled: true, kind: "agent", role: "reviewer" }] }
const packs = (cards) => Object.fromEntries(cards.map((card) => [card.id, card.pack]))

test("an agent's own avatar wins, then its role's, then the theme's cast, then the role's own pack", () => {
  assert.deepEqual(packs(rosterCards(roster, {})), { nurel: "eye", "coder-a": "bot", "coder-b": "bot", "code-review": "critter" })
  assert.deepEqual(packs(rosterCards(roster, {}, castle)), { nurel: "knight", "coder-a": "golem", "coder-b": "golem", "code-review": "ghost" })
  const looks = { "@coder": { avatar: "brassbot" }, "coder-b": { avatar: "dragon" }, nurel: { avatar: "saucer" } }
  assert.deepEqual(packs(rosterCards(roster, looks, castle)), { nurel: "saucer", "coder-a": "brassbot", "coder-b": "dragon", "code-review": "ghost" })
  assert.deepEqual(packs(exitTeam(roster, looks, new Map(), castle)), { nurel: "saucer", "coder-a": "brassbot", "coder-b": "dragon", "code-review": "ghost" })
  assert.equal(roleAvatar({ kind: "vision" }, castle), "glyph", "helpers keep their icon")
})

test("the council takes the cast's packs where members chose none, never a role's, and the auto pick where the cast names none", () => {
  const rows = [{ name: "skeptic", avatar: "sage" }, { name: "pragmatist", avatar: "gear" }, { name: "inventor", avatar: "flask" }].map((row) => ({ ...row, enabled: true }))
  // The packs setup gave the default members are no choice of the user's: they follow the theme.
  assert.deepEqual(councilCards({ rows }).map((card) => memberLook(card).pack), ["sage", "gear", "flask"])
  assert.deepEqual(councilCards({ rows, cast: themes.get("ember-peak").cast }).map((card) => memberLook(card).pack), ["wizard", "gear", "flask"])
  assert.deepEqual(councilCards({ rows, cast: themes.get("sky-temple").cast }).map((card) => memberLook(card).pack), ["sage", "fairy", "flask"])
  // A member's own choice wins and leaves the cast's next pack to the others.
  const chosen = [{ ...rows[0], avatar: "skull" }, rows[1], { ...rows[2], avatar: "wizard" }]
  assert.deepEqual(councilCards({ rows: chosen, cast: castle }).map((card) => memberLook(card).pack), ["skull", "sage", "wizard"])
  // A cast without a council: the council's own packs, which no theme gives a role.
  for (const theme of themes.values()) {
    const worn = [roleAvatar({ main: true }, theme.cast), roleAvatar({ kind: "agent", role: "coder" }, theme.cast), roleAvatar({ kind: "agent" }, theme.cast)]
    const seated = councilCards({ rows, cast: theme.cast }).map((card) => memberLook(card).pack)
    assert.ok(seated.every((pack) => !worn.includes(pack)), `${theme.name}: ${seated} beside ${worn}`)
    if (!theme.cast?.council) assert.deepEqual(seated, COUNCIL_PACKS, theme.name)
  }
})

test("the Themes preview draws the browsed theme's cast, and the picker names it as each default", () => {
  const council = councilCards({ rows: [{ name: "skeptic", enabled: true, avatar: "sage" }, { name: "inventor", enabled: true, avatar: null }] })
  const browse = (name) => previewTeam(avatarTargets({ specialists: roster.specialists, council, cast: themes.get(name)?.cast })).map((row) => row.pack)
  assert.deepEqual(browse("nurelcode"), ["eye", "bot", "critter", "sage", "gear"])
  assert.deepEqual(browse("castle-keep"), ["knight", "golem", "ghost", "sage", "wizard"])
  assert.deepEqual(browse("neon-arcade"), ["chomper", "ghost", "critter", "sage", "slime"])
  const rows = avatarTargets({ specialists: roster.specialists, council, cast: castle })
  assert.deepEqual(rows.map((row) => row.options[0].label), ["theme · knight", "theme · golem", "theme · ghost", "theme · golem", "theme · golem", "theme · ghost", "theme · sage", "theme · wizard"])
  const own = avatarTargets({ looks: { "@coder": { avatar: "drone" } }, specialists: roster.specialists, council, cast: castle })
  // A role's own avatar wins over the cast, and its agents follow the role's.
  assert.deepEqual(own.slice(1, 4).map((row) => [row.pack, row.options[0].label]), [["drone", "theme · golem"], ["ghost", "theme · ghost"], ["drone", "as its role · drone"]])
})

test("a member's auto option shows the pack clearing it saves, with the others' choices and those still being saved", () => {
  const rows = [{ name: "skeptic", enabled: true, avatar: "sage" }, { name: "inventor", enabled: true, avatar: "delta" }]
  const inventor = (chosen) => avatarTargets({ council: councilCards({ rows }), chosen }).at(-1)
  // sage is the skeptic's, so the inventor cleared is seated in gear: the option, its preview and the save agree.
  assert.deepEqual([inventor(new Map()).pack, inventor(new Map()).options[0].pack, inventor(new Map()).options[0].label], ["delta", "gear", "auto · gear"])
  assert.equal(inventor(new Map([["council:inventor", undefined]])).pack, "gear")
  assert.equal(memberLook(councilCards({ rows: [rows[0], { ...rows[1], avatar: null }] })[1]).pack, "gear")
  // The skeptic's own clear still being saved frees sage for whichever member comes first.
  assert.equal(inventor(new Map([["council:skeptic", undefined]])).options[0].pack, "gear")
})

test("a member's explicit pick sticks under any cast, and left or right visit every option once", () => {
  const cast = { council: ["wizard", "gear", "flask"] }
  const rows = ["skeptic", "pragmatist", "inventor"].map((name) => ({ name, enabled: true, avatar: null }))
  const skeptic = (chosen) => avatarTargets({ council: councilCards({ rows, cast }), cast, chosen }).find((row) => row.key === "council:skeptic")
  const picked = skeptic(new Map([["council:skeptic", "sage"]]))
  assert.deepEqual([picked.pack, picked.choice], ["sage", "sage"])
  assert.notEqual(stepChoice(picked, 1), "sage", "the next option moves on")
  assert.deepEqual([skeptic(new Map([["council:skeptic", undefined]])).pack, skeptic(new Map()).pack], ["wizard", "wizard"])
  // A legacy pick without the mark: setup's own for the member follows the cast, another is honored.
  assert.equal(memberLook(councilCards({ rows: [{ ...rows[0], avatar: "sage" }, rows[1], rows[2]], cast })[0]).pack, "wizard")
  assert.equal(memberLook(councilCards({ rows: [{ ...rows[0], avatar: "sage", avatarChosen: true }, rows[1], rows[2]], cast })[0]).pack, "sage")
  assert.equal(memberLook(councilCards({ rows: [{ ...rows[0], avatar: "skull" }, rows[1], rows[2]], cast })[0]).pack, "skull")
  for (const step of [1, -1]) {
    const seen = []
    const walk = (chosen, left) => {
      if (!left) return chosen
      const row = skeptic(chosen)
      seen.push(row.choice)
      return walk(new Map([["council:skeptic", stepChoice(row, step)]]), left - 1)
    }
    const count = skeptic(new Map()).options.length
    assert.equal(skeptic(walk(new Map(), count)).choice, undefined, "a full cycle comes back to auto")
    assert.equal(new Set(seen).size, count, `every option once going ${step > 0 ? "right" : "left"}`)
  }
})

test("a theme of yours may cast its team too, and a broken cast is refused", async (t) => {
  const { designs } = await loadDesigns(fileURLToPath(new URL("../designs", import.meta.url)))
  const document = { theme: { background: "#000000", text: "#ffffff" }, nurelcode: { cast: { main: "dragon", coder: "slime" } } }
  assert.deepEqual(checkCustomTheme({ name: "mine", label: "Mine", design: "mint", theme: document }, designs), [])
  assert.match(checkCustomTheme({ name: "mine", label: "Mine", design: "mint", theme: { ...document, nurelcode: { cast: { main: "dragon", council: ["dragon"] } } } }, designs).join("\n"), /theme\.nurelcode\.cast\.council must not wear/)
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-cast-"))
  removeLast(t, directory)
  await writeFile(path.join(directory, "mine.json"), JSON.stringify({ name: "mine", label: "Mine", design: "mint", theme: document }))
  assert.deepEqual((await loadThemes({ userDirs: [directory] })).themes.get("mine").cast, { main: "dragon", coder: "slime" })
})

test("the picker's row fits a 40-column terminal and keeps its full layout in a wide dialog", () => {
  // The runtime caps a dialog two cells under the terminal's width.
  const narrow = pickerLayout(38)
  assert.deepEqual(narrow, { pad: 1, room: 36, text: 27, gallery: 0 })
  assert.ok(7 + 2 + narrow.text <= narrow.room, "avatar, gap and text fit")
  assert.deepEqual(pickerLayout(116), { pad: 4, room: 108, text: 30, gallery: 5 })
  assert.deepEqual(pickerLayout(88), { pad: 4, room: 80, text: 30, gallery: 4 })
})
