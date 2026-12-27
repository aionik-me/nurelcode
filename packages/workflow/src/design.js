import { readFileSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { cellWidth, oneLine } from "./ui/cells.js"
import { checkAvatar } from "./ui/avatars.js"
import { inTier } from "./ui/glyph-tiers.js"

// A theme's design: what its screens are drawn with (borders, spinner, gauges, charts, graph lines,
// slots and logo, and optionally battlements along a box's top edge and banner ends around its
// title), how much they move, whether its accents are torch-lit, and the finish NurelCode's web pages
// wear in it (src/web-look.js). NurelCode's themes name one of its designs (designs/); a theme of your
// own names one too or carries its own (src/theme.js).

// Border names, or eight characters in this order: top-left, top-right, bottom-left,
// bottom-right, horizontal, vertical, left tee, right tee.
export const BORDERS = { rounded: "╭╮╰╯─│├┤", heavy: "┏┓┗┛━┃┣┫", double: "╔╗╚╝═║╠╣", thin: "┌┐└┘─│├┤", ascii: "++++-|++" }
const MOTIONS = ["full", "calm", "off"]
// A web page's texture: cut stone, parchment, a CRT's scanlines or neon's glow; plain when left out.
const FINISHES = ["stone", "parchment", "crt", "neon"]
const CHARTS = ["braille", "blocks", "ascii"]
const ATOMIC = ["line", "dash", "head", "back", "lane", "packet", "ellipsis"]
const borderOf = (name) => (typeof name === "string" && Object.hasOwn(BORDERS, name) ? BORDERS[name] : undefined)
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

// The problems that keep a design ({ glyphs, motion, torch, finish }) from being used; empty when it is fine.
export function checkDesign(value) {
  if (!object(value)) return ["a design must be a JSON object"]
  const problems = [...MOTIONS.includes(value.motion) ? [] : [`motion must be ${MOTIONS.join(", ")}`],
    ...value.torch === undefined || typeof value.torch === "boolean" ? [] : ["torch must be true or false"],
    ...value.finish === undefined || FINISHES.includes(value.finish) ? [] : [`finish must be ${FINISHES.join(", ")}`]]
  const glyphs = value.glyphs
  if (!object(glyphs)) return [...problems, "glyphs must be an object"]
  const own = glyphProblems(glyphs)
  // A variant is checked once the glyphs it changes are fine, so a broken design is reported once.
  return [...problems, ...own, ...(own.length || glyphs.tiers === undefined ? [] : variantProblems(glyphs))]
}

// What a design's glyphs, or a tier variant merged over them, may not be.
function glyphProblems(glyphs) {
  const problems = []
  // A control character measures zero cells yet reaches the terminal, so "\x1bc" would pass a width check alone.
  const requireOneCell = (label, glyph) => { if (typeof glyph !== "string" || /\p{Cc}/u.test(glyph) || cellWidth(glyph) !== 1) problems.push(`${label} must be one cell`) }
  if (typeof glyphs.border !== "string" || (!borderOf(glyphs.border) && [...glyphs.border].length !== 8))
    problems.push("border must be rounded, heavy, double, thin, ascii or 8 characters")
  else if (!borderOf(glyphs.border)) [...glyphs.border].forEach((glyph, i) => requireOneCell(`border character ${i + 1}`, glyph))
  if (!Array.isArray(glyphs.spinner) || glyphs.spinner.length < 2 || glyphs.spinner.length > 12) problems.push("spinner must list 2-12 frames")
  else glyphs.spinner.forEach((glyph, i) => requireOneCell(`spinner frame ${i + 1}`, glyph))
  if (!Array.isArray(glyphs.bar) || glyphs.bar.length !== 2) problems.push("bar must be [filled, empty]")
  else glyphs.bar.forEach((glyph, i) => requireOneCell(`bar ${i ? "empty" : "filled"}`, glyph))
  if (typeof glyphs.spark !== "string" || [...glyphs.spark].length < 2 || [...glyphs.spark].length > 8) problems.push("spark must be 2-8 characters")
  else [...glyphs.spark].forEach((glyph, i) => requireOneCell(`spark level ${i + 1}`, glyph))
  for (const key of ATOMIC) requireOneCell(key, glyphs[key])
  if (!object(glyphs.slot)) problems.push("slot must list busy, read and free")
  else for (const key of ["busy", "read", "free"]) requireOneCell(`slot.${key}`, glyphs.slot[key])
  if (typeof glyphs.logo !== "string" || /\p{Cc}/u.test(glyphs.logo) || cellWidth(glyphs.logo) < 1 || cellWidth(glyphs.logo) > 4) problems.push("logo must be 1-4 cells")
  if (!CHARTS.includes(glyphs.chart)) problems.push(`chart must be ${CHARTS.join(", ")}`)
  // Battlements and a banner are optional: left out or null (as a tier variant leaves them out for
  // fonts too plain for them), a box's top edge is drawn plain.
  const battlements = glyphs.battlements ?? null
  if (battlements !== null && (typeof battlements !== "string" || [...battlements].length < 2 || [...battlements].length > 4)) problems.push("battlements must be 2-4 characters or null")
  else if (battlements !== null) [...battlements].forEach((glyph, i) => requireOneCell(`battlements character ${i + 1}`, glyph))
  const banner = glyphs.banner ?? null
  if (banner !== null && (!Array.isArray(banner) || banner.length !== 2)) problems.push("banner must be [left, right] or null")
  else if (banner !== null) banner.forEach((glyph, i) => requireOneCell(`banner ${i ? "right" : "left"}`, glyph))
  if (glyphs.ascii !== undefined && typeof glyphs.ascii !== "boolean") problems.push("ascii must be true or false")
  if (glyphs.ascii === true) {
    const used = [borderOf(glyphs.border) ?? glyphs.border, ...[glyphs.spinner, glyphs.bar].flat(), glyphs.spark, ...ATOMIC.map((key) => glyphs[key]),
      ...Object.values(glyphs.slot ?? {}), glyphs.logo, battlements ?? "", ...Array.isArray(banner) ? banner : []].join("")
    if (/[^\x20-\x7e]/.test(used)) problems.push("an ASCII design may only use printable ASCII glyphs")
    if (glyphs.chart === "braille") problems.push("an ASCII design cannot use braille charts")
  }
  return problems
}

// glyphs.tiers: { box, basic, ascii }, each changing some glyphs for fonts of that tier
// (src/ui/glyph-tiers.js), drawn in that tier's characters only. Fonts of the full tier draw the
// design's own glyphs.
const VARIANT_TIERS = ["box", "basic", "ascii"]
const GLYPH_KEYS = ["border", "spinner", "bar", "spark", ...ATOMIC, "slot", "logo", "chart", "battlements", "banner"]

function variantProblems(glyphs) {
  if (!object(glyphs.tiers)) return ["glyphs.tiers must be an object"]
  return Object.entries(glyphs.tiers).flatMap(([tier, variant]) => {
    const label = `glyphs.tiers.${tier}`
    if (!VARIANT_TIERS.includes(tier)) return [`${label} is not ${VARIANT_TIERS.join(", ")}`]
    if (!object(variant)) return [`${label} must be an object`]
    const unknown = Object.keys(variant).filter((key) => !GLYPH_KEYS.includes(key))
    if (unknown.length) return unknown.map((key) => `${label}.${key} is not a glyph a variant may change`)
    const merged = glyphProblems({ ...glyphs, ...variant })
    if (merged.length) return merged.map((problem) => `${label}: ${problem}`)
    const drawn = [borderOf(variant.border) ?? variant.border, variant.spinner, variant.bar, variant.spark, ...ATOMIC.map((key) => variant[key]),
      ...Object.values(variant.slot ?? {}), variant.logo, variant.battlements, variant.banner].flat().filter((glyph) => typeof glyph === "string").join("")
    const outside = [...new Set([...drawn].filter((glyph) => !inTier(glyph, tier)))]
    return [
      ...(outside.length ? [`${label} uses characters outside the ${tier} tier: ${outside.join(" ")}`] : []),
      ...(variant.chart !== undefined && variant.chart !== "ascii" ? [`${label}.chart must be ascii: braille and block charts need the full tier`] : []),
    ]
  })
}

// A checked design as the screens read it: { motion, torch, finish, glyphs, tiers }, torch only when it
// is lit and finish only when it is not plain.
export function resolveDesign(value) {
  const glyphs = value.glyphs
  const tiers = object(glyphs.tiers) ? Object.fromEntries(Object.entries(glyphs.tiers).map(([tier, variant]) => [tier, resolveGlyphs({ ...glyphs, ...variant })])) : {}
  return { motion: value.motion, ...value.torch ? { torch: true } : {}, ...value.finish ? { finish: value.finish } : {}, glyphs: resolveGlyphs(glyphs), tiers }
}

function resolveGlyphs(glyphs) {
  const border = [...(borderOf(glyphs.border) ?? glyphs.border)]
  // A selected box stands out by its shape, never by a color an agent may also have: heavy
  // lines around a border drawn in double lines (named or custom), double lines otherwise.
  const selected = [...(glyphs.ascii === true ? ASCII_SELECTED : border[4] === "═" ? BORDERS.heavy : BORDERS.double)]
  return {
    border: borderKeys(border), selected: borderKeys(selected),
    spinner: [...glyphs.spinner], bar: { on: glyphs.bar[0], off: glyphs.bar[1] }, spark: [...glyphs.spark],
    line: glyphs.line, dash: glyphs.dash, head: glyphs.head, back: glyphs.back, lane: glyphs.lane, packet: glyphs.packet, ellipsis: glyphs.ellipsis,
    slot: { ...glyphs.slot }, logo: glyphs.logo, chart: glyphs.chart, ascii: glyphs.ascii === true,
    ...glyphs.battlements ? { battlements: glyphs.battlements } : {}, ...glyphs.banner ? { banner: [...glyphs.banner] } : {},
  }
}

const ASCII_SELECTED = "####=###"
const borderKeys = (chars) => ({ tl: chars[0], tr: chars[1], bl: chars[2], br: chars[3], h: chars[4], v: chars[5], lt: chars[6], rt: chars[7] })
const borderText = (border) => [border.tl, border.tr, border.bl, border.br, border.h, border.v, border.lt, border.rt].join("")

// The default theme's design (designs/mint.json), resolved: what the views draw in before the theme
// in use is known, when the launch handed over no look of its own.
export const DEFAULT_DESIGN = resolveDesign(JSON.parse(readFileSync(new URL("../designs/mint.json", import.meta.url), "utf8")))

// The design as the terminal draws it (src/font-tier.js glyphTier): the design's variant for the
// tier, then each glyph the terminal lacks replaced by a safe one. Groups (border, spinner frames,
// bar, spark levels, slots, logo) are replaced whole, so their glyphs stay distinct and in one
// style; battlements or banner ends the terminal lacks are left out, and the top edge is drawn
// plain. An ASCII design draws everywhere as it is. Fitted designs are remembered per choice.
const fittedDesigns = new WeakMap()
export function fitDesign(design, choice) {
  if (!design || !choice || design.glyphs.ascii) return design
  const known = fittedDesigns.get(design) ?? new WeakMap()
  fittedDesigns.set(design, known)
  if (!known.has(choice)) known.set(choice, { ...design, glyphs: fitGlyphs(design.tiers?.[choice.tier] ?? design.glyphs, choice) })
  return known.get(choice)
}

const SAFE_SPINNERS = [["◐", "◓", "◑", "◒"], ["|", "/", "-", "\\"]]
const SAFE_BARS = [["■", "□"], ["#", "-"]]
const SAFE_SLOTS = [["█", "▓", "░"], ["■", "▪", "□"], ["#", "+", "."]]
const ASCII_ATOMIC = { line: "=", dash: "-", head: ">", back: "<", lane: "|", packet: "*", ellipsis: "~" }
const BRAILLE_CELLS = Array.from({ length: 256 }, (_, i) => String.fromCharCode(0x2800 + i))
const BLOCK_CHART = [..."▁▂▃▄▅▆▇█"]

function fitGlyphs(glyphs, choice) {
  const fits = (glyph) => [...glyph].every((char) => choice.fits(char))
  const pick = (...candidates) => candidates.find((list) => [list].flat().every(fits))
  const border = pick(borderText(glyphs.border), BORDERS.thin, BORDERS.ascii)
  const kept = border === borderText(glyphs.border) && fits(borderText(glyphs.selected)) ? borderText(glyphs.selected) : undefined
  const selected = kept ?? pick(...[BORDERS.double, BORDERS.heavy].filter((item) => border !== BORDERS.ascii && item !== border), ASCII_SELECTED)
  const bar = pick([glyphs.bar.on, glyphs.bar.off], ...SAFE_BARS)
  const slot = pick([glyphs.slot.busy, glyphs.slot.read, glyphs.slot.free], ...SAFE_SLOTS)
  // One glyph: kept, else its nearest replacement, else the ASCII one.
  const one = (key, ...candidates) => {
    const found = [glyphs[key], ...candidates].find(fits) ?? choice.fit.glyph(glyphs[key])
    return fits(glyphs[key]) || !/^[\x20-\x7e]$/.test(found) ? found : ASCII_ATOMIC[key]
  }
  return {
    border: borderKeys([...border]), selected: borderKeys([...selected]),
    spinner: pick(glyphs.spinner, ...SAFE_SPINNERS), bar: { on: bar[0], off: bar[1] }, spark: pick(glyphs.spark, [...".:-=+*#"]),
    line: one("line"), dash: one("dash", "┄", "╌"), head: one("head"), back: one("back"), lane: one("lane"), packet: one("packet"), ellipsis: one("ellipsis"),
    slot: { busy: slot[0], read: slot[1], free: slot[2] }, logo: pick(glyphs.logo, "//"),
    ...glyphs.battlements && pick(glyphs.battlements) ? { battlements: glyphs.battlements } : {}, ...glyphs.banner && pick(glyphs.banner) ? { banner: glyphs.banner } : {},
    chart: glyphs.chart === "braille" && BRAILLE_CELLS.every(fits) ? "braille" : glyphs.chart !== "ascii" && BLOCK_CHART.every(fits) ? "blocks" : "ascii",
    // Basic and ASCII fonts lack the symbols the screens draw beside the design (marks, arrows), which
    // the screens then spell in ASCII; richer fonts get those that fit through plain() and fit.
    ascii: glyphs.ascii || ["basic", "ascii"].includes(choice.tier), tier: choice.tier, fit: choice.fit,
  }
}

// NurelCode's designs by file name. A file that cannot be read or checked is reported and skipped.
export async function loadDesigns(directory) {
  const found = await loadFolders([directory], checkDesign)
  return { designs: new Map(found.loaded.map((item) => [path.basename(item.file, ".json"), resolveDesign(item.value)])), problems: found.problems }
}

// Avatar files of your own from the avatars/ folders beside your themes, by name; a broken file
// is reported and skipped, like a broken theme.
export async function loadAvatars(dirs) {
  const found = await loadFolders(dirs, checkAvatar)
  return { avatars: new Map(found.loaded.map((item) => [item.value.name, item.value])), problems: found.problems }
}

// Every .json file in dirs, in order: its value where check(value) finds no problems, else a problem
// for the file, its name and message on one clean line. A folder that does not exist holds none, and
// any failure for one file is that file's problem: loading never throws.
export async function loadFolders(dirs, check) {
  const found = (await Promise.all(dirs.map(async (directory) => {
    const names = await readdir(directory).catch((error) => error)
    if (names.code === "ENOENT") return []
    if (!Array.isArray(names)) return [{ file: directory, problems: [`cannot read the folder: ${names.message}`] }]
    return Promise.all(names.filter((name) => name.endsWith(".json")).sort().map((name) => path.join(directory, name)).map((file) => readFile(file, "utf8")
      .then((text) => { const value = JSON.parse(text); return { file, value, problems: check(value) } })
      .catch((error) => ({ file, problems: [`cannot load: ${error.message}`] }))))
  }))).flat()
  return {
    loaded: found.filter((item) => !item.problems.length),
    problems: found.filter((item) => item.problems.length).map((item) => ({ file: oneLine(item.file), message: oneLine(item.problems.join("; ")) })),
  }
}

export function motionOf(design, env = process.env) {
  return env.NURELCODE_MOTION === "off" ? "off" : design.motion
}

// Whether a design's accents flicker in torchlight (src/ui/paint.js torchTone): the design opts in
// with torch, and only full motion flickers; calm and off keep the accent's own color.
export function torchLit(design, env = process.env) {
  return design.torch === true && motionOf(design, env) === "full"
}

export function suggestAscii(env = process.env) {
  return !/utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || "") || env.TERM === "linux"
}
