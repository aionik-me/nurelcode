import { wslHost } from "./supported-platform.js"
import { execFile } from "node:child_process"
import { open, readdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { faceMatches, readFontNames, squash } from "./font-cmap.js"
import { parseXmlPlist, unarchiveFont } from "./plist.js"
import { xdgFolders } from "./folders.js"

// Which font the terminal draws in, read from the terminal's own settings without changing
// anything: { terminal, font, family, size, file, source, confidence, draws }. font is the name
// the settings give, family the font file's own family name once the file is found, draws the
// codepoint ranges the terminal draws itself whatever the font. confidence is high when the
// settings name the font for this window, medium when they name the default one (or a config
// file that may compute it), low when nothing local can know it. assumed marks a font that is
// only the terminal's own default, taken because its settings could not be read: it, like a font
// only named with low confidence, is never looked up and measured as if it were the font in use.
// Every command and read is bounded; nothing throws.

const RUN_MS = 2000
const MAX_TEXT = 1024 * 1024
const MAX_FONT_FILES = 4000
const BOX = [0x2500, 0x257f]
const BLOCKS = [0x2580, 0x259f]
const BRAILLE = [0x2800, 0x28ff]

// The terminals that draw box lines, blocks (and braille) themselves rather than from the font.
const DRAWS = { kitty: [BOX, BLOCKS, BRAILLE], ghostty: [BOX, BLOCKS, BRAILLE], wezterm: [BOX, BLOCKS, BRAILLE], alacritty: [BOX, BLOCKS], foot: [BOX, BLOCKS], vscode: [BOX, BLOCKS] }

export const TERMINAL_NAMES = {
  "apple-terminal": "Terminal.app", iterm2: "iTerm2", kitty: "kitty", ghostty: "Ghostty", wezterm: "WezTerm", alacritty: "Alacritty", foot: "foot",
  konsole: "Konsole", "gnome-terminal": "GNOME Terminal", ptyxis: "Ptyxis", vscode: "VS Code", "windows-terminal": "Windows Terminal",
  "windows-console": "the Windows console", "linux-console": "the Linux console", ssh: "a remote terminal (SSH)", tmux: "tmux", screen: "screen", unknown: "an unknown terminal",
}

const cached = { result: undefined }

// The terminal's font for this process, found once.
export function terminalFont() {
  cached.result ??= detectTerminalFont()
  return cached.result
}

export async function detectTerminalFont(options = {}) {
  const io = ioOf(options)
  const found = await discover(io).catch(() => ({ terminal: "unknown", source: "the terminal could not be identified", confidence: "low" }))
  const draws = DRAWS[found.terminal]
  const located = found.file || !found.font || found.assumed || found.confidence === "low" ? undefined : await locateFont(found.font, found.fontDirs ?? defaultFontDirs(io), io).catch(() => undefined)
  const { fontDirs, ...result } = found
  return { ...result, ...(located ? { file: located.file, family: located.family } : {}), ...(draws ? { draws } : {}) }
}

function ioOf(options) {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const bases = xdgFolders({ ...env, HOME: home })
  return {
    env, platform: options.platform ?? process.platform, home, root: options.root ?? "/",
    run: options.run ?? runCommand, readText: options.readText ?? readText,
    config: bases.config, data: bases.data,
  }
}

// A command's output, or undefined when it is missing, fails or runs too long.
export function runCommand(command, args) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: RUN_MS, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", windowsHide: true },
      (error, stdout) => resolve(error ? undefined : stdout))
  })
}

// At most MAX_TEXT bytes of a text file; undefined when it cannot be read.
async function readText(file) {
  const handle = await open(file, "r").catch(() => undefined)
  if (!handle) return undefined
  try {
    const buffer = Buffer.alloc(MAX_TEXT)
    const { bytesRead } = await handle.read(buffer, 0, MAX_TEXT, 0)
    return buffer.toString("utf8", 0, bytesRead)
  } catch {
    return undefined
  } finally {
    await handle.close().catch(() => {})
  }
}

