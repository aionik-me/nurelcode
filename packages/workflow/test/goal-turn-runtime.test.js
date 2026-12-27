import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { setUserGoal, takeCriteriaAsk } from "../src/goal.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const warmup of [2, 55]) test(`installed runtime: a user's goal direction after ${warmup} tool steps still belongs to its opening user message`, {
  skip: !executable, timeout: 120000,
}, (t) => withRuntimeFixture({ name: `goal-turn-${warmup}`, timeout: 120000, signal: t.signal, runtime: executable,
  keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const project = path.join(directory, "project")
  await setUserGoal(project, "Keep the user's direction through a long private test turn")
  await takeCriteriaAsk(project, "ses_fixture")
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://goal-turn-fixture.invalid/v1"
  registry.providers.lan.models.glm = { id: "goal-turn-fixture", tools: true, context: 32768, contextMode: "manual", output: 4096 }
  for (const agent of Object.values(registry.specialists)) agent.enabled = false
  // The scripted turn reads the goal's unchanged status more often than the repeat guard allows by default.
  registry.team = { ...registry.team, repeatLimit: 100 }
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const wording = "The status line explains the user's model choice"
  const trace = path.join(directory, "goal-turn-runtime.jsonl")
  const config = buildConfig(registry, filename, project, undefined, new Set(), { headless: true })
  assert.equal(config.agent.nurel.permission.doom_loop, "allow", "the long scripted run uses NurelCode's headless repeat-call policy")
  config.agent.nurel.steps = 80
  config.plugin.unshift([new URL("./fixtures/goal-turn-provider.js", import.meta.url).href, { trace, wording, warmup }])
  const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Read the goal repeatedly, then add the requested model-choice criterion"], {
    cwd: project, env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  }, { name: "plan", timeout: 90000 })
  const events = result.stdout.trim().split("\n").map((line) => JSON.parse(line))
  const calls = events.filter((event) => event.type === "tool_use").map((event) => event.part)
  assert.equal(calls.length, warmup + 1)
  assert.equal(calls.filter((call) => call.tool === "workflow_goal_status").length, warmup)
  assert.equal(calls.at(-1).tool, "workflow_goal_plan")
  assert.ok(calls.every((call) => call.state.status === "completed"), "all actual runtime tools must complete")
  const records = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(records.map((row) => row.turn), Array.from({ length: warmup + 2 }, (_, index) => index))
  assert.ok(records.every((row) => typeof row.bunVersion === "string" && row.bunVersion.length))
  const page = records[warmup].recentPage
  assert.ok(page, "the real SDK must return the recent page before the plan tool")
  assert.equal(page.containsOpening, warmup < 50)
  assert.equal(page.users, warmup < 50 ? 1 : 0)
  assert.ok(warmup < 50 ? page.count < 50 : page.count === 50)
  // Read stored bytes only: Node must not repair or reinterpret the runtime's result.
  const ledger = JSON.parse(await readFile(path.join(project, ".nurel", "goal.json"), "utf8"))
  assert.equal(ledger.goal.statement, "Keep the user's direction through a long private test turn")
  assert.equal(ledger.proposals.length, 1)
  assert.equal(ledger.proposals[0].payload.text, wording)
  assert.equal(ledger.proposals[0].status, "applied")
  assert.equal(ledger.proposals[0].asked, true, "the real long-turn plan must retain the user's direction")
  assert.equal(ledger.criteria.length, 1)
  assert.equal(ledger.criteria[0].text, wording)
  assert.doesNotMatch(result.stderr, /failed to load plugin|plugin config hook failed/)
}))
