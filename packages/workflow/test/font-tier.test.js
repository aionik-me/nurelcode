import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { chooseGlyphTier, detectGlyphTier, glyphChoice, glyphReport } from "../src/font-tier.js"
import { fitDesign, loadDesigns, resolveDesign } from "../src/design.js"
import { ACTIVITIES, PACKS, avatarFrames, miniGlyph } from "../src/ui/avatars.js"
import { FALLBACKS, TIERS, TIER_GLYPHS, fontTier, glyphFitter, inTier, symbolFor, tierOf } from "../src/ui/glyph-tiers.js"
import { asciiText } from "../src/ui/cells.js"
import { fontFile } from "./fixtures/font-files.js"
import { removeLast } from "./fixtures/remove-last.js"

const UTF8 = { LANG: "en_US.UTF-8" }
const coverageOf = (glyphs) => ({ has: (glyph) => glyphs.includes(typeof glyph === "string" ? glyph : String.fromCodePoint(glyph)) })
// What Andale Mono draws, as measured (test/font-cmap.test.js): Latin-1, single and double lines, WGL4's blocks and a few shapes.
const ANDALE = coverageOf([...TIER_GLYPHS.basic, ..."─│┌┐└┘├┤┬┴┼═║╒╓╔╕╖╗╘╙╚╛╜╝╞╟╠╡╢╣╤╥╦╧╨╩╪╫╬▀▄█▌▐░▒▓■□▪▫▬▲►▼◄◊○●◘◙◦←↑→↓"])

test("the tiers nest, richest first, and a font's tier is the richest it covers completely", () => {
  assert.deepEqual(TIERS, ["full", "box", "basic", "ascii"])
  TIERS.slice(1).forEach((tier, i) => assert.ok(TIER_GLYPHS[tier].every((glyph) => inTier(glyph, TIERS[i])), `${TIERS[i]} holds every ${tier} glyph`))
  assert.deepEqual(["A", "é", "•", "╭", "◊", "▖", "◆", "⠋"].map(tierOf), ["ascii", "basic", "basic", "box", "box", "full", undefined, undefined])
  assert.equal(inTier("­", "basic"), false, "the soft hyphen, a format character, is in no tier")
  assert.equal(fontTier(ANDALE.has), "basic")
  assert.equal(fontTier(coverageOf(TIER_GLYPHS.box).has), "box")
  assert.equal(fontTier(coverageOf(TIER_GLYPHS.full).has), "full")
  assert.equal(fontTier(() => false), "ascii")
})

test("the fitter keeps what fits and walks each character's fallbacks, always to one cell", () => {
  const box = glyphFitter((glyph) => inTier(glyph, "box"))
  assert.deepEqual(["◆", "◉", "╭", "▁", "✦", "⠋", "⣿", "—", "A"].map(box.glyph), ["◊", "●", "╭", "_", "◊", ".", ":", "-", "A"])
  const andale = glyphFitter(ANDALE.has, asciiText)
  assert.deepEqual(["◆", "╭", "━", "▃", "▶", "◢", "┅", "┆"].map(andale.glyph), ["◊", "┌", "─", "▄", "►", "/", "-", "¦"])
  assert.equal(andale.text("⏎ open · ◆ done"), "enter open · ◊ done", "text may spell a symbol in letters")
  const plain = glyphFitter((glyph) => inTier(glyph, "ascii"))
  for (const glyph of Object.keys(FALLBACKS)) assert.match(plain.glyph(glyph), /^[\x20-\x7e]$/, `${glyph} reaches ASCII`)
  assert.equal(plain.glyph("☃"), "?", "a character without fallbacks or a spelling")
})

