import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { loadThemes } from "../src/theme.js"
import { avatarFrames } from "../src/ui/avatars.js"
import { contrast, mix } from "../src/ui/paint.js"
import { WEB_GROUNDS, avatarArt, avatarMotion, cssVars, webLook } from "../src/web-look.js"
import { removeLast } from "./fixtures/remove-last.js"

const { themes } = await loadThemes()

test("every theme's web colors read at WCAG AA on each ground a page draws text on", async () => {
  const look = await webLook({ themes })
  assert.equal(look.menu.length, themes.size)
  for (const tokens of look.menu) {
    const colors = tokens.colors
    for (const ground of [colors.bg, colors.panel, colors.element]) {
      for (const key of ["text", "muted", "primary", "secondary", "accent", "success", "warning", "error", "info"])
        assert.ok(contrast(colors[key], ground) >= 4.5, `${tokens.name}: ${key} ${colors[key]} on ${ground} is ${contrast(colors[key], ground).toFixed(2)}:1`)
    }
    assert.ok(Object.values(colors).every((color) => /^#[0-9a-f]{6}$/.test(color)), tokens.name)
  }
})

test("a theme's design gives the page its finish, frame, spinner and logo", async () => {
  const look = await webLook({ themes })
  const by = Object.fromEntries(look.menu.map((tokens) => [tokens.name, tokens]))
  // Its texture, then what its terminal boxes wear: banners on their titles, battlements along their
  // tops, and torches (src/ui/paint.js boxTitle, src/design.js torchLit).
  assert.deepEqual(Object.fromEntries(Object.entries(by).map(([name, tokens]) => [name, tokens.finish])), {
    "castle-keep": "stone banner battlements torch", "dune-fortress": "stone banner battlements", "dungeon-depths": "stone banner battlements torch", "ember-peak": "stone banner battlements torch",
    "lost-woods": "stone banner battlements", "parchment-map": "parchment banner", "rune-slate": "stone banner", "sky-temple": "stone banner battlements", "tide-temple": "stone banner",
    amber: "crt", aurora: "neon", "deep-ocean": "plain", phosphor: "crt", "neon-arcade": "neon", nurelcode: "plain", paper: "plain", sakura: "plain", synthwave: "neon",
  })
  for (const theme of themes.values()) {
    const words = by[theme.name].finish.split(" ")
    assert.deepEqual([words.includes("banner"), words.includes("battlements"), words.includes("torch")], [Boolean(theme.design.glyphs.banner), Boolean(theme.design.glyphs.battlements), Boolean(theme.design.torch)],
      `${theme.name}: the page wears what its boxes wear in the terminal`)
  }
  assert.deepEqual([by["castle-keep"].frame, by["dune-fortress"].frame, by["ember-peak"].frame, by.nurelcode.frame], ["3px double", "2px solid", "2px dashed", "1px solid"])
  assert.deepEqual([by["lost-woods"].frame, by["parchment-map"].frame, by["rune-slate"].frame, by["sky-temple"].frame, by["tide-temple"].frame],
    ["1px dotted", "1px dashed", "1px solid", "2px solid", "1px dashed"], "leafy vines dotted, map routes dashed, the sky temple's heavy columns thick")
  assert.deepEqual([by["lost-woods"].spinner, by["sky-temple"].spinner, by["lost-woods"].logo, by["sky-temple"].logo], [["·", "✧", "✦", "✧"], ["☼", "✺", "✹", "✺"], "▲✦▲", "◢☼◣"])
  assert.deepEqual([by["dungeon-depths"].frame, by["dungeon-depths"].logo], ["2px dotted", "○━┳"], "brick courses drawn heavy and broken, a key for a logo")
  assert.deepEqual([by.aurora.frame, by["deep-ocean"].frame, by.phosphor.frame, by.sakura.frame], ["1px dotted", "1px solid", "3px double", "1px solid"])
  assert.deepEqual([by.aurora.logo, by["deep-ocean"].logo, by.phosphor.logo, by.sakura.logo], ["◜✦◝", "▶◆◦", ">█", "✿─❀"], "each of NurelCode's others draws its own design")
  assert.deepEqual([by.nurelcode.radius, by["rune-slate"].radius, by.amber.radius], ["10px", "0", "4px"])
  assert.deepEqual(by["castle-keep"].spinner, ["◇", "◈", "◆", "◈"])
  assert.equal(by["castle-keep"].logo, "◢▲◣")
  assert.equal(cssVars(by.paper).split(";")[0], "color-scheme:light")
  assert.match(cssVars(by["castle-keep"]), /^color-scheme:dark;--bg:#16171a;.*;--frame:3px double;--radius:4px;--flicker:torchlight 9s ease-in-out infinite$/)
})

test("the team wears the theme's cast unless the UI names its own, and a theme without colors here wears NurelCode's", async () => {
  const castle = await webLook({ theme: themes.get("castle-keep"), themes })
  assert.equal(castle.current.name, "castle-keep")
  assert.deepEqual(castle.team.map((who) => [who.title, who.color, who.idle]), [
    ["Main", "primary", avatarFrames("knight", "idle", { tier: "full" })],
    ["Coders", "warning", avatarFrames("golem", "idle", { tier: "full" })],
    ["Reviewers", "info", avatarFrames("ghost", "idle", { tier: "full" })]], "each steps through the TUI's idle frames")
  assert.ok(castle.team.every((who) => who.work && who.error), "each has a working and a troubled frame")
  // A user avatar file is drawn as itself.
  const custom = { name: "box", width: 3, height: 3, states: { idle: { every: 1, frames: [["<->", "|o|", "&-&"], ["<->", "|-|", "&-&"]] } } }
  const own = await webLook({ theme: themes.get("castle-keep"), themes, team: [{ title: "Main", pack: "eye", custom, color: "success" }] })
  assert.deepEqual([own.team[0].idle.frames.map((frame) => frame.rows), own.team[0].color], [[["<->", "|o|", "&-&"], ["<->", "|-|", "&-&"]], "success"])
  assert.equal(avatarArt(own.team[0].idle.frames[0], "av"), "<pre class=\"av\">&lt;-&gt;\n<b>|o|</b>\n&amp;-&amp;</pre>")
  // A page steps through the frames on the TUI's clock: each distinct frame drawn once, the steps in order.
  const blinking = { ...custom, states: { idle: { every: 2, frames: [custom.states.idle.frames[0], custom.states.idle.frames[0], custom.states.idle.frames[1], custom.states.idle.frames[0]] } } }
  const [moving] = (await webLook({ theme: themes.get("castle-keep"), themes, team: [{ title: "Main", pack: "eye", custom: blinking, color: "success" }] })).team
  assert.equal(avatarMotion(moving.idle, "idle"), "<span class=\"idle\" data-every=\"2\" data-seq=\"0010\"><pre class=\"av\">&lt;-&gt;\n<b>|o|</b>\n&amp;-&amp;</pre><pre class=\"av\">&lt;-&gt;\n<b>|-|</b>\n&amp;-&amp;</pre></span>")
  // Before the UI's themes load, and for a runtime theme or an unreadable file, NurelCode's own look.
  const bare = await webLook()
  assert.equal(bare.current.name, "nurelcode")
  assert.deepEqual(bare.team.map((who) => who.title), ["Main", "Coders", "Reviewers"])
  assert.equal((await webLook({ theme: { name: "dracula", runtime: "dracula", label: "Dracula", group: "Yours" }, themes })).current.name, "nurelcode")
  assert.equal((await webLook({ theme: { ...themes.get("paper"), path: "/nonexistent/paper.json" }, themes })).current.name, "nurelcode")
  // Each castle theme's own cast, as the terminal shows it: the dungeon's slime coders and skull reviewers, the woods' critter.
  for (const name of ["castle-keep", "dungeon-depths", "lost-woods", "sky-temple", "tide-temple", "dune-fortress", "ember-peak", "parchment-map", "rune-slate"]) {
    const cast = themes.get(name).cast
    assert.deepEqual((await webLook({ theme: themes.get(name), themes })).team.map((who) => who.idle), [cast.main, cast.coder, cast.reviewer].map((pack) => avatarFrames(pack, "idle", { tier: "full" })), name)
  }
  assert.deepEqual([themes.get("dungeon-depths").cast.coder, themes.get("dungeon-depths").cast.reviewer, themes.get("lost-woods").cast.reviewer], ["slime", "skull", "critter"])
})

test("every page's checkboxes and dropdown arrows are drawn in the theme's colors", () => {
  const rules = (selector) => [...WEB_GROUNDS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((match) => match[1].trim() === selector).map((match) => match[2]).join(";")
  // accent-color tints only a checked box, so the box is drawn: unchecked a well of the page's ground
  // in a muted edge (4.5:1 on every ground), checked the primary with a tick cut from the ground.
  assert.match(rules("input[type=checkbox]"), /^appearance:none;.*border:1px solid var\(--muted\);border-radius:min\(var\(--radius\),3px\);background:var\(--bg\)/)
  assert.equal(rules("input[type=checkbox]:checked"), "background:var(--primary);border-color:var(--primary)")
  assert.match(rules("input[type=checkbox]:checked::before"), /^content:"";display:block;height:100%;background:var\(--bg\);clip-path:polygon\(/)
  assert.match(rules("select:not([multiple])"), /^appearance:none;padding-right:28px;background-image:linear-gradient\(45deg,transparent 50%,var\(--muted\) 50%\),linear-gradient\(135deg,var\(--muted\) 50%,transparent 50%\)/,
    "the arrow a triangle in the muted color, two gradients and no image")
  assert.match(WEB_GROUNDS, /@media \(forced-colors:active\)\{input\[type=checkbox\],select:not\(\[multiple\]\)\{appearance:auto;background-image:none\}\}/, "the system's own controls when its colors are forced")
  const controls = WEB_GROUNDS.split("\n").filter((line) => /^(input\[type=checkbox\]|select)/.test(line)).join("\n")
  assert.doesNotMatch(controls, /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(|url\(/i, "no color or picture of their own")
})

test("torch-lit designs light their pages, crowned designs crown their headers, and banner designs hang their headings on banners, parchment's sealed in wax", async () => {
  const look = await webLook({ themes })
  const by = Object.fromEntries(look.menu.map((tokens) => [tokens.name, tokens]))
  const rule = (selector) => [...WEB_GROUNDS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((match) => match[1].trim() === selector).map((match) => match[2]).join(";")
  // Torchlight from the top corners in the theme's warning color, behind the page's parts; only its
  // opacity moves. It is the root's own layer, so a CRT's scanlines (body::after) never take its place.
  assert.equal(rule("[data-finish~=torch]::after"), "content:\"\";position:fixed;inset:0;z-index:-1;pointer-events:none;--glow:color-mix(in srgb,var(--warning) 16%,transparent);"
    + "background:radial-gradient(30% 45% at 0 0,var(--glow),transparent),radial-gradient(30% 45% at 100% 0,var(--glow),transparent);animation:var(--flicker)")
  assert.match(rule("[data-finish~=crt] body::after"), /z-index:9;.*repeating-linear-gradient/)
  const frames = /@keyframes torchlight\{(.*)\}\n/.exec(WEB_GROUNDS)[1]
  assert.deepEqual([...new Set([...frames.matchAll(/\{([a-z-]+):/g)].map((match) => match[1]))], ["opacity"], "painted once: the flicker never repaints it")
  assert.doesNotMatch(WEB_GROUNDS, /(stone|parchment)\][^{]*::after\{[^}]*--flicker/, "a texture lights no torches of its own")
  assert.deepEqual(look.menu.filter((tokens) => tokens.finish.split(" ").includes("torch")).map((tokens) => tokens.name), ["castle-keep", "dungeon-depths", "ember-peak"], "the torch-lit designs, as in the terminal")
  assert.match(WEB_GROUNDS, /@media \(prefers-reduced-motion:reduce\)\{\*,::before,::after\{animation:none!important/, "reduced motion stills it")
  assert.deepEqual([by["castle-keep"].motion, by["parchment-map"].motion], ["full", "calm"], "each theme's design's motion")
  assert.match(cssVars({ ...by["castle-keep"], motion: "off" }), /;--flicker:none$/, "with motion off the torches hold still")
  assert.match(cssVars({ ...by["castle-keep"], motion: "calm" }), /;--flicker:none$/, "and in calm motion, as the terminal's do")
  // Battlements cut into the top edge of a page's headers: merlons 18px wide, crenels 10px wide and 6px deep.
  assert.equal(rule("[data-finish~=battlements] header"), "mask:linear-gradient(#000 0 0) 0 6px/100% 100% no-repeat,repeating-linear-gradient(90deg,#000 0 18px,transparent 0 28px) 0 0/100% 6px no-repeat")
  assert.doesNotMatch(WEB_GROUNDS, /(stone|parchment)\] header/, "a texture cuts no battlements of its own")
  // Banners, swallowtailed at both ends, behind the heading's text.
  assert.match(rule("[data-finish~=banner] :is(h1,h2)::before"), /z-index:-1;background:var\(--banner\);clip-path:polygon\(0 0,100% 0,calc\(100% - \.5em\) 50%,100% 100%,0 100%,\.5em 50%\)$/)
  assert.match(rule("[data-finish~=banner][data-finish~=parchment] :is(h1,h2)::after"), /border-radius:50%;background:radial-gradient\(circle at 35% 35%,color-mix\(in srgb,var\(--error\),var\(--bg\)\),var\(--error\) 60%\)/,
    "a wax seal of the theme's red")
  // A heading's text and its accent links (a folder path's crumbs) read on the banner at AA, on every theme that hangs one.
  assert.equal(rule("[data-finish~=banner]"), "--banner:color-mix(in srgb,var(--primary) 15%,var(--bg))")
  assert.equal(rule("[data-finish~=parchment]"), "--banner:color-mix(in srgb,var(--primary) 12%,var(--panel))")
  const bannered = look.menu.filter((tokens) => tokens.finish.split(" ").includes("banner"))
  assert.deepEqual(bannered.map((tokens) => tokens.name), [...themes.values()].filter((theme) => theme.group === "Adventure").map((theme) => theme.name).sort())
  for (const tokens of bannered) {
    const banner = tokens.finish.split(" ").includes("parchment") ? mix(tokens.colors.panel, tokens.colors.primary, 0.12) : mix(tokens.colors.bg, tokens.colors.primary, 0.15)
    for (const key of ["text", "accent"]) assert.ok(contrast(tokens.colors[key], banner) >= 4.5, `${tokens.name}: ${key} on its banner ${banner} is ${contrast(tokens.colors[key], banner).toFixed(2)}:1`)
  }
})

// The finish was once read from the colors' theme and its group: Amber's colors in the castle's design
// wore a CRT's scanlines, and the castle in a theme of yours wore none of its stone.
test("a theme of yours wears its design's finish on the page, whichever theme's colors it takes", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-web-look-"))
  removeLast(t, directory)
  await writeFile(path.join(directory, "amber-keep.json"), JSON.stringify({ name: "amber-keep", label: "Amber Keep", theme: "amber", design: "castle" }))
  await writeFile(path.join(directory, "paper-screen.json"), JSON.stringify({ name: "paper-screen", label: "Paper Screen", theme: "paper", design: "phosphor" }))
  const { themes: mine } = await loadThemes({ userDirs: [directory] })
  const keep = (await webLook({ theme: mine.get("amber-keep"), themes: mine })).current
  assert.deepEqual([keep.name, keep.finish, keep.colors.bg, keep.logo], ["amber-keep", "stone banner battlements torch", "#0b0700", "◢▲◣"], "amber's colors in the castle's stone, banners, battlements and torches")
  assert.equal((await webLook({ theme: mine.get("paper-screen"), themes: mine })).current.finish, "crt", "paper's colors behind a green screen's scanlines")
})

test("every page's font stacks reach the symbol fonts last, after the generic family", () => {
  // Monospace fonts that draw box lines and blocks first, then the generic family for every letter and
  // space, then the symbol fonts for a logo's or avatar's glyphs that none of them has.
  const stack = (name) => new RegExp(`--${name}:([^;}]+)`).exec(WEB_GROUNDS)[1].split(",")
  const symbols = ['"Apple Symbols"', '"Segoe UI Symbol"', '"Noto Sans Symbols 2"']
  assert.deepEqual(stack("mono"), ["ui-monospace", '"SF Mono"', "Menlo", '"Cascadia Mono"', "Consolas", '"DejaVu Sans Mono"', '"Noto Sans Mono"', "monospace", ...symbols])
  assert.deepEqual(stack("sans"), ["system-ui", "-apple-system", '"Segoe UI"', "sans-serif", ...symbols])
})
