import { readFile } from "node:fs/promises"
import { agentLook } from "./appearance.js"
import { motionOf } from "./design.js"
import { loadThemes, pickTheme, resolveTheme, themeOptions } from "./theme.js"
import { avatarFrames, roleAvatar } from "./ui/avatars.js"
import { legible, toneRuns } from "./ui/paint.js"

// NurelCode's look on its web pages (the Files panel's manager, src/file-links.js): the theme in
// use as CSS custom properties, its design's character (frame, spinner, logo and its finish: the
// design's texture, stone, parchment, a CRT's scanlines or neon's glow, and the banners, battlements
// and torchlight its terminal boxes wear) and the team's avatars as text. Colors are made to read at
// WCAG AA (4.5:1) on every ground a page draws text on, stepping a color toward the text color where
// a theme's terminal palette falls short.

// A page's colors, as its custom properties (--bg, --panel, ...), from these theme keys.
export const WEB_COLORS = { bg: "background", panel: "backgroundPanel", element: "backgroundElement", border: "border", edge: "borderActive", text: "text",
  muted: "textMuted", primary: "primary", secondary: "secondary", accent: "accent", success: "success", warning: "warning", error: "error", info: "info" }

const AA = 4.5
const shared = { builtin: undefined }
const tokenCache = new WeakMap()
const menuCache = new WeakMap()

/**
 * The look a page wears for `look` ({ theme, themes, team }, what the terminal UI shows; each part
 * optional): { current, menu, team }. current is the theme's tokens, { name, label, group, tone,
 * finish, frame, radius, spinner, logo, motion, colors }; menu every theme's that has its own colors, in
 * the Themes list's order; team the avatars of main, coders and reviewers ({ title, pack, custom,
 * color } rows, src/ui/avatar-picker-model.js), else the theme's cast. Without themes, NurelCode's
 * own are read, once. Never rejects: a theme whose file cannot be read gives way to NurelCode's.
 */
export async function webLook(look) {
  const themes = look?.themes?.size ? look.themes : await builtinThemes()
  const theme = look?.theme ?? pickTheme(undefined, themes)
  const menu = await themeMenu(themes)
  const current = await themeTokens(theme) ?? menu.find((item) => item.name === "nurelcode") ?? menu[0] ?? tokensOf({}, { theme: {} })
  return { current, menu, team: (look?.team ?? castTeam(theme?.cast)).map(member) }
}

// The symbol fonts of macOS, Windows and Linux, after a stack's generic family: they draw only what
// no font before them has (a theme's logo ◢▲◣ ○━┳ ✦, an avatar's ◉ ◌), while the generic family
// still draws every letter and space, so a <pre>'s columns never take a proportional font's widths.
const SYMBOL_FONTS = `"Apple Symbols","Segoe UI Symbol","Noto Sans Symbols 2"`

/**
 * The ground every NurelCode page stands on, in the theme's custom properties (cssVars) and its
 * finish on <html data-finish> (its words, tokensOf): the page color, the font stacks (--sans, and
 * --mono for code, logos and avatars: monospace fonts that draw box lines and blocks first,
 * src/ui/glyph-tiers.js), focus rings, checkboxes and dropdown arrows in the theme's colors, and the
 * finish's fixed layers, painted once so scrolling never repaints them: stone's or parchment's
 * texture behind the page, a torch-lit design's torchlight from the top corners (the root's own
 * layer, so a CRT's scanlines on the body never take its place) and the scanlines over it all. The
 * torchlight flickers slowly in its opacity alone (--flicker; none unless motion is full, and none
 * with motion reduced). A design that crowns its boxes cuts battlements into the top edge of a page's
 * headers, and one that hangs its box titles on banners hangs the h1 and h2 headings on banners too
 * (tinted so little that text and accent links still read on them at AA), parchment's sealed in
 * wax. Pages style their own parts on top. A checkbox's box and a dropdown's
 * arrow are drawn here rather than tinted (accent-color colors only a checked box, and a native
 * arrow keeps the platform's look); with the system's colors forced, both are the system's own again.
 */
