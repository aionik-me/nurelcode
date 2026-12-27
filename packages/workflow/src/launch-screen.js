import { constants, fstatSync, readFileSync, writeSync } from "node:fs"
import { open, readFile } from "node:fs/promises"
import { fitDesign, motionOf } from "./design.js"
import { nurelFolders } from "./folders.js"
import { chooseGlyphTier, glyphChoice, glyphTier } from "./font-tier.js"
import { loadThemes, readThemeChoice, resolveTheme, sessionTheme, startTheme, yourThemeFolders } from "./theme.js"
import { isTier } from "./ui/glyph-tiers.js"
import { asciiText, cellWidth, truncateCells } from "./ui/cells.js"
import { sweepOffset } from "./ui/paint.js"

// What a terminal shows from the moment nurelcode starts until the runtime draws: NurelCode's
// loading screen, in the current theme, on the alternate screen, saying what the launch
// is doing. The runtime starts on it and paints over it (src/cli.js hands the screen over just
// before it starts the runtime). Until then the launcher's own output (warnings, an error) is held
// and written to the shell's screen, where it went before, once the screen is left or handed over;
// a launch that fails, or a Ctrl+C, leaves the alternate screen first. It takes no keys: what the
// user types waits for the runtime's prompt.
const ENTER = "\x1b[?1049h\x1b[?25l"
const LEAVE = "\x1b[0m\x1b[?25h\x1b[?1049l"
// Synchronized output: a terminal that knows it shows the frame between these at once.
const BEGIN = "\x1b[?2026h"
const END = "\x1b[?2026l"
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"]

/**
 * Draws the loading screen on `output` (a terminal) and returns its controls: status(text) says
 * what the launch waits for; note(line) also keeps the line for the shell's screen, as the launch
 * printed it before; handOver() leaves the screen to the runtime about to start; release() gives
 * the terminal back when the runtime did not start. look is the theme it is drawn in.
 * streams: the launch's output streams, held while the screen shows.
 */
