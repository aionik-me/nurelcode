import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { removeLast } from "./fixtures/remove-last.js"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
const mint = JSON.parse(await readFile(fileURLToPath(new URL("../designs/mint.json", import.meta.url)), "utf8"))

function execute(args, cwd, env) {
  return new Promise((resolve, reject) => {
    const registry = args.includes("--registry") ? [] : ["--registry", path.join(cwd, ".nurel", "workflow.json")]
    const child = spawn(process.execPath, [cli, ...registry, ...args], { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    let errors = ""
    child.stdout.on("data", (chunk) => { output += chunk })
    child.stderr.on("data", (chunk) => { errors += chunk })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, output, errors }))
  })
}

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-theme-cli-"))
  removeLast(t, directory)
  return directory
}

test("theme list, set and check work without a registry; a theme of yours is listed and set like NurelCode's", async (t) => {
  const directory = await temporary(t)
  const env = { XDG_CONFIG_HOME: path.join(directory, "config") }
  const run = (...args) => execute([...args, "--workspace", directory], directory, env)
  const saved = () => readFile(path.join(env.XDG_CONFIG_HOME, "nurelcode", "theme.json"), "utf8").then(JSON.parse)

  const listed = await run("theme", "list")
  assert.equal(listed.code, 0, listed.errors)
  assert.match(listed.output, /^Adventure\n {2}castle-keep +Castle Keep +dark · weathered stone, moss and torchlight$/m)
  assert.match(listed.output, /^\* nurelcode +NurelCode /m)
  assert.match(listed.output, /^In use: NurelCode\. nurelcode theme set THEME chooses another\.$/m)
  assert.doesNotMatch(listed.output, /skin/i)
  assert.doesNotMatch(listed.output, /^Runtime$|dracula|Runtime default/m, "the runtime's built-in themes are not listed")
  assert.doesNotMatch(listed.output, /opencode|problem:/i)
  assert.ok(listed.output.indexOf("Adventure\n") < listed.output.indexOf("NurelCode\n"))

  const castle = await run("theme", "set", "castle-keep")
  assert.equal(castle.output, "Theme Castle Keep selected; open nurelcode or restart it to see it.\n")
  assert.deepEqual(await saved(), { theme: "castle-keep" })
  assert.match((await run("theme", "list")).output, /^\* castle-keep /m)
  const extra = await run("theme", "set", "castle-keep", "parchment")
  assert.equal(extra.code, 1)
  assert.match(extra.errors, /Use theme set THEME: each theme brings its own design/)
  assert.notEqual((await run("theme", "set", "dracula")).code, 0, "a runtime built-in theme is no longer offered")

  await mkdir(path.join(directory, ".nurel", "themes"), { recursive: true })
  await writeFile(path.join(directory, ".nurel", "themes", "mine.json"), JSON.stringify({ name: "mine", label: "Mine", theme: "paper", design: "castle" }))
  await writeFile(path.join(directory, ".nurel", "themes", "broken.json"), "{")
  assert.equal((await run("theme", "set", "mine")).code, 0)
  assert.deepEqual(await saved(), { theme: "mine" })
  const yours = await run("theme", "list")
  assert.match(yours.output, /^Yours\n\* mine +Mine +light$/m)
  assert.match(yours.output, /problem: .*broken\.json: /)

  const unknown = await run("theme", "set", "nope")
  assert.equal(unknown.code, 1)
  assert.match(unknown.errors, /Unknown theme: nope; nurelcode theme list shows them all/)
  assert.equal((await run("theme")).code, 1)
  assert.match((await run("theme", "skins")).errors, /Use theme list, theme set THEME, theme glyphs/)

  const good = path.join(directory, "good.json")
  await writeFile(good, JSON.stringify({ ...mint, name: "good", label: "Good" }))
  assert.deepEqual(await run("theme", "check", good).then((r) => [r.code, r.output]), [0, `${good}: ok\n`])
  const named = path.join(directory, "named.json")
  await writeFile(named, JSON.stringify({ name: "named", label: "Named", theme: "dracula", design: "rune" }))
  assert.deepEqual(await run("theme", "check", named).then((r) => [r.code, r.output]), [0, `${named}: ok\n`])
  const bad = path.join(directory, "bad.json")
  await writeFile(bad, JSON.stringify({ ...mint, name: "bad", label: "Bad", motion: "wild" }))
  const failed = await run("theme", "check", bad)
  assert.equal(failed.code, 1)
  assert.match(failed.output, /bad\.json: motion must be/)
  await writeFile(bad, JSON.stringify({ name: "bad", label: "Bad", design: "nope" }))
  assert.match((await run("theme", "check", bad)).output, /bad\.json: design must be one of .*castle/)
  await writeFile(bad, "{")
  assert.equal((await run("theme", "check", bad)).code, 1)
  const missing = await run("theme", "check", path.join(directory, "none.json"))
  assert.equal(missing.code, 1)
  assert.match(missing.output, /cannot read/)
})

