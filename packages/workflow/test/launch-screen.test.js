import { test } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { closeSync, existsSync, openSync, readFileSync, writeSync } from "node:fs"
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { currentLook, launchFrame, launchScreen, plainLaunch } from "../src/launch-screen.js"
import { attachTui, prepareTui } from "../src/tui-config.js"
import { cellWidth } from "../src/ui/cells.js"
import { removeLast } from "./fixtures/remove-last.js"

const glyphs = { ascii: false, logo: "◢◤", ellipsis: "…", bar: { on: "▰", off: "▱" } }
const colors = { background: "#07100d", primary: "#75e6a5", textMuted: "#7f9b8a", text: "#e1eee6" }
// The cells a frame leaves on a terminal of `columns` x `rows`: each cursor move, then its text.
const cells = (frame, columns, rows) => {
  const screen = Array.from({ length: rows }, () => " ".repeat(columns))
  for (const [, row, column, text] of frame.matchAll(/\x1b\[(\d+);(\d+)H((?:[^\x1b]|\x1b\[[\d;]*m)*)/g)) {
    const plain = text.replace(/\x1b\[[\d;]*m/g, "")
    const line = screen[row - 1]
    screen[row - 1] = line.padEnd(column - 1).slice(0, column - 1) + plain + line.slice(column - 1 + plain.length)
  }
  return screen
}

test("the loading screen fills the terminal in the theme's background and says, centred, what the launch does", () => {
  const frame = launchFrame({ columns: 100, rows: 30, colors, glyphs, status: "starting the runtime…", tick: 4, version: "0.7.0" })
  assert.match(frame, /\x1b\[48;2;7;16;13m/, "the theme's background")
  assert.match(frame, /\x1b\[38;2;117;230;165m\x1b\[1m◢◤ NurelCode/, "the theme's logo and the name in the primary color, bold")
  const screen = cells(frame, 100, 30)
  const middle = screen[14]
  assert.equal(middle.trim(), "◢◤ NurelCode · starting the runtime…")
  assert.equal(middle.indexOf("◢"), Math.floor((100 - cellWidth(middle.trim())) / 2), "centred")
  assert.match(screen[16], /▱▱▰▰▰▱/, "the theme's sweep, moved along by the tick")
  assert.match(screen[28], /^ {2}╱ NurelCode +local first · 0\.7\.0 {2}$/, "the home screen's footer")
  const ascii = cells(launchFrame({ columns: 30, rows: 3, colors, glyphs: { ascii: true, logo: "//", ellipsis: "~", bar: { on: "#", off: "-" } },
    status: "waiting for another launch to finish preparing the runtime…", version: "0.7.0" }), 30, 3)
  assert.ok(ascii.every((line) => /^[\x20-\x7e]*$/.test(line) && cellWidth(line) === 30), "ASCII glyphs draw in ASCII, and a long status is cut to the terminal")
  assert.match(ascii[0], /\/\/ NurelCode - waiting.*~/)
})

// The screen writes to a file standing in for the terminal, as do the launch's two output streams,
// which it holds meanwhile.
async function screenOn(t) {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-launch-screen-"))
  removeLast(t, folder)
  const file = path.join(folder, "terminal")
  const fd = openSync(file, "w")
  const output = Object.assign(new EventEmitter(), { fd, columns: 100, rows: 12 })
  const stream = () => ({ write: (chunk) => writeSync(fd, String(chunk)) > 0 })
  const streams = [stream(), stream()]
  const screen = await launchScreen({ output, streams, env: { XDG_CONFIG_HOME: path.join(folder, "config"), NURELCODE_MOTION: "off", NURELCODE_GLYPHS: "full" } })
  // A check that failed early still gives the stand-in terminal back before it closes.
  t.after(() => {
    screen.release()
    closeSync(fd)
  })
  return { screen, streams, written: () => readFileSync(file, "utf8") }
}

// Terminal.app's alternate-screen entry and DECSC/DECRC share one saved-cursor slot. Model that
// contract over the bytes the real screen writes, including a runtime entering the same buffer.
function terminalState(text) {
  const state = { row: 3, column: 7, saved: { row: 3, column: 7 }, alternate: false }
  for (const [token, row, column] of text.matchAll(/\x1b\[(\d+);(\d+)H|\x1b\[\?1049[hl]|\x1b8|\x1b\[[\d;?]*[A-Za-z]|[^\x1b]+/g)) {
    if (token === "\x1b[?1049h") { state.saved = { row: state.row, column: state.column }; state.alternate = true; state.row = 1; state.column = 1; continue }
    if (token === "\x1b[?1049l") { state.alternate = false; state.row = state.saved.row; state.column = state.saved.column; continue }
    if (token === "\x1b8") { state.row = state.saved.row; state.column = state.saved.column; continue }
    if (row) { state.row = Number(row); state.column = Number(column); continue }
    if (token.startsWith("\x1b")) continue
    for (const character of token) {
      if (character === "\r") { state.column = 1; continue }
      if (character === "\n") { state.row += 1; continue }
      state.column += cellWidth(character)
    }
  }
  return { row: state.row, column: state.column, alternate: state.alternate }
}

for (const warning of [false, true]) test(`the runtime's alternate-screen entry preserves the shell cursor${warning ? " after replaying a warning" : ""}`, async (t) => {
  const setup = await screenOn(t)
  if (warning) setup.streams[1].write("A launch warning\r\n")
  setup.screen.handOver()
  assert.equal(terminalState(setup.written()).alternate, true, "the loading screen stays up until the runtime draws")
  const ended = terminalState(`${setup.written()}\x1b[?1049h\x1b[9;4Hruntime\x1b[?1049l`)
  assert.deepEqual(ended, { row: warning ? 4 : 3, column: warning ? 1 : 7, alternate: false }, "nested screen entry must not replace the shell's saved cursor with the loading frame's cursor")
})

test("a terminal write failure while starting restores streams and removes screen handlers", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-launch-closed-"))
  removeLast(t, folder)
  const events = ["exit", "SIGINT", "SIGTERM", "SIGHUP"]
  const before = events.map((event) => process.listeners(event))
  const output = Object.assign(new EventEmitter(), { fd: 2147483647, columns: 80, rows: 24 })
  const streams = [{ write: () => true }, { write: () => true }]
  const writes = streams.map((stream) => stream.write)
  // A regressed initializer returns no controls to release. Remove only the handlers this attempt
  // added so a failing assertion cannot change later tests or intercept the worker's exit.
  t.after(() => events.forEach((event, index) => process.listeners(event).filter((handler) => !before[index].includes(handler)).forEach((handler) => process.off(event, handler))))
  await assert.rejects(launchScreen({ output, streams, env: { XDG_CONFIG_HOME: path.join(folder, "config"), NURELCODE_MOTION: "off" } }), { code: "EBADF" })
  assert.deepEqual(streams.map((stream) => stream.write), writes, "the caller's logging must work after screen setup fails")
  assert.deepEqual(events.map((event) => process.listenerCount(event)), before.map((listeners) => listeners.length))
  assert.equal(output.listenerCount("resize"), 0)
})

test("a terminal that drains slowly (a slow ssh link) never holds the launch up: frames it has not taken are skipped, and each one it gets is whole", async (t) => {
  const { execFileSync } = await import("node:child_process")
  const { constants, readSync } = await import("node:fs")
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-launch-slow-"))
  removeLast(t, folder)
  const fifo = path.join(folder, "terminal")
  execFileSync("mkfifo", [fifo])
  // The terminal's end reads only when this test lets it; the screen's end never waits on it.
  const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK)
  const writer = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)
  t.after(() => { closeSync(reader); closeSync(writer) })
  const output = Object.assign(new EventEmitter(), { fd: writer, columns: 200, rows: 60 })
  const streams = [{ write: () => true }, { write: () => true }]
  const screen = await launchScreen({ output, streams, env: { XDG_CONFIG_HOME: path.join(folder, "config"), NURELCODE_MOTION: "off", NURELCODE_GLYPHS: "full" } })
  const started = performance.now()
  for (let step = 0; step < 300; step++) screen.status(`checking model ${step}…`)
  const spent = performance.now() - started
  assert.ok(spent < 1000, `300 frames for a terminal that reads nothing took ${Math.round(spent)} ms`)
  // The terminal reads, slowly, until it has everything the screen still had to give it.
  const chunks = []
  const buffer = Buffer.alloc(4096)
  const read = () => {
    const got = (() => { try { return readSync(reader, buffer) } catch (error) { if (error.code === "EAGAIN") return 0; throw error } })()
    if (got) chunks.push(Buffer.from(buffer.subarray(0, got)))
    return got
  }
  for (let quiet = 0; quiet < 10;) {
    quiet = read() ? 0 : quiet + 1
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  screen.status("last word…")
  for (let quiet = 0; quiet < 10;) {
    quiet = read() ? 0 : quiet + 1
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  screen.release()
  while (read()) {}
  const text = Buffer.concat(chunks).toString()
  const frames = text.split("\x1b[?2026h").slice(1)
  assert.ok(frames.length < 100, `${frames.length} frames sent: those drawn while the terminal was behind are skipped`)
  assert.ok(frames.every((frame) => frame.includes("\x1b[?2026l")), "every frame the terminal got is whole")
  assert.match(text, /last word…/, "a frame drawn once it drained shows")
  assert.ok(text.endsWith("\x1b[0m\x1b[?25h\x1b[?1049l"), "leaving comes after the last frame, whole")
})

test("a launch that fails before its runtime starts leaves the loading screen, then shows what it said", async (t) => {
  const { screen, streams, written } = await screenOn(t)
  assert.match(written(), /^\x1b\[\?1049h\x1b\[\?25l\x1b\[\?2026h/, "the alternate screen, then a frame drawn at once")
  streams[1].write("Invalid registry: main is missing\n")
  screen.note("Upgrading the private runtime from 1.4.3 to 1.19.3…")
  assert.doesNotMatch(written(), /Invalid registry/, "nothing is written over the screen")
  assert.match(written(), /Upgrading the private runtime from 1\.4\.3 to 1\.19\.3…/, "a note shows on the screen")
  screen.release()
  const text = written()
  const left = text.lastIndexOf("\x1b[?1049l")
  assert.ok(left > 0 && text.indexOf("Invalid registry: main is missing\n") > left, "the error follows on the shell's screen")
  assert.ok(text.indexOf("Upgrading the private runtime from 1.4.3 to 1.19.3…\n") > left, "a note is kept for the shell's screen too")
  assert.equal(text.slice(left - 6, left), "\x1b[?25h", "the cursor is shown again as the screen is left")
})

test("the runtime starts on the loading screen; what the launch said goes to the shell's screen first", async (t) => {
  const { screen, streams, written } = await screenOn(t)
  streams[1].write("Running over SSH: a dropped connection ends this session\n")
  screen.handOver()
  const text = written()
  const left = text.lastIndexOf("\x1b[?1049l")
  const warning = text.indexOf("Running over SSH")
  const entered = text.lastIndexOf("\x1b[?1049h")
  assert.ok(left > 0 && warning > left && entered > warning, "left, the warning on the shell's screen, then the loading screen again")
  assert.ok(text.slice(entered).includes("NurelCode"), "the screen is drawn again for the runtime to start on")
  assert.match(text.slice(entered), /starting the runtime · \d+\.\d s…/, "the frame the runtime starts on says how long the launch has run")
  const before = written().length
  screen.status("ignored once handed over")
  assert.equal(written().length, before, "once handed over, the screen draws nothing more")
  screen.release()
  assert.ok(written().endsWith("\x1b[?1049l"), "a runtime that did not start gives the terminal back")
})

test("the runtime starts in the theme the loading screen showed, installed first where the runtime reads it", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-launch-look-"))
  removeLast(t, folder)
  const env = { XDG_CONFIG_HOME: path.join(folder, "config") }
  await mkdir(path.join(folder, "config", "nurelcode"), { recursive: true })
  await writeFile(path.join(folder, "config", "nurelcode", "theme.json"), JSON.stringify({ theme: "amber", glyphs: "ascii" }))
  const look = await currentLook({ env })
  assert.deepEqual([look.theme.name, look.design.glyphs.ascii, look.design.motion, typeof look.colors.background], ["amber", true, "calm", "string"])
  const registry = { main: "lan/glm", providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { glm: { id: "glm", context: 8192 } } } }, specialists: {} }
  const read = async (ui) => JSON.parse(await readFile(ui.tuiConfig, "utf8"))
  const installed = path.join(folder, "config", "nurelcode", "runtime", "opencode", "themes", "amber.json")
  const first = await prepareTui(registry, env, true, undefined, [], { look })
  t.after(() => first.cleanup())
  const config = await read(first)
  assert.deepEqual([config.theme, config.plugin[0][1].look.theme, config.plugin[0][1].look.design.glyphs.tier, config.plugin[0][1].look.design.motion], ["amber", "amber", "ascii", "calm"],
    "the runtime's first frame and the plugin's are in the theme and its design")
  assert.equal(await readFile(installed, "utf8"), await readFile(look.theme.path, "utf8"), "installed as the runtime installs it: NurelCode's file under its name")
  // Only the themes folder of the runtime's own config folder is written; the shared one stays as it is.
  assert.equal(existsSync(path.join(folder, "config", "opencode", "themes")), false)
  // An earlier installed version must be refreshed before the runtime draws, not by the later plugin.
  const previous = JSON.parse(await readFile(installed, "utf8"))
  previous.theme.background = "#123456"
  await writeFile(installed, JSON.stringify(previous))
  const second = await prepareTui(registry, env, true, undefined, [], { look })
  t.after(() => second.cleanup())
  assert.equal((await read(second)).theme, "amber")
  assert.equal(await readFile(installed, "utf8"), await readFile(look.theme.path, "utf8"))
})

test("an attach refreshes custom theme colors before handoff, replaces links without writing through them, and leaves matching bytes alone", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-launch-refresh-"))
  removeLast(t, folder)
  const env = { XDG_CONFIG_HOME: path.join(folder, "config"), NURELCODE_THEME: "personal", NURELCODE_GLYPHS: "ascii" }
  await mkdir(path.join(folder, "config", "nurelcode", "themes"), { recursive: true })
  await writeFile(path.join(folder, "config", "nurelcode", "themes", "personal.json"), JSON.stringify({ name: "personal", label: "Personal", design: "mint",
    theme: JSON.parse(await readFile(new URL("../themes/paper.json", import.meta.url), "utf8")) }))
  const look = await currentLook({ env, measure: false })
  assert.equal(look.theme.name, "personal")
  const registry = { main: "lan/glm", providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { glm: { id: "glm", context: 8192 } } } }, specialists: {} }
  const host = await prepareTui(registry, env, true, undefined, [], { look, folder })
  t.after(() => host.cleanup())
  const installed = path.join(folder, "config", "nurelcode", "runtime", "opencode", "themes", "nurelcode-personal.json")
  const previous = structuredClone(look.theme.document)
  previous.theme.background = "#123456"
  await writeFile(path.join(folder, "older-theme.json"), JSON.stringify(previous))
  await rm(installed)
  await symlink(path.join(folder, "older-theme.json"), installed)
  const attached = await attachTui(host.tuiConfig, look, env)
  t.after(() => attached.cleanup())
  assert.equal(JSON.parse(await readFile(attached.tuiConfig, "utf8")).theme, "nurelcode-personal")
  assert.deepEqual(JSON.parse(await readFile(installed, "utf8")), look.theme.document)
  assert.equal((await lstat(installed)).isSymbolicLink(), false)
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, "older-theme.json"), "utf8")), previous, "the linked document stays untouched")
  await utimes(installed, new Date(0), new Date(0))
  const unchanged = await attachTui(host.tuiConfig, look, env)
  t.after(() => unchanged.cleanup())
  assert.equal((await stat(installed)).mtimeMs, 0, "matching theme bytes are not rewritten")
})

test("the TUI config takes the runtime's sidebar key with Ctrl held for its second key too, unless the user set that key", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-launch-keys-"))
  removeLast(t, folder)
  const env = { HOME: folder, XDG_CONFIG_HOME: path.join(folder, "config") }
  const registry = { main: "lan/glm", providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { glm: { id: "glm", context: 8192 } } } }, specialists: {} }
  const keybinds = async () => {
    const tui = await prepareTui(registry, env, true, undefined, [], { folder })
    const written = JSON.parse(await readFile(tui.tuiConfig, "utf8")).keybinds
    await tui.cleanup()
    return written
  }
  assert.deepEqual(await keybinds(), { sidebar_toggle: "<leader>b,<leader>ctrl+b" })
  const own = path.join(folder, "config", "nurelcode", "runtime", "opencode")
  await mkdir(own, { recursive: true })
  // The user's own TUI config, which the runtime reads before NurelCode's: a comment and their key.
  await writeFile(path.join(own, "tui.jsonc"), '{ // mine\n "keybinds": { "sidebar_toggle": "<leader>s" } }')
  assert.deepEqual(await keybinds(), {}, "the user's key stays theirs")
})