export async function launchScreen({ workspace, sessionID, output = process.stdout, env = process.env, streams = [process.stdout, process.stderr] } = {}) {
  const look = await currentLook({ workspace, sessionID, env })
  const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version
  const state = { status: "starting the runtime…", tick: 0, mode: "shown", held: [] }
  const writes = streams.map((stream) => stream.write)
  // The terminal itself, opened anew so it never blocks (the launch's own output stays as it is),
  // where the output is the controlling terminal; else the output's own descriptor.
  const tty = output.isTTY ? await open("/dev/tty", constants.O_WRONLY | constants.O_NONBLOCK | constants.O_NOCTTY).catch(() => undefined) : undefined
  const same = tty && fstatSync(tty.fd).rdev === fstatSync(output.fd).rdev
  if (tty && !same) await tty.close()
  const screen = screenWriter(same ? tty.fd : output.fd)
  // 1049 and DECSC share one saved-cursor slot in Terminal.app. Leave the cursor at the saved
  // shell position, so the runtime's own 1049 entry saves that same position, not the last paint.
  const draw = (frame) => screen.frame(`${BEGIN}${frame}\x1b8${END}`)
  const frame = () => launchFrame({ columns: output.columns || 80, rows: output.rows || 24, colors: look.colors, glyphs: look.design.glyphs, status: state.status, tick: state.tick, version })
  const hold = (stream) => (chunk, encoding, callback) => {
    state.held.push([stream, typeof chunk === "string" ? chunk : Buffer.from(chunk).toString()])
    const done = typeof encoding === "function" ? encoding : callback
    if (done) queueMicrotask(done)
    return true
  }
  const stopHolding = () => {
    streams.forEach((stream, index) => { stream.write = writes[index] })
    clearInterval(timer)
    output.off("resize", redraw)
    process.off("exit", restore)
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
  const replay = () => { for (const [stream, text] of state.held.splice(0)) writes[streams.indexOf(stream)].call(stream, text) }
  // Gives the terminal back: the alternate screen left, then what the launch said meanwhile.
  function restore() {
    if (state.mode !== "shown") return
    state.mode = "left"
    stopHolding()
    screen.now(LEAVE)
    if (same) void tty.close().catch(() => {})
    replay()
  }
  const redraw = () => { if (state.mode === "shown") draw(frame()) }
  const status = (text) => {
    state.status = text
    redraw()
  }
  const handlers = SIGNALS.map((signal) => [signal, () => {
    restore()
    // As the signal would have ended the launch without this screen.
    process.kill(process.pid, signal)
  }])
  const every = { full: 100, calm: 250 }[motionOf(look.design, env)]
  const timer = every ? setInterval(() => { state.tick += 1; redraw() }, every) : undefined
  timer?.unref()
  for (const stream of streams) stream.write = hold(stream)
  output.on("resize", redraw)
  process.once("exit", restore)
  for (const [signal, handler] of handlers) process.on(signal, handler)
  try {
    screen.now(ENTER)
    draw(frame())
  } catch (error) {
    restore()
    throw error
  }
  return {
    look,
    // When it showed, for the launch's timeline (src/startup.js).
    at: Date.now(),
    status,
    note(line) {
      state.held.push([streams.at(-1), `${line}\n`])
      status(line)
    },
    handOver() {
      if (state.mode !== "shown") return
      state.mode = "handed"
      stopHolding()
      // What the launch said goes to the shell's screen, as it did before this screen; the loading
      // screen returns at once for the runtime to start on. Its last frame stays until the runtime
      // draws, which nothing here can see, so it stops moving: it says how long the launch has run.
      // The runtime writes next, so this frame, and any the terminal had not taken whole, is
      // written out first.
      if (state.held.length) {
        screen.now(`${BEGIN}${LEAVE}`)
        replay()
        screen.now(ENTER)
      }
      state.status = `${state.status.replace(/…$/, "")} · ${(performance.now() / 1000).toFixed(1)} s…`
      screen.now(`${BEGIN}${frame()}\x1b8${END}`)
    },
    release() {
      if (state.mode !== "handed") return restore()
      state.mode = "left"
      screen.now(LEAVE)
      if (same) void tty.close().catch(() => {})
    },
  }
}

// The screen's writes on fd. A frame never waits for the terminal, which a slow ssh link drains
// slower than frames are drawn: it is written without blocking, what the terminal did not take is
// written as it drains (retried every RETRY_MS), and a frame drawn meanwhile is skipped. now(text)
// writes text after everything before it, waiting for the terminal: entering and leaving the
// screen, and the frame the runtime starts on. On a descriptor that blocks, every write waits.
const RETRY_MS = 20
function screenWriter(fd) {
  const state = { rest: Buffer.alloc(0), timer: undefined }
  // What the terminal took of the rest: nothing while it is full.
  const push = () => {
    const taken = (() => {
      try {
        return writeSync(fd, state.rest)
      } catch (error) {
        if (error.code === "EAGAIN") return 0
        throw error
      }
    })()
    state.rest = state.rest.subarray(taken)
    return taken
  }
  const later = () => {
    state.timer = undefined
    push()
    if (state.rest.length) state.timer = setTimeout(later, RETRY_MS).unref()
  }
  return {
    frame(text) {
      if (state.rest.length) return
      state.rest = Buffer.from(text)
      later()
    },
    now(text) {
      clearTimeout(state.timer)
      state.timer = undefined
      state.rest = Buffer.concat([state.rest, Buffer.from(text)])
      const pause = new Int32Array(new SharedArrayBuffer(4))
      while (state.rest.length) if (!push()) Atomics.wait(pause, 0, 0, 5)
    },
  }
}

/**
 * A launch of NurelCode's terminal UI with nothing but the session and project to open (entry.js
 * makes a bare nurelcode into run): { session, workspace }, each undefined when not named; -c (the
 * latest session) is what an attach opens anyway. --registry FILE, anywhere, names the registry, not
 * what opens. Undefined for any other command or option, which runs as given. It lives here, beside
 * the screen, so entry.js can tell such a launch and draw the screen before the CLI's modules load.
 */
export function plainLaunch(args) {
  if (!args.length) return undefined
  const given = args.filter((arg, index) => !/^--registry(=|$)/.test(arg) && args[index - 1] !== "--registry")
  const rest = given[0] === "run" ? given.slice(1) : given
  const launch = {}
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined]
    if (["-c", "--continue"].includes(flag) && inline === undefined) continue
    if (!["-s", "--session", "--workspace"].includes(flag)) return undefined
    const value = inline ?? rest[++index]
    if (!value || value.startsWith("-")) return undefined
    launch[flag === "--workspace" ? "workspace" : "session"] = value
  }
  return launch
}

