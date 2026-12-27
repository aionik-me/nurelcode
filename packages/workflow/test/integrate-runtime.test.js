import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { integrate } from "../src/team-integrate.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { repository } from "./fixtures/team-repo.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const runtimeTest = (name, options, check) => test(name, options, (t) => withRuntimeFixture({ name, timeout: options.timeout, signal: t.signal, runtime: executable }, (fixture) => check(t, fixture)))

// The coordinator of a team with a coder, in a real git workspace, against a scripted provider.
async function coordinator(t, directory, runChild, prepare = async () => {}, script = "read") {
  for (const folder of ["config", "data/opencode", "state", "cache", "home"]) await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }), { mode: 0o600 })
  const repo = await repository(t)
  await prepare(repo)
  const registry = teamRegistry()
  registry.providers.lan.baseURL = "http://fixture.invalid/v1"
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, "requests.jsonl")
  const config = buildConfig(registry, filename, repo.directory)
  config.plugin.unshift([new URL("./fixtures/gate-provider.js", import.meta.url).href, { trace, script, workspace: repo.directory, existing: path.join(repo.directory, "src/app.js"), missing: path.join(repo.directory, "src/missing.js") }])
  const { stdout } = await runChild(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Read the app"], {
    cwd: repo.directory, stdio: ["ignore", "pipe", "pipe"],
    env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
  }, { name: "integrate-gate", timeout: 20000 })
  for (const name of await readdir(path.join(directory, "data/opencode/log")).catch(() => []))
    assert.doesNotMatch(await readFile(path.join(directory, "data/opencode/log", name), "utf8"), /failed to load plugin|plugin config hook failed|Plugin export is not a function/)
  const events = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
  const tools = Object.fromEntries(events.filter((event) => event.type === "tool_use").map((event) => [event.part.callID, event.part.state]))
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  return { repo, tools, requests }
}

runtimeTest("installed runtime: root tools claim and release each execution, including one that throws", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  const { repo, tools, requests } = await coordinator(t, directory, runChild)
  assert.equal(tools.call_ok?.status, "completed", JSON.stringify(tools.call_ok))
  assert.equal(tools.call_missing?.status, "error", JSON.stringify(tools.call_missing))
  assert.deepEqual(requests.map((request) => request.claims), [0, 0], "both claims, the failed read's too, were released before the next turn")
  assert.deepEqual(await readdir(path.join(repo.directory, ".nurel/team/integrations/claims")), [])
})

runtimeTest("installed runtime: an unresolved integration refuses root tools with the reconcile instructions", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  let intentID
  const { tools } = await coordinator(t, directory, runChild, async (repo) => {
    const base = repo.head()
    const elsewhere = repo.commit(base.commit, { "src/other.js": "other\n" })
    const result = await integrate(repo.store, { taskID: repo.taskID, target: "main", base, candidate: repo.commit(base.commit, { "src/app.js": "export const app = 3\n" }) },
      { afterPhase: (phase) => { if (phase === "tree-updated") repo.git(["update-ref", "refs/heads/main", elsewhere.commit]) } })
    intentID = result.intentID
  })
  for (const id of ["call_ok", "call_missing"]) {
    assert.equal(tools[id]?.status, "error", JSON.stringify(tools[id]))
    assert.match(tools[id].error, new RegExp(`Main-checkout tools are paused.*${intentID}.*nurelcode team reconcile`, "s"))
  }
})

// The merge gate claims workflow_git_init in tool.execute.before; the tool then waits on its git_init
// prompt, which a headless run rejects, so its execute throws and the runtime never calls
// tool.execute.after. Its claim must be released by the execute settling (src/tool-executions.js
// ownExecution, found through the args object the runtime handed the before hook), before the error
// part is published, and a merge then proceeds.
runtimeTest("installed runtime: a rejected workflow_git_init releases its claim when its execute settles, then a merge proceeds", { skip: !executable, timeout: 60000 }, async (t, { directory, run: runChild }) => {
  // A repository with no commit offers workflow_git_init; its files and history stay for the merge.
  const { repo, tools, requests } = await coordinator(t, directory, runChild, async (repo) => repo.git(["symbolic-ref", "HEAD", "refs/heads/unborn"]), "git-init")
  assert.equal(tools.call_init?.status, "error", JSON.stringify(tools.call_init))
  assert.match(tools.call_init.error, /rejected permission/)
  // Plugins see the prompt's event asynchronously, so only its presence is checked.
  const events = Object.fromEntries(requests.filter((entry) => entry.event).map((entry) => [entry.event, entry]))
  assert.deepEqual(Object.keys(events).sort(), ["asked", "part", "released", "settled"], JSON.stringify(requests))
  assert.equal(events.settled.claims, 1, "the claim was held until the execute settled")
  assert.equal(events.released.claims, 0)
  assert.deepEqual([events.part.status, events.part.claims], ["error", 0], "released before the runtime published the error part")
  assert.ok(events.settled.at <= events.released.at && events.released.at <= events.part.at, JSON.stringify(events))
  // A refused prompt ends the headless turn, so the provider is asked once.
  assert.deepEqual(await readdir(path.join(repo.directory, ".nurel/team/integrations/claims")), [])
  repo.git(["symbolic-ref", "HEAD", "refs/heads/main"])
  const base = repo.head()
  const merged = await integrate(repo.store, { taskID: repo.taskID, target: "main", base, candidate: repo.commit(base.commit, { "src/app.js": "export const app = 3\n" }) })
  assert.equal(merged.outcome, "merged", merged.detail)
})