test("an attach without a TUI config of the host's (a custom one) still starts its UI in the look settings it carries, and hands back the look that UI left", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-launch-custom-"))
  removeLast(t, folder)
  const env = { HOME: folder, XDG_STATE_HOME: path.join(folder, "state") }
  const own = path.join(folder, "state", "nurelcode", "runtime", "opencode")
  await mkdir(own, { recursive: true })
  await writeFile(path.join(own, "kv.json"), JSON.stringify({ sidebar: "hide", timestamps: "hide" }))
  const attached = await attachTui(undefined, undefined, env, { carried: { sidebar: "auto", timestamps: "hide" }, folder })
  assert.equal(attached.tuiConfig, undefined)
  const seen = path.join(attached.stateHome, "opencode", "kv.json")
  assert.deepEqual(JSON.parse(await readFile(seen, "utf8")), { sidebar: "auto", timestamps: "hide" })
  // The user turns the timestamps on in that UI, as the runtime saves its settings.
  await writeFile(seen, JSON.stringify({ sidebar: "auto", timestamps: "show" }))
  assert.deepEqual(await attached.cleanup(), { sidebar: "auto", timestamps: "show" }, "the attach's next UI starts as this one was left")
  assert.deepEqual(JSON.parse(await readFile(path.join(own, "kv.json"), "utf8")), { sidebar: "hide", timestamps: "show" }, "this machine keeps its sidebar; the user's change came back")
})