async function discover(io) {
  const env = io.env
  // The Linux console draws from its own small font, here or at the other end of an SSH session.
  if (env.TERM === "linux") return { terminal: "linux-console", source: "the Linux console (TERM=linux)", confidence: "high" }
  // Over SSH the font lives on the machine the user connects from; a terminal named in the
  // forwarded LC_TERMINAL still does not say which font it draws in.
  if (env.SSH_TTY || env.SSH_CONNECTION || env.SSH_CLIENT)
    return { terminal: "ssh", source: "an SSH session: the font is on the machine you connect from", confidence: "low" }
  const wsl = io.platform === "linux" && wslHost(io.platform, env, env.WSL_DISTRO_NAME ? "" : await io.readText(path.join(io.root, "proc/version")) ?? "")
  const multiplexer = env.TMUX ? "tmux" : env.STY || /^screen/.test(env.TERM ?? "") ? "screen" : /^tmux/.test(env.TERM ?? "") ? "tmux" : undefined
  const terminal = identify(env, multiplexer, io.platform)
  if (!terminal) {
    if (wsl) return { terminal: "windows-console", source: "the Windows console (no WT_SESSION): its font cannot be read from WSL", confidence: "low" }
    if (multiplexer) return { terminal: multiplexer, source: `${multiplexer}: the terminal it runs in could not be identified`, confidence: "low" }
    if (io.platform === "linux") return fontconfigDefault(io, "unknown")
    return { terminal: "unknown", source: "the terminal could not be identified", confidence: "low" }
  }
  const found = await READERS[terminal]({ ...io, wsl })
  // Inside tmux or screen the terminal is the one the server was started in, which a later
  // attach from another terminal would not change.
  if (!multiplexer) return { terminal, ...found }
  return { terminal, ...found, source: `${found.source}, the terminal ${multiplexer} was started in`, confidence: found.confidence === "high" ? "medium" : found.confidence }
}

// Which terminal this is, by the variables it sets. Inside tmux TERM and TERM_PROGRAM name tmux,
// so the ones the terminal set when the tmux server started (inherited by every pane) decide.
function identify(env, multiplexer, platform) {
  if (env.WT_SESSION) return "windows-terminal"
  const program = { Apple_Terminal: "apple-terminal", "iTerm.app": "iterm2", WezTerm: "wezterm", ghostty: "ghostty", vscode: "vscode" }[env.TERM_PROGRAM]
  if (program) return program
  if (env.LC_TERMINAL === "iTerm2" || env.ITERM_SESSION_ID) return "iterm2"
  if (env.KITTY_WINDOW_ID || (!multiplexer && env.TERM === "xterm-kitty")) return "kitty"
  if (env.GHOSTTY_RESOURCES_DIR) return "ghostty"
  if (env.WEZTERM_PANE || env.WEZTERM_EXECUTABLE) return "wezterm"
  if (env.ALACRITTY_WINDOW_ID || env.ALACRITTY_SOCKET || (!multiplexer && env.TERM === "alacritty")) return "alacritty"
  if (env.KONSOLE_VERSION) return "konsole"
  if (env.PTYXIS_VERSION) return "ptyxis"
  if (env.GNOME_TERMINAL_SERVICE || env.GNOME_TERMINAL_SCREEN) return "gnome-terminal"
  if (!multiplexer && /^foot/.test(env.TERM ?? "")) return "foot"
  if (platform === "darwin") return { "com.apple.Terminal": "apple-terminal", "com.googlecode.iterm2": "iterm2", "com.mitchellh.ghostty": "ghostty",
    "net.kovidgoyal.kitty": "kitty", "com.github.wez.wezterm": "wezterm", "org.alacritty": "alacritty",
    ...Object.fromEntries(Object.keys(EDITORS).map((id) => [id, "vscode"])) }[env.__CFBundleIdentifier]
  return undefined
}

const READERS = {
  "apple-terminal": appleTerminal, iterm2: iterm, kitty, ghostty, wezterm, alacritty, foot, konsole, "gnome-terminal": gnomeTerminal, ptyxis,
  vscode, "windows-terminal": windowsTerminal,
}

