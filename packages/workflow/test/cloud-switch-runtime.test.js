import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { saveRegistry } from "../src/registry.js"
import { privateEnvironment } from "../src/privacy.js"
import { teamStore } from "../src/team-store.js"
import { runGit } from "../src/team-worktree.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime: the coordinator switches local to OpenRouter and back while its native cloud coder generates", {
  skip: !executable, timeout: 90000,
}, (t) => withRuntimeFixture({ name: "cloud-worker-model-switch", timeout: 85000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const project = path.join(directory, "project")
  await runGit(project, ["init", "-q", "-b", "main"])
  await runGit(project, ["config", "user.name", "Fixture"])
  await runGit(project, ["config", "user.email", "fixture@nurel.invalid"])
  await writeFile(path.join(project, "fixture.txt"), "A private native cloud-worker fixture\n")
  await runGit(project, ["add", "fixture.txt"])
  await runGit(project, ["commit", "-qm", "fixture base"])
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://fixture.invalid:8080/v1"
  registry.providers.lan.parallelSlots = 3
  registry.providers.lan.models.glm = { id: "local-main", tools: true, slot: 0, context: 32768, contextMode: "manual", output: 4096 }
  for (const agent of Object.values(registry.specialists)) agent.enabled = false
  const remote = "vendor/cloud-lead"
  const writer = "vendor/cloud-writer"
  registry.providers.openrouter.models = {
    cloud: { id: remote, tools: true, context: 32768, contextMode: "manual", output: 4096, offered: true },
    writer: { id: writer, tools: true, context: 32768, contextMode: "manual", output: 4096 },
  }
  registry.specialists["cloud-coder"] = { kind: "agent", role: "coder", enabled: true, model: "openrouter/writer", profile: "Private fixture observation" }
  registry.team = { merge: "manual", concurrency: { "https://openrouter.ai/api": 2 } }
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
    XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
    OPENROUTER_API_KEY: "fixture-not-a-real-key", OPENCODE_DISABLE_PROJECT_CONFIG: "true" }
  const trace = path.join(directory, "requests.jsonl")
  const reportFile = path.join(directory, "overlap.json")
  const config = buildConfig(registry, filename, project, env)
  config.plugin.unshift([new URL("./fixtures/cloud-switch-provider.js", import.meta.url).href, {
    workspace: project, registry: filename, trace, report: reportFile, remote, writer,
  }])
  const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Switch models beside the isolated cloud coder"], {
    cwd: project, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  }, { name: "switch", timeout: 70000 })
  const events = result.stdout.trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(events.find((event) => event.type === "error"), undefined, "The coordinator must complete its native model switch: " + result.stdout)
  const choices = events.filter((event) => event.type === "tool_use" && event.part.tool === "fixture_choose_model")
  assert.equal(choices.length, 2, "Both native model selections must finish")
  assert.ok(choices.every((event) => event.part.state.status === "completed"), JSON.stringify(choices))
  const report = JSON.parse(await readFile(reportFile, "utf8"))
  assert.equal(report.overlap.workerStatus, "busy")
  assert.deepEqual(report.overlap.leases.map((lease) => [lease.main, lease.modelReference]).sort(), [[false, "openrouter/writer"], [true, "openrouter/cloud"]])
  assert.equal(new Set(report.overlap.leases.map((lease) => lease.sessionID)).size, 2)
  assert.equal(report.after.state, "cancelled")
  assert.deepEqual(report.after.snapshot, report.before.snapshot)
  assert.deepEqual(report.after.counters, report.before.counters)
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((item) => item.tools?.length)
  assert.deepEqual(requests.filter((item) => item.model !== writer).map((item) => [item.model, item.slot ?? null]), [
    ["local-main", 0], ["local-main", 0], [remote, null], ["local-main", 0],
  ])
  assert.ok(requests.some((item) => item.model === writer))
  assert.ok(requests.filter((item) => item.model === writer || item.model === remote).every((item) => item.authorized && item.slot === undefined))
  assert.ok(requests.every((item) => item.internalHeaders.length === 0))
  const store = await teamStore(project)
  const lanes = await Promise.all((await store.records("lanes").list()).map((name) => store.records("lanes").read(name)))
  assert.ok(lanes.every((lane) => lane.queue.length === 0 && lane.leases.length === 0))
  assert.match(result.stdout, /Coordinator switched cloud and back/)
  assert.doesNotMatch(result.stderr, /failed to load plugin|plugin config hook failed/)
}))