export const WEB_GROUNDS = `[hidden]{display:none!important}html{background:var(--bg);--sans:system-ui,-apple-system,"Segoe UI",sans-serif,${SYMBOL_FONTS};--mono:ui-monospace,"SF Mono",Menlo,"Cascadia Mono",Consolas,"DejaVu Sans Mono","Noto Sans Mono",monospace,${SYMBOL_FONTS}}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
input[type=checkbox]{appearance:none;flex:none;box-sizing:border-box;width:1em;height:1em;margin:0;padding:0;vertical-align:middle;border:1px solid var(--muted);border-radius:min(var(--radius),3px);background:var(--bg);cursor:pointer}
input[type=checkbox]:hover{border-color:var(--primary)}input[type=checkbox]:checked{background:var(--primary);border-color:var(--primary)}input[type=checkbox]:disabled{opacity:.5;cursor:default}
input[type=checkbox]:checked::before{content:"";display:block;height:100%;background:var(--bg);clip-path:polygon(18% 52%,31% 39%,43% 51%,69% 25%,82% 38%,43% 77%)}
select:not([multiple]){appearance:none;padding-right:28px;background-image:linear-gradient(45deg,transparent 50%,var(--muted) 50%),linear-gradient(135deg,var(--muted) 50%,transparent 50%);background-size:5px 5px;background-position:right 15px center,right 10px center;background-repeat:no-repeat}
@media (forced-colors:active){input[type=checkbox],select:not([multiple]){appearance:auto;background-image:none}}
body::before{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none}
[data-finish~=stone] body::before{background:radial-gradient(70% 45% at 50% 0,color-mix(in srgb,var(--primary) 14%,transparent),transparent),repeating-linear-gradient(37deg,transparent 0 5px,color-mix(in srgb,var(--text) 3%,transparent) 5px 6px),repeating-linear-gradient(-53deg,transparent 0 7px,color-mix(in srgb,var(--text) 2%,transparent) 7px 8px)}
[data-finish~=parchment] body::before{background:radial-gradient(farthest-corner at 50% 40%,transparent 50%,color-mix(in srgb,var(--muted) 25%,transparent)),repeating-linear-gradient(96deg,transparent 0 9px,color-mix(in srgb,var(--muted) 6%,transparent) 9px 10px)}
[data-finish~=crt] body::after{content:"";position:fixed;inset:0;z-index:9;pointer-events:none;background:repeating-linear-gradient(transparent 0 2px,rgb(0 0 0/.14) 2px 3px)}
[data-finish~=torch]::after{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;--glow:color-mix(in srgb,var(--warning) 16%,transparent);background:radial-gradient(30% 45% at 0 0,var(--glow),transparent),radial-gradient(30% 45% at 100% 0,var(--glow),transparent);animation:var(--flicker)}
@keyframes torchlight{0%,100%{opacity:1}17%{opacity:.84}31%{opacity:.95}48%{opacity:.78}63%{opacity:.92}81%{opacity:.86}}
[data-finish~=battlements] header{mask:linear-gradient(#000 0 0) 0 6px/100% 100% no-repeat,repeating-linear-gradient(90deg,#000 0 18px,transparent 0 28px) 0 0/100% 6px no-repeat}
[data-finish~=banner]{--banner:color-mix(in srgb,var(--primary) 15%,var(--bg))}[data-finish~=parchment]{--banner:color-mix(in srgb,var(--primary) 12%,var(--panel))}
[data-finish~=banner] :is(h1,h2){position:relative;isolation:isolate;width:fit-content;padding-inline:.9em}
[data-finish~=banner] :is(h1,h2)::before{content:"";position:absolute;inset:-.1em 0;z-index:-1;background:var(--banner);clip-path:polygon(0 0,100% 0,calc(100% - .5em) 50%,100% 100%,0 100%,.5em 50%)}
[data-finish~=banner][data-finish~=parchment] :is(h1,h2)::after{content:"";position:absolute;left:-.25em;top:50%;width:.85em;height:.85em;translate:0 -50%;border-radius:50%;background:radial-gradient(circle at 35% 35%,color-mix(in srgb,var(--error),var(--bg)),var(--error) 60%);box-shadow:0 1px 2px var(--muted)}
@media (prefers-reduced-motion:reduce){*,::before,::after{animation:none!important;transition:none!important}}
`

// The custom properties of a theme's tokens, for a style rule. --flicker is the torchlight's
// animation, which runs only in full motion, as the terminal's torches flicker (src/design.js torchLit).
export function cssVars(tokens) {
  return [`color-scheme:${tokens.tone}`, ...Object.entries(tokens.colors).map(([key, value]) => `--${key}:${value}`), `--frame:${tokens.frame}`, `--radius:${tokens.radius}`,
    `--flicker:${tokens.motion === "full" ? "torchlight 9s ease-in-out infinite" : "none"}`].join(";")
}

// An avatar frame as a <pre>: its agent-colored cells in <b>, highlighted ones in <i>, dimmed ones as
// plain text. Art is decoration: a page hides it from screen readers where it shows it.
export function avatarArt(frame, className) {
  const escaped = (text) => text.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char])
  const runs = frame.rows.map((row, i) => toneRuns(row, frame.tones[i]).map((run) => run.tone === "b" ? `<b>${escaped(run.text)}</b>` : run.tone === "h" ? `<i>${escaped(run.text)}</i>` : escaped(run.text)).join(""))
  return `<pre class="${className}">${runs.join("\n")}</pre>`
}

