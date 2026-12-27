import { test } from "node:test"
import assert from "node:assert/strict"
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { fitDesign, loadDesigns } from "../src/design.js"
import { chooseGlyphTier } from "../src/font-tier.js"
import { THEME_KEYS, checkCustomTheme, checkTheme, loadThemes, pickTheme, readThemeChoice, saveSessionTheme, sessionTheme, resolveTheme, startTheme, themeOptions, themeSource, writeThemeChoice, yourThemeFolders } from "../src/theme.js"
import { contrast, legible, luminance } from "../src/ui/paint.js"
import { TIERS } from "../src/ui/glyph-tiers.js"
import { removeLast } from "./fixtures/remove-last.js"

const shipped = fileURLToPath(new URL("../themes", import.meta.url))
const { designs } = await loadDesigns(fileURLToPath(new URL("../designs", import.meta.url)))
const mint = JSON.parse(await readFile(fileURLToPath(new URL("../designs/mint.json", import.meta.url)), "utf8"))
const paper = JSON.parse(await readFile(path.join(shipped, "paper.json"), "utf8"))
const { themes: builtin } = await loadThemes()

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-theme-"))
  removeLast(t, directory)
  return directory
}

test("every built-in theme loads complete, with a label, a group and one of NurelCode's designs", async () => {
  const { themes, problems } = await loadThemes()
  assert.deepEqual(problems, [])
  assert.ok(themes.size >= 18, `${themes.size} themes`)
  for (const theme of themes.values()) {
    const document = JSON.parse(await readFile(theme.path, "utf8"))
    assert.deepEqual(THEME_KEYS.filter((key) => !Object.hasOwn(document.theme, key)), [], `${theme.name} sets every color`)
    assert.ok(theme.label && theme.label !== theme.name, `${theme.name} has a label of its own`)
    assert.deepEqual(theme.design, designs.get(document.nurelcode.design), `${theme.name} carries the design it names, ${document.nurelcode.design}`)
    assert.equal(theme.runtime, theme.name)
  }
  const adventure = [...themes.values()].filter((theme) => theme.group === "Adventure")
  assert.ok(adventure.length >= 6, "old castles and adventure")
  assert.ok([...themes.values()].filter((theme) => theme.group !== "Adventure").length >= 8, "NurelCode's others, old and new")
  assert.ok([...themes.values()].filter((theme) => theme.tone === "light").length >= 3, "light themes")
  assert.deepEqual(themes.get("castle-keep"), { name: "castle-keep", runtime: "castle-keep", label: "Castle Keep", group: "Adventure", about: "weathered stone, moss and torchlight",
    cast: { main: "knight", coder: "golem", reviewer: "ghost", council: ["sage", "wizard", "flask"] }, tone: "dark", path: path.join(shipped, "castle-keep.json"), design: designs.get("castle") })
  assert.deepEqual(themes.get("dungeon-depths"), { name: "dungeon-depths", runtime: "dungeon-depths", label: "Dungeon Depths", group: "Adventure", about: "torchlit crypt halls, keys and hearts",
    cast: { main: "knight", coder: "slime", reviewer: "skull", council: ["sage", "wizard", "fairy"] }, tone: "dark", path: path.join(shipped, "dungeon-depths.json"), design: designs.get("dungeon") })
  assert.equal(themes.get("paper").tone, "light")
})

test("every built-in theme reads: text 7:1, muted text and every status color 4.5:1, in both modes", async () => {
  for (const theme of builtin.values()) {
    const document = JSON.parse(await readFile(theme.path, "utf8"))
    for (const mode of ["dark", "light"]) {
      const colors = resolveTheme(document, mode)
      const ratio = (key) => contrast(colors[key], colors.background)
      assert.ok(ratio("text") >= 7, `${theme.name} ${mode} text ${ratio("text").toFixed(1)}`)
      for (const key of ["textMuted", "primary", "secondary", "accent", "error", "warning", "success", "info"])
        assert.ok(ratio(key) >= 4.5, `${theme.name} ${mode} ${key} ${ratio(key).toFixed(1)}`)
      assert.ok(contrast(colors.selectedListItemText, colors.primary) >= 4.5, `${theme.name} ${mode}: a selected row reads on the primary color`)
      assert.ok(ratio("border") >= 1.5, `${theme.name} ${mode}: borders show`)
    }
  }
})

// The runtime draws status and body text on the page, on panels (sidebar, dialogs), on elements
// (the prompt, a hovered or selected row) and in menus, so each color must read on all four.
test("every built-in theme's text, accent and status colors read at 4.5:1 on every ground they are drawn on, in both modes", async () => {
  const failures = []
  for (const theme of builtin.values()) {
    const document = JSON.parse(await readFile(theme.path, "utf8"))
    for (const mode of ["dark", "light"]) {
      const colors = resolveTheme(document, mode)
      for (const ground of ["background", "backgroundPanel", "backgroundElement", "backgroundMenu"])
        for (const key of ["primary", "secondary", "accent", "success", "warning", "error", "info", "text", "textMuted"]) {
          const ratio = contrast(colors[key], colors[ground])
          if (ratio < 4.5) failures.push(`${theme.name} ${mode}: ${key} ${colors[key]} on ${ground} ${colors[ground]} is ${ratio.toFixed(2)}:1`)
        }
    }
  }
  assert.deepEqual(failures, [])
})

