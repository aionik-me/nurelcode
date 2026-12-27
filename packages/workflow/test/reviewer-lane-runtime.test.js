import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { teamStore } from "../src/team-store.js"
import { createTeamScheduler } from "../src/team-transport.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { repository } from "./fixtures/team-repo.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const runtimeTest = (name, options, check) => test(name, options, (t) => withRuntimeFixture({ name, timeout: options.timeout, signal: t.signal, runtime: executable }, (fixture) => check(t, fixture)))

runtimeTest("installed runtime: a team reviewer registers at its turn, runs on its own slot and is charged to its job", { skip: !executable, timeout: 90000 }, async (t, { directory, run: runChild }) => {
  for (const folder of ["config", "data/opencode", "state", "cache", "home"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  const repo = await repository(t)
  const registry = teamRegistry()
  registry.providers.lan.baseURL = "http://fixture.invalid/v1"
  // Main runs an agent set up for background work only in the background; this review is a foreground task.
  registry.specialists["code-review"].background = false
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, "requests.jsonl")
  const config = buildConfig(registry, filename, repo.directory)
  config.plugin.unshift([new URL("./fixtures/reviewer-lane-provider.js", import.meta.url).href, { trace }])
  const { stdout } = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Have code-review check src/app.js"], {
    cwd: repo.directory, stdio: ["ignore", "pipe", "pipe"],
    env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  }, { name: "reviewer-lane", timeout: 30000 })
  for (const name of await (await import("node:fs/promises")).readdir(path.join(directory, "data/opencode/log")).catch(() => []))
    assert.doesNotMatch(await readFile(path.join(directory, "data/opencode/log", name), "utf8"), /failed to load plugin|plugin config hook failed/)
  const events = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const review = events.find((event) => event.type === "tool_use" && event.part.tool === "task")
  assert.equal(review?.part.state.status, "completed", JSON.stringify(review?.part.state).slice(0, 600))
  const slots = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line).slot)
  assert.deepEqual(slots, [0, 1, 0], "coordinator, reviewer, coordinator, each on its own slot")
  const store = await teamStore(repo.directory)
  const child = review.part.state.metadata?.sessionId
  const actor = await store.actor({ sessionID: child, directory: repo.directory })
  assert.deepEqual([actor.role, actor.agent], ["reviewer", "code-review"])
  const jobs = [...await store.reviewerJobs(child)]
  assert.equal(jobs.length, 1)
  assert.equal((await store.admitReviewerJob({ sessionID: child, messageID: jobs[0] })).counters.modelRequests, 1, "the reviewer's one request is charged to its job")
  const scheduler = await createTeamScheduler({ workspace: repo.directory, configuredLanes: [{ main: true, reference: registry.main, provider: registry.providers.lan, model: registry.providers.lan.models.glm }] })
  const reviewerLane = await scheduler.inspect("fixture.invalid:80#1")
  const mainLane = await scheduler.inspect("fixture.invalid:80#0")
  assert.deepEqual([reviewerLane.completed.length, reviewerLane.leases.length, mainLane.completed.length, mainLane.leases.length], [1, 0, 2, 0])
})
