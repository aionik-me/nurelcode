import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { teamStore } from "../src/team-store.js"
import { openIntegration } from "../src/team-integrate.js"
import { runGit } from "../src/team-worktree.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

for (const scenario of [
  { phase: "draining", outcome: "aborted" },
  { phase: "intent", outcome: "aborted" },
  { phase: "tree-updated", outcome: "merged" },
  { phase: "ref-updated", outcome: "merged" },
  { phase: "tree-updated", outcome: "unknown", edit: true },
]) test(`installed runtime restart recovers an integration exited at ${scenario.phase}${scenario.edit ? " without overwriting a later edit" : " before its first read"}`, { skip: !executable, timeout: 80000 }, t =>
  withRuntimeFixture({ name: `native-integration-recovery-${scenario.phase}${scenario.edit ? "-edited" : ""}`, timeout: 75000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = async args => (await runGit(project, args)).toString().trim()
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Fixture"])
    await git(["config", "user.email", "fixture@nurel.invalid"])
    await writeFile(path.join(project, "src/app.js"), "export const app = 2\n")
    await git(["add", "src/app.js"])
    await git(["commit", "-qm", "base"])
    const base = { commit: await git(["rev-parse", "HEAD"]), tree: await git(["rev-parse", "HEAD^{tree}"]) }
    await git(["checkout", "-qb", "candidate"])
    await writeFile(path.join(project, "src/app.js"), "export const app = 3\n")
    await git(["commit", "-qam", "candidate"])
    const candidate = { commit: await git(["rev-parse", "HEAD"]), tree: await git(["rev-parse", "HEAD^{tree}"]) }
    await git(["checkout", "-q", "main"])
    const store = await teamStore(project)
    const registry = teamRegistry()
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    const options = { workspace: project, evidence: directory, phase: scenario.phase, crash: true,
      request: { taskID: `task-${"a".repeat(32)}`, target: "main", base, candidate } }
    config.plugin.unshift([new URL("./fixtures/integration-recovery-provider.js", import.meta.url).href, options])
    config.agent.title = { disable: true }
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true" }
    await assert.rejects(run(executable, ["run", "--format", "json", "--agent", "nurel", "Start the isolated integration"], {
      cwd: project, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    }, { name: "injected-exit", timeout: 30000 }), /injected-exit exited 19 \(no signal\)/)
    const crash = JSON.parse(await readFile(path.join(directory, "crash.json"), "utf8"))
    assert.equal(crash.phase, scenario.phase)
    assert.equal((await openIntegration(store)).phase, scenario.phase)
    if (scenario.edit) await writeFile(path.join(project, "src/app.js"), "export const app = 9\n")
    options.crash = false
    const recovered = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Read the recovered app"], {
      cwd: project, env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    }, { name: "restart", timeout: 35000 })
    const requests = (await readFile(path.join(directory, "requests.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line))
    assert.equal(requests.length, 2)
    assert.notEqual(requests[0].pid, crash.pid, "recovery runs in a new installed-native process")
    assert.deepEqual(requests[0].tools, [], "the startup snapshot precedes every coordinator tool")
    assert.equal(requests[0].branch, "refs/heads/main")
    const read = recovered.stdout.trim().split("\n").map(line => JSON.parse(line)).find(event => event.type === "tool_use" && event.part.callID === "read_recovered").part.state
    if (scenario.edit) {
      assert.equal(requests[0].intent.phase, "unknown")
      assert.equal(requests[0].head, base.commit)
      assert.equal(requests[0].index, candidate.tree)
      assert.equal(read.status, "error")
      assert.match(read.error, /Main-checkout tools are paused.*nurelcode team reconcile/s)
      assert.equal((await openIntegration(store)).phase, "unknown")
      assert.equal(await readFile(path.join(project, "src/app.js"), "utf8"), "export const app = 9\n")
      return
    }
    const expected = scenario.outcome === "merged" ? candidate : base
    assert.equal(requests[0].intent, undefined, "the production plugin recovered before the first provider request")
    assert.equal(requests[0].head, expected.commit)
    assert.equal(requests[0].index, expected.tree)
    assert.equal(read.status, "completed")
    assert.match(read.output, scenario.outcome === "merged" ? /app = 3/ : /app = 2/)
    assert.equal(await openIntegration(store), undefined)
    const receipt = await store.records("integrations").read(`${crash.intent.id}.json`)
    assert.equal(receipt.outcome, scenario.outcome)
    assert.equal(receipt.phase, scenario.outcome === "merged" ? "done" : "aborted")
    assert.equal(await git(["rev-parse", "refs/heads/main"]), expected.commit)
    assert.equal(await git(["write-tree"]), expected.tree)
    assert.equal(await git(["status", "--porcelain", "--untracked-files=no"]), "")
    assert.deepEqual(await store.records("integrations/claims").list({ namesOnly: true }), [])
  }))