// The rest of what the runtime draws in a theme's colors: markdown, code and a diff's text on every
// ground (the chat, panels, the prompt and menus), a diff's lines and their numbers on the diff's own
// grounds, the focused border at WCAG's 3:1 for a control's edge and the plain border at 1.5:1.
test("every built-in theme's markdown, code and diff colors read at 4.5:1 where they are drawn, and its borders show, in both modes", async () => {
  const text = THEME_KEYS.filter((key) => /^(markdown|syntax|diff)/.test(key) && !/Bg$|^markdownHorizontalRule$/.test(key))
  const grounds = ["background", "backgroundPanel", "backgroundElement", "backgroundMenu"]
  const pairs = [...text.flatMap((key) => grounds.map((ground) => [key, ground, 4.5])),
    ...[["diffAdded", "diffAddedBg"], ["diffHighlightAdded", "diffAddedBg"], ["text", "diffAddedBg"], ["diffRemoved", "diffRemovedBg"], ["diffHighlightRemoved", "diffRemovedBg"], ["text", "diffRemovedBg"],
      ["diffContext", "diffContextBg"], ["text", "diffContextBg"], ["diffLineNumber", "diffAddedLineNumberBg"], ["diffLineNumber", "diffRemovedLineNumberBg"]].map(([key, ground]) => [key, ground, 4.5]),
    ...grounds.slice(0, 3).map((ground) => ["borderActive", ground, 3]), ...grounds.slice(0, 2).map((ground) => ["border", ground, 1.5])]
  const failures = []
  for (const theme of builtin.values()) {
    const document = JSON.parse(await readFile(theme.path, "utf8"))
    for (const mode of ["dark", "light"]) {
      const colors = resolveTheme(document, mode)
      for (const [key, ground, ratio] of pairs)
        if (contrast(colors[key], colors[ground]) < ratio) failures.push(`${theme.name} ${mode}: ${key} ${colors[key]} on ${ground} ${colors[ground]} is ${contrast(colors[key], colors[ground]).toFixed(2)}:1, under ${ratio}:1`)
    }
  }
  assert.deepEqual(failures, [])
})

// A theme is one palette, the same in both modes and named dark or light by its background; NurelCode's
// own alone adds a variant for the other mode, and each of its palettes has that mode's tone.
test("every built-in theme is one palette in both modes, but NurelCode's own, whose light palette is light", async () => {
  const variants = []
  for (const theme of builtin.values()) {
    const document = JSON.parse(await readFile(theme.path, "utf8"))
    const [dark, light] = ["dark", "light"].map((mode) => resolveTheme(document, mode))
    if (THEME_KEYS.every((key) => dark[key] === light[key])) continue
    variants.push(theme.name)
    assert.ok(luminance(dark.background) < 0.4 && luminance(light.background) > 0.4, `${theme.name}: a dark palette for dark mode and a light one for light mode`)
    assert.equal(theme.tone, "dark", `${theme.name} is listed by its dark palette`)
  }
  assert.deepEqual(variants, ["nurelcode"])
})

// Two themes look alike when their grounds, text and accents sit close together: the mean CIELAB
// distance (ΔE*ab) over the colors a screen is mostly drawn in. Castle Keep and Dungeon Depths once
// stood 11.7 apart, both torch-gold on grey stone; every pair stands 15 or more apart now.
test("no two built-in themes look alike: their main colors stand apart by 15 ΔE on average", async () => {
  const keys = ["background", "backgroundPanel", "backgroundElement", "text", "textMuted", "primary", "secondary", "accent", "error", "warning", "success", "info", "border", "borderActive"]
  const palettes = await Promise.all([...builtin.values()].map(async (theme) => [theme.name, resolveTheme(JSON.parse(await readFile(theme.path, "utf8")), "dark")]))
  const close = palettes.flatMap(([a, one], i) => palettes.slice(i + 1).map(([b, other]) => [a, b, keys.reduce((sum, key) => sum + labDistance(one[key], other[key]), 0) / keys.length]))
    .filter(([, , distance]) => distance < 15).map(([a, b, distance]) => `${a} and ${b}: ${distance.toFixed(1)}`)
  assert.deepEqual(close, [])
})

// CIE76 distance between two #rrggbb colors, through CIELAB under D65.
function labDistance(a, b) {
  const lab = (hex) => {
    const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    const [x, y, z] = [(0.4124 * r + 0.3576 * g + 0.1805 * bl) / 0.95047, 0.2126 * r + 0.7152 * g + 0.0722 * bl, (0.0193 * r + 0.1192 * g + 0.9505 * bl) / 1.08883]
      .map((t) => t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116)
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)]
  }
  const [one, other] = [lab(a), lab(b)]
  return Math.hypot(...one.map((value, i) => value - other[i]))
}