test("a cold install starts in the saved theme: the theme is installed before the runtime starts, with a complete look and no matrix", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-launch-cold-"))
  removeLast(t, folder)
  const env = { XDG_CONFIG_HOME: path.join(folder, "config"), XDG_STATE_HOME: path.join(folder, "state") }
  const themes = path.join(folder, "config", "nurelcode", "runtime", "opencode", "themes")
  // The runtime's themes folder is there and empty, as prepareRuntimeFolders leaves it on a new machine.
  await mkdir(themes, { recursive: true })
  await writeFile(path.join(folder, "config", "nurelcode", "theme.json"), JSON.stringify({ theme: "paper" }))
  const registry = { main: "lan/glm", providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { glm: { id: "glm", context: 8192 } } } }, specialists: {} }
  const look = await currentLook({ env, measure: false })
  assert.equal(look.theme.name, "paper")
  const ui = await prepareTui(registry, env, true, undefined, [], { look })
  t.after(() => ui.cleanup())
  const config = JSON.parse(await readFile(ui.tuiConfig, "utf8"))
  assert.equal(config.theme, "paper", "the runtime's first frame is in Paper, not matrix")
  assert.deepEqual(Object.keys(config.plugin[0][1].look), ["name", "theme", "design", "cast"], "the look is complete")
  assert.deepEqual([config.plugin[0][1].look.name, config.plugin[0][1].look.theme], ["paper", "paper"], "the plugin applies the theme already on screen")
  assert.ok(existsSync(path.join(themes, "paper.json")), "Paper is where the runtime reads its themes")
  // Where the theme cannot be installed the runtime cannot show it: no look is handed on, and the plugin picks it.
  const blocked = { XDG_CONFIG_HOME: path.join(folder, "blocked") }
  await mkdir(path.join(folder, "blocked", "nurelcode"), { recursive: true })
  await writeFile(path.join(folder, "blocked", "nurelcode", "runtime"), "")
  const without = await prepareTui(registry, blocked, true, undefined, [], { look })
  t.after(() => without.cleanup())
  const fallback = JSON.parse(await readFile(without.tuiConfig, "utf8"))
  assert.deepEqual([fallback.theme, Object.hasOwn(fallback.plugin[0][1], "look")], ["matrix", false])
})

