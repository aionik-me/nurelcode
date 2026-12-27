import { test } from "node:test"
import assert from "node:assert/strict"
import { ACTIVITIES, PACKS, COUNCIL_PACKS, EXTRA_PACKS, avatarFrames, avatarFrame, miniGlyph, checkAvatar, roleAvatar, oneCell } from "../src/ui/avatars.js"
import { TIERS, glyphFitter, inTier } from "../src/ui/glyph-tiers.js"
import { AGENT_ICONS } from "../src/appearance.js"
import { cellWidth } from "../src/ui/cells.js"

// What each tier's art may draw, spelled out here rather than taken from the module: its tier's
// characters, plus lone marks the fitter replaces where a font lacks them (● ○ in basic, which
// Andale Mono and Courier New have; shapes and ≈ in box). Full draws anything one cell wide.
const ALLOWED = {
  ascii: /^[\x20-\x7e]+$/u,
  basic: /^[\x20-\x7e\u00a1-\u00ac\u00ae-\u00ff•●○]+$/u,
  box: /^[\x20-\x7e\u00a1-\u00ac\u00ae-\u00ff•●○≈\u2500-\u257f\u25a0-\u25ff]+$/u,
}

test("every built-in pack has frames for every activity in every tier, each row exactly the pack width", () => {
  for (const pack of PACKS) for (const activity of ACTIVITIES) {
    const widths = new Set()
    for (const tier of TIERS) {
      const set = avatarFrames(pack, activity, { tier, icon: tier === "ascii" ? "N" : "◆" })
      widths.add(set.width)
      assert.ok(set.frames.length >= 1 && set.frames.length <= 12, `${pack}/${activity}/${tier}`)
      assert.ok(set.every >= 1 && set.every <= 8)
      for (const frame of set.frames) {
        assert.equal(frame.rows.length, 3)
        for (const [i, row] of frame.rows.entries()) {
          assert.equal(cellWidth(row), set.width, `${pack}/${activity}/${tier} row ${i}: ${row}`)
          assert.equal(frame.tones[i].length, set.width)
          assert.match(frame.tones[i], /^[dbh]+$/)
          if (ALLOWED[tier]) assert.match(row, ALLOWED[tier], `${pack}/${activity} ${tier} row: ${row}`)
        }
      }
    }
    // A layout does not move when the tier changes.
    assert.equal(widths.size, 1, `${pack}/${activity} is as wide in every tier`)
  }
})

test("tiers: the tier asked for wins, ascii without one, full by default; the fitter keeps every frame in the font", () => {
  assert.deepEqual(avatarFrames("eye", "idle", { ascii: true }), avatarFrames("eye", "idle", { tier: "ascii" }))
  // A design fitted to a basic font is drawn ASCII-safe, but its avatars in the basic tier.
  assert.deepEqual(avatarFrames("eye", "idle", { ascii: true, tier: "basic" }), avatarFrames("eye", "idle", { tier: "basic" }))
  assert.deepEqual(avatarFrames("eye", "idle"), avatarFrames("eye", "idle", { tier: "full" }))
  assert.deepEqual(avatarFrames("eye", "idle", { tier: "unknown" }), avatarFrames("eye", "idle", { tier: "full" }))
  for (const tier of TIERS) {
    // A font that draws exactly the tier: every extra is replaced, the frames stay in the tier and as wide.
    const strict = glyphFitter((char) => inTier(char, tier))
    for (const pack of PACKS) for (const activity of ACTIVITIES) {
      const plain = avatarFrames(pack, activity, { tier })
      const fitted = avatarFrames(pack, activity, { tier, fit: strict })
      assert.equal(fitted, avatarFrames(pack, activity, { tier, fit: strict }), "fitted frames are cached")
      fitted.frames.forEach((frame, f) => frame.rows.forEach((row, r) => {
        assert.ok([...row].every((char) => inTier(char, tier)), `${pack}/${activity}/${tier} fitted: ${row}`)
        assert.equal(cellWidth(row), cellWidth(plain.frames[f].rows[r]))
      }))
    }
    for (const activity of ACTIVITIES) for (const tick of [0, 1, 2, 3, 4, 5])
      assert.ok(inTier(miniGlyph(activity, tick, { tier, fit: strict, icon: "★" }), tier), `${tier} ${activity} one cell`)
  }
  // Andale Mono has ● and ○: its basic avatars are drawn as designed; Monaco lacks them and gets o.
  const andale = glyphFitter((char) => inTier(char, "basic") || "●○".includes(char))
  assert.deepEqual(avatarFrames("orb", "idle", { tier: "basic", fit: andale }).frames[0].rows, avatarFrames("orb", "idle", { tier: "basic" }).frames[0].rows)
  assert.deepEqual(avatarFrame("orb", "idle", 0, { tier: "basic", fit: glyphFitter((char) => inTier(char, "basic")) }).rows, [" .-. ", "( o )", " `-´ "])
  // The one-cell forms follow the tier too.
  for (const tier of ["basic", "box"]) for (const activity of ACTIVITIES) for (const tick of [0, 1, 2, 3, 4, 5])
    assert.match(miniGlyph(activity, tick, { tier, icon: "★" }), ALLOWED[tier], `${tier} ${activity}`)
  assert.equal(oneCell("★", "basic"), "*")
  assert.equal(oneCell("•", "basic"), "•")
  assert.equal(oneCell("●", "box"), "●")
  assert.equal(oneCell("✦", "box"), "+")
  assert.equal(oneCell("★", false), "★")
  assert.equal(oneCell("◆", "basic", andale), "*", "a fitter replaces an icon the font lacks")
})

