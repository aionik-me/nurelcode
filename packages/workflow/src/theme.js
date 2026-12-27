import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { oneLine } from "./ui/cells.js"
import { luminance } from "./ui/paint.js"
import { checkDesign, loadDesigns, loadFolders, resolveDesign } from "./design.js"
import { checkCast, currentCast } from "./ui/avatars.js"
import { isTier } from "./ui/glyph-tiers.js"

// A theme is the whole look: its colors, the design drawn in them (src/design.js) and the cast its
// team wears where the user chose none (checkCast in src/ui/avatars.js). NurelCode's themes are
// runtime theme documents whose nurelcode block names their design and cast; yours are files that
// name their colors and design or carry their own (checkCustomTheme).

const THEME_NAME = /^[a-z0-9-]{1,64}$/

// Every color a theme sets, as the runtime reads them; a theme without one would leave parts
// of the screen without a color.
export const THEME_KEYS = ["primary", "secondary", "accent", "error", "warning", "success", "info", "text", "textMuted", "background", "backgroundPanel",
  "backgroundElement", "border", "borderActive", "borderSubtle", "diffAdded", "diffRemoved", "diffContext", "diffHunkHeader", "diffHighlightAdded",
  "diffHighlightRemoved", "diffAddedBg", "diffRemovedBg", "diffContextBg", "diffLineNumber", "diffAddedLineNumberBg", "diffRemovedLineNumberBg",
  "markdownText", "markdownHeading", "markdownLink", "markdownLinkText", "markdownCode", "markdownBlockQuote", "markdownEmph", "markdownStrong",
  "markdownHorizontalRule", "markdownListItem", "markdownListEnumeration", "markdownImage", "markdownImageText", "markdownCodeBlock", "syntaxComment",
  "syntaxKeyword", "syntaxFunction", "syntaxVariable", "syntaxString", "syntaxNumber", "syntaxType", "syntaxOperator", "syntaxPunctuation",
  "selectedListItemText", "backgroundMenu"]

// A theme of yours may take the colors of one of the runtime's themes (dracula, nord, system for the
// terminal's own palette); its default theme is named "runtime" here.
const RUNTIME_NAMES = { runtime: "opencode" }
const BUILTIN = { themes: fileURLToPath(new URL("../themes", import.meta.url)), designs: fileURLToPath(new URL("../designs", import.meta.url)) }
const GROUPS = ["Adventure", "NurelCode", "Yours"]
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const phrase = (value, max) => typeof value === "string" && value.trim() !== "" && value.length <= max && !/\p{Cc}/u.test(value)

// The problems that keep a parsed theme file from being used; empty when it is fine.
export function checkTheme(value) {
  if (!object(value) || !object(value.theme)) return ["a theme must be a JSON object with a theme object"]
  const missing = THEME_KEYS.filter((key) => !Object.hasOwn(value.theme, key))
  const modes = [resolveTheme(value, "dark"), resolveTheme(value, "light")]
  const unresolved = Object.keys(value.theme).filter((key) => key !== "thinkingOpacity" && modes.some((colors) => colors[key] === undefined))
  return [
    ...(value.defs !== undefined && !object(value.defs) ? ["defs must be an object"] : []),
    ...(missing.length ? [`theme is missing ${missing.join(", ")}`] : []),
    ...unresolved.map((key) => `${key} must be #rrggbb, a defs name or a theme key, for dark and light`),
    ...checkLabels(value.nurelcode),
  ]
}

function checkLabels(meta) {
  if (meta === undefined) return []
  if (!object(meta)) return ["nurelcode must be an object"]
  return [
    ...(phrase(meta.label, 40) ? [] : ["nurelcode.label must be 1-40 characters without control characters"]),
    ...(meta.design === undefined || (typeof meta.design === "string" && THEME_NAME.test(meta.design)) ? [] : ["nurelcode.design must be a design name"]),
    ...(meta.group === undefined || phrase(meta.group, 24) ? [] : ["nurelcode.group must be 1-24 characters without control characters"]),
    ...(meta.about === undefined || phrase(meta.about, 60) ? [] : ["nurelcode.about must be 1-60 characters without control characters"]),
    ...checkCast(meta.cast).map((problem) => `nurelcode.${problem}`),
  ]
}