test("the runtime draws its first frame in the saved theme, never the one its own store remembers, and the plugin applies that same theme", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-launch-first-"))
  removeLast(t, folder)
  const env = { XDG_CONFIG_HOME: path.join(folder, "config"), XDG_STATE_HOME: path.join(folder, "state") }
  const runtime = (base) => path.join(folder, base, "nurelcode", "runtime", "opencode")
  await Promise.all([mkdir(path.join(folder, "config", "nurelcode"), { recursive: true }), mkdir(path.join(runtime("config"), "themes"), { recursive: true }), mkdir(runtime("state"), { recursive: true })])
  // The runtime's store remembers Amber, the theme it showed last; the user's choice is Paper. Both are installed.
  await writeFile(path.join(runtime("state"), "kv.json"), JSON.stringify({ theme: "amber" }))
  await Promise.all(["amber", "paper"].map((name) => writeFile(path.join(runtime("config"), "themes", `${name}.json`), "{}")))
  await writeFile(path.join(folder, "config", "nurelcode", "theme.json"), JSON.stringify({ theme: "paper" }))
  const registry = { main: "lan/glm", providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { glm: { id: "glm", context: 8192 } } } }, specialists: {} }
  const read = async (ui) => JSON.parse(await readFile(ui.tuiConfig, "utf8"))
  // With the loading screen (the font measured) and without one (a launch with no terminal of its own, a host).
  for (const look of [await currentLook({ env }), await currentLook({ env, measure: false })]) {
    const ui = await prepareTui(registry, env, true, undefined, [], { look })
    t.after(() => ui.cleanup())
    const config = await read(ui)
    // The pinned runtime starts in the TUI config's theme and falls back to its store's only without one.
    assert.equal(config.theme, "paper", "the runtime's first frame is in Paper")
    assert.deepEqual(Object.keys(config.plugin[0][1].look), ["name", "theme", "design", "cast"], "nothing differs, so nothing more is said")
    assert.deepEqual([config.plugin[0][1].look.name, config.plugin[0][1].look.theme], ["paper", "paper"], "the plugin applies the theme already on screen")
  }
  // Without the loading screen the font is left to the plugin: the design is the theme's own, or in the tier chosen.
  assert.equal((await currentLook({ env, measure: false })).design.glyphs.tier, undefined)
  await writeFile(path.join(folder, "config", "nurelcode", "theme.json"), JSON.stringify({ theme: "paper", glyphs: "ascii" }))
  assert.equal((await currentLook({ env, measure: false })).design.glyphs.ascii, true)
})

