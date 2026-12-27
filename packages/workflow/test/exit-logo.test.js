import { test } from "node:test"
import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { colorMode, exitTeam, renderExitLogo, themeSwatch } from "../src/exit-logo.js"
import { cellWidth } from "../src/ui/cells.js"
import { channels, contrast } from "../src/ui/paint.js"

const themesDir = fileURLToPath(new URL("../themes", import.meta.url))
const names = (await readdir(themesDir)).filter((name) => name.endsWith(".json")).sort()
const themes = await Promise.all(names.map(async (name) => themeSwatch(path.basename(name, ".json"), JSON.parse(await readFile(path.join(themesDir, name), "utf8")))))
const castle = themes.find((theme) => theme.name === "castle-keep")
const session = { title: "Redesign the exit graphic", id: "ses_2f9c1a7b3d4e5f6aAbCdEfGh01" }
const roster = { coordinator: { id: "nurel" }, specialists: [
  { id: "code-review", enabled: true, kind: "agent", role: "reviewer" }, { id: "coder", enabled: true, kind: "agent", role: "coder" },
  { id: "project-check", enabled: true, kind: "check" }, { id: "asleep", enabled: false, kind: "agent", role: "coder" },
  { id: "security", enabled: true, kind: "agent", role: "reviewer" }] }
