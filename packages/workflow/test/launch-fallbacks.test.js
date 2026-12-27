import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { backupRegistry, loadRegistry, saveRegistry } from "../src/registry.js"
import { buildConfig, keyNotes } from "../src/config.js"
import { RUNTIME } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

// No session dead ends (AGENTS.md): what used to refuse a launch or setup outright now starts it, or
// finishes it, and says why with a step that works. A missing key leaves its agent out; a registry
// that cannot be used names its file and its problem, a launch starts on its newest backup that works,
// and nurelcode registry restore puts that backup back; setup's model checks never end setup.

const entry = fileURLToPath(new URL("../src/entry.js", import.meta.url))
const setup = fileURLToPath(new URL("../src/setup.js", import.meta.url))
const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

async function box(t) {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-fallbacks-"))
  removeLast(t, root)
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name === "NURELCODE_BROWSER" || !/^(?:XDG_|NURELCODE_|NUREL_|OPENROUTER_API_KEY$)/.test(name))),
    HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"), XDG_STATE_HOME: path.join(root, "state"), XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"), NURELCODE_KEY_STORE: "file", TMPDIR: root }
  // A stand-in runtime that records what a launch hands it: the agents it configures, the notes its UI
  // shows, and the registry a plugin of this session reads.
  const runtime = path.join(root, "runtime.cjs")
  const registry = new URL("../src/registry.js", import.meta.url).href
  await writeFile(runtime, `#!${process.execPath}
if (process.argv.includes("--version")) { console.log(${JSON.stringify(RUNTIME.version)}); process.exit(0) }
const fs = require("node:fs")
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT)
const tui = JSON.parse(fs.readFileSync(process.env.OPENCODE_TUI_CONFIG, "utf8")).plugin[0][1]
import(${JSON.stringify(registry)}).then((module) => module.loadRegistry(process.env.NUREL_WORKFLOW_REGISTRY)).then((read) => read.main, (error) => "unreadable: " + error.message).then((read) => {
  process.stdout.write("RECORDED" + JSON.stringify({ model: config.model, reviewer: config.agent["code-review"], task: config.agent.nurel.permission.task, warnings: tui.warnings, read }))
})
`, { mode: 0o700 })
  return { root, env, runtime, filename: path.join(root, "workflow.json") }
}

