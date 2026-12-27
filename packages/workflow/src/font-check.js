import { ACTIVITIES, PACKS, avatarFrames } from "./ui/avatars.js"

// The text symbols the screens draw whatever the theme: health and slot marks, arrows, the
// task and note markers and the sidebar's Mission link.
const SYMBOLS = ["●", "○", "✕", "·", "—", "→", "↳", "⤢", "⏎", "▄", "▀"]
const BRAILLE = ["⠁", "⠃", "⠇", "⡇", "⣇", "⣧", "⣷", "⣿"]

// Every character a design draws, grouped by what it is used for. An ASCII design needs no
// check beyond its own glyphs: its screens spell symbols in ASCII.
export function designGlyphs(design) {
  const g = design.glyphs
  const avatars = PACKS.flatMap((pack) => ACTIVITIES.flatMap((activity) => avatarFrames(pack, activity, { ascii: g.ascii, tier: g.tier, fit: g.fit }).frames.flatMap((frame) => [...frame.rows.join("")])))
  return [
    ["borders", [...Object.values(g.border), ...g.battlements ?? "", ...g.banner ?? []]],
    ["spinner", g.spinner],
    ["bars", [g.bar.on, g.bar.off, ...g.spark]],
    ["charts", g.chart === "braille" ? BRAILLE : []],
    ["graph", [g.line, g.dash, g.head, g.back, g.lane, g.packet, g.ellipsis]],
    ["slots", Object.values(g.slot)],
    ["logo", [...g.logo]],
    ["avatars", avatars],
    ["symbols", g.ascii ? [] : SYMBOLS],
  ].map(([name, glyphs]) => [name, [...new Set(glyphs.filter((glyph) => /[^\x20-\x7e]/.test(glyph)))]]).filter(([, glyphs]) => glyphs.length)
}

// How many columns this terminal draws each glyph in: print it at the line start, then ask
// for the cursor position (CSI 6n). A terminal that does not answer within the wait leaves
// the glyph unmeasured. A report carries nothing naming its request, but a terminal answers in
// the order asked: the nth report answers the nth request, so one that comes after its glyph
// timed out is dropped rather than taken as a later glyph's. Raw mode is restored and the probe
// line cleared afterwards.
export async function measureGlyphs(glyphs, { input = process.stdin, output = process.stdout, waitMs = 500 } = {}) {
  if (!input.isTTY || !output.isTTY) return new Map()
  const widths = new Map()
  const pending = { buffer: "", answered: 0, waiting: new Map() }
  const listen = (chunk) => {
    pending.buffer += chunk.toString("latin1")
    const reports = [...pending.buffer.matchAll(/\x1b\[\d+;(\d+)R/g)]
    if (!reports.length) return
    pending.buffer = pending.buffer.slice(reports.at(-1).index + reports.at(-1)[0].length)
    reports.forEach((report) => {
      pending.waiting.get(pending.answered)?.(Number(report[1]))
      pending.waiting.delete(pending.answered)
      pending.answered += 1
    })
  }
  input.setRawMode(true)
  input.on("data", listen)
  input.resume()
  try {
    for (const [asked, glyph] of glyphs.entries()) {
      const column = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pending.waiting.delete(asked)
          resolve(undefined)
        }, waitMs)
        pending.waiting.set(asked, (value) => { clearTimeout(timer); resolve(value) })
        output.write(`\r${glyph}\x1b[6n`)
      })
      widths.set(glyph, column === undefined ? undefined : column - 1)
    }
  } finally {
    output.write("\r\x1b[2K")
    input.off("data", listen)
    input.setRawMode(false)
    input.pause()
  }
  return widths
}

// The test card for the theme named current, and what to do about it. Never changes the terminal: it
// only advises.
export function fontReport(themes, current, widths) {
  const groups = designGlyphs(themes.get(current).design)
  if (!groups.length) return `Theme ${current} uses only ASCII characters; it lines up in every terminal.\n`
  const wide = (glyphs) => glyphs.filter((glyph) => widths.get(glyph) !== undefined && widths.get(glyph) !== 1)
  // Each row of glyphs sits above a row of dots with the same bars: a glyph drawn wider than
  // one column pushes its row's later bars out of line with the dots.
  const card = groups.flatMap(([name, glyphs]) => Array.from({ length: Math.ceil(glyphs.length / 16) }, (_, i) => glyphs.slice(i * 16, i * 16 + 16))
    .flatMap((row, i) => [`  ${(i ? "" : name).padEnd(9)}|${row.join("|")}|`, `  ${"".padEnd(9)}|${row.map(() => ".").join("|")}|`]))
  const lines = [`Theme ${current}: in each pair of rows the bars should line up.`, "", ...card, ""]
  if (!groups.some(([, glyphs]) => glyphs.some((glyph) => widths.get(glyph) !== undefined)))
    return [...lines, "This terminal did not report glyph widths, so check the bars by eye.", ...advice()].join("\n") + "\n"
  const bad = groups.flatMap(([name, glyphs]) => wide(glyphs).map((glyph) => `${name} ${glyph} (${widths.get(glyph)} columns)`))
  if (!bad.length) return [...lines, `Every glyph of ${current} draws one column here; the screens line up.`].join("\n") + "\n"
  const fitting = [...themes.values()].filter((theme) => designGlyphs(theme.design).every(([, glyphs]) => glyphs.every((glyph) => widths.get(glyph) === 1))).map((theme) => theme.name)
  return [...lines, `${bad.length} glyph${bad.length === 1 ? "" : "s"} of ${current} draw wider than one column here, which shifts the screens:`, ...bad.map((item) => `  ${item}`), "",
    `Themes that line up in this terminal: ${fitting.join(", ")} (nurelcode theme set THEME).`, ...advice()].join("\n") + "\n"
}

function advice() {
  return ["A font with box, block and braille characters draws every theme: Menlo and SF Mono come with macOS; JetBrains Mono and Iosevka are free.",
    "NurelCode never changes your terminal settings."]
}