test("an attach's TUI config is the host's in the look this attach asked for, beside it, and gone when it ends", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-launch-attach-"))
  removeLast(t, folder)
  const env = { XDG_CONFIG_HOME: path.join(folder, "config"), XDG_STATE_HOME: path.join(folder, "state") }
  const themes = path.join(folder, "config", "nurelcode", "runtime", "opencode", "themes")
  await mkdir(themes, { recursive: true })
  await Promise.all(["castle-keep", "paper"].map((name) => writeFile(path.join(themes, `${name}.json`), "{}")))
  await writeFile(path.join(folder, "config", "nurelcode", "theme.json"), JSON.stringify({ theme: "paper" }))
  const registry = { main: "lan/glm", providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { glm: { id: "glm", context: 8192 } } } }, specialists: {} }
  const hosts = path.join(folder, "hosts")
  await mkdir(hosts)
  const host = await prepareTui(registry, env, true, undefined, [], { look: await currentLook({ env, measure: false }), folder: hosts })
  t.after(() => host.cleanup())
  const template = await readFile(host.tuiConfig, "utf8")
  const asked = await attachTui(host.tuiConfig, await currentLook({ env: { ...env, NURELCODE_THEME: "castle-keep", NURELCODE_GLYPHS: "basic" }, measure: false }), env)
  const config = JSON.parse(await readFile(asked.tuiConfig, "utf8"))
  assert.equal(path.dirname(path.dirname(asked.tuiConfig)), hosts, "beside the host's, where no cleaning of temporary folders reaches")
  assert.deepEqual([config.theme, config.plugin[0][1].look.name, config.plugin[0][1].look.design.glyphs.tier], ["castle-keep", "castle-keep", "basic"])
  assert.deepEqual({ ...config, theme: undefined, plugin: [[config.plugin[0][0], { ...config.plugin[0][1], look: undefined }]] },
    { ...JSON.parse(template), theme: undefined, plugin: [[JSON.parse(template).plugin[0][0], { ...JSON.parse(template).plugin[0][1], look: undefined }]] }, "the rest is the host's")
  const missing = await attachTui(host.tuiConfig, await currentLook({ env: { ...env, NURELCODE_THEME: "gone" }, measure: false }), env)
  const fallback = JSON.parse(await readFile(missing.tuiConfig, "utf8"))
  assert.deepEqual([fallback.theme, fallback.plugin[0][1].look.note], ["paper", "Your theme gone is not on this machine, so this session shows Paper. /themes changes it."])
  await Promise.all([asked.cleanup(), missing.cleanup()])
  assert.equal(await readFile(host.tuiConfig, "utf8"), template, "the host's own stays as it was")
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, "config", "nurelcode", "theme.json"), "utf8")), { theme: "paper" }, "and so does this machine's choice")
  assert.equal(existsSync(asked.tuiConfig), false)
})