/**
 * The loading screen's frame: the theme's background over the whole terminal, its logo, NurelCode
 * and the status in the middle with its sweep below, and the home screen's footer.
 */
export function launchFrame({ columns, rows, colors, glyphs, status, tick = 0, version }) {
  const text = (value) => glyphs.ascii ? asciiText(value) : glyphs.fit ? glyphs.fit.text(value) : value
  const paint = (fg, value, bold = false) => `${color(38, fg)}${bold ? "\x1b[1m" : ""}${value}\x1b[22m`
  const ground = color(48, colors.background)
  const line = (row, parts) => {
    const width = cellWidth(parts.map((part) => part[1]).join(""))
    return `\x1b[${row};${Math.max(1, Math.floor((columns - width) / 2) + 1)}H${parts.map(([fg, value, bold]) => paint(fg, value, bold)).join("")}`
  }
  const name = text(`${glyphs.logo} NurelCode`)
  const said = truncateCells(text(` · ${status}`), Math.max(0, columns - cellWidth(name) - 2), glyphs.ellipsis)
  const sweep = Math.min(16, Math.max(4, columns - 4))
  const offset = sweepOffset(tick, sweep)
  const middle = Math.max(1, Math.floor(rows / 2))
  const left = glyphs.ascii ? "/ NurelCode" : "╱ NurelCode"
  const right = text(`local first · ${version}`)
  const footer = cellWidth(left) + cellWidth(right) + 6 <= columns
    ? `\x1b[${Math.max(1, rows - 1)};3H${paint(colors.primary, left)}\x1b[${Math.max(1, rows - 1)};${columns - cellWidth(right) - 1}H${paint(colors.textMuted, right)}` : ""
  return `\x1b[0m${ground}${Array.from({ length: rows }, (_, index) => `\x1b[${index + 1};1H${" ".repeat(columns)}`).join("")}`
    + line(middle, [[colors.primary, name, true], [colors.textMuted, said]])
    + (rows > 4 ? line(middle + 2, [[colors.textMuted, glyphs.bar.off.repeat(offset)], [colors.primary, glyphs.bar.on.repeat(3)], [colors.textMuted, glyphs.bar.off.repeat(Math.max(0, sweep - offset - 3))]]) : "")
    + footer
}

/**
 * The theme the terminal UI will show (as `nurelcode theme list` names it, src/theme.js
 * startTheme), its design as the terminal's font draws it (src/font-tier.js) and its colors:
 * { theme, design, colors, note }. A runtime theme NurelCode has no colors for is drawn in
 * NurelCode's own. Light or dark follows the terminal's COLORFGBG when it says, else dark. Without
 * measure the font is left to the terminal UI: the design is in the tier chosen, else the theme's own.
 */
export async function currentLook({ workspace, sessionID, env = process.env, measure = true } = {}) {
  const saved = readThemeChoice(nurelFolders(env).config)
  const choice = glyphChoice(saved?.glyphs, env)
  const [{ themes }, tier] = await Promise.all([loadThemes({ userDirs: yourThemeFolders(nurelFolders(env).config, workspace) }),
    measure ? glyphTier(choice, env) : isTier(choice) ? chooseGlyphTier({ override: choice, env }) : undefined])
  const started = startTheme(themes, saved?.theme, env, sessionTheme(nurelFolders(env).config, sessionID))
  const mode = /;(7|9|1[0-5])$/.test(env.COLORFGBG ?? "") ? "light" : "dark"
  const document = started.theme.document ?? await readFile(started.theme.path ?? themes.get("nurelcode").path, "utf8").then(JSON.parse)
  return { theme: started.theme, design: fitDesign(started.theme.design, tier), colors: resolveTheme(document, mode), ...started.note ? { note: started.note } : {} }
}

// A theme color as an SGR foreground (38) or background (48): #rrggbb, an ANSI number, or the
// terminal's own for "none" and "transparent".
function color(layer, value) {
  if (typeof value === "number") return `\x1b[${layer};5;${value}m`
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(value ?? "")
  return hex ? `\x1b[${layer};2;${hex.slice(1).map((part) => parseInt(part, 16)).join(";")}m` : `\x1b[${layer + 1}m`
}