test("theme set castle-keep gives the castle's colors and the castle's design", async (t) => {
  const directory = await temporary(t)
  const env = { XDG_CONFIG_HOME: path.join(directory, "config") }
  assert.equal((await execute(["theme", "set", "castle-keep", "--workspace", directory], directory, env)).code, 0)
  const { currentLook } = await import("../src/launch-screen.js")
  const look = await currentLook({ workspace: directory, env: { ...env, NURELCODE_GLYPHS: "full" } })
  assert.equal(look.theme.name, "castle-keep")
  assert.deepEqual([look.colors.primary, look.colors.background], ["#e8b04a", "#16171a"], "the castle's torchlight on its stone")
  assert.deepEqual([look.design.glyphs.border.tl, look.design.glyphs.bar, look.design.glyphs.spinner, look.design.glyphs.logo, look.design.motion],
    ["╬", { on: "♥", off: "♡" }, ["◇", "◈", "◆", "◈"], "◢▲◣", "full"], "tower corners, heart containers and the spinning gem")
})

test("nurelcode skin is gone: each of its commands names the theme command to use instead", async (t) => {
  const directory = await temporary(t)
  const env = { XDG_CONFIG_HOME: path.join(directory, "config") }
  for (const args of [["skin", "list"], ["skin", "set", "castle"], ["skin", "glyphs", "basic"], ["skin"], ["skin", "-h"]]) {
    const result = await execute([...args, "--workspace", directory], directory, env)
    assert.equal(result.code, 1, args.join(" "))
    assert.equal(result.output, "")
    assert.match(result.errors, /nurelcode skin is now part of themes: use nurelcode theme list, theme set THEME, theme glyphs, theme font, theme test or theme check FILE/)
    assert.equal(result.errors.trim().split("\n").length, 1, `${args.join(" ")}: one line`)
  }
  await assert.rejects(readFile(path.join(env.XDG_CONFIG_HOME, "nurelcode", "theme.json")), "nothing is saved")
})

test("agent update --avatar persists the avatar and refuses a bad name", async (t) => {
  const directory = await temporary(t)
  const filename = path.join(directory, "workflow.json")
  const init = await execute(["init", "--registry", filename], directory, {})
  assert.equal(init.code, 0, init.errors)
  const ok = await execute(["agent", "update", "nurel", "--avatar", "orb", "--registry", filename], directory, {})
  assert.equal(ok.code, 0, ok.errors)
  assert.equal(JSON.parse(await readFile(filename, "utf8")).appearance.nurel.avatar, "orb")
  const before = await readFile(filename, "utf8")
  for (const extra of [["--icon", "x"], ["--color", "accent"], ["--steps", "5"], ["--profile", "p"], ["--description", "d"]]) {
    const mixed = await execute(["agent", "update", "nurel", "--avatar", "bot", ...extra, "--registry", filename], directory, {})
    assert.equal(mixed.code, 1, extra.join(" "))
    assert.match(mixed.errors, /built-in coordinator/)
    assert.equal(await readFile(filename, "utf8"), before, `${extra.join(" ")} left the registry unchanged`)
  }
  const bad = await execute(["agent", "update", "nurel", "--avatar", "Bad Name", "--registry", filename], directory, {})
  assert.equal(bad.code, 1)
  assert.match(bad.errors, /appearance\.nurel\.avatar/)
})