test("the choice order: yours, then the font's coverage, a known family, the console, the locale, else box", () => {
  const font = { terminal: "apple-terminal", font: "AndaleMono", family: "Andale Mono" }
  assert.equal(chooseGlyphTier({ override: "full", font, coverage: ANDALE, env: UTF8 }).tier, "full", "the user's choice wins")
  assert.equal(chooseGlyphTier({ override: "full", font, coverage: ANDALE, env: UTF8 }).fits("⠋"), true, "full trusts the font with everything")
  const measured = chooseGlyphTier({ override: "auto", font, coverage: ANDALE, env: UTF8 })
  assert.deepEqual([measured.tier, measured.override, measured.fits("═"), measured.fits("╭")], ["basic", "auto", true, false], "the font draws its double lines, not rounded ones")
  assert.equal(chooseGlyphTier({ override: "auto", font: { ...font, font: "Menlo-Regular" }, coverage: ANDALE, env: UTF8 }).tier, "basic", "coverage beats the family's name")
  assert.equal(chooseGlyphTier({ font: { terminal: "windows-terminal", font: "Cascadia Mono" }, env: UTF8 }).tier, "full", "a known family without its file")
  assert.equal(chooseGlyphTier({ font: { terminal: "windows-terminal", font: "Consolas" }, env: UTF8 }).tier, "basic")
  // An app's default taken because its settings could not be read, or a family named with low
  // confidence, does not identify the font: no richer than box, as for an unknown one.
  const assumed = chooseGlyphTier({ font: { terminal: "apple-terminal", font: "SFMono-Regular", assumed: true, confidence: "low" }, env: UTF8 })
  assert.deepEqual([assumed.tier, assumed.fits("▄")], ["box", false])
  assert.match(assumed.reason, /only the terminal's default, so no richer than box/)
  assert.equal(chooseGlyphTier({ font: { terminal: "windows-terminal", font: "Cascadia Mono", confidence: "low" }, env: UTF8 }).tier, "box")
  assert.equal(chooseGlyphTier({ font: { terminal: "iterm2", font: "Monaco", assumed: true, confidence: "low" }, env: UTF8 }).tier, "basic", "a poorer assumed family still counts")
  assert.equal(chooseGlyphTier({ override: "full", font: { terminal: "apple-terminal", font: "SFMono-Regular", assumed: true, confidence: "low" }, env: UTF8 }).tier, "full", "your choice still wins")
  assert.equal(chooseGlyphTier({ font: { terminal: "iterm2", font: "MesloLGS-NF-Regular" }, env: UTF8 }).tier, "full", "a Nerd Font variant of a known family")
  assert.equal(chooseGlyphTier({ font: { terminal: "windows-console" }, env: UTF8 }).tier, "basic")
  assert.equal(chooseGlyphTier({ font: { terminal: "linux-console" }, env: UTF8 }).tier, "ascii")
  assert.equal(chooseGlyphTier({ font: { terminal: "ssh" }, env: UTF8 }).tier, "box", "a remote terminal")
  assert.equal(chooseGlyphTier({ font: { terminal: "ssh" }, env: {} }).tier, "ascii", "a locale that is not UTF-8 decides last")
  assert.equal(chooseGlyphTier({ font: { terminal: "unknown" }, env: { LC_ALL: "C" } }).tier, "ascii")
  const kitty = chooseGlyphTier({ font: { terminal: "kitty", font: "Some Mono", draws: [[0x2500, 0x257f], [0x2580, 0x259f], [0x2800, 0x28ff]] }, coverage: coverageOf([...TIER_GLYPHS.basic, ..."■□▲▶▼◀○●◊←↑→↓"]), env: UTF8 })
  assert.deepEqual([kitty.tier, kitty.fits("⠋")], ["full", true], "what kitty draws itself counts with the font")
})

test("NURELCODE_GLYPHS chooses for one process, ahead of the saved choice", () => {
  assert.equal(glyphChoice("box", {}), "box")
  assert.equal(glyphChoice(undefined, {}), "auto")
  assert.equal(glyphChoice("box", { NURELCODE_GLYPHS: "ascii" }), "ascii")
  assert.equal(glyphChoice("box", { NURELCODE_GLYPHS: "auto" }), "auto")
  assert.equal(glyphChoice("box", { NURELCODE_GLYPHS: "fancy" }), "box", "an unknown value is ignored")
})

test("detection end to end: Terminal's Andale Mono profile measures basic, and the report says why", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-font-tier-"))
  removeLast(t, root)
  await mkdir(path.join(root, "System/Library/Fonts/Supplemental"), { recursive: true })
  await writeFile(path.join(root, "System/Library/Fonts/Supplemental/Andale Mono.ttf"), fontFile({ names: { family: "Andale Mono", postscript: "AndaleMono" },
    ranges: [[0x20, 0x7e], [0xa0, 0xff], [0x2018, 0x2019], [0x201c, 0x201d], [0x2022, 0x2022], [0x2026, 0x2026], [0x2500, 0x2503]] }))
  const { archivedFont } = await import("./fixtures/font-files.js")
  const prefs = `<plist version="1.0"><dict><key>Default Window Settings</key><string>Homebrew</string><key>Window Settings</key><dict><key>Homebrew</key><dict><key>Font</key><data>${archivedFont("AndaleMono", 12).toString("base64")}</data></dict></dict></dict></plist>`
  const result = await detectGlyphTier("auto", { env: { TERM_PROGRAM: "Apple_Terminal", ...UTF8 }, platform: "darwin", root, home: path.join(root, "home"), run: async () => prefs })
  assert.equal(result.tier, "basic")
  assert.equal(result.font.family, "Andale Mono")
  const report = glyphReport(result)
  assert.match(report, /^Terminal: {2}Terminal\.app, profile "Homebrew"$/m)
  assert.match(report, /^Font: {6}Andale Mono 12$/m, "the PostScript name is left out when it only drops the space")
  assert.match(report, /^ {2}full {3}lacks \d+ of \d+: /m)
  assert.match(report, /^ {2}basic {2}covered$/m)
  assert.match(report, /^Glyphs: {4}basic, from what Andale Mono draws \(auto\)$/m)
  const chosen = await detectGlyphTier("full", { env: { TERM_PROGRAM: "Apple_Terminal", ...UTF8 }, platform: "darwin", root, home: path.join(root, "home"), run: async () => prefs })
  assert.match(glyphReport(chosen), /^ {2}basic {2}covered$/m, "the report measures the font whatever was chosen")
  assert.match(glyphReport(chosen), /^Glyphs: {4}full, from your choice$/m)
})

