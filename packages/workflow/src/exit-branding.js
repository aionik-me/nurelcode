import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { colorMode, exitTeam, renderExitLogo, themeSwatch } from "./exit-logo.js"
import { banner } from "./engine/index.js"
import { fitDesign, loadAvatars } from "./design.js"
import { nurelFolders } from "./folders.js"
import { glyphChoice, glyphTier } from "./font-tier.js"
import { TIERS } from "./ui/glyph-tiers.js"
import { loadThemes, readThemeChoice, sessionTheme, startTheme, yourThemeFolders } from "./theme.js"

export function brandSessionExit(chunk, scene = {}) {
  const session = epilogueSession(chunk)
  return session ? renderExitLogo({ ...scene, session }) : chunk
}

/**
 * Replaces the runtime's session epilogue with NurelCode's exit graphic. Themes and avatars are
 * read in the background now; the exit itself only reads the saved theme choice
 * and the registry's agent looks, which may have changed during the session.
 * @returns {Promise<void> | undefined} settles once the themes and avatars are read
 */
export function installExitBranding(decorateExit, stream = process.stdout, env = process.env, resumeID) {
  const loaded = { ready: false, swatches: new Map(), themes: new Map(), avatars: new Map() }
  if (!decorateExit((chunk) => {
    const session = epilogueSession(chunk)
    if (!session) return chunk
    const main = resumeID?.(session.id)
    return renderExitLogo({ ...exitScene(loaded, stream, env, main ?? session.id), session: main && main !== session.id ? { id: main, title: "Main chat" } : session })
  }, stream)) return
  return loadLooks(env).then((result) => { Object.assign(loaded, result, { ready: true }) }, () => {})
}

// The runtime writes its entire epilogue as one string after TUI disposal. Match only that
// banner; terminal frames and model output pass through.
function epilogueSession(chunk) {
  if (typeof chunk !== "string" || chunk.length > 16384) return undefined
  const session = banner.parse(chunk.replace(/\x1b\[[0-9;]*m/g, ""))
  return session && { title: session.title, id: session.sessionID }
}

async function loadLooks(env) {
  const workspace = env.NUREL_WORKSPACE
  const [loadedThemes, avatars, tiers] = await Promise.all([
    loadThemes({ userDirs: yourThemeFolders(nurelFolders(env).config, workspace) }),
    loadAvatars([path.join(nurelFolders(env).config, "avatars"), ...(workspace ? [path.join(workspace, ".nurel", "avatars")] : [])]),
    // Every choice's tier, since the choice may change before the session ends; the font is read once.
    Promise.all(["auto", ...TIERS].map(async (key) => [key, await glyphTier(key, env)])).then(Object.fromEntries, () => ({})),
  ])
  // loadThemes has already checked each file; it keeps only the labels, so the colors are read again
  // here. A theme in one of the runtime's has no colors of NurelCode's to show.
  const swatches = await Promise.all([...loadedThemes.themes.values()].map((theme) => theme.document ? themeSwatch(theme.name, theme.document)
    : theme.path && readFile(theme.path, "utf8").then((text) => themeSwatch(theme.name, JSON.parse(text))).catch(() => undefined)))
  return { swatches: new Map(swatches.filter(Boolean).map((swatch) => [swatch.name, swatch])), themes: loadedThemes.themes, avatars: avatars.avatars, tiers }
}

// What the graphic shows: the theme chosen in /themes (shared with `nurelcode theme set`),
// resolved as the TUI resolves it, the team in its registry looks, and the terminal.
function exitScene(loaded, stream, env, sessionID) {
  const terminal = { columns: stream.columns ?? 80, color: colorMode(env, stream.isTTY === true) }
  const roster = json(() => env.NUREL_WORKFLOW_ROSTER)
  const appearance = env.NUREL_WORKFLOW_REGISTRY ? json(() => readFileSync(env.NUREL_WORKFLOW_REGISTRY, "utf8"))?.appearance : undefined
  if (!loaded.ready) return { ...terminal, team: exitTeam(roster, plainObject(appearance) ? appearance : {}, loaded.avatars) }
  const choice = readThemeChoice(nurelFolders(env).config)
  const theme = startTheme(loaded.themes, choice?.theme, env, sessionTheme(nurelFolders(env).config, sessionID)).theme
  // The team in the theme's cast where the registry gives an agent no avatar.
  const team = exitTeam(roster, plainObject(appearance) ? appearance : {}, loaded.avatars, theme?.cast)
  return {
    ...terminal, team, themes: [...loaded.swatches.values()], ...exitGlyphs(fitDesign(theme?.design, loaded.tiers?.[glyphChoice(choice?.glyphs, env)])),
    active: theme && { name: theme.name, label: theme.label, colors: loaded.swatches.get(theme.name)?.colors },
  }
}

// The wordmark and its ribbon are drawn in blocks: a terminal without them gets the ASCII letters.
function exitGlyphs(design) {
  const glyphs = design?.glyphs
  if (!glyphs) return { ascii: false }
  const blocks = !glyphs.fit || ["█", "▀", "▄", "▲"].every(glyphs.fit.fits)
  return { ascii: glyphs.ascii === true || !blocks, logo: glyphs.logo, ...(glyphs.tier ? { tier: glyphs.tier, fit: glyphs.fit } : {}) }
}

const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

// The roster and registry are optional here: whatever is missing or unreadable
// leaves its part of the graphic out, and the runtime's exit must never throw.
function json(read) {
  try {
    return JSON.parse(read())
  } catch {
    return undefined
  }
}
