import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { configureSlots } from "../src/slots.js"
import { agentResult } from "../src/background.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const runtimeTest = (name, options, check) => test(name, options, (t) => withRuntimeFixture({ name, timeout: options.timeout, signal: t.signal, runtime: executable }, (fixture) => check(t, fixture)))

runtimeTest("installed runtime: a user message sent while main waits for a background agent gets main's reply before the agent finishes", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  await writeFile(path.join(project, "auth.js"), 'export const login = (db, name) => db.query("SELECT * FROM users WHERE name = " + name)\n')
  const source = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  source.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(source.providers.lan.models.glm, { id: "fixture-waiting", context: 65536, contextMode: "manual" })
  const registry = configureSlots(source, "code-review", { slots: "2" })
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, "requests.jsonl")
  const config = buildConfig(registry, filename, project)
  config.plugin.unshift([new URL("./fixtures/user-waiting-provider.js", import.meta.url).href, { trace }])
  const { stdout } = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Review auth.js in the background"], { cwd: project, stdio: ["ignore", "pipe", "pipe"],
    env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  }, { name: "user-waiting", timeout: 40000 })
  const events = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const rows = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  const index = (match) => rows.findIndex((row) => Object.entries(match).every(([key, value]) => row[key] === value))
  // The user wrote while main's collect call waited; main's next request carried the message
  // and went out before the agent finished.
  assert.ok(index({ type: "user" }) >= 0 && index({ type: "user" }) < index({ type: "main", turn: 2 }), JSON.stringify(rows))
  assert.equal(rows[index({ type: "main", turn: 1 })].user, false)
  assert.equal(rows[index({ type: "main", turn: 2 })].user, true)
  assert.ok(index({ type: "main", turn: 2 }) < index({ type: "child-end" }), JSON.stringify(rows))
  const collects = events.filter((event) => event.type === "tool_use" && event.part.tool === "workflow_agent_result").map((event) => event.part.state)
  assert.deepEqual(collects.map((state) => state.status), ["completed", "completed"], JSON.stringify(collects).slice(0, 2000))
  const early = agentResult(collects[0].output)
  assert.deepEqual([early.status, early.note], ["running", "The user sent a message: answer it now; collect this later with workflow_agent_result."])
  // Main's next request marked the message seen, so its next collect waited for the findings.
  assert.match(agentResult(collects[1].output).findings, /builds SQL from user input/)
  assert.ok(events.some((event) => event.type === "text" && event.part.text.includes("PONG")))
  for (const name of await readdir(path.join(directory, "data/opencode/log")).catch(() => []))
    assert.doesNotMatch(await readFile(path.join(directory, "data/opencode/log", name), "utf8"), /failed to load plugin|plugin config hook failed/)
})