// Each key's color in one mode, resolved as the runtime does: #rrggbb[aa], "none", "transparent"
// or an ANSI number; undefined where the runtime would fail (a missing or circular reference).
export function resolveTheme(document, mode) {
  return Object.fromEntries(Object.entries(document.theme).filter(([key]) => key !== "thinkingOpacity").map(([key, value]) => [key, colorIn(document, value, mode)]))
}

function colorIn(document, value, mode, seen = []) {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 && value <= 255 ? value : undefined
  if (value === "none" || value === "transparent" || (typeof value === "string" && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value))) return value
  if (object(value)) return colorIn(document, value[mode], mode, seen)
  if (typeof value !== "string" || seen.includes(value)) return undefined
  const next = object(document.defs) && Object.hasOwn(document.defs, value) ? document.defs[value] : Object.hasOwn(document.theme, value) ? document.theme[value] : undefined
  return colorIn(document, next, mode, [...seen, value])
}

// Light or dark by the background a dark terminal shows; undefined when it is not a plain color.
function toneOf(document) {
  const background = resolveTheme(document, "dark").background
  if (typeof background !== "string" || !background.startsWith("#")) return undefined
  return luminance(background.slice(0, 7)) > 0.4 ? "light" : "dark"
}

// The problems that keep a theme file of yours from being used; empty when it is fine. Its colors are
// theme: a theme's name (NurelCode's, else the runtime's) or a theme document, NurelCode's own when
// left out. Its design is design, the name of one of NurelCode's, or glyphs, motion, torch and finish of its own.
export function checkCustomTheme(value, designs) {
  if (!object(value)) return ["a theme must be a JSON object"]
  const colors = value.theme
  return [
    ...(typeof value.name === "string" && THEME_NAME.test(value.name) ? [] : ["name must be lowercase letters, digits and hyphens"]),
    ...(phrase(value.label, 40) ? [] : ["label must be 1-40 characters without control characters"]),
    ...(colors === undefined || (typeof colors === "string" && THEME_NAME.test(colors)) || (object(colors) && object(colors.theme)) ? [] : ["theme must be a theme name or a theme document with a theme object"]),
    // A theme document of its own may name its cast, as NurelCode's themes do.
    ...(object(colors) && colors.nurelcode !== undefined ? object(colors.nurelcode) ? checkCast(colors.nurelcode.cast).map((problem) => `theme.nurelcode.${problem}`) : ["theme.nurelcode must be an object"] : []),
    ...(value.design === undefined ? checkDesign(value)
      : ["glyphs", "motion", "torch", "finish"].some((key) => value[key] !== undefined) ? ["design names one of NurelCode's designs: leave out glyphs, motion, torch and finish, or design"]
        : designs.has(value.design) ? [] : [`design must be one of ${[...designs.keys()].join(", ")}`]),
  ]
}

// NurelCode's themes, then yours from userDirs (yourThemeFolders); a later theme of the same name
// wins. Each carries its design, resolved. A broken file is reported and skipped; never throws.
export async function loadThemes({ userDirs = [], directory = BUILTIN.themes, designDir = BUILTIN.designs } = {}) {
  const [{ designs, problems: designProblems }, found] = await Promise.all([loadDesigns(designDir), loadFolders([directory], checkTheme)])
  const own = found.loaded.map((item) => {
    const name = path.basename(item.file, ".json")
    const meta = item.value.nurelcode ?? {}
    const design = designs.get(meta.design ?? "mint")
    if (!THEME_NAME.test(name)) return { file: item.file, message: "the file name must be lowercase letters, digits and hyphens" }
    if (!design) return { file: item.file, message: `nurelcode.design names no design of NurelCode's: ${meta.design}` }
    return { name, runtime: name, label: meta.label ?? name, group: meta.group ?? "NurelCode", about: meta.about ?? "", ...meta.cast ? { cast: currentCast(meta.cast) } : {}, tone: toneOf(item.value), path: item.file, design }
  })
  const themes = new Map(own.filter((theme) => theme.design).map((theme) => [theme.name, theme]))
  const yours = await loadFolders(userDirs, (value) => checkCustomTheme(value, designs))
  return {
    themes: new Map([...themes, ...yours.loaded.map((item) => [item.value.name, yourTheme(item.value, designs, themes)])]),
    problems: [...designProblems, ...found.problems, ...own.filter((item) => item.message).map((item) => ({ file: oneLine(item.file), message: oneLine(item.message) })), ...yours.problems],
  }
}

