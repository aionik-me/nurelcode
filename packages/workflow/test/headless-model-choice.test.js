import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { RUNTIME } from "../src/engine/index.js"
import { setMainModel } from "../src/agent-admin.js"
import { saveRegistry } from "../src/registry.js"
import { removeLast } from "./fixtures/remove-last.js"

// Exercise the actual installed entry and its generated live-config options with a Node runtime
// boundary fixture. It follows Native's explicit > agent > prior/default model order, then calls the real hook;
// there is no Native process, provider connection, credential or user session.
for (const scenario of [
  { name: "explicit model flag", args: ["--model", "lan/b"], expected: "lan/b" },
  { name: "unoffered model reports the fallback on stderr", args: ["--model", "lan/b"], unoffered: true, expected: "lan/a" },
  { name: "resumed configured model", args: ["--session", "ses_private_old"], expected: "lan/a" },
  { name: "default model", args: [], expected: "lan/a", minutes: 32 },
  { name: "explicit model flag with another UI's existing model memory", args: ["--model", "lan/b"], expected: "lan/b", memory: true },
  { name: "resumed explicit model after a later shared-main choice", args: ["--session", "ses_private_old", "--model", "lan/b"], expected: "lan/b", history: true },
  // The terminal UI sends the model its prompt remembers (lan/b here); every model choice there goes
  // through NurelCode, so main's turn runs on main.
  { name: "terminal UI launch", terminal: true, args: [], expected: "lan/a" },
]) test(`headless launcher model choice: ${scenario.name}`, { timeout: 30000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-headless-choice-"))
  removeLast(t, directory)
  await mkdir(path.join(directory, "project"))
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, { version: 1, main: "lan/a", providers: { lan: { kind: "openai-compatible", baseURL: "http://headless-choice.invalid/v1", models: {
    a: { id: "model-a", tools: true, context: 32768, contextMode: "manual" },
    b: { id: "model-b", tools: true, context: 32768, contextMode: "manual", offered: !scenario.unoffered },
  } } }, specialists: {} })
  const history = scenario.history ? [{ info: { id: "msg_private_old", sessionID: "ses_private_old", role: "assistant", agent: "nurel", providerID: "lan", modelID: "b", time: { created: Date.now() } }, parts: [] }] : []
  if (scenario.history) {
    await setTimeout(20)
    await setMainModel(filename, path.join(directory, "project"), "lan/a", "lan/a")
  }
  const state = path.join(directory, "runtime-state")
  await mkdir(state)
  if (scenario.memory) {
    await setTimeout(20)
    await writeFile(path.join(state, "model.json"), JSON.stringify({ recent: [{ providerID: "lan", modelID: "b" }, { providerID: "lan", modelID: "a" }], favorite: [], variant: {} }))
  }
  const runtime = path.join(directory, "runtime.cjs")
  await writeFile(runtime, `#!${process.execPath}
if (process.argv.includes("--version")) { console.log(${JSON.stringify(RUNTIME.version)}); process.exit(0) }
;(async () => {
  const args = process.argv.slice(2)
  const sessionAt = args.indexOf("--session")
  const sessionID = sessionAt >= 0 ? args[sessionAt + 1] : "ses_private_launch"
  const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT)
  const live = config.plugin.find(entry => Array.isArray(entry) && entry[0].endsWith("/live-config-plugin.js"))
  const selected = args.indexOf("--model")
  const asked = selected >= 0 ? args[selected + 1] : args[0] !== "run" ? "lan/b" : config.agent.nurel.model ?? (args.includes("--session") ? "lan/b" : config.model)
  const model = { providerID: asked.slice(0, asked.indexOf("/")), modelID: asked.slice(asked.indexOf("/") + 1) }
  const plugin = (await import(live[0])).default
  const hooks = await plugin({ directory: process.cwd(), client: { session: { status: async () => ({ data: {} }), messages: async () => ({ data: ${JSON.stringify(history)}, response: { headers: new Headers() } }) }, path: { get: async () => ({ data: { state: ${JSON.stringify(state)} } }) } } }, live[1])
  const output = { message: { id: "msg_private_launch", sessionID, role: "user", agent: "nurel", model }, parts: [] }
  await hooks["chat.message"]({ sessionID: output.message.sessionID, agent: "nurel", model, messageID: output.message.id }, output)
  await hooks.dispose()
  const runWindow = config.plugin.find(entry => Array.isArray(entry) && entry[0].endsWith("/repeat-calls-plugin.js"))[1].runWindow
  const planning = config.plugin.find(entry => Array.isArray(entry) && entry[0].endsWith("/generation-plugin.js"))[1].runWindow
  console.log(JSON.stringify({ asked, actual: output.message.model.providerID + "/" + output.message.model.modelID, headless: live[1].launch.headless ?? false, terminal: live[1].launch.terminal ?? false, runWindow, planning }))
})().catch(error => { console.error(error); process.exitCode = 1 })
`, { mode: 0o700 })
  const env = { PATH: process.env.PATH, LANG: "en_US.UTF-8", TERM: "dumb", NURELCODE_KEY_STORE: "file", NURELCODE_UPDATE_CHECK: "off", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", NUREL_GIT: process.env.NUREL_TEST_GIT ?? "/usr/bin/git",
    ...(process.env.NODE_OPTIONS ? { NODE_OPTIONS: process.env.NODE_OPTIONS } : {}) }
  for (const [key, folder] of Object.entries({ HOME: "home", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: "data", XDG_STATE_HOME: "state", XDG_CACHE_HOME: "cache" })) env[key] = path.join(directory, folder)
  const started = Date.now()
  const result = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../src/entry.js", import.meta.url)), "run", "--registry", filename,
    ...scenario.minutes ? ["--run-minutes", String(scenario.minutes)] : [],
    "--opencode", runtime, "--skip-checks", "--no-status", ...scenario.terminal ? [] : ["--", "run", "--format", "json", "--agent", "nurel", ...scenario.args, "Private model-choice check"]], {
    cwd: path.join(directory, "project"), env, timeout: 20000,
  })
  const observed = JSON.parse(result.stdout.trim())
  if (scenario.terminal) assert.equal(observed.runWindow, undefined)
  assert.deepEqual(observed.planning, scenario.minutes ? observed.runWindow : undefined)
  if (!scenario.terminal) {
    assert.equal(observed.runWindow.minutes, scenario.minutes ?? 480)
    const launch = observed.runWindow.until - observed.runWindow.minutes * 60000
    assert.ok(launch >= started && launch <= Date.now())
  }
  assert.deepEqual([observed.headless, observed.terminal], scenario.terminal ? [false, true] : [true, false], "the actual launcher says whether it runs the terminal UI or a headless run")
  assert.equal(observed.actual, scenario.expected, JSON.stringify(observed))
  if (scenario.unoffered) assert.match(result.stderr, /could not select "lan\/b" for this turn.*Running on "lan\/a"/)
  if (!scenario.unoffered) assert.doesNotMatch(result.stderr, /could not select/)
  assert.equal(JSON.parse(await readFile(filename, "utf8")).main, "lan/a", "a run's model flag does not change shared main")
})
