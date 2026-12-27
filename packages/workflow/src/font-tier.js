import { fontCoverage, squash } from "./font-cmap.js"
import { suggestAscii } from "./design.js"
import { TERMINAL_NAMES, detectTerminalFont, terminalFont } from "./terminal-font.js"
import { asciiText } from "./ui/cells.js"
import { TIERS, TIER_GLYPHS, fontTier, glyphFitter, inTier, isTier, poorerTier, tierMissing } from "./ui/glyph-tiers.js"

// The glyph tier NurelCode draws in, chosen in this order: the user's choice (NURELCODE_GLYPHS for
// one process, else nurelcode theme glyphs or /themes Glyphs), then what the terminal's font file
// covers, then what a known font family covers, then the terminal's own (the Windows and Linux
// consoles), then a locale that is not UTF-8 (suggestAscii), else box. The result carries fits(char), whether the terminal draws a character itself, and a
// fitter that replaces the rest (src/ui/glyph-tiers.js).

// Families measured for src/ui/glyph-tiers.js, for a font whose file is not on this machine
// (Windows Terminal's fonts from WSL, a font named by a config but not installed). Consolas and
// Lucida Console carry WGL4's box lines like Andale Mono: basic.
const FAMILY_TIERS = {
  menlo: "full", sfmono: "full", sfmonoterminal: "full", dejavusansmono: "full", jetbrainsmono: "full", cascadiamono: "full", cascadiacode: "full",
  hack: "full", firacode: "full", notosansmono: "full", sourcecodepro: "full", meslolgs: "full",
  monaco: "basic", andalemono: "basic", couriernew: "basic", liberationmono: "basic", ubuntumono: "basic", robotomono: "basic",
  inconsolata: "basic", ptmono: "basic", gomono: "basic", consolas: "basic", lucidaconsole: "basic",
}

// With no font to measure: the Windows console's raster and Consolas fonts are basic and the
// Linux console draws little beyond ASCII; a remote or unknown terminal gets box, which most
// terminals' fonts draw.
const TERMINAL_TIERS = { "windows-console": "basic", "linux-console": "ascii" }

// The choice in effect: NURELCODE_GLYPHS (auto or a tier) for this process, else the saved one.
export function glyphChoice(saved, env = process.env) {
  if (env.NURELCODE_GLYPHS === "auto" || isTier(env.NURELCODE_GLYPHS)) return env.NURELCODE_GLYPHS
  return isTier(saved) ? saved : "auto"
}

const choices = new Map()

// The tier for this process and the user's choice, measured once per choice.
export function glyphTier(override, env = process.env) {
  const key = isTier(override) ? override : "auto"
  if (!choices.has(key)) choices.set(key, measure(key, () => terminalFont(), env).catch(() => chooseGlyphTier({ override: key, env })))
  return choices.get(key)
}

// The same, uncached and with every read injectable (src/terminal-font.js detectTerminalFont).
export function detectGlyphTier(override, options = {}) {
  return measure(isTier(override) ? override : "auto", () => detectTerminalFont(options), options.env ?? process.env)
}

async function measure(override, detect, env) {
  const font = await detect()
  const face = font.file ? await fontCoverage(font.file, font.font ?? font.family) : undefined
  return chooseGlyphTier({ override, font: face ? { ...font, family: face.names.typographic ?? face.names.family ?? font.family } : font, coverage: face?.coverage, env })
}