test("frames are picked by the shared tick, slower for idle; one-cell glyphs follow the activity", () => {
  const idle = avatarFrames("bot", "idle")
  assert.ok(idle.every >= 3)
  assert.deepEqual(avatarFrame("bot", "reading", 0).rows, avatarFrame("bot", "reading", avatarFrames("bot", "reading").frames.length * avatarFrames("bot", "reading").every).rows)
  assert.notDeepEqual(avatarFrame("bot", "reading", 0).rows, avatarFrame("bot", "reading", 1).rows)
  assert.equal(miniGlyph("idle", 5, { icon: "◆" }), "◆")
  assert.equal(miniGlyph("thinking", 2, { spinner: ["a", "b", "c"] }), "c")
  assert.equal(miniGlyph("error", 0, {}), "×")
  assert.equal(miniGlyph("error", 0, { ascii: true }), "x")
  assert.equal(roleAvatar({ role: "coder" }), "bot")
  assert.equal(roleAvatar({ main: true }), "eye")
  assert.equal(roleAvatar({ kind: "vision" }), "glyph")
})

test("a custom avatar file is checked for size, frames and activities", () => {
  const good = { name: "blob", width: 3, height: 3, states: { idle: { every: 2, frames: [["(.)", "(_)", "   "]] } } }
  assert.deepEqual(checkAvatar(good), [])
  assert.match(checkAvatar({ ...good, width: 9 }).join("\n"), /width must be 3-7/)
  assert.match(checkAvatar({ ...good, states: { idle: { every: 2, frames: [["(..)", "(_)", "   "]] } } }).join("\n"), /idle frame 1 row 1 must be 3 cells/)
  assert.match(checkAvatar({ ...good, states: { dancing: good.states.idle } }).join("\n"), /unknown activity dancing/)
  assert.match(checkAvatar({ ...good, states: {} }).join("\n"), /idle frames are required/)
})

test("error avatars flash and a wide icon cannot break the glyph pack", () => {
  for (const pack of PACKS) for (const tier of TIERS) {
    const frames = avatarFrames(pack, "error", { tier }).frames
    assert.ok(new Set(frames.map((frame) => JSON.stringify(frame))).size >= 2, `${pack}/${tier} error does not flash`)
  }
  for (const tier of TIERS) {
    const set = avatarFrames("glyph", "idle", { tier, icon: "⚡" })
    for (const frame of set.frames) for (const row of frame.rows) assert.equal(cellWidth(row), set.width)
  }
})

test("custom avatars are cached, validated, flash on error and fall back to the built-in pack", () => {
  const frame = ["(.)", "(_)", "   "]
  const custom = { name: "blob", width: 3, height: 3, states: { idle: { every: 2, frames: [frame] }, error: { every: 1, frames: [frame, frame] } } }
  assert.equal(avatarFrames("bot", "idle", { custom }), avatarFrames("bot", "idle", { custom }))
  assert.equal(avatarFrames("bot", "walking", { custom }).frames[0].rows, avatarFrames("bot", "walking", { custom }).frames[0].rows)
  const tones = avatarFrames("bot", "error", { custom }).frames.map((item) => item.tones.join())
  assert.equal(new Set(tones).size, 2)
  const broken = avatarFrames("bot", "error", { custom: { name: "x", width: 3, height: 3, states: {} } })
  assert.deepEqual(broken.frames.map((item) => item.rows), avatarFrames("bot", "error").frames.map((item) => item.rows))
  assert.doesNotThrow(() => avatarFrames("bot", "error", { custom: {} }))
})

test("the cache ignores the icon except for the glyph pack, and cached frames are frozen", () => {
  assert.equal(avatarFrames("bot", "idle", { icon: "a" }), avatarFrames("bot", "idle", { icon: "b" }))
  assert.notEqual(avatarFrames("glyph", "idle", { icon: "a" }), avatarFrames("glyph", "idle", { icon: "b" }))
  assert.equal(avatarFrames("glyph", "idle", { icon: "⚡" }), avatarFrames("glyph", "idle", { icon: "🔥" }))
  const frame = avatarFrame("orb", "idle", 0)
  assert.ok(Object.isFrozen(frame) && Object.isFrozen(frame.rows) && Object.isFrozen(frame.tones))
  assert.throws(() => frame.rows.push("x"))
})

