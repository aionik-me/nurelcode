// Glyph tiers: how rich a set of characters the terminal's font draws, richest first. Art drawn
// for a tier (avatars, designs) uses only that tier's characters, so a font that covers the tier
// draws every cell itself and the terminal never substitutes another font's glyph.
//
// The sets are cumulative and were measured against the fonts terminals use (Menlo, SF Mono,
// Monaco, Andale Mono, Courier New, DejaVu Sans Mono, JetBrains Mono, Cascadia Mono, Hack, Fira
// Code, Noto Sans Mono, Source Code Pro, Ubuntu Mono, Liberation Mono):
// - full: box plus every block element, quadrants included. Menlo, SF Mono, DejaVu, JetBrains,
//   Cascadia, Hack, Fira, Noto and Source Code Pro cover it.
// - box: basic plus every box-drawing line and a core of shapes and arrows. Braille is in no
//   tier: of those fonts only Cascadia has it.
// - basic: Latin-1 plus curly quotes, the bullet and the ellipsis: Andale Mono, Courier New,
//   Monaco, Liberation Mono and Ubuntu Mono stop here.
// - ascii: printable ASCII.
// Richer characters (◆ ◉ ✦ ✱, braille, …) are extras: drawn only where the font has them and
// otherwise replaced through FALLBACKS (glyphFitter), never left for the terminal to substitute.
export const TIERS = ["full", "box", "basic", "ascii"]

export const TIER_LABELS = {
  full: "Full: blocks, quadrants, box lines and shapes",
  box: "Box: box lines and shapes, no blocks",
  basic: "Basic: Latin-1 and a few safe symbols",
  ascii: "ASCII: plain characters only",
}

const chars = (text) => [...text].map((char) => [char.codePointAt(0), char.codePointAt(0)])
const ASCII_RANGES = [[0x20, 0x7e]]
// Latin-1 without the soft hyphen (U+00AD), a format character many good fonts leave out.
const BASIC_RANGES = [...ASCII_RANGES, [0xa0, 0xac], [0xae, 0xff], ...chars("‘’“”•…")]
const BOX_RANGES = [...BASIC_RANGES, [0x2500, 0x257f], ...chars("■□▲▶▼◀○●◊←↑→↓")]
const FULL_RANGES = [...BOX_RANGES, [0x2580, 0x259f]]

// Each tier's characters as [first, last] codepoint ranges.
export const TIER_RANGES = { full: FULL_RANGES, box: BOX_RANGES, basic: BASIC_RANGES, ascii: ASCII_RANGES }

// Every character of a tier, for coverage checks and for the designer's palette.
export const TIER_GLYPHS = Object.fromEntries(TIERS.map((tier) => [tier,
  TIER_RANGES[tier].flatMap(([first, last]) => Array.from({ length: last - first + 1 }, (_, i) => String.fromCodePoint(first + i)))]))

export const isTier = (value) => TIERS.includes(value)

// The poorer of two tiers.
export const poorerTier = (a, b) => TIERS[Math.max(TIERS.indexOf(a), TIERS.indexOf(b))]

export function inTier(glyph, tier) {
  const code = String(glyph).codePointAt(0)
  return TIER_RANGES[tier]?.some(([first, last]) => code >= first && code <= last) ?? false
}

// The poorest tier that has the character; undefined for an extra.
export function tierOf(glyph) {
  return [...TIERS].reverse().find((tier) => inTier(glyph, tier))
}

// The richest tier a font covers completely; has(char) says whether the font draws it.
export function fontTier(has) {
  return TIERS.find((tier) => TIER_GLYPHS[tier].every((glyph) => has(glyph))) ?? "ascii"
}

// What a font lacks of a tier.
export function tierMissing(has, tier) {
  return TIER_GLYPHS[tier].filter((glyph) => !has(glyph))
}

// Box lines by family: heavy, double and rounded lines fall back to light ones, light ones to
// ASCII; dashed lines stay dashed (heavy to light, then - and the broken bar ¦).
const LIGHT = "─│┌┐└┘├┤┬┴┼"
const LINES = [["━┃┏┓┗┛┣┫┳┻╋", LIGHT], ["═║╔╗╚╝╠╣╦╩╬", LIGHT], ["╭╮╰╯", "┌┐└┘"], ["┅┉╍┇┋╏", "┄┈╌┆┊╎"], ["┄┈╌┆┊╎", "---¦¦¦"],
  ["╒╓╕╖╘╙╛╜╞╟╡╢╤╥╧╨╪╫", "┌┌┐┐└└┘┘├├┤┤┬┬┴┴┼┼"], ["╴╵╶╷╸╹╺╻", "─│─│─│─│"], [LIGHT, "-|+++++++++"], ["╱╲╳", "/\\X"]]