test("hostile theme files cannot print terminal escape sequences through problem messages", async (t) => {
  const home = await temporary(t)
  const workspace = path.join(home, "ws")
  await mkdir(path.join(workspace, ".nurel", "themes"), { recursive: true })
  await writeFile(path.join(workspace, ".nurel", "themes", "evil.json"), "\u001b]0;pwned\u0007")
  await writeFile(path.join(workspace, ".nurel", "themes", "evil\u001b[2J.json"), "{}")
  const listed = await execute(["theme", "list", "--workspace", workspace], home, { XDG_CONFIG_HOME: path.join(home, "config") })
  assert.match(listed.output, /problem: .*evil\.json/)
  assert.doesNotMatch(listed.output, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/)
  const checked = await execute(["theme", "check", path.join(workspace, ".nurel", "themes", "evil.json")], home, {})
  assert.equal(checked.code, 1)
  assert.doesNotMatch(checked.output, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/)
})

test("theme glyphs saves a tier with the theme, theme set keeps it, auto removes it; theme font explains the choice", async (t) => {
  const directory = await temporary(t)
  const config = path.join(directory, "config")
  // The tier chosen for this run follows the saved choice, not the variable the test runner sets.
  const env = { XDG_CONFIG_HOME: config, NURELCODE_GLYPHS: "" }
  const run = (...args) => execute([...args, "--workspace", directory], directory, env)
  const saved = async () => JSON.parse(await readFile(path.join(config, "nurelcode", "theme.json"), "utf8"))

  const set = await run("theme", "glyphs", "box")
  assert.equal(set.code, 0, set.errors)
  assert.match(set.output, /^Glyphs set to box; open nurelcode or restart it to see it\.$/m)
  assert.equal((await saved()).glyphs, "box")
  assert.deepEqual(await saved(), { theme: "nurelcode", glyphs: "box" })
  assert.equal((await run("theme", "set", "paper")).code, 0)
  assert.deepEqual(await saved(), { theme: "paper", glyphs: "box" }, "choosing a theme keeps the glyphs")
  const list = await run("theme", "glyphs", "list")
  assert.match(list.output, /^\* box {4}Box: box lines and shapes, no blocks/m)
  assert.match(list.output, /^ {2}auto {3}Measure the terminal's font: (full|box|basic|ascii) here/m)
  const show = await run("theme", "glyphs")
  assert.match(show.output, /^Glyphs: box \(auto would draw (full|box|basic|ascii) here.*\. nurelcode theme font shows what the font covers\.$/m)
  const font = await run("theme", "font")
  assert.equal(font.code, 0, font.errors)
  assert.match(font.output, /^Terminal: {2}/m)
  assert.match(font.output, /^Coverage by tier:$/m)
  assert.match(font.output, /^Glyphs: {4}box, from your choice$/m)
  assert.match(font.output, /^nurelcode theme glyphs auto measures the font again\.$/m)
  const auto = await run("theme", "glyphs", "auto")
  assert.match(auto.output, /^Glyphs set to auto, which draws (full|box|basic|ascii) here/m)
  assert.equal((await saved()).glyphs, undefined)
  const wrong = await run("theme", "glyphs", "fancy")
  assert.equal(wrong.code, 1)
  assert.match(wrong.errors, /Use theme glyphs auto\|full\|box\|basic\|ascii/)
})