test("every built-in theme draws a design of its own, in every glyph tier", () => {
  const themes = [...builtin.values()]
  assert.equal(new Set(themes.map((theme) => theme.design)).size, themes.length, "no two themes share a design")
  for (const tier of TIERS) {
    const looks = themes.map((theme) => fitDesign(theme.design, chooseGlyphTier({ override: tier, env: { LANG: "C.UTF-8" } })).glyphs)
      .map((glyphs) => [Object.values(glyphs.border).join(""), glyphs.spinner.join(""), glyphs.bar.on + glyphs.bar.off, Object.values(glyphs.slot).join(""), glyphs.logo].join(" "))
    const shared = themes.filter((_, i) => looks.indexOf(looks[i]) !== i).map((theme) => theme.name)
    assert.deepEqual(shared, [], `${tier}: ${themes.map((theme, i) => `${theme.name} ${looks[i]}`).join(" / ")}`)
  }
})

test("agent colors stay legible on every built-in theme, light or dark", async () => {
  // Registry colors made for dark themes, and dark ones a light theme would want.
  const registry = ["#a6f5c5", "#ffd98a", "#f5ecff", "#1b2a6b", "#3a0f22"]
  for (const theme of builtin.values()) {
    const colors = resolveTheme(JSON.parse(await readFile(theme.path, "utf8")), "dark")
    for (const color of [...registry, ...["primary", "secondary", "accent", "success", "warning", "error", "info"].map((key) => colors[key])])
      assert.ok(contrast(legible(color, colors.background, colors.text), colors.background) >= 3, `${theme.name}: ${color}`)
  }
})