test("detection end to end: unreadable Terminal preferences draw box, not full", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-font-tier-"))
  removeLast(t, root)
  const result = await detectGlyphTier("auto", { env: { TERM_PROGRAM: "Apple_Terminal", ...UTF8 }, platform: "darwin", root, home: path.join(root, "home"), run: async () => undefined })
  assert.deepEqual([result.font.font, result.font.assumed, result.font.confidence, result.tier], ["SFMono-Regular", true, "low", "box"])
  assert.match(glyphReport(result), /^Glyphs: {4}box, from SFMono-Regular is only the terminal's default, so no richer than box \(auto\)$/m)
})

test("an unconfirmed fontconfig file cannot promote an automatic choice above box", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-font-tier-"))
  removeLast(t, root)
  const file = path.join(root, "DejaVuSansMono.ttf")
  await writeFile(file, fontFile({ names: { family: "DejaVu Sans Mono" },
    ranges: TIER_GLYPHS.full.map((glyph) => [glyph.codePointAt(0), glyph.codePointAt(0)]) }))
  const options = { env: { TERM: "vt100", ...UTF8 }, platform: "linux", root, home: root,
    readText: async () => undefined, run: async (command) => command === "fc-match" ? `DejaVu Sans Mono\n${file}` : undefined }
  const chosen = await detectGlyphTier("full", options)
  assert.equal(chosen.tier, "full", "the explicit choice still wins")
  assert.ok(TIER_GLYPHS.full.every(chosen.measured), "the private font really covers the full tier")
  const detected = await detectGlyphTier("auto", options)
  assert.deepEqual([detected.font.confidence, detected.font.file, detected.tier], ["low", file, "box"])
  assert.equal(detected.fits("▄"), false, "an unknown terminal does not inherit the default font's block coverage")
  assert.equal(chooseGlyphTier({ font: { ...detected.font, confidence: "medium" }, coverage: { has: chosen.measured }, env: UTF8 }).tier, "full", "identified font coverage still counts")
})

const { designs } = await loadDesigns(fileURLToPath(new URL("../designs", import.meta.url)))
const drawn = (glyphs) => [...Object.values(glyphs.border), ...Object.values(glyphs.selected), ...glyphs.spinner, glyphs.bar.on, glyphs.bar.off, ...glyphs.spark,
  glyphs.line, glyphs.dash, glyphs.head, glyphs.back, glyphs.lane, glyphs.packet, glyphs.ellipsis, ...Object.values(glyphs.slot), ...glyphs.logo]

test("every built-in design, fitted to each tier, draws only that tier's glyphs, in groups that stay distinct", () => {
  for (const tier of TIERS.slice(1)) {
    const choice = chooseGlyphTier({ override: tier, env: UTF8 })
    for (const [name, design] of designs) {
      const glyphs = fitDesign(design, choice).glyphs
      const outside = drawn(glyphs).filter((glyph) => !inTier(glyph, tier))
      assert.deepEqual(outside, [], `${name} in ${tier}`)
      assert.equal(glyphs.chart, "ascii", `${name} in ${tier} charts in ASCII: braille and blocks need more`)
      assert.equal(new Set(glyphs.spinner).size > 1, true, `${name}'s spinner still turns in ${tier}`)
      assert.notEqual(glyphs.bar.on, glyphs.bar.off)
      assert.equal(new Set(Object.values(glyphs.slot)).size, 3)
      assert.notDeepEqual(glyphs.selected, glyphs.border, `${name}'s selected box still stands out in ${tier}`)
    }
  }
})