// An avatar's frames ({ every, frames }, src/ui/avatars.js avatarFrames) for a page to step through
// on the TUI's clock (src/ui/clock.js, eight ticks a second): each distinct frame drawn once, the
// first in front, with the frame each step shows in data-seq (a hex digit; an avatar has at most 12)
// and the ticks a step lasts in data-every. Without a script the first frame stays.
export function avatarMotion(set, className) {
  const keys = set.frames.map((frame) => JSON.stringify(frame))
  const distinct = [...new Set(keys)]
  return `<span class="${className}" data-every="${set.every}" data-seq="${keys.map((key) => distinct.indexOf(key).toString(16)).join("")}">${distinct.map((key) => avatarArt(set.frames[keys.indexOf(key)], "av")).join("")}</span>`
}

function builtinThemes() {
  shared.builtin ??= loadThemes().then((result) => result.themes)
  return shared.builtin
}

function themeMenu(themes) {
  if (!menuCache.has(themes)) menuCache.set(themes, Promise.all(themeOptions(themes).map((option) => themeTokens(themes.get(option.value)))).then((all) => all.filter(Boolean)))
  return menuCache.get(themes)
}

// A runtime theme named by a theme of yours (dracula, nord) has no colors here, so it has no tokens.
function themeTokens(theme) {
  if (!theme) return Promise.resolve(undefined)
  if (!tokenCache.has(theme)) {
    const document = theme.document ? Promise.resolve(theme.document) : theme.path ? readFile(theme.path, "utf8").then(JSON.parse) : Promise.resolve(undefined)
    tokenCache.set(theme, document.then((value) => value?.theme ? tokensOf(theme, value) : undefined, () => undefined))
  }
  return tokenCache.get(theme)
}

function tokensOf(theme, document) {
  const colors = resolveTheme(document, "dark")
  const light = theme.tone === "light"
  const hex = (key, fallback) => typeof colors[key] === "string" && colors[key].startsWith("#") ? colors[key].slice(0, 7) : fallback
  const bg = hex("background", light ? "#ffffff" : "#111418")
  const panel = hex("backgroundPanel", bg)
  const element = hex("backgroundElement", panel)
  const text = [bg, panel, element].reduce((color, ground) => legible(color, ground, light ? "#000000" : "#ffffff", AA), hex("text", light ? "#1a1a1a" : "#e6e6e6"))
  // Text in a theme color is read on the page, a panel and a hovered row.
  const readable = (color) => [bg, panel, element].reduce((step, ground) => legible(step, ground, text, AA), color)
  const border = hex("border", hex("textMuted", text))
  const glyphs = theme.design?.glyphs ?? {}
  const edge = glyphs.border ?? {}
  return {
    name: theme.name, label: theme.label ?? theme.name, group: theme.group ?? "NurelCode", tone: light ? "light" : "dark",
    // The page wears what the theme's design draws in the terminal: its texture, then the banners and
    // battlements its boxes wear and its torches.
    finish: [theme.design?.finish ?? "plain", ...["banner", "battlements"].filter((key) => glyphs[key]), ...theme.design?.torch ? ["torch"] : []].join(" "),
    // The design's border drawn in CSS: double lines as a double border, heavy lines (a heavy top or
    // heavy columns at the sides) thicker, fine dashes dotted, other dashes dashed, round corners round.
    frame: edge.h === "═" ? "3px double" : `${"━┅╍┉".includes(edge.h) || "┃┇┋╏".includes(edge.v) ? 2 : 1}px ${"┈┉".includes(edge.h) ? "dotted" : "┄┅╌╍".includes(edge.h) ? "dashed" : "solid"}`,
    radius: edge.tl === "╭" ? "10px" : "╱╲+#".includes(edge.tl) ? "0" : "4px",
    spinner: glyphs.spinner ?? ["·", "•"], logo: glyphs.logo ?? "◆", motion: theme.design ? motionOf(theme.design) : "calm",
    colors: { bg, panel, element, border, edge: hex("borderActive", border), text, ...Object.fromEntries(["muted", "primary", "secondary", "accent", "success", "warning", "error", "info"]
      .map((key) => [key, readable(hex(WEB_COLORS[key], text))])) },
  }
}

function castTeam(cast) {
  return [["Main", { id: "nurel", main: true }], ["Coders", { kind: "agent", role: "coder" }], ["Reviewers", { kind: "agent", role: "reviewer" }]]
    .map(([title, item]) => ({ title, pack: roleAvatar(item, cast), color: agentLook({}, item).color }))
}

// A member's frames: idle as the TUI steps through them ({ every, frames }), at work, and in trouble.
function member(row) {
  const options = { tier: "full", custom: row.custom }
  return { title: row.title, color: Object.hasOwn(WEB_COLORS, row.color) ? row.color : "primary", idle: avatarFrames(row.pack, "idle", options),
    work: avatarFrames(row.pack, "writing", options).frames[0], error: avatarFrames(row.pack, "error", options).frames[0] }
}