test("the loading screen's fitted design reaches the plugin as data: its glyphs in the font's tier, never its fitter", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-launch-fit-"))
  removeLast(t, folder)
  const env = { XDG_CONFIG_HOME: path.join(folder, "config") }
  await mkdir(path.join(folder, "config", "nurelcode"), { recursive: true })
  await writeFile(path.join(folder, "config", "nurelcode", "theme.json"), JSON.stringify({ theme: "nurelcode", glyphs: "basic" }))
  const look = await currentLook({ env })
  assert.equal(typeof look.design.glyphs.fit?.glyph, "function", "the loading screen draws through the fitter")
  const registry = { main: "lan/glm", providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { glm: { id: "glm", context: 8192 } } } }, specialists: {} }
  const ui = await prepareTui(registry, env, true, undefined, [], { look })
  t.after(() => ui.cleanup())
  const glyphs = JSON.parse(await readFile(ui.tuiConfig, "utf8")).plugin[0][1].look.design.glyphs
  assert.equal(Object.hasOwn(glyphs, "fit"), false)
  assert.equal(glyphs.tier, "basic")
  assert.match(Object.values(glyphs.border).join(""), /^[\x20-\xff]+$/, "the border is already in the basic tier's characters")
  const { oneCell } = await import("../src/ui/avatars.js")
  assert.match(oneCell("◆", glyphs.tier, glyphs.fit), /^[\x20-\xff]$/)
})