// Where a character goes when the font lacks it, in order; each step may fall back in turn,
// and ASCII ends every chain. Every replacement is one cell, like the character it replaces.
export const FALLBACKS = {
  ...Object.fromEntries(LINES.flatMap(([from, to]) => [...from].map((char, i) => [char, [[...to][i]]]))),
  // Shapes
  "◆": ["◊", "●"], "◇": ["◊", "○"], "◈": ["◆", "◊"], "◉": ["●", "@"], "◎": ["○", "@"], "◌": ["○"], "◍": ["○"], "◯": ["○"],
  "◐": ["●"], "◑": ["●"], "◒": ["●"], "◓": ["●"], "◔": ["○"], "◕": ["●"], "◴": ["○"], "◵": ["○"], "◶": ["○"], "◷": ["○"], "◦": ["○"], "●": ["o"], "○": ["o"], "◊": ["*"],
  "■": ["#"], "□": ["o"], "▪": ["■"], "▫": ["□"], "▬": ["■", "="], "▮": ["■"], "▯": ["□"], "▰": ["■"], "▱": ["□"], "▣": ["■"],
  "▲": ["^"], "△": ["▲"], "▴": ["▲"], "▵": ["▲"], "▶": ["►", ">"], "▷": ["▶"], "▸": ["▶"], "▹": ["▶"], "►": [">"],
  "▼": ["v"], "▽": ["▼"], "▾": ["▼"], "▿": ["▼"], "◀": ["◄", "<"], "◁": ["◀"], "◂": ["◀"], "◃": ["◀"], "◄": ["<"],
  "◢": ["╱"], "◣": ["╲"], "◤": ["╱"], "◥": ["╲"],
  "◭": ["▲"], "◮": ["▲"], "◬": ["△"], "◘": ["■"], "▤": ["▣"], "▭": ["□"], "◜": ["╭"], "◝": ["╮"], "◠": ["^"], "◡": ["~"],
  // Blocks, quadrants and eighths
  "█": ["■", "#"], "▀": ["¯"], "▄": ["_"], "▌": ["▐", "|"], "▐": ["|"], "░": ["·"], "▒": [":"], "▓": ["#"], "▔": ["¯"],
  "▁": ["_"], "▂": ["_"], "▃": ["▄", "."], "▅": ["▄", "="], "▆": ["▄", "="], "▇": ["█"], "▉": ["█"], "▊": ["▌"], "▋": ["▌"],
  "▍": ["▌"], "▎": ["▏"], "▏": ["|"], "▕": ["|"], "▖": ["▄", "."], "▗": ["▄", "."], "▘": ["▀", "'"], "▝": ["▀", "'"],
  "▙": ["█"], "▛": ["█"], "▜": ["█"], "▟": ["█"], "▚": ["▒"], "▞": ["▒"],
  // Symbols
  "✦": ["◆", "+"], "✧": ["◇", "+"], "✱": ["*"], "✳": ["+"], "✶": ["✦", "*"], "★": ["*"], "☆": ["*"], "♥": ["●"], "♡": ["○"],
  "✿": ["●"], "❀": ["○"], "☼": ["○"], "✺": ["✦", "*"], "✹": ["✦", "*"],
  "✕": ["×"], "✗": ["×"], "✓": ["v"], "✔": ["✓"], "❖": ["◆"], "⬢": ["●"],
  "↖": ["\\"], "↗": ["/"], "↘": ["\\"], "↙": ["/"], "↳": ["→"], "⤢": ["↗"], "←": ["<"], "→": [">"], "↑": ["^"], "↓": ["v"],
  "≈": ["~"], "∿": ["~"], "≋": ["≈"], "≺": ["<"], "≻": [">"], "⌐": ["¬"], "˘": ["u"], "˙": ["·"], "˚": ["°"],
  "—": ["-"], "–": ["-"], "‘": ["'"], "’": ["'"], "“": ["\""], "”": ["\""], "•": ["·"], "…": ["."], "·": ["."], "×": ["x"],
  "¯": ["-"], "¬": ["-"], "°": ["o"], "¦": ["|"],
}

// Braille dots fall back as one mark whatever the pattern: dense patterns read as a colon.
const brailleFallback = (code) => (code - 0x2800).toString(2).replace(/0/g, "").length > 4 ? ":" : "."

// Replaces every character the terminal would not draw itself: fits(char) says whether it does.
// glyph() keeps one cell; text() may spell a symbol in a few letters (asciiText). Results are
// remembered per character.
export function glyphFitter(fits, spell = () => "?") {
  const memo = new Map()
  const found = (char) => {
    if (!memo.has(char)) memo.set(char, resolve(char, new Set()) ?? null)
    return memo.get(char)
  }
  const resolve = (glyph, seen) => {
    if (fits(glyph)) return glyph
    seen.add(glyph)
    const code = glyph.codePointAt(0)
    const next = FALLBACKS[glyph] ?? (code >= 0x2800 && code <= 0x28ff ? [brailleFallback(code)] : code >= 0x2500 && code <= 0x257f ? ["+"] : [])
    for (const candidate of next) {
      if (seen.has(candidate)) continue
      const found = resolve(candidate, seen)
      if (found) return found
    }
    return undefined
  }
  const glyph = (char) => {
    const spelled = found(char) ?? spell(char)
    return /^[\x20-\x7e]$/.test(spelled) || found(char) ? spelled : "?"
  }
  const text = (value) => String(value).replace(/[^\x20-\x7e\n]/gu, (char) => found(char) ?? spell(char))
  return { fits, glyph, text }
}

// A symbol a screen draws beside the design's glyphs, given the design's glyphs (src/design.js fitDesign):
// the symbol where the terminal draws it, else its ASCII spelling.
export const symbolFor = (glyphs, glyph, ascii) => glyphs.ascii || (glyphs.fit && ![...glyph].every(glyphs.fit.fits)) ? ascii : glyph
