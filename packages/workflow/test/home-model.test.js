import { test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { wordmark } from "../src/appearance.js"
import { chooseGlyphTier } from "../src/font-tier.js"
import { fitDesign, loadDesigns } from "../src/design.js"
import { TIERS, glyphFitter, inTier } from "../src/ui/glyph-tiers.js"
import { homeLogo, homeTeam, homeWidth, shortcutLayout } from "../src/ui/home-model.js"
import { missionAgents, missionCounts } from "../src/ui/mission-model.js"

// A fresh install: main and three optional agents, all off.
const fresh = {
  main: { id: "nurel", model: "qwen3.6:35b", destination: "ollama", status: "idle", kind: "agent", context: 32768 },
  specialists: [
    { id: "code-review", model: "qwen3.6:35b", destination: "ollama", status: "disabled", enabled: false, kind: "agent" },
    { id: "image-to-text", model: "qwen3.5", destination: "ollama", status: "disabled", enabled: false, kind: "vision" },
    { id: "text-to-image", model: "flux", destination: "ollama", status: "disabled", enabled: false, kind: "image" },
  ],
}
const shortcuts = [
  { label: "Mission control", slash: "/mission", key: "ctrl+x o" }, { label: "Terminal", slash: "/t", key: "ctrl+x j" },
  { label: "Workflow", slash: "/workflow", key: "ctrl+x d" },
  { label: "Files", slash: "/files", key: "ctrl+x f" }, { label: "Agents", slash: "/agents", key: "ctrl+x a" },
  { label: "Council", slash: "/council", key: "ctrl+x k" }, { label: "Themes", slash: "/themes", key: "ctrl+x t" },
  { label: "Goal", slash: "/goal", key: "" }, { label: "Help", slash: "/nurel-help", key: "" },
]

test("a fresh install's team shows main on and every optional agent off, counted as Mission control counts them", () => {
  const team = homeTeam(missionAgents({ status: fresh }), 71)
  assert.deepEqual(team.shown.map((agent) => [agent.title, agent.icon, agent.on, agent.state]),
    [["Main", "●", true, ""], ["Code review", "◎", false, "off"], ["image to text", "◇", false, "off"], ["text to image", "◇", false, "off"]])
  assert.deepEqual([team.more, team.summary], [0, "1 agent · 3 off · 0 working"])
  assert.equal(team.summary, missionCounts({ agents: missionAgents({ status: fresh }) }), "the home screen and Mission control give the same numbers")
})

test("agents that do not fit are counted, and an agent on says what it does unless it is only ready", () => {
  const status = { main: { ...fresh.main, status: "running" }, specialists: fresh.specialists.map((item) => item.id === "code-review" ? { ...item, status: "enabled", enabled: true } : item) }
  const agents = missionAgents({ status, connections: { agents: { "code-review": { state: "unreachable", status: "unreachable", problem: "server unreachable" } } } })
  const team = homeTeam(agents, 51)
  assert.deepEqual(team.shown.map((agent) => [agent.title, agent.state, agent.stateColor]), [["Main", "thinking", "primary"], ["Code review", "unreachable", "error"]])
  assert.deepEqual([team.more, team.summary], [2, "2 agents · 2 off · 1 working"], "the agents left out still count")
  assert.deepEqual([homeTeam(agents, 50).shown.length, homeTeam(agents, 24).shown.length, homeTeam(agents, 23).more], [1, 1, 4], "the count of the rest takes room too")
  assert.deepEqual(homeTeam(missionAgents({ status: { ...fresh, main: { ...fresh.main, status: "enabled" } } }), 71).shown[0].state, "", "ready says nothing")
})

test("the council is counted apart from the agents, as Mission control counts it, and never listed as the team", () => {
  const council = [{ id: "council:skeptic", title: "skeptic", group: "council", enabled: true, activity: "idle" }, { id: "council:inventor", title: "inventor", group: "council", enabled: true, activity: "idle" }]
  const team = homeTeam(missionAgents({ status: fresh }), 200, council)
  assert.equal(team.summary, "1 agent · 3 off · 2 council · 0 working")
  assert.equal(team.summary, missionCounts({ agents: [...missionAgents({ status: fresh }), ...council] }))
  assert.ok(!team.shown.some((agent) => agent.id.startsWith("council:")) && team.more === 0)
})

test("helpers off without a model are not on the team: neither listed nor counted off", () => {
  const unset = { ...fresh, specialists: fresh.specialists.map((item) => item.kind === "agent" ? item : { ...item, model: "unselected", destination: "" }) }
  const team = homeTeam(missionAgents({ status: unset }), 200)
  assert.deepEqual(team.shown.map((agent) => [agent.title, agent.state]), [["Main", ""], ["Code review", "off"]], "an agent off with no model still shows: it is on the team")
  assert.deepEqual([team.more, team.summary], [0, "1 agent · 1 off · 0 working"])
  const chosen = { ...unset, specialists: unset.specialists.map((item) => item.id === "text-to-image" ? fresh.specialists[2] : item) }
  assert.deepEqual(homeTeam(missionAgents({ status: chosen }), 200).shown.map((agent) => agent.title), ["Main", "Code review", "text to image"], "one with its model chosen shows off until turned on")
})

test("with only main the summary says how to add a team", () => {
  assert.equal(homeTeam(missionAgents({ status: { ...fresh, specialists: [] } }), 71).summary, "Main only: /agents adds a team")
})

test("the shortcuts are two columns as wide as the prompt, one on a narrower terminal, a line of commands on a short one, none on a tiny one", () => {
  const wide = shortcutLayout(shortcuts, { columns: 140, rows: 40 })
  assert.deepEqual([wide.mode, wide.width, wide.widths], ["grid", 69, [[15, 11, 8], [8, 8, 8]]])
  assert.deepEqual(wide.rows.map((row) => row.map((item) => item.label)), [["Mission control", "Terminal"], ["Workflow", "Files"], ["Agents", "Council"], ["Themes", "Goal"], ["Help"]])
  assert.equal(shortcutLayout(shortcuts, { columns: 80, rows: 27 }).rows.length, 5, "80 columns hold both columns, 27 rows the grid")
  const narrow = shortcutLayout(shortcuts, { columns: 70, rows: 40 })
  assert.deepEqual([narrow.mode, narrow.rows.length, narrow.widths], ["grid", 9, [[15, 11, 8]]])
  assert.deepEqual(shortcutLayout(shortcuts, { columns: 80, rows: 24 }), { mode: "line", items: [...shortcuts.slice(0, 6), shortcuts.at(-1)] }, "the commands that fit stay in order and keep help at 80 columns")
  assert.deepEqual(shortcutLayout(shortcuts, { columns: 70, rows: 29 }).mode, "line", "one column has no room below the prompt")
  assert.deepEqual(shortcutLayout(shortcuts, { columns: 40, rows: 24 }).items.map((item) => item.slash), ["/mission", "/t", "/nurel-help"], "help stays when the rest is cut")
  assert.deepEqual(shortcutLayout(shortcuts, { columns: 60, rows: 14 }), { mode: "none" })
  assert.deepEqual(shortcutLayout(shortcuts, { columns: 26, rows: 40 }), { mode: "none" }, "too narrow even for a line")
})

test("a shortcut with only a key shows in the grid and stays out of the line of commands", () => {
  const paste = { label: "Paste images", slash: "", key: "ctrl+v" }
  const listed = [...shortcuts.slice(0, -1), paste, shortcuts.at(-1)]
  const grid = shortcutLayout(listed, { columns: 80, rows: 27 })
  assert.deepEqual([grid.mode, grid.width, grid.rows.at(-1).map((item) => item.label)], ["grid", 70, ["Paste images", "Help"]], "two columns still fit 80 columns")
  assert.deepEqual(shortcutLayout(listed, { columns: 80, rows: 24 }), shortcutLayout(shortcuts, { columns: 80, rows: 24 }))
})

test("the home screen is as wide as the runtime's prompt", () => {
  assert.deepEqual([homeWidth(200), homeWidth(79), homeWidth(70), homeWidth(3)], [75, 75, 66, 0])
})

test("the home logo draws only the chosen tier's glyphs at both widths, legible in ASCII", async () => {
  const { designs } = await loadDesigns(fileURLToPath(new URL("../designs", import.meta.url)))
  const logos = Object.fromEntries(TIERS.map((tier) => {
    const glyphs = fitDesign(designs.get("mint"), chooseGlyphTier({ override: tier, env: { LANG: "en_US.UTF-8" } })).glyphs
    return [tier, { wide: homeLogo(66, glyphs).rows, narrow: homeLogo(65, glyphs).label }]
  }))
  for (const tier of TIERS) {
    const drawn = [...logos[tier].wide.flatMap((row) => [...row.left, ...row.right]), ...logos[tier].narrow].filter((char) => char !== " ")
    assert.deepEqual(drawn.filter((char) => !inTier(char, tier)), [], `${tier} draws only its own glyphs`)
  }
  assert.equal(logos.full.wide, wordmark, "full draws the wordmark in blocks")
  assert.equal(logos.full.narrow, "╱ NurelCode ╲")
  assert.equal(logos.box.narrow, "╱ NurelCode ╲", "box has the diagonals")
  const hashes = wordmark.map((row) => ({ left: row.left.replaceAll("█", "#"), right: row.right.replaceAll("█", "#") }))
  for (const tier of ["box", "basic", "ascii"]) assert.deepEqual(logos[tier].wide, hashes, `${tier} has no full block: the same letters in #`)
  for (const tier of ["basic", "ascii"]) assert.equal(logos[tier].narrow, "/ NurelCode \\")
  // A font that lacks the diagonals while the screens keep their symbols: the fitter replaces them.
  assert.equal(homeLogo(40, { ascii: false, fit: glyphFitter((glyph) => inTier(glyph, "basic")) }).label, "/ NurelCode \\")
  assert.deepEqual([homeLogo(80, undefined).rows, homeLogo(40, undefined).label], [wordmark, "╱ NurelCode ╲"], "before the tier is known, as designed")
})