test("mint on Andale Mono keeps what the font draws and replaces the rest; an ASCII design is untouched", () => {
  const andale = chooseGlyphTier({ font: { terminal: "apple-terminal", family: "Andale Mono" }, coverage: ANDALE, env: UTF8 })
  const mint = fitDesign(designs.get("mint"), andale).glyphs
  assert.deepEqual(mint.border, { tl: "┌", tr: "┐", bl: "└", br: "┘", h: "─", v: "│", lt: "├", rt: "┤" }, "rounded corners become square ones")
  assert.deepEqual(mint.selected.h, "═", "the selected box in double lines, which Andale Mono has")
  assert.deepEqual([mint.bar, mint.spark.join(""), mint.spinner.join(""), mint.chart, mint.logo], [{ on: "■", off: "□" }, ".:-=+*#", "|/-\\", "ascii", "//"])
  assert.deepEqual([mint.line, mint.dash, mint.lane, mint.packet, mint.head, mint.back], ["─", "-", "│", "◊", "►", "◄"], "WGL4's pointers stand in for the triangles")
  assert.deepEqual(mint.slot, { busy: "█", read: "▓", free: "░" }, "Andale Mono's shades stay")
  assert.deepEqual([mint.ascii, mint.tier], [true, "basic"], "the screens spell their symbols in ASCII on a basic font")
  assert.equal(fitDesign(designs.get("mint"), andale), fitDesign(designs.get("mint"), andale), "a fitted design is remembered")
  const ascii = resolveDesign({ motion: "calm", glyphs: { ascii: true, border: "ascii", spinner: ["|", "/", "-", "\\"], bar: ["#", "-"], spark: "_.-=+*#", line: "=", dash: "-", head: ">", back: "<", lane: "|", packet: "*", ellipsis: "~", slot: { busy: "#", read: "+", free: "." }, logo: "//", chart: "ascii" } })
  assert.equal(fitDesign(ascii, andale), ascii)
  const full = fitDesign(designs.get("mint"), chooseGlyphTier({ override: "full", env: UTF8 })).glyphs
  assert.deepEqual(drawn(full), drawn(designs.get("mint").glyphs), "full draws the design as it is")
  assert.equal(full.chart, "braille")
})

test("every avatar and list glyph, in each tier, draws only that tier's glyphs", () => {
  for (const tier of TIERS.slice(1)) {
    const fit = chooseGlyphTier({ override: tier, env: UTF8 }).fit
    for (const pack of PACKS) for (const activity of ACTIVITIES) {
      const set = avatarFrames(pack, activity, { tier, fit })
      const outside = set.frames.flatMap((frame) => [...frame.rows.join("")]).filter((glyph) => !inTier(glyph, tier))
      assert.deepEqual(outside, [], `${pack} ${activity} in ${tier}`)
      assert.ok(set.frames.every((frame) => frame.rows.every((row) => [...row].length === set.width)), `${pack} ${activity} keeps its width in ${tier}`)
      const mini = Array.from({ length: 12 }, (_, tick) => miniGlyph(activity, tick, { tier, fit, spinner: ["|", "/"] }))
      assert.deepEqual(mini.filter((glyph) => !inTier(glyph, tier)), [], `the list glyph for ${activity} in ${tier}`)
    }
  }
})

test("a screen's symbol is drawn where the terminal has it, else spelled", () => {
  const andale = fitDesign(designs.get("mint"), chooseGlyphTier({ coverage: ANDALE, font: { family: "Andale Mono" }, env: UTF8 })).glyphs
  const menlo = fitDesign(designs.get("mint"), chooseGlyphTier({ override: "full", env: UTF8 })).glyphs
  const box = fitDesign(designs.get("mint"), chooseGlyphTier({ override: "box", env: UTF8 })).glyphs
  assert.deepEqual([symbolFor(andale, "●", "+"), symbolFor(menlo, "●", "+"), symbolFor(box, "✕", "x"), symbolFor(box, "●", "+")], ["+", "●", "x", "●"])
})