function yourTheme(value, designs, themes) {
  const colors = value.theme ?? "nurelcode"
  const named = themes.get(colors)
  return {
    name: value.name, label: value.label, group: "Yours", about: "", ...object(colors) && colors.nurelcode?.cast ? { cast: currentCast(colors.nurelcode.cast) } : {},
    ...object(colors) ? { runtime: `nurelcode-${value.name}`, tone: toneOf(colors), document: colors }
      : named ? { runtime: named.runtime, tone: named.tone, path: named.path } : { runtime: RUNTIME_NAMES[colors] ?? colors },
    design: value.design === undefined ? resolveDesign(value) : designs.get(value.design),
  }
}

// Where your themes are: themes/ in the nurelcode config folder and in the project's .nurel folder,
// and skins/ beside each, where theme files of yours were kept before.
export function yourThemeFolders(configDir, workspace) {
  return [configDir, ...(workspace ? [path.join(workspace, ".nurel")] : [])].flatMap((folder) => [path.join(folder, "skins"), path.join(folder, "themes")])
}

// The theme a saved name picks; one that is gone gives way to NurelCode's own.
export function pickTheme(name, themes) {
  return themes.get(name) ?? themes.get("nurelcode") ?? [...themes.values()][0]
}

// A session override follows Main. Other chats use the theme requested for
// this process (NURELCODE_THEME from a remote attach), the saved default or NurelCode's
// own. note: what to say once when the theme asked for is not here.
export function startTheme(themes, saved, env = process.env, pinned) {
  if (pinned && themes.has(pinned)) return { theme: themes.get(pinned) }
  const asked = env.NURELCODE_THEME
  if (!asked) return { theme: pickTheme(saved, themes) }
  if (themes.has(asked)) return { theme: themes.get(asked) }
  const theme = pickTheme(saved, themes)
  return { theme, note: `${THEME_NAME.test(asked) ? `Your theme ${asked} is` : "The theme asked for is"} not on this machine, so this session shows ${theme.label}. /themes changes it.` }
}

// The picker keeps its actual current theme near the top, without relying on the host scrolling
// after layout. With no current, the CLI keeps the complete adventure/NurelCode/yours catalogue.
export function themeOptions(themes, current) {
  const rank = (theme) => theme.name === current ? -1 : GROUPS.includes(theme.group) ? GROUPS.indexOf(theme.group) : GROUPS.indexOf("Yours")
  return [...themes.values()].sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label)).map((theme) => ({
    title: theme.label, value: theme.name, category: theme.name === current ? "Current theme" : theme.group, description: [theme.tone, theme.about].filter(Boolean).join(" · "),
  }))
}

// Where the runtime installs a theme from: a NurelCode theme file, or the theme document of a theme
// of yours written to a private cache file; a runtime theme needs no install.
export async function themeSource(theme, { cacheDir }) {
  if (!theme.document) return theme.path ? { name: theme.runtime, path: theme.path } : { name: theme.runtime }
  await mkdir(cacheDir, { recursive: true, mode: 0o700 })
  await chmod(cacheDir, 0o700)
  const file = path.join(cacheDir, `${theme.runtime}.json`)
  // Exclusive temp file then rename: a link planted at the predictable name is replaced, never followed.
  const temporary = path.join(cacheDir, `.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`)
  await writeFile(temporary, `${JSON.stringify(theme.document, null, 2)}\n`, { flag: "wx", mode: 0o600 })
  await rename(temporary, file)
  return { name: theme.runtime, path: file }
}

