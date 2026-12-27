import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { checkDesign, fitDesign, loadDesigns, loadAvatars, motionOf, resolveDesign, suggestAscii, torchLit, BORDERS, DEFAULT_DESIGN } from "../src/design.js"
import { chooseGlyphTier } from "../src/font-tier.js"
import { cellWidth } from "../src/ui/cells.js"
import { TIER_GLYPHS } from "../src/ui/glyph-tiers.js"
import { boxTitle } from "../src/ui/paint.js"
import { removeLast } from "./fixtures/remove-last.js"

const builtin = fileURLToPath(new URL("../designs", import.meta.url))
const mint = JSON.parse(await readFile(path.join(builtin, "mint.json"), "utf8"))
const { designs } = await loadDesigns(builtin)

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-design-"))
  removeLast(t, directory)
  return directory
}

test("the built-in designs load without problems and resolve their glyphs", async () => {
  assert.deepEqual((await loadDesigns(builtin)).problems, [])
  assert.deepEqual([...designs.keys()].sort(), ["amber", "arcade", "aurora", "castle", "dune", "dungeon", "ember", "forest", "mint", "ocean", "paper", "parchment", "phosphor", "rune", "sakura", "sky", "synthwave", "tide"])
  assert.deepEqual(designs.get("mint").glyphs.border, { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│", lt: "├", rt: "┤" })
  assert.deepEqual(designs.get("mint").glyphs.bar, { on: "▰", off: "▱" })
  assert.equal(designs.get("amber").motion, "calm")
  assert.deepEqual(designs.get("castle").glyphs.bar, { on: "♥", off: "♡" }, "the castle's gauges are heart containers")
  assert.deepEqual(designs.get("castle").glyphs.spinner, ["◇", "◈", "◆", "◈"])
  assert.equal(designs.get("castle").glyphs.border.tl, "╬")
  assert.equal(designs.get("parchment").glyphs.border.h, "┄")
  assert.deepEqual(designs.get("parchment").glyphs.bar, { on: "●", off: "┄" }, "the map's gauges ink a dotted route")
  assert.deepEqual(designs.get("forest").glyphs.spinner, ["·", "✧", "✦", "✧"], "a firefly glows in the woods")
  assert.deepEqual(designs.get("forest").glyphs.bar, { on: "✿", off: "❀" }, "the forest's gauges bloom")
  assert.equal(designs.get("forest").glyphs.border.v, "║", "tree trunks stand at the sides")
  assert.equal(designs.get("rune").glyphs.border.tl, "╱")
  assert.deepEqual([designs.get("sky").glyphs.border.v, designs.get("sky").glyphs.border.h], ["┃", "─"], "the sky temple's columns hold up a lintel")
  assert.deepEqual(designs.get("sky").glyphs.spinner, ["☼", "✺", "✹", "✺"], "the sun turns over the temple")
  assert.equal(designs.get("sky").glyphs.logo, "◢☼◣", "a sun in the pediment")
  assert.deepEqual(designs.get("dune").glyphs.bar, { on: "▲", off: "△" }, "the desert fortress counts in pyramids")
  assert.deepEqual(designs.get("ember").glyphs.spinner, ["▁", "▃", "▅", "▇", "▅", "▃"], "the volcano's lava rises and falls")
  assert.equal(designs.get("tide").glyphs.border.h, "╌")
  assert.deepEqual([designs.get("dungeon").glyphs.border.tl, designs.get("dungeon").glyphs.border.h, designs.get("dungeon").glyphs.border.v], ["▛", "┉", "┋"], "cornerstones and courses of brick")
  assert.deepEqual(designs.get("dungeon").glyphs.spinner, ["▲", "◭", "▲", "◮", "◬", "◭"], "a torch flickers in the crypt")
  assert.deepEqual([designs.get("dungeon").glyphs.bar, designs.get("dungeon").tiers.basic.bar, designs.get("dungeon").tiers.ascii.bar], [{ on: "♥", off: "♡" }, { on: "•", off: "°" }, { on: "@", off: "o" }], "heart containers, and their plainer forms")
  assert.deepEqual([designs.get("dungeon").glyphs.logo, designs.get("dungeon").glyphs.slot.read], ["○━┳", "◘"], "a key for the logo, a keyhole in the slots")
  assert.deepEqual([designs.get("aurora").glyphs.border.v, designs.get("aurora").glyphs.spinner.length], ["┊", 8], "shimmering curtains, and a light drifting round")
  assert.deepEqual(designs.get("ocean").glyphs.spinner, ["⣀", "⠤", "⠒", "⠉", "⠒", "⠤"], "the deep ocean's tide gauge rises and falls")
  assert.equal(designs.get("ocean").glyphs.border.h, "◡", "waves along the top and bottom")
  assert.deepEqual([designs.get("sakura").glyphs.border.tl, designs.get("sakura").glyphs.bar], ["❀", { on: "✿", off: "─" }], "blossoms at the corners and along a branch")
  assert.deepEqual([designs.get("phosphor").glyphs.spinner[0], designs.get("phosphor").glyphs.logo], ["█", ">█"], "a block cursor glows and fades on the green screen")
  assert.notDeepEqual(designs.get("phosphor").glyphs, designs.get("amber").glyphs, "green phosphor is not amber")
})

// Box drawing, block elements, geometric shapes, braille, arrows and a few symbols: what Menlo,
// SF Mono and the fonts macOS Terminal falls back to draw in one cell. No emoji. The florettes,
// suns and stars (✧ ✿ ❀ ☼ ✺ ✹) are in Menlo and DejaVu Sans Mono (read with src/font-cmap.js),
// have no emoji presentation, and give way through FALLBACKS on a font without them. Latin-1 (the
// parchment banner's « ») is the basic tier, which every one of those fonts carries.
const RELIABLE = /^[\x20-\x7e¡-ÿ…♥♡★☆✦✧✿❀☼✺✹\u2190-\u21ff\u2500-\u25ff\u2800-\u28ff]$/u

test("built-in designs draw only glyphs that common terminal fonts carry, one cell each", () => {
  for (const [name, design] of designs) {
    const glyphs = design.glyphs
    const used = [...Object.values(glyphs.border), ...Object.values(glyphs.selected), ...glyphs.spinner, glyphs.bar.on, glyphs.bar.off, ...glyphs.spark,
      glyphs.line, glyphs.dash, glyphs.head, glyphs.back, glyphs.lane, glyphs.packet, glyphs.ellipsis, ...Object.values(glyphs.slot), ...glyphs.logo,
      ...glyphs.battlements ?? "", ...glyphs.banner ?? []]
    for (const glyph of used) assert.match(glyph, RELIABLE, `${name}: ${glyph} U+${glyph.codePointAt(0).toString(16)}`)
  }
})

test("an ASCII design stays in printable ASCII: any other glyph or braille charts are refused", () => {
  const bad = structuredClone(mint)
  bad.glyphs.ascii = true
  bad.glyphs.border = "ascii"
  assert.match(checkDesign(bad).join("\n"), /an ASCII design may only use printable ASCII/)
  const braille = { motion: "calm", glyphs: { ascii: true, border: "ascii", bar: ["#", "-"], spark: "_.-=+*#", spinner: ["|", "/"], line: "=", dash: "-", head: ">", back: "<", lane: "|", packet: "*", ellipsis: "~", slot: { busy: "#", read: "+", free: "." }, logo: "//", chart: "braille" } }
  assert.deepEqual(checkDesign(braille), ["an ASCII design cannot use braille charts"])
})

test("design checks name the problem: wide glyphs, wrong border length, motion, logo width", () => {
  const wide = structuredClone(mint)
  wide.glyphs.spinner = ["⚡", "⠙"]
  assert.match(checkDesign(wide).join("\n"), /spinner frame 1 must be one cell/)
  const border = structuredClone(mint)
  border.glyphs.border = "╭╮╰╯─"
  assert.match(checkDesign(border).join("\n"), /border must be/)
  const motion = structuredClone(mint)
  motion.motion = "fast"
  assert.match(checkDesign(motion).join("\n"), /motion must be full, calm, off/)
  const logo = structuredClone(mint)
  logo.glyphs.logo = "◢◤◢◤◢"
  assert.match(checkDesign(logo).join("\n"), /logo must be 1-4 cells/)
  assert.deepEqual(checkDesign(mint), [])
  assert.deepEqual(checkDesign(null), ["a design must be a JSON object"])
  assert.equal(BORDERS.heavy, "┏┓┗┛━┃┣┫")
})

test("motion can be forced off, and non-UTF-8 terminals are offered ASCII", () => {
  assert.equal(motionOf({ motion: "full" }, {}), "full")
  assert.equal(motionOf({ motion: "full" }, { NURELCODE_MOTION: "off" }), "off")
  assert.equal(suggestAscii({ LANG: "en_US.UTF-8" }), false)
  assert.equal(suggestAscii({ LANG: "C" }), true)
  assert.equal(suggestAscii({ LANG: "en_US.UTF-8", TERM: "linux" }), true)
})

test("prototype names are not borders; loading never throws", async (t) => {
  const directory = await temporary(t)
  for (const name of ["constructor", "__proto__"]) {
    const design = structuredClone(mint)
    design.glyphs.border = name
    assert.match(checkDesign(design).join("\n"), /border must be/)
    await writeFile(path.join(directory, `p-${name.replaceAll("_", "")}.json`), JSON.stringify(design))
  }
  // "toString" is eight characters, so it is a legal custom border, not the inherited function.
  const custom = structuredClone(mint)
  custom.glyphs.border = "toString"
  await writeFile(path.join(directory, "p-tostring.json"), JSON.stringify(custom))
  const loaded = await loadDesigns(directory)
  assert.equal(loaded.problems.length, 2)
  assert.equal(loaded.designs.get("p-tostring").glyphs.border.tl, "t")
})

test("invisible glyphs are refused", () => {
  const design = structuredClone(mint)
  design.glyphs.spinner = ["​", "⠙"]
  assert.match(checkDesign(design).join("\n"), /spinner frame 1 must be one cell/)
})

test("an unknown key in a design does not make it unreadable", async (t) => {
  const directory = await temporary(t)
  await writeFile(path.join(directory, "zz.json"), JSON.stringify({ ...mint, unreadable: "zzz" }))
  const loaded = await loadDesigns(directory)
  assert.deepEqual(loaded.problems, [])
  assert.ok(loaded.designs.has("zz"))
})

test("hostile design files are reported, never thrown, and a missing folder holds none", async (t) => {
  const directory = await temporary(t)
  await writeFile(path.join(directory, "null.json"), "null")
  await writeFile(path.join(directory, "array.json"), "[]")
  await writeFile(path.join(directory, "five.json"), JSON.stringify({ ...mint, glyphs: 5 }))
  await writeFile(path.join(directory, "broken.json"), "{ not json")
  const loaded = await loadDesigns(directory)
  assert.deepEqual(loaded.problems.map((item) => path.basename(item.file)).sort(), ["array.json", "broken.json", "five.json", "null.json"])
  assert.equal(loaded.designs.size, 0)
  assert.deepEqual(await loadDesigns(path.join(directory, "missing")), { designs: new Map(), problems: [] })
})

test("custom borders: eight narrow characters work, wide ones are refused; ASCII designs stay ASCII", () => {
  const custom = structuredClone(mint)
  custom.glyphs.border = "abcdefgh"
  assert.deepEqual(checkDesign(custom), [])
  custom.glyphs.border = "abcdefg中"
  assert.match(checkDesign(custom).join("\n"), /border character 8 must be one cell/)
  for (const key of ["slot.busy", "line"]) {
    const ascii = structuredClone(mint)
    ascii.glyphs = { ...ascii.glyphs, ascii: true, border: "ascii", bar: ["#", "-"], spark: "_.-=+*#", spinner: ["|", "/"], dash: "-", head: ">", back: "<", lane: "|", packet: "*", ellipsis: "~", slot: { busy: "#", read: "+", free: "." }, logo: "//", chart: "ascii", line: "=" }
    assert.deepEqual(checkDesign(ascii), [])
    if (key === "line") ascii.glyphs.line = "━"
    else ascii.glyphs.slot.busy = "█"
    assert.match(checkDesign(ascii).join("\n"), /printable ASCII/)
  }
})

test("a non-boolean ascii flag is refused", () => {
  const flag = structuredClone(mint)
  flag.glyphs.ascii = "yes"
  assert.match(checkDesign(flag).join("\n"), /ascii must be true or false/)
})

test("control characters in glyphs are refused even when the rest measures one cell", () => {
  const design = structuredClone(mint)
  design.glyphs.spinner = ["\x1bc", "⠙"]
  design.glyphs.logo = "\x1b[2J◢"
  const problems = checkDesign(design).join("\n")
  assert.match(problems, /spinner frame 1 must be one cell/)
  assert.match(problems, /logo must be 1-4 cells/)
})

test("user avatar files load by name from the avatars folders; broken ones are reported", async (t) => {
  const directory = await temporary(t)
  const frame = ["(.)", "(_)", "   "]
  await writeFile(path.join(directory, "blob.json"), JSON.stringify({ name: "blob", width: 3, height: 3, states: { idle: { every: 2, frames: [frame] } } }))
  await writeFile(path.join(directory, "bad.json"), JSON.stringify({ name: "bad", width: 3, height: 3, states: { idle: { every: 2, frames: [["\x1b[31m", "abc", "abc"]] } } }))
  await writeFile(path.join(directory, "broken.json"), "{")
  const { avatars, problems } = await loadAvatars([directory, path.join(directory, "missing")])
  assert.deepEqual([...avatars.keys()], ["blob"])
  assert.deepEqual(problems.map((item) => path.basename(item.file)), ["bad.json", "broken.json"])
  assert.match(problems[0].message, /without control characters/)
})

test("every built-in design marks a selected box by its shape, in its own character set", () => {
  for (const [name, design] of designs) {
    assert.notEqual(design.glyphs.selected.tl, design.glyphs.border.tl, name)
    assert.notEqual(design.glyphs.selected.h, design.glyphs.border.h, `${name}: the lines differ too, not only the corners`)
  }
  const ascii = { motion: "calm", glyphs: { ascii: true, border: "ascii", bar: ["#", "-"], spark: "_.-=+*#", spinner: ["|", "/"], line: "=", dash: "-", head: ">", back: "<", lane: "|", packet: "*", ellipsis: "~", slot: { busy: "#", read: "+", free: "." }, logo: "//", chart: "ascii" } }
  assert.deepEqual(checkDesign(ascii), [])
  assert.match(Object.values(resolveDesign(ascii).glyphs.selected).join(""), /^[\x20-\x7e]+$/, "an ASCII design's selected box is ASCII too")
})

test("a design's tier variants are checked against their tier and drawn for fonts of that tier", async (t) => {
  const directory = await temporary(t)
  const variant = { ...mint, glyphs: { ...mint.glyphs, tiers: { box: { spinner: ["┤", "┘", "┴", "└", "├", "┌", "┬", "┐"], logo: "◊" }, basic: { border: "ascii", spinner: ["·", "•"], logo: "«»" } } } }
  assert.deepEqual(checkDesign(variant), [])
  await writeFile(path.join(directory, "tiered.json"), JSON.stringify(variant))
  const loaded = await loadDesigns(directory)
  assert.deepEqual(loaded.problems, [])
  const box = fitDesign(loaded.designs.get("tiered"), chooseGlyphTier({ override: "box", env: { LANG: "C.UTF-8" } })).glyphs
  assert.deepEqual([box.spinner.join(""), box.logo, box.border.tl], ["┤┘┴└├┌┬┐", "◊", "╭"], "the box variant, over the design's own rounded border")
  const basic = fitDesign(loaded.designs.get("tiered"), chooseGlyphTier({ override: "basic", env: { LANG: "C.UTF-8" } })).glyphs
  assert.deepEqual([basic.spinner.join(""), basic.logo, basic.border.tl, basic.selected.h], ["·•", "«»", "+", "="], "the basic variant's own glyphs")
  const bad = (tiers) => checkDesign({ ...mint, glyphs: { ...mint.glyphs, tiers } })
  assert.deepEqual(bad({ basic: { spinner: ["◐", "◓"] } }), ["glyphs.tiers.basic uses characters outside the basic tier: ◐ ◓"])
  assert.deepEqual(bad({ box: { chart: "braille" } }), ["glyphs.tiers.box.chart must be ascii: braille and block charts need the full tier"])
  assert.deepEqual(bad({ full: {} }), ["glyphs.tiers.full is not box, basic, ascii"])
  assert.deepEqual(bad({ box: { motion: "off" } }), ["glyphs.tiers.box.motion is not a glyph a variant may change"])
  assert.deepEqual(bad({ box: { spinner: ["◐"] } }), ["glyphs.tiers.box: spinner must list 2-12 frames"])
  assert.deepEqual(bad([]), ["glyphs.tiers must be an object"])
})

// mint, NurelCode's own, has no variants: the plain glyphs the fitter falls back to are its look.
test("every built-in design keeps a look of its own on fonts of every tier, in that tier's characters", () => {
  const names = [...designs.keys()]
  assert.deepEqual(names.filter((name) => name !== "mint" && Object.keys(designs.get(name).tiers).sort().join() !== "ascii,basic,box"), [], "every design but mint varies for box, basic and ASCII fonts")
  for (const tier of ["box", "basic", "ascii"]) {
    const allowed = new Set(TIER_GLYPHS[tier])
    const looks = names.map((name) => {
      const glyphs = fitDesign(designs.get(name), chooseGlyphTier({ override: tier, env: { LANG: "C.UTF-8" } })).glyphs
      const drawn = [...Object.values(glyphs.border), ...glyphs.spinner, glyphs.bar.on, glyphs.bar.off, ...Object.values(glyphs.slot), glyphs.logo, glyphs.packet,
        glyphs.battlements ?? "", ...glyphs.banner ?? []].join("")
      assert.deepEqual([...drawn].filter((glyph) => !allowed.has(glyph)), [], `${name} at ${tier}`)
      return [Object.values(glyphs.border).join(""), glyphs.spinner.join(""), glyphs.logo].join(" ")
    })
    assert.equal(new Set(looks).size, names.length, `${tier}: ${looks.join(" / ")}`)
  }
})

// Two designs that share their border and spinner read as one design restyled (Dune Fortress drew
// Synthwave's heavy lines and turning half-moons). The adventure designs keep their own spinner,
// logo and banner wherever a font can tell them apart: full fonts, and box fonts over SSH.
test("no two built-in designs share their border and spinner on any tier, and no two adventure designs a spinner, logo or banner on full or box fonts", () => {
  const adventure = ["castle", "dungeon", "dune", "ember", "forest", "parchment", "rune", "sky", "tide"]
  const fitted = (tier) => new Map([...designs].map(([name, design]) => [name, fitDesign(design, chooseGlyphTier({ override: tier, env: { LANG: "C.UTF-8" } })).glyphs]))
  const alike = (glyphs, names, of) => names.filter((name, i) => names.findIndex((other) => of(glyphs.get(other)) === of(glyphs.get(name))) !== i)
  for (const tier of ["full", "box", "basic", "ascii"])
    assert.deepEqual(alike(fitted(tier), [...designs.keys()], (glyphs) => `${Object.values(glyphs.border).join("")} ${glyphs.spinner.join("")}`), [], `${tier}: border and spinner`)
  for (const tier of ["full", "box"]) {
    const glyphs = fitted(tier)
    for (const [part, of] of Object.entries({ spinner: (item) => item.spinner.join(""), logo: (item) => item.logo, banner: (item) => item.banner.join("") }))
      assert.deepEqual(alike(glyphs, adventure, of), [], `${tier}: an adventure design's ${part} is its own`)
  }
  assert.deepEqual(designs.get("dune").glyphs.spinner, ["◴", "◷", "◶", "◵"], "a sundial's shadow turns over the desert fortress")
})

test("battlements and banners are checked: 2-4 one-cell characters, a pair of one-cell ends, or null for none", () => {
  const using = (glyphs) => checkDesign({ ...mint, glyphs: { ...mint.glyphs, ...glyphs } })
  assert.deepEqual(using({ battlements: "▄█", banner: ["◥", "◤"] }), [])
  assert.deepEqual(using({ battlements: null, banner: null }), [], "null leaves them out")
  for (const battlements of ["▄", "▄█▄█▄", 5, ["▄", "█"]]) assert.deepEqual(using({ battlements }), ["battlements must be 2-4 characters or null"], String(battlements))
  assert.deepEqual(using({ battlements: "▄中" }), ["battlements character 2 must be one cell"])
  assert.deepEqual(using({ battlements: "▄\x1b" }), ["battlements character 2 must be one cell"], "a control character measures no cell yet reaches the terminal")
  for (const banner of ["◥◤", ["◥"], ["◥", "◤", "◥"]]) assert.deepEqual(using({ banner }), ["banner must be [left, right] or null"], String(banner))
  assert.deepEqual(using({ banner: ["◥", "中"] }), ["banner right must be one cell"])
  const ascii = { motion: "calm", glyphs: { ascii: true, border: "ascii", bar: ["#", "-"], spark: "_.-=+*#", spinner: ["|", "/"], line: "=", dash: "-", head: ">", back: "<", lane: "|", packet: "*", ellipsis: "~",
    slot: { busy: "#", read: "+", free: "." }, logo: "//", chart: "ascii", battlements: "_|", banner: ["[", "]"] } }
  assert.deepEqual(checkDesign(ascii), [])
  assert.match(checkDesign({ ...ascii, glyphs: { ...ascii.glyphs, battlements: "▄█" } }).join("\n"), /an ASCII design may only use printable ASCII/)
  assert.match(checkDesign({ ...ascii, glyphs: { ...ascii.glyphs, banner: 7 } }).join("\n"), /banner must be/, "a broken banner is reported, never thrown")
})

test("a tier variant changes the battlements and banner in its tier's characters, or leaves them out with null", () => {
  const tiered = { ...mint, glyphs: { ...mint.glyphs, battlements: "▄█", banner: ["◥", "◤"],
    tiers: { box: { battlements: "╩═", banner: ["╡", "╞"] }, basic: { battlements: "_|¯|", banner: ["[", "]"] }, ascii: { battlements: null, banner: ["[", "]"] } } } }
  assert.deepEqual(checkDesign(tiered), [])
  const at = (tier) => fitDesign(resolveDesign(tiered), chooseGlyphTier({ override: tier, env: { LANG: "C.UTF-8" } })).glyphs
  assert.deepEqual(["full", "box", "basic", "ascii"].map((tier) => [at(tier).battlements, at(tier).banner]),
    [["▄█", ["◥", "◤"]], ["╩═", ["╡", "╞"]], ["_|¯|", ["[", "]"]], [undefined, ["[", "]"]]])
  const bad = (variant) => checkDesign({ ...tiered, glyphs: { ...tiered.glyphs, tiers: { basic: variant } } })
  assert.deepEqual(bad({ battlements: "╩═" }), ["glyphs.tiers.basic uses characters outside the basic tier: ╩ ═"])
  assert.deepEqual(bad({ banner: ["◥", "]"] }), ["glyphs.tiers.basic uses characters outside the basic tier: ◥"])
  assert.deepEqual(bad({ battlements: "_" }), ["glyphs.tiers.basic: battlements must be 2-4 characters or null"])
})

test("a font that lacks the battlements or a banner end draws the box's top edge plain", () => {
  const design = resolveDesign({ ...mint, glyphs: { ...mint.glyphs, battlements: "▄█", banner: ["◥", "◤"] } })
  const box = fitDesign(design, chooseGlyphTier({ override: "box", env: { LANG: "C.UTF-8" } })).glyphs
  assert.deepEqual([box.battlements, box.banner], [undefined, undefined], "without a box variant, block battlements and triangle ends are left out")
  assert.equal(boxTitle(box, 20, " COMMS "), " COMMS ", "and the title is drawn as a plain design's")
  // A font of the full tier without the extras (◥ ◤ ▴): the castle keeps its battlements, the woods their signposts.
  const full = chooseGlyphTier({ font: { family: "Plain Mono" }, coverage: new Set(TIER_GLYPHS.full) })
  assert.equal(full.tier, "full")
  const castle = fitDesign(designs.get("castle"), full).glyphs
  const forest = fitDesign(designs.get("forest"), full).glyphs
  assert.deepEqual([castle.battlements, castle.banner, forest.battlements, forest.banner], ["▄█", undefined, undefined, ["╢", "╟"]])
})

test("torchlight is a design's own choice and flickers only in full motion", () => {
  assert.equal(torchLit({ motion: "full", torch: true }, {}), true)
  assert.equal(torchLit({ motion: "calm", torch: true }, {}), false, "calm keeps the accent's own color")
  assert.equal(torchLit({ motion: "off", torch: true }, {}), false)
  assert.equal(torchLit({ motion: "full", torch: true }, { NURELCODE_MOTION: "off" }), false, "motion forced off puts the torches out")
  assert.equal(torchLit({ motion: "full" }, {}), false, "a design lights none unless it asks")
  assert.deepEqual(checkDesign({ ...mint, torch: true }), [])
  assert.deepEqual(checkDesign({ ...mint, torch: "yes" }), ["torch must be true or false"])
  assert.equal(resolveDesign({ ...mint, torch: true }).torch, true)
  assert.equal(Object.hasOwn(resolveDesign(mint), "torch"), false, "a design without torches resolves as it always has")
  assert.equal(fitDesign(resolveDesign({ ...mint, torch: true }), chooseGlyphTier({ override: "ascii", env: { LANG: "C" } })).torch, true, "on any font the torches stay lit")
})

test("a design names the finish its web pages wear, else they are plain: the adventure designs stone, the map parchment", () => {
  assert.deepEqual(checkDesign({ ...mint, finish: "stone" }), [])
  assert.deepEqual(checkDesign({ ...mint, finish: "marble" }), ["finish must be stone, parchment, crt, neon"])
  assert.equal(resolveDesign({ ...mint, finish: "neon" }).finish, "neon")
  assert.equal(Object.hasOwn(resolveDesign(mint), "finish"), false, "left out, the pages are plain")
  assert.equal(fitDesign(resolveDesign({ ...mint, finish: "crt" }), chooseGlyphTier({ override: "ascii", env: { LANG: "C" } })).finish, "crt", "on any font")
  assert.deepEqual(Object.fromEntries([...designs].map(([name, design]) => [name, design.finish ?? "plain"])), {
    amber: "crt", arcade: "neon", aurora: "neon", castle: "stone", dune: "stone", dungeon: "stone", ember: "stone", forest: "stone", mint: "plain", ocean: "plain", paper: "plain",
    parchment: "parchment", phosphor: "crt", rune: "stone", sakura: "plain", sky: "stone", synthwave: "neon", tide: "stone",
  })
})

test("the adventure designs hang titles on banners and most crown their boxes, each its own way, on every tier; NurelCode's others stay as they were", () => {
  const adventure = ["castle", "dungeon", "dune", "ember", "forest", "parchment", "rune", "sky", "tide"]
  const others = [...designs.keys()].filter((name) => !adventure.includes(name))
  assert.deepEqual(others.filter((name) => designs.get(name).glyphs.battlements || designs.get(name).glyphs.banner || designs.get(name).torch), [])
  assert.deepEqual(Object.fromEntries(adventure.map((name) => [name, [designs.get(name).glyphs.banner.join(" "), designs.get(name).glyphs.battlements ?? ""]])), {
    castle: ["◥ ◤", "▄█"], dungeon: ["▐ ▌", "▀▀▀▘"], dune: ["◀ ▶", "▲━━"], ember: ["┫ ┣", "◢◣"], forest: ["╢ ╟", "▴▲▴┈"], parchment: ["« »", ""], rune: ["◈ ◈", ""], sky: ["◢ ◣", "─┰"], tide: ["◖ ◗", ""],
  }, "pennants, an iron plaque, streaming flags, a plaque in the rock, signposts, a cartouche, rune gems, a pediment and pearls; battlements, stone, merlons, a ridge, trees and dentils")
  assert.deepEqual(adventure.filter((name) => designs.get(name).torch), ["castle", "dungeon", "ember"])
  assert.ok(adventure.filter((name) => designs.get(name).torch).every((name) => designs.get(name).motion === "full"), "torches flicker only in full motion")
  const edge = (name, tier) => {
    const glyphs = fitDesign(designs.get(name), chooseGlyphTier({ override: tier, env: { LANG: "C.UTF-8" } })).glyphs
    const run = boxTitle(glyphs, 20, " KEEP ")
    return glyphs.border.tl + glyphs.border.h + run + glyphs.border.h.repeat(16 - cellWidth(run)) + glyphs.border.h + glyphs.border.tr
  }
  assert.deepEqual(["full", "box", "basic", "ascii"].map((tier) => edge("castle", tier)),
    ["╬═◥ KEEP ◤▄█▄█▄█▄█═╬", "╬═╡ KEEP ╞╩═╩═╩═╩══╬", "#=[ KEEP ]¯|_|¯|_|=#", "#=[ KEEP ]=========#"], "the castle's top on each tier: over SSH (box) it keeps its battlements and banner")
  for (const tier of ["box", "basic", "ascii"]) {
    const kept = adventure.filter((name) => fitDesign(designs.get(name), chooseGlyphTier({ override: tier, env: { LANG: "C.UTF-8" } })).glyphs.banner)
    assert.deepEqual(kept, adventure, `${tier}: every adventure design keeps a banner in its tier's characters`)
  }
})

test("the views draw in the default theme's design, resolved as its theme loads it, until the theme in use is known", async () => {
  const { designs } = await loadDesigns(fileURLToPath(new URL("../designs", import.meta.url)))
  const theme = JSON.parse(await readFile(new URL("../themes/nurelcode.json", import.meta.url), "utf8"))
  assert.deepEqual(DEFAULT_DESIGN, designs.get(theme.nurelcode.design))
})
