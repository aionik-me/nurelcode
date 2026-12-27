import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const runtimeTest = (name, options, check) => test(name, options, (t) => withRuntimeFixture({ name, timeout: options.timeout, signal: t.signal, runtime: executable }, (fixture) => check(t, fixture)))

runtimeTest("installed runtime: /pause stops the coordinator before the step starts, and the user's reply lets it start", { skip: !executable, timeout: 90000 }, async (t, { directory, run: runChild }) => {
  const project = path.join(directory, "project")
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project/.opencode"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://fixture.invalid/v1"
  Object.assign(registry.providers.lan.models.glm, { id: "fixture-pause", context: 65536, contextMode: "manual" })
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, "requests.jsonl")
  const run = async (phase, args) => {
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }
    config.plugin.unshift([new URL("./fixtures/pause-provider.js", import.meta.url).href, { trace, phase }])
    const { stdout } = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", ...args], { cwd: project, stdio: ["ignore", "pipe", "pipe"],
      env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    }, { name: `pause-${phase}`, timeout: 20000 })
    return stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  }
  const todo = (events) => events.find((event) => event.type === "tool_use" && event.part.tool === "todowrite")?.part.state
  const planned = await run("plan", ["--", "Plan the login work"])
  assert.equal(todo(planned)?.status, "completed")
  const sessionID = planned.find((event) => event.sessionID).sessionID
  // Like the /goal runtime test: OpenCode run quotes an argument containing spaces (and
  // fails on a bare numeric argument), so the step is given as separate words.
  const paused = await run("pause", ["--session", sessionID, "--", "/pause", "Wire", "the", "login", "API"])
  assert.equal(todo(paused)?.status, "error", JSON.stringify(todo(paused)))
  assert.match(todo(paused).error, /Paused before "Wire the login API" at the user's request/)
  const resumed = await run("resume", ["--session", sessionID, "--", "Tested the form, go ahead"])
  assert.equal(todo(resumed)?.status, "completed", JSON.stringify(todo(resumed)))
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.match(requests.find((request) => request.phase === "pause" && request.turn === 0).last, /The user set a pause before todo step \\"Wire the login API\\"/)
  assert.match(requests.find((request) => request.phase === "resume" && request.turn === 0).last, /That step may start now/)
  for (const name of await readdir(path.join(directory, "data/opencode/log")).catch(() => []))
    assert.doesNotMatch(await readFile(path.join(directory, "data/opencode/log", name), "utf8"), /failed to load plugin|plugin config hook failed/)
})