// Terminal keeps each profile's font as an archived NSFont; new windows open in the default
// profile, and a window opened in another profile cannot be told apart from here: the Default
// and Startup Window Settings name the profile new windows get, not this window's, so the
// answer is at most medium confidence.
async function appleTerminal(io) {
  const prefs = parseXmlPlist(await io.run("defaults", ["export", "com.apple.Terminal", "-"]))
  if (!prefs) return { font: "SFMono-Regular", assumed: true, source: "Terminal's own default (its settings could not be read)", confidence: "low" }
  const profile = typeof prefs["Default Window Settings"] === "string" ? prefs["Default Window Settings"] : typeof prefs["Startup Window Settings"] === "string" ? prefs["Startup Window Settings"] : "Basic"
  const settings = prefs["Window Settings"]?.[profile]
  const font = Buffer.isBuffer(settings?.Font) ? unarchiveFont(settings.Font) : undefined
  // A profile that never set a font uses Terminal's, SF Mono 11.
  if (!font) return { profile, font: "SFMono-Regular", size: 11, source: `Terminal profile "${profile}", which uses Terminal's default font`, confidence: "medium" }
  return { profile, font: font.name, ...(font.size ? { size: font.size } : {}), source: `Terminal profile "${profile}"`, confidence: "medium" }
}

// iTerm2 names the profile of this session (ITERM_PROFILE); its fonts read "PostScriptName size".
// With "Use a different font for non-ASCII text" that font draws every glyph NurelCode adds.
async function iterm(io) {
  const prefs = parseXmlPlist(await io.run("defaults", ["export", "com.googlecode.iterm2", "-"]))
  const profiles = Array.isArray(prefs?.["New Bookmarks"]) ? prefs["New Bookmarks"] : []
  const named = io.env.ITERM_PROFILE ? profiles.find((item) => item?.Name === io.env.ITERM_PROFILE) : undefined
  const profile = named ?? profiles.find((item) => item?.Guid === prefs?.["Default Bookmark Guid"]) ?? profiles[0]
  const other = profile?.["Use Non-ASCII Font"] === true && typeof profile["Non Ascii Font"] === "string"
  const spec = other ? profile["Non Ascii Font"] : profile?.["Normal Font"]
  if (typeof spec !== "string") return { font: "Monaco", size: 12, assumed: true, source: "iTerm2's own default (its settings could not be read)", confidence: "low" }
  const parsed = /^(.*?)\s+(\d+(?:\.\d+)?)$/.exec(spec.trim())
  return { profile: profile.Name, font: parsed ? parsed[1] : spec.trim(), ...(parsed ? { size: Number(parsed[2]) } : {}),
    source: `iTerm2 profile "${profile.Name}"${other ? " (its non-ASCII font)" : ""}`, confidence: named ? "high" : "medium" }
}

async function firstText(io, files) {
  for (const file of files) {
    const text = await io.readText(file)
    if (text !== undefined) return { file, text }
  }
  return undefined
}