test("theme checks name the problem: missing colors, broken references, labels", () => {
  assert.deepEqual(checkTheme(paper), [])
  assert.deepEqual(checkTheme(null), ["a theme must be a JSON object with a theme object"])
  assert.deepEqual(checkTheme({ defs: {} }), ["a theme must be a JSON object with a theme object"])
  const missing = structuredClone(paper)
  delete missing.theme.diffAdded
  delete missing.theme.syntaxType
  assert.match(checkTheme(missing).join("\n"), /missing diffAdded, syntaxType/)
  const unknown = structuredClone(paper)
  unknown.theme.primary = { dark: "nowhere", light: "primary" }
  assert.match(checkTheme(unknown).join("\n"), /primary must be #rrggbb/)
  const circular = structuredClone(paper)
  circular.defs.loop = "again"
  circular.defs.again = "loop"
  circular.theme.accent = "loop"
  assert.match(checkTheme(circular).join("\n"), /accent must be/)
  const proto = structuredClone(paper)
  proto.theme.info = "constructor"
  assert.match(checkTheme(proto).join("\n"), /info must be/, "an inherited name is not a reference")
  const label = structuredClone(paper)
  label.nurelcode.label = "a\u001b[31mb"
  label.nurelcode.design = "Bad Design"
  assert.match(checkTheme(label).join("\n"), /nurelcode\.label[\s\S]*nurelcode\.design must be a design name/)
  const plain = { defs: {}, theme: Object.fromEntries(THEME_KEYS.map((key) => [key, key === "background" ? "transparent" : 244])) }
  assert.deepEqual(checkTheme(plain), [], "ANSI numbers, transparency and no nurelcode block are fine")
})

test("a theme's cast names known packs: three different ones for the roles, and a council that looks like none of them", () => {
  const cast = (value) => checkTheme({ ...structuredClone(paper), nurelcode: { ...paper.nurelcode, cast: value } })
  assert.deepEqual(cast({ main: "knight", coder: "golem", reviewer: "ghost", council: ["sage", "wizard", "flask"] }), [])
  assert.deepEqual(cast({ main: "dragon" }), [], "every key is optional")
  assert.deepEqual(cast({ council: ["sage", "lamp"] }), [], "a pack replaced since reads as the one in its place")
  assert.deepEqual(cast("knight"), ["nurelcode.cast must be an object"])
  assert.match(cast({ main: "unicorn" }).join("\n"), /nurelcode\.cast\.main must be one of eye, bot/)
  assert.match(cast({ reviewer: "sage" }).join("\n"), /nurelcode\.cast\.reviewer must be one of/, "the council's packs are the council's own")
  assert.match(cast({ hero: "knight" }).join("\n"), /nurelcode\.cast\.hero is not main, coder, reviewer or council/)
  assert.match(cast({ main: "knight", coder: "knight" }).join("\n"), /three different packs/)
  assert.match(cast({ coder: "eye" }).join("\n"), /three different packs/, "an unnamed role keeps its own pack, which counts")
  assert.match(cast({ council: ["sage", "sage"] }).join("\n"), /must not repeat a pack/)
  assert.match(cast({ main: "knight", council: ["knight", "flask"] }).join("\n"), /must not wear main's, a coder's or a reviewer's pack/)
  assert.match(cast({ council: ["bot"] }).join("\n"), /must not wear/, "nor a default role pack")
  assert.match(cast({ council: [] }).join("\n"), /cast\.council must list 1-8/)
  assert.match(cast({ council: ["eye"] }).join("\n"), /cast\.council must list 1-8/)
})

test("every built-in theme casts its whole team: each role in its own pack, and a council in packs none of them wears", () => {
  const themes = builtin
  for (const theme of themes.values()) {
    const roles = [theme.cast.main, theme.cast.coder, theme.cast.reviewer]
    assert.equal(new Set(roles).size, 3, theme.name)
    assert.ok(theme.cast.council?.length >= 3, `${theme.name} seats a council`)
    assert.deepEqual(theme.cast.council.filter((pack) => roles.includes(pack)), [], `${theme.name}'s council looks like none of its roles`)
  }
  assert.deepEqual(themes.get("nurelcode").cast, { main: "eye", coder: "bot", reviewer: "critter", council: ["sage", "gear", "flask"] }, "NurelCode's own casts the default packs")
  assert.deepEqual([themes.get("neon-arcade").cast.main, themes.get("neon-arcade").cast.coder], ["chomper", "ghost"])
})

test("a broken theme file is reported and skipped; the others load", async (t) => {
  const directory = await temporary(t)
  await writeFile(path.join(directory, "good.json"), JSON.stringify(paper))
  await writeFile(path.join(directory, "broken.json"), "{")
  await writeFile(path.join(directory, "Bad Name.json"), JSON.stringify(paper))
  await writeFile(path.join(directory, "short.json"), JSON.stringify({ theme: { primary: "#ffffff" } }))
  await writeFile(path.join(directory, "lost.json"), JSON.stringify({ ...paper, nurelcode: { ...paper.nurelcode, design: "gone" } }))
  await writeFile(path.join(directory, "evil\u001b[2J.json"), "\u001b]0;pwned\u0007")
  const { themes, problems } = await loadThemes({ directory })
  assert.deepEqual([...themes.keys()], ["good"])
  assert.equal(themes.get("good").label, "Paper")
  assert.equal(problems.length, 5)
  assert.match(problems.find((item) => item.file.endsWith("lost.json")).message, /nurelcode\.design names no design of NurelCode's: gone/)
  assert.doesNotMatch(JSON.stringify(problems), /\\u001b|\\u0007/, "file names and messages are one clean line")
  assert.deepEqual((await loadThemes({ directory: path.join(directory, "missing") })).themes.size, 0)
})

test("your themes join NurelCode's: their colors from a document, a theme's name or NurelCode's own, and a design of NurelCode's or their own", async (t) => {
  const directory = await temporary(t)
  const document = { defs: {}, theme: { background: "#fdfdfd", text: "#111111" }, nurelcode: { cast: { main: "dragon", coder: "slime" } } }
  const write = (name, value) => writeFile(path.join(directory, `${name}.json`), JSON.stringify(value))
  await write("mine", { ...mint, name: "mine", label: "Mine", theme: document })
  await write("vampire", { name: "vampire", label: "Vampire", theme: "dracula", design: "castle" })
  await write("plain", { name: "plain", label: "Plain", design: "rune" })
  await write("sheet", { name: "sheet", label: "Sheet", theme: "paper", design: "castle" })
  await write("default", { name: "default", label: "Default", theme: "runtime", design: "mint" })
  const { themes, problems } = await loadThemes({ userDirs: [directory] })
  assert.deepEqual(problems, [])
  assert.deepEqual(themes.get("mine"), { name: "mine", label: "Mine", group: "Yours", about: "", cast: { main: "dragon", coder: "slime" }, runtime: "nurelcode-mine", tone: "light", document,
    design: designs.get("mint") }, "a design of its own, resolved as NurelCode's are")
  assert.deepEqual(themes.get("vampire"), { name: "vampire", label: "Vampire", group: "Yours", about: "", runtime: "dracula", design: designs.get("castle") }, "the runtime's dracula, in the castle's design")
  assert.deepEqual([themes.get("plain").runtime, themes.get("plain").path, themes.get("plain").tone, themes.get("plain").design], ["nurelcode", path.join(shipped, "nurelcode.json"), "dark", designs.get("rune")])
  assert.deepEqual([themes.get("sheet").runtime, themes.get("sheet").path, themes.get("sheet").tone, themes.get("sheet").cast], ["paper", path.join(shipped, "paper.json"), "light", undefined], "a NurelCode theme's colors, not its cast")
  assert.equal(themes.get("default").runtime, "opencode", "the runtime's own default is named runtime")
  assert.equal(themes.get("castle-keep").group, "Adventure")
  assert.ok(!themes.has("dracula") && !themes.has("runtime") && !themes.has("nord"), "the runtime's built-in themes are not offered on their own")
  assert.equal(builtin.size + 5, themes.size)
  const options = themeOptions(themes)
  assert.doesNotMatch(JSON.stringify(options.map((option) => [option.title, option.category, option.description])), /opencode/i)
})

test("a theme of yours naming a pack replaced since loads with the pack in its place", async (t) => {
  const directory = await temporary(t)
  const document = { defs: {}, theme: { background: "#fdfdfd", text: "#111111" }, nurelcode: { cast: { main: "dragon", council: ["sage", "lamp"] } } }
  await writeFile(path.join(directory, "old.json"), JSON.stringify({ ...mint, name: "old", label: "Old", theme: document }))
  const { themes, problems } = await loadThemes({ userDirs: [directory] })
  assert.deepEqual(problems, [])
  assert.deepEqual(themes.get("old").cast, { main: "dragon", council: ["sage", "flask"] }, "the inventor's lamp is the flask now")
})

test("a theme of yours replaces NurelCode's of the same name; a broken one is reported, never fatal", async (t) => {
  const directory = await temporary(t)
  await writeFile(path.join(directory, "paper.json"), JSON.stringify({ name: "paper", label: "My paper", design: "castle" }))
  await writeFile(path.join(directory, "broken.json"), "{ not json")
  await writeFile(path.join(directory, "bad.json"), JSON.stringify({ ...mint, name: "bad", label: "Bad", motion: "fast" }))
  const { themes, problems } = await loadThemes({ userDirs: [directory, path.join(directory, "missing")] })
  assert.deepEqual([themes.get("paper").label, themes.get("paper").group, themes.get("paper").design], ["My paper", "Yours", designs.get("castle")])
  assert.deepEqual(problems.map((item) => path.basename(item.file)).sort(), ["bad.json", "broken.json"])
  assert.ok(!themes.has("bad"))
})

test("your themes are read from themes/ beside your config and in the project, and from skins/, where they were kept before", async (t) => {
  assert.deepEqual(yourThemeFolders("/cfg/nurelcode", "/work"), ["/cfg/nurelcode/skins", "/cfg/nurelcode/themes", "/work/.nurel/skins", "/work/.nurel/themes"])
  assert.deepEqual(yourThemeFolders("/cfg/nurelcode"), ["/cfg/nurelcode/skins", "/cfg/nurelcode/themes"])
  const config = await temporary(t)
  await mkdir(path.join(config, "skins"))
  await mkdir(path.join(config, "themes"))
  // A file made before themes were the whole look: a skin's name, label, glyphs, motion and colors.
  await writeFile(path.join(config, "skins", "old.json"), JSON.stringify({ ...mint, name: "old", label: "Old", theme: "dracula" }))
  await writeFile(path.join(config, "skins", "both.json"), JSON.stringify({ ...mint, name: "both", label: "Before" }))
  await writeFile(path.join(config, "themes", "both.json"), JSON.stringify({ name: "both", label: "Now", design: "tide" }))
  const { themes, problems } = await loadThemes({ userDirs: yourThemeFolders(config) })
  assert.deepEqual(problems, [])
  assert.deepEqual([themes.get("old").label, themes.get("old").runtime, themes.get("old").design], ["Old", "dracula", designs.get("mint")])
  assert.equal(themes.get("both").label, "Now", "themes/ wins over skins/")
})

test("a theme file of yours names its colors and design, or carries a design of its own, and each problem is named", () => {
  const own = { ...mint, name: "mine", label: "Mine" }
  assert.deepEqual(checkCustomTheme(own, designs), [])
  assert.deepEqual(checkCustomTheme({ name: "mine", label: "Mine", design: "castle", theme: "dracula" }, designs), [])
  assert.deepEqual(checkCustomTheme(null, designs), ["a theme must be a JSON object"])
  assert.deepEqual(checkCustomTheme({ name: "mine", label: "Mine", design: "nope" }, designs), [`design must be one of ${[...designs.keys()].join(", ")}`])
  assert.deepEqual(checkCustomTheme({ name: "mine", label: "Mine", design: "constructor" }, designs).length, 1, "an inherited name is not a design")
  const named = ["design names one of NurelCode's designs: leave out glyphs, motion, torch and finish, or design"]
  assert.deepEqual(checkCustomTheme({ ...own, design: "castle" }, designs), named)
  assert.deepEqual(checkCustomTheme({ name: "mine", label: "Mine", design: "castle", torch: false }, designs), named, "a named design brings its own torchlight")
  assert.deepEqual(checkCustomTheme({ name: "mine", label: "Mine", design: "castle", finish: "parchment" }, designs), named, "and its own finish")
  assert.deepEqual(checkCustomTheme({ ...own, torch: true, finish: "stone" }, designs), [], "a design of its own may light torches and choose its pages' finish")
  assert.deepEqual(checkCustomTheme({ ...own, torch: "yes" }, designs), ["torch must be true or false"])
  assert.deepEqual(checkCustomTheme({ ...own, finish: "marble" }, designs), ["finish must be stone, parchment, crt, neon"])
  assert.match(checkCustomTheme({ name: "mine", label: "Mine" }, designs).join("\n"), /motion must be[\s\S]*glyphs must be an object/, "without a design it needs its own")
  assert.match(checkCustomTheme({ ...own, label: "a\u001b[31mb" }, designs).join("\n"), /label/)
  assert.match(checkCustomTheme({ ...own, name: "Bad Name" }, designs).join("\n"), /name must be lowercase/)
  assert.match(checkCustomTheme({ ...own, theme: "a".repeat(65) }, designs).join("\n"), /theme must be a theme name or a theme document/)
  const document = { theme: { background: "#000000", text: "#ffffff" }, nurelcode: { cast: { main: "dragon", council: ["dragon"] } } }
  assert.match(checkCustomTheme({ ...own, theme: document }, designs).join("\n"), /theme\.nurelcode\.cast\.council must not wear/)
})

test("a saved name picks its theme, design and all; a theme that is gone gives way to NurelCode's", () => {
  assert.equal(pickTheme("castle-keep", builtin), builtin.get("castle-keep"))
  assert.deepEqual(pickTheme("castle-keep", builtin).design, designs.get("castle"))
  assert.equal(pickTheme("dracula", builtin).name, "nurelcode", "a runtime built-in theme saved before gives way to NurelCode")
  assert.equal(pickTheme("gone", builtin).name, "nurelcode")
  assert.equal(pickTheme(undefined, builtin).name, "nurelcode")
  assert.deepEqual(pickTheme(undefined, builtin).design, designs.get("mint"))
})

test("a UI starts in the theme its process asks for, else the saved one, and says once why an asked theme is not shown", () => {
  assert.deepEqual(startTheme(builtin, "paper", {}), { theme: builtin.get("paper") }, "nothing asked: the saved theme, with nothing to say")
  assert.deepEqual(startTheme(builtin, "paper", { NURELCODE_THEME: "castle-keep" }), { theme: builtin.get("castle-keep") }, "the asked theme wins over the saved one")
  assert.deepEqual(startTheme(builtin, "paper", { NURELCODE_THEME: "gone" }),
    { theme: builtin.get("paper"), note: "Your theme gone is not on this machine, so this session shows Paper. /themes changes it." })
  assert.equal(startTheme(builtin, undefined, { NURELCODE_THEME: "gone" }).theme.name, "nurelcode", "then NurelCode's own")
  assert.equal(startTheme(builtin, "paper", { NURELCODE_THEME: "\x1b[2J" }).note, "The theme asked for is not on this machine, so this session shows Paper. /themes changes it.",
    "a value that is no theme name is never repeated to the terminal")
})

test("the Themes list is grouped: adventure, NurelCode's others, then yours", async (t) => {
  const directory = await temporary(t)
  await writeFile(path.join(directory, "mine.json"), JSON.stringify({ ...mint, name: "mine", label: "Mine", theme: { defs: {}, theme: { background: "#000000" } } }))
  const options = themeOptions((await loadThemes({ userDirs: [directory] })).themes)
  const groups = [...new Set(options.map((option) => option.category))]
  assert.deepEqual(groups, ["Adventure", "NurelCode", "Yours"])
  assert.equal(options.findLastIndex((option) => option.category === "Adventure") + 1, options.findIndex((option) => option.category === "NurelCode"), "each group in one run")
  const adventure = options.filter((option) => option.category === "Adventure").map((option) => option.title)
  assert.deepEqual(adventure, [...adventure].sort((a, b) => a.localeCompare(b)))
  assert.deepEqual(options.find((option) => option.value === "castle-keep"), { title: "Castle Keep", value: "castle-keep", category: "Adventure",
    description: "dark · weathered stone, moss and torchlight" })
  assert.deepEqual(options.find((option) => option.value === "dungeon-depths"), { title: "Dungeon Depths", value: "dungeon-depths", category: "Adventure",
    description: "dark · torchlit crypt halls, keys and hearts" })
  assert.deepEqual(adventure, ["Castle Keep", "Dune Fortress", "Dungeon Depths", "Ember Peak", "Lost Woods", "Parchment Map", "Rune Slate", "Sky Temple", "Tide Temple"])
  assert.deepEqual(options.find((option) => option.value === "mine"), { title: "Mine", value: "mine", category: "Yours", description: "dark" })
  assert.equal(options.find((option) => option.value === "runtime"), undefined, "no runtime built-in themes")
})

test("the Themes list puts the real current theme first, with every catalogue choice present once", async (t) => {
  const directory = await temporary(t)
  await writeFile(path.join(directory, "mine.json"), JSON.stringify({ name: "mine", label: "NurelCode", design: "mint" }))
  const { themes } = await loadThemes({ userDirs: [directory] })
  const catalogue = themeOptions(themes)
  for (const theme of themes.values()) {
    const options = themeOptions(themes, theme.name)
    assert.deepEqual(options[0], { ...catalogue.find((option) => option.value === theme.name), category: "Current theme" }, theme.name)
    assert.equal(options.length, themes.size)
    assert.equal(new Set(options.map((option) => option.value)).size, themes.size)
    assert.deepEqual(options.slice(1), catalogue.filter((option) => option.value !== theme.name), "the remaining catalogue keeps its groups and order")
  }
  assert.deepEqual(themeOptions(themes), catalogue, "opening a picker does not move the CLI catalogue or mutate a theme's group")
})

test("the Themes list invents no current row for an unavailable theme or an empty catalogue", () => {
  assert.deepEqual(themeOptions(builtin, "gone"), themeOptions(builtin))
  assert.deepEqual(themeOptions(new Map(), "nurelcode"), [])
})

test("a theme installs from NurelCode's file, from the cache for a document of yours, or needs no install", async (t) => {
  const cache = await temporary(t)
  const directory = await temporary(t)
  const document = { defs: {}, theme: { primary: { dark: "#ffffff", light: "#000000" } } }
  await writeFile(path.join(directory, "custom.json"), JSON.stringify({ name: "custom", label: "Custom", design: "mint", theme: document }))
  await writeFile(path.join(directory, "vampire.json"), JSON.stringify({ name: "vampire", label: "Vampire", design: "mint", theme: "dracula" }))
  const { themes } = await loadThemes({ userDirs: [directory] })
  assert.deepEqual(await themeSource(themes.get("synthwave"), { cacheDir: cache }), { name: "synthwave", path: path.join(shipped, "synthwave.json") })
  assert.deepEqual(await themeSource(themes.get("vampire"), { cacheDir: cache }), { name: "dracula" }, "a runtime theme needs no install")
  const source = await themeSource(themes.get("custom"), { cacheDir: cache })
  assert.deepEqual(source, { name: "nurelcode-custom", path: path.join(cache, "nurelcode-custom.json") })
  assert.deepEqual(JSON.parse(await readFile(source.path, "utf8")), document)
})

test("a planted symlink in the theme cache is replaced, not followed", async (t) => {
  const cache = await temporary(t)
  const outside = path.join(await temporary(t), "outside.txt")
  await writeFile(outside, "keep")
  await symlink(outside, path.join(cache, "nurelcode-custom.json"))
  const document = { defs: {}, theme: { primary: { dark: "#fff", light: "#000" } } }
  const source = await themeSource({ name: "custom", runtime: "nurelcode-custom", document }, { cacheDir: cache })
  assert.equal(await readFile(outside, "utf8"), "keep")
  assert.deepEqual(JSON.parse(await readFile(source.path, "utf8")), document)
  assert.equal((await lstat(cache)).mode & 0o777, 0o700)
})

test("the theme choice round-trips through a private file, and bad names or files give nothing", async (t) => {
  const directory = path.join(await temporary(t), "nested", "nurelcode")
  assert.equal(readThemeChoice(directory), undefined)
  await writeThemeChoice(directory, { theme: "castle-keep" })
  assert.deepEqual(readThemeChoice(directory), { theme: "castle-keep" })
  assert.deepEqual(JSON.parse(await readFile(path.join(directory, "theme.json"), "utf8")), { theme: "castle-keep" })
  assert.equal((await lstat(path.join(directory, "theme.json"))).mode & 0o777, 0o600)
  for (const theme of ["Bad Name", "", "../up", "a".repeat(65), undefined]) await assert.rejects(writeThemeChoice(directory, { theme }), /theme name/)
  await assert.rejects(writeThemeChoice(directory, "synthwave"), /theme name/)
  assert.deepEqual(readThemeChoice(directory), { theme: "castle-keep" }, "a refused write changes nothing")
  for (const text of ["not json", "[]", "null", '{"theme":"Bad Name"}', '{"theme":3}']) {
    await writeFile(path.join(directory, "theme.json"), text)
    assert.equal(readThemeChoice(directory), undefined, text)
  }
})

test("choosing glyphs keeps the saved theme, not the one in use (a fallback, or NURELCODE_THEME from nurelcode remote)", async (t) => {
  const directory = await temporary(t)
  await writeThemeChoice(directory, { theme: "paper" })
  await writeThemeChoice(directory, { glyphs: "box", current: "amber" })
  assert.deepEqual(readThemeChoice(directory), { theme: "paper", glyphs: "box" })
  const fresh = await temporary(t)
  await writeThemeChoice(fresh, { glyphs: "ascii", current: "amber" })
  assert.deepEqual(readThemeChoice(fresh), { theme: "amber", glyphs: "ascii" }, "with no theme saved, the one in use is")
  await assert.rejects(writeThemeChoice(await temporary(t), { glyphs: "box" }), /theme name/, "a theme to save is still needed")
})

test("saving the theme choice leaves no temp file, even when the rename fails", async (t) => {
  const directory = await temporary(t)
  await writeThemeChoice(directory, { theme: "amber" })
  await writeThemeChoice(directory, { theme: "paper" })
  assert.deepEqual(await readdir(directory), ["theme.json"])
  const blocked = path.join(directory, "blocked")
  await mkdir(path.join(blocked, "theme.json"), { recursive: true })
  await assert.rejects(writeThemeChoice(blocked, { theme: "amber" }))
  assert.deepEqual(await readdir(blocked), ["theme.json"])
})

test("the glyph choice is saved with the theme, kept when it changes, and auto removes it", async (t) => {
  const directory = await temporary(t)
  await writeThemeChoice(directory, { theme: "paper", glyphs: "box" })
  assert.deepEqual(readThemeChoice(directory), { theme: "paper", glyphs: "box" })
  await writeThemeChoice(directory, { theme: "castle-keep" })
  assert.deepEqual(readThemeChoice(directory), { theme: "castle-keep", glyphs: "box" }, "picking a theme keeps the glyphs")
  await writeThemeChoice(directory, { theme: "castle-keep", glyphs: "auto" })
  assert.deepEqual(readThemeChoice(directory), { theme: "castle-keep" }, "auto measures the font again")
  assert.deepEqual(JSON.parse(await readFile(path.join(directory, "theme.json"), "utf8")), { theme: "castle-keep" })
  await assert.rejects(writeThemeChoice(directory, { theme: "paper", glyphs: "fancy" }), /auto, full, box, basic or ascii/)
  await writeFile(path.join(directory, "theme.json"), JSON.stringify({ theme: "paper", glyphs: "fancy" }))
  assert.deepEqual(readThemeChoice(directory), { theme: "paper" }, "an unknown tier reads as auto")
})

test("an old saved skin override no longer changes the look: its theme and glyphs stay, the theme's own design applies", async (t) => {
  const directory = await temporary(t)
  // What NurelCode saved when a theme could be drawn in another skin: castle colors in parchment.
  await writeFile(path.join(directory, "skin.json"), JSON.stringify({ theme: "castle-keep", skin: "parchment", name: "parchment", glyphs: "box" }))
  assert.deepEqual(readThemeChoice(directory), { theme: "castle-keep", glyphs: "box" })
  const theme = pickTheme(readThemeChoice(directory).theme, builtin)
  assert.deepEqual([theme.name, theme.design], ["castle-keep", designs.get("castle")])
  assert.notDeepEqual(theme.design, designs.get("parchment"))
  await writeThemeChoice(directory, { theme: "paper" })
  assert.deepEqual(await readdir(directory), ["theme.json"], "the old file goes once the choice is saved again")
  assert.deepEqual(readThemeChoice(directory), { theme: "paper", glyphs: "box" }, "with the glyphs it held")
  // From before themes: a skin's name alone, which no longer picks anything.
  await rm(path.join(directory, "theme.json"))
  await writeFile(path.join(directory, "skin.json"), '{"name":"synthwave"}\n')
  assert.equal(readThemeChoice(directory), undefined)
  assert.equal(pickTheme(readThemeChoice(directory)?.theme, builtin).name, "nurelcode")
})

test("a committed session theme survives attach and restart without leaking to other sessions, glyphs or the home screen", async (t) => {
  const { currentLook } = await import("../src/launch-screen.js")
  const home = await temporary(t)
  const env = { HOME: home, XDG_CONFIG_HOME: home }
  const config = path.join(home, "nurelcode")
  const look = async (sessionID, extra) => (await currentLook({ env: { ...env, ...extra }, sessionID, measure: false })).theme.name
  await writeThemeChoice(config, { theme: "nurelcode", glyphs: "ascii" })
  saveSessionTheme(config, "ses_one", "nurelcode")
  saveSessionTheme(config, "ses_one", "paper")
  saveSessionTheme(config, "ses_two", "castle-keep")
  assert.equal(await look("ses_one"), "paper")
  assert.equal(await look("ses_two"), "castle-keep")
  assert.equal(await look(), "nurelcode")
  assert.equal(await look("ses_one", { NURELCODE_THEME: "castle-keep" }), "paper")
  assert.deepEqual(readThemeChoice(config), { theme: "nurelcode", glyphs: "ascii" })
  await writeThemeChoice(config, { theme: "castle-keep" })
  assert.equal(await look("ses_one"), "paper")
  saveSessionTheme(config, "ses_one")
  assert.equal(await look("ses_one"), "castle-keep")
  assert.equal(sessionTheme(config, "ses_one"), undefined)
  assert.throws(() => saveSessionTheme(config, "../theme", "paper"), /session/)
  assert.equal(sessionTheme(config, "../theme"), undefined)
  saveSessionTheme(config, "ses_two", "no-longer-installed")
  assert.equal(await look("ses_two"), "castle-keep")
})