export function chooseGlyphTier({ override, font, coverage, env = process.env }) {
  const draws = (glyph) => {
    const code = glyph.codePointAt(0)
    return font?.draws?.some(([first, last]) => code >= first && code <= last) ?? false
  }
  // measured: what the font file draws, whatever the choice; the report shows it per tier.
  const measured = coverage ? (glyph) => inTier(glyph, "ascii") || coverage.has(glyph) || draws(glyph) : undefined
  const result = (tier, reason, fits) => ({ tier, reason, override: isTier(override) ? override : "auto", font, measured, fits, fit: glyphFitter(fits, spell) })
  if (isTier(override)) return result(override, "your choice", override === "full" ? () => true : (glyph) => inTier(glyph, override))
  const unsure = font?.assumed === true || font?.confidence === "low"
  if (measured && !unsure) return result(fontTier(measured), `what ${font.family ?? "the font"} draws${font.draws ? ` with what ${TERMINAL_NAMES[font.terminal]} draws itself` : ""}`, measured)
  const known = FAMILY_TIERS[familyKey(font?.font ?? font?.family)]
  // A family only assumed (the terminal's default, its settings unread) or named with low
  // confidence does not establish the font in use: it may not lift the tier above box, the
  // tier for a font nothing identifies.
  if (known && unsure && poorerTier(known, "box") !== known)
    return result("box", `${font.family ?? font.font} ${font.assumed ? "is only the terminal's default" : "is not established"}, so no richer than box`, (glyph) => inTier(glyph, "box") || draws(glyph))
  if (known) return result(known, `what ${font.family ?? font.font} is known to draw (its file is not here)`, (glyph) => inTier(glyph, known) || draws(glyph))
  const console = TERMINAL_TIERS[font?.terminal]
  if (console) return result(console, `what ${TERMINAL_NAMES[font.terminal]} draws`, (glyph) => inTier(glyph, console))
  if (suggestAscii(env)) return result("ascii", "a locale that is not UTF-8, with no font to measure", (glyph) => inTier(glyph, "ascii"))
  return result("box", "what most terminals' fonts draw (this font is not known here)", (glyph) => inTier(glyph, "box") || draws(glyph))
}

// The font family without its style: "Menlo-Regular", "MesloLGS NF" and "SF Mono" name Menlo,
// MesloLGS and SF Mono.
function familyKey(name) {
  if (typeof name !== "string") return undefined
  const key = squash(name.split("-")[0].replace(/\s+(NF|Nerd Font.*|for Powerline|Powerline)$/i, ""))
  return Object.hasOwn(FAMILY_TIERS, key) ? key : Object.keys(FAMILY_TIERS).find((family) => key.startsWith(family))
}

const spell = (char) => asciiText(char)

// The diagnostic `nurelcode theme font` prints: the terminal, the font and where it was read,
// what the font covers of each tier, and the tier chosen.
export function glyphReport(result) {
  const font = result.font ?? {}
  const confidence = font.confidence ? `, confidence ${font.confidence}` : ""
  const named = font.family ?? font.font
  const lines = [
    `Terminal:  ${TERMINAL_NAMES[font.terminal] ?? "unknown"}${font.profile ? `, profile "${font.profile}"` : ""}`,
    `Font:      ${named ? `${named}${font.size ? ` ${font.size}` : ""}${font.font && font.family && squash(font.font) !== squash(font.family) ? ` (${font.font})` : ""}` : "unknown"}`,
    `File:      ${font.file ?? (named ? "not found on this machine" : "none")}`,
    `Read from: ${font.source ?? "nothing"}${confidence}`,
    ...(font.draws ? [`Drawn by ${TERMINAL_NAMES[font.terminal]} itself: ${font.draws.map(([first, last]) => `U+${hex(first)}-U+${hex(last)}`).join(", ")}`] : []),
    "",
    "Coverage by tier:",
    ...TIERS.map((tier) => {
      const missing = result.measured ? tierMissing(result.measured, tier) : undefined
      const state = !missing ? "unmeasured" : missing.length ? `lacks ${missing.length} of ${TIER_GLYPHS[tier].length}: ${missing.slice(0, 24).join("")}${missing.length > 24 ? "…" : ""}` : "covered"
      return `  ${tier.padEnd(6)} ${state}`
    }),
    "",
    `Glyphs:    ${result.tier}, from ${result.reason}${result.override === "auto" ? " (auto)" : ""}`,
    result.override === "auto" ? "Change it with nurelcode theme glyphs full|box|basic|ascii, or in /themes > Glyphs." : "nurelcode theme glyphs auto measures the font again.",
  ]
  return `${lines.join("\n")}\n`
}

const hex = (code) => code.toString(16).toUpperCase().padStart(4, "0")
