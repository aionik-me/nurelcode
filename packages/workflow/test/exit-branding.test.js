import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { brandSessionExit, installExitBranding } from "../src/exit-branding.js"
import { saveSessionTheme } from "../src/theme.js"
import { tuiRuntime } from "../src/engine/ui.js"
import { removeLast } from "./fixtures/remove-last.js"

const banner = [
  "                     ▄     ",
  "  █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█",
  "  █  █ █  █ █▀▀▀ █  █ █    █  █ █  █ █▀▀▀",
  "  ▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀",
  "",
  "  \x1b[90mSession   \x1b[0m\x1b[1mA saved session\x1b[0m",
  "  \x1b[90mContinue  \x1b[0m\x1b[1mopencode -s ses_123ABC\x1b[0m",
  "",
  "",
].join("\n")
const strip = (text) => text.replace(/\x1b\[[0-9;]*m/g, "")

test("runtime exit branding preserves session identity and leaves other output unchanged", () => {
  const result = brandSessionExit(banner)
  assert.match(strip(result), /NurelCode|█/)
  assert.match(strip(result), /Session {3}A saved session/)
  assert.match(result, /nurelcode -s ses_123ABC/)
  assert.doesNotMatch(result, /opencode -s/)
  assert.match(result, /\x1b\[0;38;2;117;230;165m/)
  const narrow = brandSessionExit(banner, { columns: 30, color: false })
  assert.match(narrow, /NurelCode/)
  assert.doesNotMatch(narrow, /█|\x1b/)
  assert.match(narrow, /Continue  nurelcode -s ses_123ABC/)
  const bytes = Buffer.from(banner)
  assert.equal(brandSessionExit(bytes), bytes)
  for (const other of ["opencode -s ses_123ABC", JSON.stringify({ text: banner }), `Model says:\n${banner}`, "\x1b[H\x1b[2J", banner.replace("ses_123ABC", "undefined")])
    assert.equal(brandSessionExit(other), other)
})

test("exiting a review child prints the main chat's usable resume command", async (t) => {
  const stream = new PassThrough()
  const renderer = { destroy() {} }
  const rt = tuiRuntime({ app: { version: "1.19.4" }, keymap: {}, renderer })
  await installExitBranding(rt.terminal.decorateExit, stream, await looks(t), (id) => id === "ses_123ABC" ? "ses_main" : id)
  renderer.destroy()
  stream.write(banner)
  const result = stream.read().toString()
  assert.match(result, /Continue  nurelcode -s ses_main/)
  assert.doesNotMatch(result, /ses_123ABC|A saved session/)
  stream.end()
})

test("exit shim attaches after renderer stdout restoration and preserves stream behavior", async (t) => {
  const stream = new PassThrough()
  const chunks = []
  stream.on("data", (chunk) => chunks.push(chunk))
  const write = stream.write
  const renderer = { destroy() { stream.write = write; return "destroyed" } }
  const host = { app: { version: "1.19.4" }, keymap: {}, renderer }
  const loading = installExitBranding(tuiRuntime(host).terminal.decorateExit, stream, await looks(t))
  const installed = renderer.destroy
  assert.equal(installExitBranding(tuiRuntime(host).terminal.decorateExit, stream), undefined)
  assert.equal(renderer.destroy, installed)
  assert.equal(stream.write, write)
  await loading
  assert.equal(stream.write("ordinary output\n"), true)
  assert.equal(renderer.destroy(), "destroyed")
  assert.notEqual(stream.write, write)
  assert.equal(stream.write("after cleanup\n"), true)
  await new Promise((resolve, reject) => stream.write(banner, "utf8", (error) => error ? reject(error) : resolve()))
  const result = Buffer.concat(chunks).toString()
  assert.match(result, /^ordinary output\nafter cleanup\n/)
  assert.match(result, /nurelcode -s ses_123ABC/)
  // Not a terminal: plain text.
  assert.doesNotMatch(result, /\x1b/)
  stream.end()
})

test("the exit graphic shows the theme and team in use, read at exit, in the colors the terminal takes", async (t) => {
  const env = await looks(t, { theme: "castle-keep" }, { COLORTERM: "truecolor" })
  const exit = async (overrides = {}) => {
    const stream = Object.assign(new PassThrough(), { isTTY: true, columns: 100 })
    const chunks = []
    stream.on("data", (chunk) => chunks.push(chunk))
    const renderer = { destroy() {} }
    await installExitBranding(tuiRuntime({ app: { version: "1.19.4" }, keymap: {}, renderer }).terminal.decorateExit, stream, { ...env, ...overrides })
    renderer.destroy()
    await new Promise((resolve, reject) => stream.write(banner, "utf8", (error) => error ? reject(error) : resolve()))
    stream.end()
    return Buffer.concat(chunks).toString()
  }
  const castle = await exit()
  assert.match(strip(castle), /Theme {5}◢▲◣ Castle Keep/)
  assert.match(castle, /38;2;232;176;74m▲/)
  // The team wears Castle Keep's cast: a knight, a golem coder and a ghost reviewer. The coder's
  // registry color, a theme token, is resolved in Castle Keep; the disabled reviewer is left out.
  assert.match(castle, /38;2;134;173;230m▐█• •█▌/)
  assert.match(strip(castle), / ▐═╪═▌ {4}▐█• •█▌ {3}▌• •▐\n/)
  // A theme and glyphs picked during the session show at exit; ASCII glyphs draw in plain ASCII.
  await writeFile(path.join(env.XDG_CONFIG_HOME, "nurelcode", "theme.json"), JSON.stringify({ theme: "sakura", glyphs: "ascii" }))
  const sakura = await exit({ NURELCODE_GLYPHS: "" })
  assert.match(strip(sakura), /^[\x20-\x7e\n]*$/)
  assert.match(strip(sakura), /Theme {5}\*-o Sakura/, "a blossom on its branch, in ASCII")
  assert.match(sakura, /38;2;180;49;93m\^/)
  saveSessionTheme(path.join(env.XDG_CONFIG_HOME, "nurelcode"), "ses_123ABC", "paper")
  assert.match(strip(await exit()), /Theme .*Paper/)
  saveSessionTheme(path.join(env.XDG_CONFIG_HOME, "nurelcode"), "ses_123ABC")
  const fallback = await exit({ COLORTERM: "" })
  assert.match(fallback, /38;5;\d+m/)
  assert.doesNotMatch(fallback, /38;2;/)
  assert.doesNotMatch(await exit({ NO_COLOR: "1" }), /\x1b/)
  // No saved choice and no registry: NurelCode's theme and the role defaults.
  const plain = await exit({ XDG_CONFIG_HOME: path.join(env.XDG_CONFIG_HOME, "missing"), NUREL_WORKFLOW_REGISTRY: path.join(env.XDG_CONFIG_HOME, "missing.json") })
  assert.match(strip(plain), /Theme {5}◢◤ NurelCode/)
  assert.match(plain, /38;2;230;190;122m│• •│/)
})

// A config folder with a saved theme choice, and a roster and registry looks as the launcher passes them.
async function looks(t, choice, extra = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-exit-"))
  removeLast(t, directory)
  await mkdir(path.join(directory, "nurelcode"), { recursive: true })
  if (choice) await writeFile(path.join(directory, "nurelcode", "theme.json"), JSON.stringify(choice))
  const registry = path.join(directory, "workflow.json")
  await writeFile(registry, JSON.stringify({ version: 1, appearance: { coder: { color: "accent" } } }))
  return {
    XDG_CONFIG_HOME: directory, NUREL_WORKFLOW_REGISTRY: registry, NURELCODE_GLYPHS: "full", ...extra,
    NUREL_WORKFLOW_ROSTER: JSON.stringify({ coordinator: { id: "nurel" }, specialists: [
      { id: "coder", enabled: true, kind: "agent", role: "coder" }, { id: "code-review", enabled: true, kind: "agent", role: "reviewer" },
      { id: "spare", enabled: false, kind: "agent", role: "reviewer" }] }),
  }
}