const team = exitTeam(roster, { "code-review": { color: "#ff00aa" }, security: { avatar: "orb" }, "project-check": { icon: "✓" } })
const strip = (text) => text.replace(/\x1b\[[0-9;]*m/g, "")
const rgb = (color) => channels(color).join(";")

test("each width gets its variant and every line but the full continue command fits", () => {
  for (const columns of [140, 100, 80, 79, 60, 40, 39, 30, 24]) for (const ascii of [false, true]) {
    const output = renderExitLogo({ columns, ascii, themes, active: castle, team, session })
    const lines = strip(output).split("\n")
    for (const line of lines.filter((item) => !item.includes("nurelcode -s")))
      assert.ok(cellWidth(line) <= columns, `${columns}${ascii ? " ascii" : ""}: ${line}`)
    assert.ok(lines.some((line) => line === `  Continue  nurelcode -s ${session.id}`), `${columns}: the command is never cut`)
    const art = lines.join("\n")
    if (ascii) continue
    if (columns >= 80) assert.match(art, /██████╗/)
    if (columns >= 40 && columns < 80) assert.ok(art.includes("█▄ █") && !art.includes("═"), `${columns}: compact`)
    if (columns < 40) assert.ok(!/[█▀▄]/.test(art) && lines.some((line) => /^  \S+ NurelCode$/.test(line)), `${columns}: one line`)
  }
  assert.equal(strip(renderExitLogo({ columns: 30, themes, session })).split("\n").find((line) => line.includes("Session")), "  Session   Redesign the exi…")
})

test("an ASCII design gets printable ASCII only, avatars and titles included", () => {
  for (const columns of [100, 60, 30]) {
    const output = renderExitLogo({ columns, ascii: true, logo: "//", themes, active: castle, team, session: { ...session, title: "Fix — résumé ✓ ★" } })
    assert.match(strip(output), /^[\x20-\x7e\n]*$/, `${columns}`)
    assert.match(strip(output), /Session {3}Fix - r\?sum\? \? \*/)
  }
  assert.match(strip(renderExitLogo({ columns: 100, ascii: true, themes, team, session })), /\|o o\|/)
  assert.match(strip(renderExitLogo({ columns: 30, ascii: true, logo: "◢▲◣", themes, active: castle, session })), /^[\x20-\x7e\n]*$/)
})

test("no color means no escape sequences; color modes follow NO_COLOR, the terminal and COLORTERM", () => {
  for (const columns of [100, 60, 30]) {
    const output = renderExitLogo({ columns, color: false, themes, active: castle, team, session })
    assert.doesNotMatch(output, /\x1b/)
    assert.match(output, /Theme {5}Castle Keep/)
  }
  assert.equal(colorMode({ NO_COLOR: "1", COLORTERM: "truecolor" }, true), false)
  assert.equal(colorMode({ COLORTERM: "truecolor" }, false), false)
  assert.equal(colorMode({ TERM: "dumb", COLORTERM: "truecolor" }, true), false)
  assert.equal(colorMode({ COLORTERM: "truecolor" }, true), "truecolor")
  assert.equal(colorMode({ COLORTERM: "24bit" }, true), "truecolor")
  assert.equal(colorMode({ TERM: "xterm-256color" }, true), "256")
  // An empty NO_COLOR does not turn color off (no-color.org).
  assert.equal(colorMode({ NO_COLOR: "", TERM: "xterm-256color" }, true), "256")
  const fallback = renderExitLogo({ columns: 100, color: "256", themes, active: castle, team, session })
  assert.match(fallback, /\x1b\[0;38;5;\d+m/)
  assert.doesNotMatch(fallback, /;2;\d+;\d+;\d+/)
})

test("theme swatches sample each theme's dark primary and accent", () => {
  assert.equal(themes.length, 18)
  assert.ok(themes.every(Boolean))
  assert.deepEqual([castle.label, castle.primary, castle.accent], ["Castle Keep", "#e8b04a", "#86ade6"])
  const document = { nurelcode: { label: "Split" }, defs: { gold: "#ffcc00" }, theme: { primary: { dark: "gold", light: "#000000" }, accent: "#11223344", text: "primary" } }
  assert.deepEqual(themeSwatch("split", document), { name: "split", label: "Split", primary: "#ffcc00", accent: "#112233", colors: { primary: "#ffcc00", accent: "#112233", text: "#ffcc00" } })
  assert.equal(themeSwatch("ansi", { theme: { primary: 3, accent: "#112233" } }), undefined)
  assert.equal(themeSwatch("bare", { theme: { primary: "#ffffff", accent: "#000000" } }).label, "bare")
})

test("the ribbon shows every theme's exact colors, the wordmark sweeps from NurelCode green and stays legible", () => {
  const output = renderExitLogo({ columns: 100, themes, active: castle, team, session })
  const lines = output.split("\n")
  const ribbon = lines.find((line) => line.includes("▀") && line.includes(";48;2;"))
  for (const theme of themes) assert.ok(ribbon.includes(`38;2;${rgb(theme.primary)};48;2;${rgb(theme.accent)}m▀`), theme.name)
  const marker = lines[lines.indexOf(ribbon) + 1]
  assert.match(marker, new RegExp(`38;2;${rgb(castle.primary)}m▲`))
  // The marker sits under Castle Keep's swatch.
  const swatch = `38;2;${rgb(castle.primary)};48;2;${rgb(castle.accent)}m`
  const from = cellWidth(strip(ribbon.slice(0, ribbon.lastIndexOf("\x1b[", ribbon.indexOf(swatch)))))
  const size = ribbon.slice(ribbon.indexOf(swatch) + swatch.length).match(/^▀+/)[0].length
  const at = cellWidth(strip(marker)) - 1
  assert.ok(at >= from && at < from + size, `${at} in ${from}..${from + size - 1}`)
  const wordmark = lines.slice(1, 7)
  assert.match(wordmark[0], /^  \x1b\[0;38;2;117;230;165m█/)
  const faces = wordmark.flatMap((line) => [...line.matchAll(/38;2;(\d+);(\d+);(\d+)m/g)].map((match) => `#${match.slice(1).map((value) => Number(value).toString(16).padStart(2, "0")).join("")}`))
  assert.ok(faces.length > 50)
  assert.ok(faces.every((color) => contrast(color, "#000000") >= 4.5), "light themes are lifted for a dark terminal")
  assert.ok(new Set(faces).size > 30, "the colors change across the wordmark")
  assert.doesNotMatch(renderExitLogo({ columns: 100, themes, active: { name: "dracula", label: "Dracula" }, session }), /▲/)
})

test("the team lines up as main's eye, coders, agents and helpers in their registry looks; extra members are counted", () => {
  assert.deepEqual(team.map((member) => [member.id, member.pack]), [["nurel", "eye"], ["coder", "bot"], ["code-review", "critter"], ["security", "orb"], ["project-check", "glyph"]])
  assert.deepEqual(team.map((member) => member.color), ["primary", "warning", "#ff00aa", "info", "secondary"])
  assert.deepEqual(exitTeam(undefined), [])
  const output = renderExitLogo({ columns: 100, themes, active: castle, team, session })
  assert.match(strip(output), /▐•····▌ {3}│• •│ {3}\( -\.- \) {3}▐ ● ▌ {3}│✓│/)
  // A registry color is a theme token, resolved in the theme in use, or #rrggbb.
  assert.ok(output.includes(`38;2;${rgb(castle.colors.warning)}m│• •│`))
  assert.ok(output.includes("38;2;255;0;170m( -.- )"))
  const crowd = exitTeam({ coordinator: { id: "nurel" }, specialists: Array.from({ length: 14 }, (_, i) => ({ id: `coder-${i}`, enabled: true, kind: "agent", role: "coder" })) })
  const narrow = strip(renderExitLogo({ columns: 60, themes, team: crowd, session })).split("\n")
  assert.ok(narrow.some((line) => / \+\d+$/.test(line)))
  assert.ok(narrow.every((line) => line.includes("nurelcode -s") || cellWidth(line) <= 60))
})

test("titles never carry terminal control sequences and a missing theme falls back to NurelCode's colors", () => {
  const output = renderExitLogo({ columns: 100, session: { title: "Fix \x1b]52;c;ZXZpbA==\x07clip\x9b2J", id: "ses_1" } })
  assert.doesNotMatch(strip(output), /[\x00-\x09\x0b-\x1f\x7f-\x9f]/)
  assert.match(output, /\x1b\[0;38;2;117;230;165m█/)
  assert.doesNotMatch(strip(output), /Theme/)
})