test("one-cell glyphs stay ASCII and one cell wide", () => {
  assert.match(miniGlyph("thinking", 0, { ascii: true }), /^[\x20-\x7e]$/)
  assert.equal(miniGlyph("idle", 0, { icon: "⚡" }), "◆")
  assert.equal(miniGlyph("idle", 0, { icon: "⚡", ascii: true }), "o")
})

test("an ASCII design draws a user avatar only when it is plain ASCII", () => {
  const plain = { name: "plain", width: 3, height: 3, states: { idle: { every: 1, frames: [["(.)", "(_)", "   "]] } } }
  const fancy = { name: "fancy", width: 3, height: 3, states: { idle: { every: 1, frames: [["╭─╮", "│●│", "╰─╯"]] } } }
  assert.deepEqual(avatarFrame("bot", "idle", 0, { ascii: true, custom: plain }).rows, ["(.)", "(_)", "   "])
  assert.deepEqual(avatarFrame("bot", "idle", 0, { ascii: true, custom: fancy }).rows, avatarFrame("bot", "idle", 0, { ascii: true }).rows)
  assert.deepEqual(avatarFrame("bot", "idle", 0, { custom: fancy }).rows, ["╭─╮", "│●│", "╰─╯"])
  // A tier draws a user avatar only when it can draw every row of it.
  assert.deepEqual(avatarFrame("bot", "idle", 0, { tier: "box", custom: fancy }).rows, ["╭─╮", "│●│", "╰─╯"])
  assert.deepEqual(avatarFrame("bot", "idle", 0, { tier: "basic", custom: fancy }).rows, avatarFrame("bot", "idle", 0, { tier: "basic" }).rows)
  assert.deepEqual(avatarFrame("bot", "idle", 0, { tier: "basic", custom: plain }).rows, ["(.)", "(_)", "   "])
})

test("every built-in agent icon has a one-character ASCII form, used by packs and list glyphs", () => {
  for (const icon of AGENT_ICONS) assert.match(oneCell(icon, true), /^[\x21-\x7e]$/, icon)
  assert.equal(miniGlyph("idle", 0, { ascii: true, icon: "★" }), "*")
  for (const pack of PACKS) for (const activity of ACTIVITIES)
    avatarFrame(pack, activity, 0, { ascii: true, icon: "⚒" }).rows.forEach((row) => assert.match(row, /^[\x20-\x7e]*$/, `${pack} ${activity}`))
})

test("main's eye sweeps a highlighted head across its visor's slit and grows no bar", () => {
  // The head is the slit's one highlighted cell; the slit is the middle row between the visor's sides.
  const heads = (activity, tier) => avatarFrames("eye", activity, { tier }).frames.map((frame) => frame.tones[1].indexOf("h"))
  for (const tier of TIERS) {
    for (const activity of ["thinking", "reading", "writing", "reviewing"]) {
      assert.deepEqual([...new Set(heads(activity, tier))].sort(), [1, 2, 3, 4, 5], `${activity} sweeps end to end`)
      // Left to right and back: each step moves the head one cell or holds it at an end.
      heads(activity, tier).forEach((head, i, all) => assert.ok(Math.abs(head - all[(i + 1) % all.length]) <= 1, `${activity} step ${i}`))
    }
    assert.deepEqual([...new Set(heads("tool", tier))].sort(), [1, 3, 5])
    // Idle drifts slowly with a dim eye: no highlighted cell, slower than at work.
    assert.ok(avatarFrames("eye", "idle", { tier }).frames.every((frame) => !frame.tones.join("").includes("h")))
    assert.ok(avatarFrames("eye", "idle", { tier }).every > avatarFrames("eye", "thinking", { tier }).every)
    // Reading lights the visor above and below the head.
    avatarFrames("eye", "reading", { tier }).frames.forEach((frame) => assert.equal(frame.tones[0].indexOf("h"), frame.tones[1].indexOf("h")))
  }
  // A ● head with a • either side on a slit of dots, in a visor each tier can draw.
  assert.deepEqual(avatarFrame("eye", "thinking", 2).rows, ["▗▄▄▄▄▄▖", "▐·•●•·▌", "▝▀▀▀▀▀▘"])
  assert.deepEqual(avatarFrame("eye", "thinking", 2, { tier: "box" }).rows, ["╭─────╮", "│·•●•·│", "╰─────╯"])
  assert.deepEqual(avatarFrame("eye", "writing", 3, { tier: "basic" }).rows, [" _____ ", "(··•●·)", " ¯¯¯¯¯ "])
  assert.deepEqual(avatarFrame("eye", "writing", 2, { ascii: true }).rows, [".-----.", "|=~O--|", "'-----'"])
  // Main's packs, old and new, show no bar growing in the core.
  for (const pack of ["eye", "orb"]) for (const activity of ACTIVITIES)
    assert.ok(avatarFrames(pack, activity).frames.every((frame) => !/[▁▂▃▅▆▇]/.test(frame.rows[1])), `${pack} ${activity} grows no bar`)
})

