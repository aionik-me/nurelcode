import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { setUserGoal, loadGoal } from "../src/goal.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime: criterion wording in criterion adds main's plan criterion at once through the real tool", {
  skip: !executable, timeout: 90000,
}, (t) => withRuntimeFixture({ name: "goal-plan-criterion-wording", timeout: 90000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
  for (const folder of ["config", "data/opencode", "state", "cache", "home", "project"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const project = path.join(directory, "project")
  await setUserGoal(project, "Verify the classroom game before reporting completion")
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.providers.lan.baseURL = "http://goal-plan-fixture.invalid/v1"
  registry.providers.lan.models.glm = { id: "goal-plan-fixture", tools: true, context: 32768, contextMode: "manual", output: 4096 }
  for (const agent of Object.values(registry.specialists)) agent.enabled = false
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, "requests.jsonl")
  const wording = "C9: npm run smoke passes with a lit classroom screenshot and no console errors; hangar test glide does a real physics glide preview; zoomed-out views no longer cut off the plane/world"
  const config = buildConfig(registry, filename, project)
  config.plugin.unshift([new URL("./fixtures/goal-plan-provider.js", import.meta.url).href, { trace, wording }])
  const result = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Propose the missing visual acceptance criterion"], {
    cwd: project, env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  }, { name: "propose", timeout: 30000 })
  const events = result.stdout.trim().split("\n").map((line) => JSON.parse(line))
  const called = events.find((event) => event.type === "tool_use" && event.part?.tool === "workflow_goal_plan")?.part
  assert.equal(called?.state.status, "completed", "The native goal tool must finish successfully: " + JSON.stringify(called))
  const response = JSON.parse(called.state.output)
  assert.equal(response.criterion, "C1")
  const ledger = await loadGoal(project)
  assert.equal(ledger.goal.statement, "Verify the classroom game before reporting completion", "the user's statement is untouched")
  assert.deepEqual(ledger.criteria.map((item) => [item.id, item.text, item.plan]), [["C1", wording, true]], "main's own criterion, which the user may undo")
  assert.equal(ledger.proposals.length, 1)
  assert.equal(ledger.proposals[0].id, response.applied)
  assert.equal(ledger.proposals[0].status, "applied")
  assert.equal(ledger.proposals[0].payload.text, wording)
  // The runtime's own transcript shows the turn began with the user's message: their direction (src/goal.js goalMovedAt).
  assert.equal(ledger.proposals[0].asked, true)
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(requests.length, 2)
  const definition = requests[0].tools.find((tool) => tool.function.name === "workflow_goal_plan").function
  // Installed 1.4.3 drops field descriptions, so the instructions it actually sends
  // must explain the argument roles in the tool's top-level description.
  assert.match(definition.description, /add.*text/)
  assert.match(definition.description, /criterion.*(?:revise|drop)|revise.*criterion/)
  assert.match(JSON.stringify(requests[1].messages.filter((message) => message.role === "tool")), /Applied now/)
  assert.doesNotMatch(result.stderr, /failed to load plugin|plugin config hook failed/)
}))