// Session IDs belong to the runtime, so a project rename keeps its choice. A child
// uses its main session's ID. Only a committed pick touches this file, never a preview.
function sessionFile(configDir, sessionID) {
  if (typeof sessionID === "string" && /^[\w-]{1,200}$/.test(sessionID)) return path.join(configDir, "session-themes", sessionID + ".json")
}

export function sessionTheme(configDir, sessionID) {
  const file = sessionFile(configDir, sessionID)
  const name = file && readJson(file)?.theme
  if (typeof name === "string" && THEME_NAME.test(name)) return name
}

// Finish the small atomic write before Enter closes the picker. A restart or a
// second pick right behind it cannot overtake an outstanding write.
export function saveSessionTheme(configDir, sessionID, name) {
  const file = sessionFile(configDir, sessionID)
  if (!file) throw new Error("Invalid session ID")
  if (name === undefined) return rmSync(file, { force: true })
  if (typeof name !== "string" || !THEME_NAME.test(name)) throw new Error("Invalid theme name")
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = file + `.${process.pid}-${Math.random().toString(36).slice(2)}.tmp`
  writeFileSync(temporary, JSON.stringify({ theme: name }) + "\n", { flag: "wx", mode: 0o600 })
  try { renameSync(temporary, file) } finally { rmSync(temporary, { force: true }) }
}

// The saved theme and glyph choice (theme.json), shared by the CLI and the terminal UI; read
// synchronously, as the exit graphic reads it while the runtime exits. Before a theme was the whole
// look the choice was skin.json, whose theme and glyphs still apply. Anything missing, unreadable or
// invalid gives undefined.
export function readThemeChoice(configDir) {
  const saved = readJson(path.join(configDir, "theme.json"))
  const value = object(saved) ? saved : readJson(path.join(configDir, "skin.json"))
  if (!object(value)) return undefined
  const theme = typeof value.theme === "string" && THEME_NAME.test(value.theme) ? value.theme : undefined
  // glyphs: the tier the user chose (nurelcode theme glyphs, /themes Glyphs); absent means auto.
  const glyphs = isTier(value.glyphs) ? value.glyphs : undefined
  return theme || glyphs ? { ...(theme ? { theme } : {}), ...(glyphs ? { glyphs } : {}) } : undefined
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

// choice.glyphs is a tier or auto; left out, the tier already saved stays, so picking a theme never
// drops the glyph choice. Choosing glyphs alone (no choice.theme) keeps the saved theme, and saves
// choice.current, the theme in use, only when none is: the one in use may be a fallback or
// NURELCODE_THEME, which nurelcode remote passes. Once saved, the earlier skin.json goes.
export async function writeThemeChoice(configDir, input) {
  const choice = input?.theme === undefined && input?.glyphs !== undefined ? { ...input, theme: readThemeChoice(configDir)?.theme ?? input.current } : input
  if (typeof choice?.theme !== "string" || !THEME_NAME.test(choice.theme)) throw new Error("A theme name is lowercase letters, digits and hyphens")
  if (choice.glyphs !== undefined && choice.glyphs !== "auto" && !isTier(choice.glyphs)) throw new Error("Glyphs are auto, full, box, basic or ascii")
  const glyphs = choice.glyphs === undefined ? readThemeChoice(configDir)?.glyphs : isTier(choice.glyphs) ? choice.glyphs : undefined
  await mkdir(configDir, { recursive: true })
  // An exclusive, unpredictable temp file: a planted link is never followed, two quick picks
  // never share one, and a failed rename leaves nothing behind.
  const temp = path.join(configDir, `.theme.${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`)
  await writeFile(temp, `${JSON.stringify({ theme: choice.theme, ...(glyphs ? { glyphs } : {}) })}\n`, { flag: "wx", mode: 0o600 })
  await rename(temp, path.join(configDir, "theme.json")).catch(async (error) => { await rm(temp, { force: true }); throw error })
  await rm(path.join(configDir, "skin.json"), { force: true })
}