test("every pack moves at work, and the packs look unlike each other", () => {
  for (const pack of PACKS) for (const activity of ["thinking", "reading", "writing", "tool", "reviewing"]) for (const tier of TIERS)
    assert.ok(new Set(avatarFrames(pack, activity, { tier, icon: "◆" }).frames.map((frame) => JSON.stringify(frame))).size >= 2, `${pack}/${activity}/${tier} moves`)
  for (const tier of TIERS) {
    const idle = PACKS.map((pack) => avatarFrame(pack, "idle", 0, { tier, icon: "◆" }).rows.join("\n"))
    assert.equal(new Set(idle).size, PACKS.length, `every pack is its own at rest (${tier})`)
  }
  assert.deepEqual(EXTRA_PACKS.filter((pack) => COUNCIL_PACKS.includes(pack) || ["eye", "bot", "orb", "critter", "glyph"].includes(pack)), [])
})

test("the inventor's flask bubbles in its potion and fizzes over its neck with an idea", () => {
  for (const tier of TIERS) {
    const idle = avatarFrames("flask", "idle", { tier }).frames
    const rest = idle[0]
    const idea = idle.at(-1)
    // A narrow neck over a widening body on a broad base; only what is in it changes.
    for (const activity of ACTIVITIES) avatarFrames("flask", activity, { tier }).frames.forEach((frame) => {
      assert.deepEqual([frame.rows[0][2], frame.rows[0][4], frame.rows[1][1], frame.rows[1][5], frame.rows[2]], [rest.rows[0][2], rest.rows[0][4], rest.rows[1][1], rest.rows[1][5], rest.rows[2]], `${tier} ${activity}`)
    })
    assert.match(rest.rows[0], /^  \S \S  $/, `${tier} an empty neck at rest`)
    // At rest a bubble rises through the potion and up the neck, then the idea.
    assert.notEqual(idle.at(-3).rows[1], rest.rows[1], `${tier} a bubble in the potion`)
    assert.notEqual(idle.at(-2).rows[0][3], " ", `${tier} then in the neck`)
    // The idea: a spark in the neck, froth spilling over its mouth on both sides, the potion boiling, all highlighted.
    assert.match(idea.rows[0], /^ \S\S\S\S\S $/)
    assert.deepEqual(idea.tones.slice(0, 2), ["dhdhdhd", "ddhhhdd"])
    assert.ok(idle.slice(0, -1).every((frame) => !frame.tones.join("").includes("h")), `${tier} only the idea is highlighted`)
    assert.deepEqual(avatarFrame("flask", "thinking", 6, { tier }), idea, `${tier} thinking ends in the same idea`)
  }
  assert.deepEqual(avatarFrame("flask", "idle", 0, { tier: "ascii" }).rows, ["  | |  ", " /~~~\\ ", "/_____\\"])
  assert.deepEqual(avatarFrame("flask", "idle", 30, { tier: "ascii" }).rows, [" '|*|' ", " /oOo\\ ", "/_____\\"])
  assert.deepEqual(avatarFrame("flask", "idle", 0, { tier: "full" }).rows, ["  │ │  ", " ╱≈≈≈╲ ", "▟█████▙"])
  assert.deepEqual(avatarFrame("flask", "idle", 30, { tier: "full" }).rows, [" °│✦│° ", " ╱◦○◦╲ ", "▟█████▙"])
})

test("the chomper opens a wedge of a mouth past its jaws and eats the dots before it", () => {
  for (const tier of ["basic", "box"]) {
    const frames = avatarFrames("chomper", "writing", { tier }).frames.map((frame) => frame.rows)
    assert.deepEqual(frames[0], [" .--./ ", "( • <··", " `--´\\ "], `${tier} opens wide`)
    assert.deepEqual(frames.map((rows) => rows[1][4]), ["<", "<", ")", "<", "<", ")"], `${tier} bites: wide, half, shut`)
    // The dots before it go one by one.
    assert.deepEqual(frames.map((rows) => (rows[1].slice(5).match(/·/g) ?? []).length), [2, 1, 1, 1, 0, 0])
  }
  assert.deepEqual(avatarFrame("chomper", "idle", 0, { tier: "basic" }).rows, [" .--.  ", "( • )  ", " `--´  "])
})