async function nurelcode(args, env, cwd) {
  const child = spawn(process.execPath, [entry, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
  const output = { stdout: "", stderr: "" }
  child.stdout.on("data", (chunk) => { output.stdout += chunk })
  child.stderr.on("data", (chunk) => { output.stderr += chunk })
  const [code] = await once(child, "close")
  const recorded = output.stdout.includes("RECORDED") ? JSON.parse(output.stdout.slice(output.stdout.indexOf("RECORDED") + 8)) : undefined
  return { code, ...output, recorded }
}

// A main on a LAN server no test reaches (launches here skip the checks) and a reviewer on OpenRouter.
function registryWith({ mainOnOpenRouter = false } = {}) {
  const data = structuredClone(example)
  data.providers.lan.models.glm.id = "glm"
  data.providers.openrouter.models.review = { id: "vendor/reviewer", tools: true, context: 131072 }
  data.specialists["code-review"] = { ...data.specialists["code-review"], enabled: true, model: "openrouter/review" }
  if (mainOnOpenRouter) data.main = "openrouter/review"
  return data
}

test("an agent whose key this machine lacks sits out of the build and is named in a note; a keyless main is built as it is", () => {
  const data = registryWith()
  const built = buildConfig(data, "/tmp/registry.json", "/tmp", {})
  assert.deepEqual(built.agent["code-review"], { disable: true })
  assert.equal(built.agent.nurel.permission.task["code-review"], undefined, "main is not offered it")
  assert.equal(built.provider.openrouter, undefined, "nor its server")
  assert.deepEqual(keyNotes(data, {}), [{ group: "models", text: "OPENROUTER_API_KEY is not set on this machine: code-review sits out of this session.",
    fix: "Set it with /key or nurelcode key set OPENROUTER_API_KEY: it joins once nothing runs, with no restart." }])
  assert.equal(buildConfig(data, "/tmp/registry.json", "/tmp", { OPENROUTER_API_KEY: "fixture-key" }).agent["code-review"].model, "openrouter/review")
  assert.deepEqual(keyNotes(data, { OPENROUTER_API_KEY: "fixture-key" }), [])
  const keyless = registryWith({ mainOnOpenRouter: true })
  assert.equal(buildConfig(keyless, "/tmp/registry.json", "/tmp", {}).model, "openrouter/review")
  assert.deepEqual(keyNotes(keyless, {}).map((note) => note.text), ["OPENROUTER_API_KEY is not set on this machine: main's model openrouter/review cannot answer until it is, and code-review sits out of this session."])
})

test("a launch whose agent or main lacks its key still starts: the agent sits out, main waits for set key, and the notes say so", async (t) => {
  const test = await box(t)
  await saveRegistry(test.filename, registryWith())
  const launch = await nurelcode(["--registry", test.filename, "run", "--runtime", test.runtime, "--skip-checks"], test.env, test.root)
  assert.equal(launch.code, 0, launch.stderr)
  assert.deepEqual(launch.recorded.reviewer, { disable: true })
  assert.match(launch.stderr, /^OPENROUTER_API_KEY is not set on this machine: code-review sits out of this session\. Set it with \/key or nurelcode key set OPENROUTER_API_KEY/m)
  assert.ok(launch.recorded.warnings.some((note) => note.text === "OPENROUTER_API_KEY is not set on this machine: code-review sits out of this session."), JSON.stringify(launch.recorded.warnings))
  await saveRegistry(test.filename, registryWith({ mainOnOpenRouter: true }))
  const keylessMain = await nurelcode(["--registry", test.filename, "run", "--runtime", test.runtime, "--skip-checks"], test.env, test.root)
  assert.equal(keylessMain.code, 0, keylessMain.stderr)
  assert.equal(keylessMain.recorded.model, "openrouter/review")
  assert.match(keylessMain.stderr, /main's model openrouter\/review cannot answer until it is/)
})

test("a launch removes the days of the workspace's timing and team logs older than 90 days, and keeps the rest", async (t) => {
  const test = await box(t)
  await saveRegistry(test.filename, registryWith())
  const day = (back) => {
    const at = new Date(Date.now() - back * 86400000)
    return { utc: `${at.toISOString().slice(0, 10)}.jsonl`, local: `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}.jsonl` }
  }
  const timing = path.join(test.root, ".nurel", "timing-log")
  const team = path.join(test.root, ".nurel", "team", "log")
  for (const folder of [timing, team]) await mkdir(folder, { recursive: true })
  for (const back of [1, 200]) {
    await writeFile(path.join(timing, day(back).utc), "")
    await writeFile(path.join(team, day(back).local), "")
  }
  const launch = await nurelcode(["--registry", test.filename, "run", "--runtime", test.runtime, "--skip-checks"], test.env, test.root)
  assert.equal(launch.code, 0, launch.stderr)
  assert.deepEqual([await readdir(timing), await readdir(team)], [[day(1).utc], [day(1).local]])
})

test("each backup of the registry keeps the newest 50 of its backups, and leaves other files there alone", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-backups-"))
  removeLast(t, root)
  const filename = path.join(root, "workflow.json")
  await saveRegistry(filename, registryWith())
  const backups = path.join(root, "backups")
  await mkdir(backups)
  const start = Date.now() - 3600000
  const made = []
  for (let index = 0; index < 60; index++) {
    made.push(path.basename(await backupRegistry(filename, "sync", start + index * 1000)))
    await utimes(path.join(backups, made.at(-1)), new Date(start + index * 1000), new Date(start + index * 1000))
  }
  await writeFile(path.join(backups, "mine.json"), "{}")
  await writeFile(path.join(backups, "other-before-sync-20260101-000000-000.json"), "{}")
  made.push(path.basename(await backupRegistry(filename, "setup")))
  const kept = (await readdir(backups)).filter((name) => name.startsWith("workflow-before-"))
  assert.deepEqual(kept.sort(), made.slice(-50).sort(), "the newest 50, the one just made among them")
  assert.deepEqual((await readdir(backups)).filter((name) => !name.startsWith("workflow-before-")).sort(), ["mine.json", "other-before-sync-20260101-000000-000.json"])
})

test("a registry that cannot be used names its file and its problem; a launch starts on its newest backup that works, read only, and registry restore puts that back", async (t) => {
  const test = await box(t)
  const good = registryWith()
  good.specialists["code-review"].enabled = false
  await saveRegistry(test.filename, good)
  const older = await backupRegistry(test.filename, "setup", Date.now() - 60000)
  await utimes(older, new Date(Date.now() - 60000), new Date(Date.now() - 60000))
  const broken = (await readFile(test.filename, "utf8")).replace('"version": 1,', '"version": 1,,')
  await writeFile(test.filename, broken)
  // A command that reads it says which file, what is wrong, and the step that repairs it.
  const listed = await nurelcode(["--registry", test.filename, "list"], test.env, test.root)
  assert.equal(listed.code, 1)
  assert.ok(listed.stderr.startsWith(`NurelCode's settings in ${test.filename} cannot be used: it is not valid JSON (`), listed.stderr)
  assert.match(listed.stderr, new RegExp(`nurelcode registry restore puts back its newest backup that works, ${path.basename(older).replace(/[.]/g, "\\.")} from \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d, keeping this file beside it; or fix it in an editor\\.\\n$`))

  // A launch is no dead end: it runs on that backup, which every reader of this session's registry
  // reads, and says so; a change made meanwhile is refused with the same words, and nothing is written.
  const launch = await nurelcode(["--registry", test.filename, "run", "--runtime", test.runtime, "--skip-checks"], test.env, test.root)
  assert.equal(launch.code, 0, launch.stderr)
  assert.equal(launch.recorded.read, "lan/glm", "a plugin of the session reads the backup")
  const note = launch.recorded.warnings.find((item) => item.group === "session" && item.text.startsWith(`NurelCode's settings in ${test.filename} cannot be used`))
  assert.ok(note, JSON.stringify(launch.recorded.warnings))
  assert.match(note.text, new RegExp(`This session runs on its newest backup that works, ${path.basename(older).replace(/[.]/g, "\\.")}, read only: a change made here is not saved\\.$`))
  assert.equal(note.fix, "nurelcode registry restore puts that backup back, keeping this file beside it; or fix it in an editor and start again.")
  const select = await nurelcode(["--registry", test.filename, "model", "select", "lan/glm"], test.env, test.root)
  assert.equal(select.code, 1)
  assert.match(select.stderr, /cannot be used: it is not valid JSON/)
  assert.equal(await readFile(test.filename, "utf8"), broken, "nothing was written over the file")

  const restored = await nurelcode(["--registry", test.filename, "registry", "restore"], test.env, test.root)
  assert.equal(restored.code, 0, restored.stderr)
  const kept = (await readdir(path.join(test.root, "backups"))).find((name) => name.startsWith("workflow-before-restore-"))
  assert.ok(kept, "the file it replaced is kept")
  assert.equal(restored.stdout, `Restored ${test.filename} from ${older}. The file it replaced is kept as ${path.join(test.root, "backups", kept)}.\n`)
  assert.equal(await readFile(path.join(test.root, "backups", kept), "utf8"), broken)
  assert.equal((await loadRegistry(test.filename)).main, "lan/glm")
  assert.equal((await nurelcode(["--registry", test.filename, "list"], test.env, test.root)).code, 0)

  // A registry that parses but breaks a rule names that rule; with no backup that works, restore says
  // so and what else repairs it, and a scripted launch has nothing to start on.
  await rm(path.join(test.root, "backups"), { recursive: true })
  await writeFile(test.filename, JSON.stringify({ ...good, version: 2 }))
  const invalid = await nurelcode(["--registry", test.filename, "agents"], test.env, test.root)
  assert.equal(invalid.stderr, `NurelCode's settings in ${test.filename} cannot be used: Registry version must be 1. No backup of it works: fix it in an editor, or move it away and start nurelcode to set it up anew.\n`)
  const none = await nurelcode(["--registry", test.filename, "registry", "restore"], test.env, test.root)
  assert.equal(none.code, 1)
  assert.equal(none.stderr, invalid.stderr)
  const scripted = await nurelcode(["--registry", test.filename, "run", "--runtime", test.runtime, "--skip-checks", "--", "run", "hello"], test.env, test.root)
  assert.equal(scripted.code, 1)
  assert.equal(scripted.stderr, invalid.stderr)
})

test("setup finishes when the main server's checks fail: it says what failed and what to run, and still prints the next steps", async (t) => {
  const test = await box(t)
  // A runtime that loads any configuration it is given.
  const runtime = path.join(test.root, "runtime.sh")
  await writeFile(runtime, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${RUNTIME.version}; fi\nexit 0\n`, { mode: 0o700 })
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [setup, "--registry", test.filename, "--runtime", runtime, "--no-install", "--no-shell", "--bin-dir", path.join(test.root, "bin"),
      "--main-url", "http://127.0.0.1:9/v1", "--main-model", "glm"], { cwd: test.root, env: test.env, stdio: ["ignore", "pipe", "pipe"] })
    const output = { stdout: "", stderr: "" }
    child.stdout.on("data", (chunk) => { output.stdout += chunk })
    child.stderr.on("data", (chunk) => { output.stderr += chunk })
    child.once("close", (code) => resolve({ code, ...output }))
  })
  assert.equal(result.code, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /The model checks found problems \(above\)\. NurelCode still launches: what cannot serve is in its launch notes, and nurelcode doctor --probe checks again once the servers answer\.\n/)
  assert.match(result.stdout, /NurelCode is ready: /)
  await mkdir(path.join(test.root, "bin"), { recursive: true })
  assert.ok((await readdir(path.join(test.root, "bin"))).includes("nurelcode"), "the command is installed")
})