const unquote = (value) => value.trim().replace(/^(["'])(.*)\1$/, "$2").trim()
const tildeIn = (file, home) => file.startsWith(home) ? `~${file.slice(home.length)}` : file

async function kitty(io) {
  const dirs = [io.env.KITTY_CONFIG_DIRECTORY, path.join(io.config, "kitty"), ...(io.platform === "darwin" ? [path.join(io.home, "Library/Preferences/kitty")] : [])].filter(Boolean)
  const found = await firstText(io, dirs.map((dir) => path.join(dir, "kitty.conf")))
  const line = found?.text.split("\n").map((item) => /^\s*font_family\s+(.+)$/.exec(item)).filter(Boolean).at(-1)?.[1]
  // Newer kitty: font_family family="JetBrains Mono" style=…; auto and monospace leave it to the system.
  const family = line ? unquote(/family\s*=\s*("[^"]*"|'[^']*'|\S+)/.exec(line)?.[1] ?? line) : undefined
  const size = found ? Number(found.text.split("\n").map((item) => /^\s*font_size\s+([\d.]+)/.exec(item)).filter(Boolean).at(-1)?.[1]) || undefined : undefined
  if (family && !["auto", "monospace"].includes(family.toLowerCase())) return { font: family, ...(size ? { size } : {}), source: `kitty's ${tildeIn(found.file, io.home)}`, confidence: "medium" }
  return systemMonospace(io, "kitty's default", "Menlo")
}

async function ghostty(io) {
  const files = [path.join(io.config, "ghostty/config"), path.join(io.config, "ghostty/config.ghostty"),
    ...(io.platform === "darwin" ? [path.join(io.home, "Library/Application Support/com.mitchellh.ghostty/config"), path.join(io.home, "Library/Application Support/com.mitchellh.ghostty/config.ghostty")] : [])]
  const found = await firstText(io, files)
  // Several font-family lines make a fallback list: the first draws.
  const family = found?.text.split("\n").map((item) => /^\s*font-family\s*=\s*(.+)$/.exec(item)).find((match) => match && unquote(match[1]))?.[1]
  if (family) return { font: unquote(family), source: `Ghostty's ${tildeIn(found.file, io.home)}`, confidence: "medium" }
  return { font: "JetBrains Mono", source: "Ghostty's built-in default", confidence: "medium" }
}

async function wezterm(io) {
  const found = await firstText(io, [io.env.WEZTERM_CONFIG_FILE, path.join(io.config, "wezterm/wezterm.lua"), path.join(io.home, ".wezterm.lua")].filter(Boolean))
  // A Lua config may compute its font; only a literal wezterm.font("…") or font_with_fallback({ "…" }) is read.
  const family = found ? /wezterm\.font(?:_with_fallback)?\s*\(\s*\{?\s*(?:family\s*=\s*)?(["'])([^"']+)\1/.exec(found.text)?.[2] : undefined
  if (family) return { font: family, source: `WezTerm's ${tildeIn(found.file, io.home)}`, confidence: "medium" }
  return { font: "JetBrains Mono", source: "WezTerm's built-in default", confidence: "medium" }
}

async function alacritty(io) {
  const found = await firstText(io, [path.join(io.config, "alacritty/alacritty.toml"), path.join(io.home, ".alacritty.toml"), path.join(io.config, "alacritty/alacritty.yml"), path.join(io.home, ".alacritty.yml")])
  const text = found?.text ?? ""
  const family = /\[font\.normal\][^[]*?\bfamily\s*=\s*(["'])([^"']+)\1/.exec(text)?.[2] ?? /\bnormal\s*=\s*\{[^}]*\bfamily\s*=\s*(["'])([^"']+)\1/.exec(text)?.[2]
    ?? /\bfont\.normal\.family\s*=\s*(["'])([^"']+)\1/.exec(text)?.[2] ?? /^\s*normal:\s*\n\s+family:\s*["']?([^"'\n]+?)["']?\s*$/m.exec(text)?.[1]
  if (family) return { font: family, source: `Alacritty's ${tildeIn(found.file, io.home)}`, confidence: "medium" }
  return systemMonospace(io, "Alacritty's default", "Menlo")
}

async function foot(io) {
  const found = await firstText(io, [path.join(io.config, "foot/foot.ini")])
  const value = found?.text.split("\n").map((item) => /^\s*font\s*=\s*(.+)$/.exec(item)).find(Boolean)?.[1]
  const family = value?.split(",")[0].split(":")[0].trim()
  if (family && family.toLowerCase() !== "monospace") return { font: family, source: `foot's ${tildeIn(found.file, io.home)}`, confidence: "medium" }
  return systemMonospace(io, "foot's default")
}

// Konsole: the default profile's Font=Family,size,…; a profile without one uses KDE's fixed font.
async function konsole(io) {
  const rc = await io.readText(path.join(io.config, "konsolerc")) ?? ""
  const name = /^\s*DefaultProfile\s*=\s*(.+?)\s*$/m.exec(rc)?.[1]
  const profile = name ? await io.readText(path.join(io.data, "konsole", name)) : undefined
  const spec = profile && /^\s*Font\s*=\s*(.+?)\s*$/m.exec(profile)?.[1]
  if (spec) return { profile: name.replace(/\.profile$/, ""), font: spec.split(",")[0], size: Number(spec.split(",")[1]) || undefined, source: `Konsole profile ${name}`, confidence: "medium" }
  const fixed = /^\s*fixed\s*=\s*(.+?)\s*$/m.exec(await io.readText(path.join(io.config, "kdeglobals")) ?? "")?.[1]
  if (fixed) return { font: fixed.split(",")[0], size: Number(fixed.split(",")[1]) || undefined, source: "KDE's fixed-width font (kdeglobals)", confidence: "medium" }
  return systemMonospace(io, "Konsole's default")
}

// gsettings prints GVariant values: 'text', true, false.
const gvariant = (value) => value?.trim().replace(/^'(.*)'$/, "$1")
const pango = (spec) => ({ font: spec.replace(/\s+\d+(?:\.\d+)?(?:px)?$/, "").trim(), size: Number(/\s(\d+(?:\.\d+)?)(?:px)?$/.exec(spec)?.[1]) || undefined })

async function gnomeTerminal(io) {
  const id = gvariant(await io.run("gsettings", ["get", "org.gnome.Terminal.ProfilesList", "default"]))
  const schema = `org.gnome.Terminal.Legacy.Profile:/org/gnome/terminal/legacy/profiles:/:${id}/`
  const system = id && /^[\w-]+$/.test(id) ? gvariant(await io.run("gsettings", ["get", schema, "use-system-font"])) : undefined
  const font = system === "false" ? gvariant(await io.run("gsettings", ["get", schema, "font"])) : undefined
  if (font) return { profile: id, ...pango(font), source: "GNOME Terminal's default profile (gsettings)", confidence: "medium" }
  return desktopMonospace(io, system === undefined ? "GNOME Terminal (its profile could not be read)" : "GNOME Terminal's profile, which uses the system font")
}

async function ptyxis(io) {
  const system = gvariant(await io.run("gsettings", ["get", "org.gnome.Ptyxis", "use-system-font"]))
  const font = system === "false" ? gvariant(await io.run("gsettings", ["get", "org.gnome.Ptyxis", "font-name"])) : undefined
  if (font) return { ...pango(font), source: "Ptyxis's font (gsettings)", confidence: "medium" }
  return desktopMonospace(io, "Ptyxis, which uses the system font")
}

async function desktopMonospace(io, source) {
  const font = gvariant(await io.run("gsettings", ["get", "org.gnome.desktop.interface", "monospace-font-name"]))
  if (font) return { ...pango(font), source: `${source}: the desktop's monospace font`, confidence: "medium" }
  return systemMonospace(io, source)
}

// VS Code's terminal font, else its editor font: the first family of a CSS list. Its forks keep
// settings.json in folders of their own; the app's bundle id says which on macOS.
const EDITORS = { "com.microsoft.VSCode": "Code", "com.microsoft.VSCodeInsiders": "Code - Insiders", "com.vscodium": "VSCodium",
  "com.todesktop.230313mzl4w4u92": "Cursor", "com.exafunction.windsurf": "Windsurf", "com.google.antigravity-ide": "Antigravity" }

async function vscode(io) {
  const base = io.platform === "darwin" ? path.join(io.home, "Library/Application Support") : io.config
  const folders = [EDITORS[io.env.__CFBundleIdentifier], ...Object.values(EDITORS)].filter(Boolean)
  const found = await firstText(io, [...new Set(folders)].map((folder) => path.join(base, folder, "User/settings.json")))
  const settings = parseJsonc(found?.text)
  const list = [settings?.["terminal.integrated.fontFamily"], settings?.["editor.fontFamily"]].find((value) => typeof value === "string" && value.trim())
  const family = list?.split(",").map(unquote).find((item) => item && !["monospace", "ui-monospace"].includes(item.toLowerCase()))
  if (family) return { font: family, source: `${tildeIn(found.file, io.home)}`, confidence: "medium" }
  return systemMonospace(io, `${found ? path.basename(path.dirname(path.dirname(found.file))) : "VS Code"}'s default`, "Menlo")
}

// Windows Terminal, seen from WSL: its settings.json under the current Windows user's profile,
// and only that user's: another account's settings say nothing about this window. The profile of
// this tab is WT_PROFILE_ID, searched for in every Terminal of the user (stable, Preview,
// unpackaged); else the newest settings' profile for this distribution, else their default; a
// profile without a font face uses profiles.defaults, then Cascadia Mono.
async function windowsTerminal(io) {
  if (!io.wsl) return { font: "Cascadia Mono", assumed: true, source: "Windows Terminal's default font", confidence: "low" }
  const local = await windowsLocalAppData(io)
  if (!local) return { source: "Windows Terminal: the Windows user could not be identified (WSLENV can pass LOCALAPPDATA), so no settings were read", confidence: "low" }
  const packages = (await readdir(path.join(local, "Packages")).catch(() => [])).filter((name) => name.startsWith("Microsoft.WindowsTerminal"))
  const candidates = [...packages.map((name) => path.join(local, "Packages", name, "LocalState/settings.json")), path.join(local, "Microsoft/Windows Terminal/settings.json")]
  // This user's Terminals whose settings parse, the most recently written first.
  const terminals = (await Promise.all(candidates.map(async (file) => {
    const info = await stat(file).catch(() => undefined)
    const settings = info?.isFile() ? parseJsonc(await io.readText(file)) : undefined
    return settings && typeof settings === "object" ? { file, at: info.mtimeMs, settings } : undefined
  }))).filter(Boolean).sort((a, b) => b.at - a.at)
  const fontDirs = [path.join(io.root, "mnt/c/Windows/Fonts"), path.join(local, "Microsoft/Windows/Fonts")]
  if (!terminals.length) return { font: "Cascadia Mono", assumed: true, fontDirs, source: "Windows Terminal's default font (its settings were not found)", confidence: "low" }
  const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase()
  const listOf = (settings) => Array.isArray(settings.profiles) ? settings.profiles : Array.isArray(settings.profiles?.list) ? settings.profiles.list : []
  // The Terminal running this tab need not be the one whose settings changed last: the exact
  // profile wins wherever it is.
  const exact = terminals.map((item) => ({ ...item, profile: listOf(item.settings).find((entry) => same(entry?.guid, io.env.WT_PROFILE_ID)) })).find((item) => item.profile)
  const newest = listOf(terminals[0].settings)
  const chosen = exact ?? { ...terminals[0], profile: newest.find((entry) => io.env.WSL_DISTRO_NAME && same(entry?.name, io.env.WSL_DISTRO_NAME))
    ?? newest.find((entry) => same(entry?.guid, terminals[0].settings.defaultProfile)) }
  const profile = chosen.profile
  const defaults = Array.isArray(chosen.settings.profiles) ? {} : chosen.settings.profiles?.defaults ?? {}
  const face = [profile?.font?.face, profile?.fontFace, defaults.font?.face, defaults.fontFace].find((value) => typeof value === "string" && value.trim())
  const size = [profile?.font?.size, profile?.fontSize, defaults.font?.size, defaults.fontSize].find((value) => typeof value === "number")
  // Without this tab's profile, several Terminals' settings leave which one draws this window a
  // guess: low confidence, which never lifts the tier above box.
  const guess = !exact && terminals.length > 1
  const unsure = exact ? "" : guess ? `, the newest of ${terminals.length} Terminals' settings; ${io.env.WT_PROFILE_ID ? "none has this tab's profile" : "this tab's profile is not named (no WT_PROFILE_ID)"}`
    : io.env.WT_PROFILE_ID ? "; this tab's profile is not in it" : ""
  // A face may list fallbacks ("Cascadia Mono, Segoe UI Emoji"): the first draws.
  return { ...(profile?.name ? { profile: profile.name } : {}), font: face ? face.split(",")[0].trim() : "Cascadia Mono", ...(size ? { size } : {}), fontDirs,
    source: `Windows Terminal ${face ? `profile ${profile?.name ? `"${profile.name}"` : "defaults"}` : "default font"} (${chosen.file.slice(io.root.length).replace(/^\/?mnt\/\w\//, "")})${unsure}`,
    confidence: exact ? "high" : guess ? "low" : "medium" }
}

// The current Windows user's local app data folder, as a path here: LOCALAPPDATA or USERPROFILE
// when WSLENV passes them in (a Windows path, or a Linux one with /p), else asked of Windows
// through interop (bounded, read-only). Undefined when it cannot be told.
async function windowsLocalAppData(io) {
  const profile = linuxPath(io.env.USERPROFILE, io.root)
  return linuxPath(io.env.LOCALAPPDATA, io.root) ?? (profile && path.join(profile, "AppData/Local"))
    ?? linuxPath((await io.run("cmd.exe", ["/d", "/c", "echo %LOCALAPPDATA%"]))?.trim(), io.root)
}

// A Windows path (C:\Users\alice) or a WSL one (/mnt/c/Users/alice) as a path under root; an
// unset variable echoed back (%LOCALAPPDATA%) or a path that climbs out is no path.
function linuxPath(value, root) {
  if (typeof value !== "string") return undefined
  const windows = /^([A-Za-z]):\\(.+)$/.exec(value)
  const parts = windows ? ["mnt", windows[1].toLowerCase(), ...windows[2].split("\\")] : /^\/mnt\/[a-z]\//.test(value) ? value.split("/").slice(1) : undefined
  if (!parts || parts.some((part) => part === ".." || part === ".")) return undefined
  return path.join(root, ...parts.filter(Boolean))
}

// settings.json files allow comments and trailing commas.
export function parseJsonc(text) {
  if (typeof text !== "string") return undefined
  const stripped = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (whole, string) => string ?? "").replace(/,(\s*[}\]])/g, "$1")
  try {
    return JSON.parse(stripped)
  } catch {
    return undefined
  }
}

// A terminal that leaves the font to the system: fontconfig's monospace on Linux, the named
// default elsewhere.
async function systemMonospace(io, source, macDefault) {
  if (io.platform === "darwin" && macDefault) return { font: macDefault, source, confidence: "medium" }
  if (io.platform !== "linux") return { source: `${source}: the system's monospace font`, confidence: "low" }
  const found = await fontconfigDefault(io)
  return { ...found, source: `${source}: ${found.source}` }
}

async function fontconfigDefault(io, terminal) {
  const output = await io.run("fc-match", ["-f", "%{family[0]}\n%{file}", "monospace"])
  const [family, file] = output?.split("\n") ?? []
  if (!family) return { ...(terminal ? { terminal } : {}), source: "no fontconfig to name the monospace font", confidence: "low" }
  return { ...(terminal ? { terminal } : {}), font: family, family, ...(file ? { file } : {}), source: "fontconfig's monospace font (fc-match)", confidence: "low" }
}

// Where fonts live on this system, for finding a font by name.
function defaultFontDirs(io) {
  if (io.platform === "darwin") return ["System/Library/Fonts", "System/Library/Fonts/Supplemental", "Library/Fonts",
    "System/Applications/Utilities/Terminal.app/Contents/Resources/Fonts"].map((dir) => path.join(io.root, dir)).concat(path.join(io.home, "Library/Fonts"))
  return ["usr/share/fonts", "usr/local/share/fonts"].map((dir) => path.join(io.root, dir)).concat(path.join(io.data, "fonts"), path.join(io.home, ".fonts"))
}

const located = new Map()

// The file of a font named by family, full or PostScript name. On Linux fontconfig answers as
// the terminal would; elsewhere (and without fc-match) the font folders are searched, files whose
// names look like the font first.
export async function locateFont(name, dirs, io) {
  const key = `${name}|${dirs.join("|")}`
  if (io.run === runCommand && located.has(key)) return located.get(key)
  const result = await find(name, dirs, io)
  if (io.run === runCommand) located.set(key, result)
  return result
}

async function find(name, dirs, io) {
  if (io.platform === "linux" && !dirs.some((dir) => dir.includes("/mnt/"))) {
    const output = await io.run("fc-match", ["-f", "%{family[0]}\n%{file}", name])
    const [family, file] = output?.split("\n") ?? []
    // fontconfig always answers with its closest match, which is what a fontconfig terminal draws.
    if (family && file) return { family, file }
  }
  const files = (await Promise.all(dirs.map((dir) => fontFiles(dir, 3)))).flat().slice(0, MAX_FONT_FILES)
  const stem = squash(name.split("-")[0])
  const look = (file) => squash(path.basename(file).replace(/\.\w+$/, ""))
  const likely = files.filter((file) => look(file).includes(stem) || (look(file).length >= 4 && stem.includes(look(file))))
  // Regular faces first: a family's bold or italic file covers the same characters but reads oddly in a report.
  const rank = (file) => /regular|book|roman/i.test(file) ? 0 : /bold|italic|oblique|light|thin|medium|black|heavy|semi/i.test(file) ? 2 : 1
  const ordered = [...likely.sort((a, b) => rank(a) - rank(b)), ...files.filter((file) => !likely.includes(file))]
  // A few files at a time: a font that is not installed means reading every file's names.
  for (let at = 0; at < ordered.length; at += 16) {
    const batch = await Promise.all(ordered.slice(at, at + 16).map(async (file) => ({ file, face: (await readFontNames(file)).find((item) => faceMatches(item, name)) })))
    const hit = batch.find((item) => item.face)
    if (hit) return { file: hit.file, family: hit.face.names.typographic ?? hit.face.names.family ?? name }
  }
  return undefined
}

async function fontFiles(dir, depth) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const nested = depth > 0 ? await Promise.all(entries.filter((entry) => entry.isDirectory()).slice(0, 200).map((entry) => fontFiles(path.join(dir, entry.name), depth - 1))) : []
  return [...entries.filter((entry) => !entry.isDirectory() && /\.(ttf|otf|ttc|otc)$/i.test(entry.name)).map((entry) => path.join(dir, entry.name)), ...nested.flat()]
}