test("an old saved skin override no longer changes the look: the launch draws the theme's own design", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-launch-old-"))
  removeLast(t, folder)
  const env = { XDG_CONFIG_HOME: path.join(folder, "config"), NURELCODE_GLYPHS: "full" }
  await mkdir(path.join(folder, "config", "nurelcode"), { recursive: true })
  // Castle Keep's colors drawn in the parchment skin, as NurelCode saved such a choice before.
  await writeFile(path.join(folder, "config", "nurelcode", "skin.json"), JSON.stringify({ theme: "castle-keep", skin: "parchment", name: "parchment" }))
  const look = await currentLook({ env })
  assert.deepEqual([look.theme.name, look.colors.primary], ["castle-keep", "#e8b04a"], "the theme saved stays")
  assert.deepEqual([look.design.glyphs.border.tl, look.design.glyphs.bar, look.design.glyphs.logo], ["╬", { on: "♥", off: "♡" }, "◢▲◣"], "in the castle's design, not parchment's")
  assert.notEqual(look.design.glyphs.border.h, "┄")
})

test("a plain launch (a session, a project, -c) is told apart from every other command, so entry.js draws the screen only for it", () => {
  assert.deepEqual(plainLaunch(["run"]), {})
  assert.deepEqual(plainLaunch(["-c"]), {})
  assert.deepEqual(plainLaunch(["run", "-s", "ses_a", "--workspace=/work/3d"]), { session: "ses_a", workspace: "/work/3d" })
  assert.deepEqual(plainLaunch(["--session", "ses_b"]), { session: "ses_b" })
  // --registry names the registry, wherever it is, not what opens: nurelcode --registry FILE launches as run does.
  assert.deepEqual(plainLaunch(["--registry", "/r.json"]), {})
  assert.deepEqual(plainLaunch(["--registry=/r.json", "run", "-c"]), {})
  assert.deepEqual(plainLaunch(["run", "--workspace", "/work", "--registry", "/r.json"]), { workspace: "/work" })
  for (const args of [[], ["doctor"], ["run", "--", "run", "hello"], ["run", "--agent", "thinker"], ["run", "-s"], ["--workspace", "--help"], ["--continue=yes"], ["--registry", "/r.json", "doctor"]])
    assert.equal(plainLaunch(args), undefined, args.join(" "))
})
