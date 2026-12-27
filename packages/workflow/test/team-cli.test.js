import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { buildConfig } from "../src/config.js"
import { slotConflicts, saveRegistry, loadRegistry } from "../src/registry.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

test("coders get no read-only OpenCode agent or task permission, and the coordinator prompt lists the team", () => {
  const registry = teamRegistry()
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp/project")
  assert.equal(config.agent["glm-coder"], undefined)
  assert.equal(config.agent["code-review"].permission.read, "allow")
  assert.equal(config.agent.nurel.permission.task["glm-coder"], undefined)
  // A background agent is started with workflow_agent_start: the task tool, which refuses it, is not offered for it.
  assert.equal(config.agent.nurel.permission.task["code-review"], undefined)
  assert.match(config.agent.nurel.prompt, /- glm-coder: coder · lan\/glm-coder-slot-2 on 192\.168\.231\.21:8080 slot 2 · TypeScript backend specialist/)
  assert.doesNotMatch(config.agent.nurel.prompt, /code-review \(agent\):/)
  assert.ok(config.provider.lan.models["glm-coder-slot-2"], "launch-time coder models stay in the provider catalog")
  const background = config.plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith("/background-plugin.js"))
  assert.deepEqual(Object.keys(background[1].agents), ["code-review"], "a coder is never a read-only background reviewer")
  assert.match(config.agent.nurel.prompt, /Background agents: code-review\./)
  const roster = config.plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith("/roster-plugin.js"))
  assert.equal(roster[1].registry, "/tmp/registry.json")
  assert.equal(roster[1].workspace, "/tmp/project")
  assert.deepEqual(roster[1].launch.map((entry) => entry.name), ["code-review", "glm-coder"])
})

test("a coder may never share the coordinator's slot or another worker's slot", () => {
  const onMain = teamRegistry()
  onMain.specialists["glm-coder"].model = onMain.main
  assert.match(slotConflicts(onMain)[0], /Coder glm-coder would share main slot 0/)
  const shared = teamRegistry()
  shared.specialists["glm-coder"].model = shared.specialists["code-review"].model
  assert.match(slotConflicts(shared)[0], /code-review and glm-coder both use slot 1/)
})

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
function run(filename, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, "--registry", filename, ...args], { stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    let errors = ""
    child.stdout.on("data", (chunk) => { output += chunk })
    child.stderr.on("data", (chunk) => { errors += chunk })
    child.on("close", (code) => resolve({ code, output, errors }))
  })
}

test("agent add and update set roles, profiles, path and bash limits and bounds; 'all' clears a limit", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-team-cli-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, teamRegistry())
  const added = await run(filename, ["agent", "add", "test-writer", "--model", "lan/glm-coder-slot-2", "--role", "coder", "--profile", "Writes tests first",
    "--paths", "test/**", "--paths", "src/**", "--bash", "npm test*", "--timeout-ms", "600000", "--model-requests", "50", "--tool-calls", "200", "--disabled"])
  assert.equal(added.code, 0, added.errors)
  let saved = await loadRegistry(filename)
  assert.deepEqual(saved.specialists["test-writer"], { kind: "agent", model: "lan/glm-coder-slot-2", enabled: false, description: "test-writer", steps: 32,
    role: "coder", profile: "Writes tests first", paths: ["test/**", "src/**"], bash: ["npm test*"], timeoutMs: 600000, modelRequests: 50, toolCalls: 200 })
  const updated = await run(filename, ["agent", "update", "glm-coder", "--profile", "Backend APIs", "--paths", "src/api/**", "--tool-calls", "100"])
  assert.equal(updated.code, 0, updated.errors)
  saved = await loadRegistry(filename)
  assert.deepEqual([saved.specialists["glm-coder"].profile, saved.specialists["glm-coder"].paths, saved.specialists["glm-coder"].toolCalls], ["Backend APIs", ["src/api/**"], 100])
  assert.equal((await run(filename, ["agent", "update", "glm-coder", "--paths", "all"])).code, 0)
  assert.equal((await loadRegistry(filename)).specialists["glm-coder"].paths, undefined)
  const before = await readFile(filename, "utf8")
  for (const args of [["agent", "update", "code-review", "--paths", "src/**"], ["agent", "update", "glm-coder", "--role", "writer"],
    ["agent", "update", "glm-coder", "--model-requests", "x"], ["list", "--profile", "x"]]) {
    assert.equal((await run(filename, args)).code, 1, args.join(" "))
    assert.equal(await readFile(filename, "utf8"), before)
  }
})

test("team set stores canonical destinations and settings; team show prints the effective team", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-team-cli-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, teamRegistry())
  const set = await run(filename, ["team", "set", "--worktree-setup", "npm ci", "--test", "npm test", "--test-concurrency", "2", "--review-rounds", "2", "--rebase-review", "always", "--merge", "manual",
    "--concurrency", "http://127.0.0.1:11434/v1=2", "--reconcile", "http://127.0.0.1:11434/v1/=trust-disconnect", "--prefill-limit", "http://192.168.231.21:8080/v1=1"])
  assert.equal(set.code, 0, set.errors)
  const team = (await loadRegistry(filename)).team
  assert.deepEqual(team, { worktreeSetup: "npm ci", test: "npm test", reviewRounds: 2, rebaseReview: "always", merge: "manual", testConcurrency: 2,
    concurrency: { "http://127.0.0.1:11434": 2 }, reconcile: { "http://127.0.0.1:11434": "trust-disconnect" }, prefillLimit: { "http://192.168.231.21:8080": 1 } })
  const shown = await run(filename, ["team", "show"])
  assert.equal(shown.code, 0, shown.errors)
  assert.match(shown.output, /- glm-coder: coder · lan\/glm-coder-slot-2 on 192\.168\.231\.21:8080 slot 2/)
  assert.match(shown.output, /Worktree setup: npm ci/)
  assert.match(shown.output, /Concurrent test gates: 2/)
  assert.match(shown.output, /Rebase review: always/)
  assert.match((await run(filename, ["team", "set", "-h"])).output, /--rebase-review changed\|always\|default/)
  assert.equal((await run(filename, ["team", "set", "--rebase-review", "never"])).code, 1)
  assert.equal((await run(filename, ["agent", "update", "glm-coder", "--rebase-review", "always"])).code, 1)
  assert.match(shown.output, /http:\/\/127\.0\.0\.1:11434: concurrency 2, prefill limit off, reconcile trust-disconnect/)
  assert.match(shown.output, /http:\/\/192\.168\.231\.21:8080: concurrency 1, prefill limit 1, reconcile slots/)
  assert.equal((await run(filename, ["team", "set", "--concurrency", "http://127.0.0.1:11434=default", "--test", "none"])).code, 0)
  assert.deepEqual((await loadRegistry(filename)).team.concurrency, undefined)
  assert.equal((await loadRegistry(filename)).team.test, undefined)
  assert.equal((await run(filename, ["team", "set"])).code, 1)
  assert.equal((await run(filename, ["team", "set", "--concurrency", "nonsense"])).code, 1)
  assert.equal((await run(filename, ["agent", "update", "glm-coder", "--merge", "auto"])).code, 1)
  assert.equal((await run(filename, ["team", "set", "--artifact", "node_modules", "--artifact", "coverage"])).code, 0)
  assert.deepEqual((await loadRegistry(filename)).team.worktreeArtifacts, ["node_modules", "coverage"])
  assert.match((await run(filename, ["team", "show"])).output, /Worktree artifacts: node_modules, coverage/)
  assert.match((await run(filename, ["team", "set", "-h"])).output, /--artifact PATH\|none/)
  assert.equal((await run(filename, ["team", "set", "--artifact", "none"])).code, 0)
  assert.equal((await loadRegistry(filename)).team.worktreeArtifacts, undefined)
  assert.match((await run(filename, ["team", "show"])).output, /need them declared with --artifact/)
  assert.equal((await run(filename, ["team", "set", "--rebase-review", "default"])).code, 0)
  assert.equal((await loadRegistry(filename)).team.rebaseReview, undefined)
  assert.equal((await run(filename, ["team", "set", "--artifact", ".nurel/*"])).code, 1)
  assert.equal((await run(filename, ["agent", "update", "glm-coder", "--artifact", "coverage"])).code, 1)
})

test("a coder can never be the selected foreground agent", async (t) => {
  const { selectAgent } = await import("../src/agents.js")
  const { validateRegistry } = await import("../src/registry.js")
  assert.throws(() => selectAgent(teamRegistry(), "glm-coder"), /glm-coder is a coder: coders run as team tasks/)
  const stored = teamRegistry()
  stored.defaultAgent = "glm-coder"
  assert.throws(() => validateRegistry(stored), /defaultAgent cannot be a coder/)
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-team-cli-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, teamRegistry())
  const before = await readFile(filename, "utf8")
  assert.equal((await run(filename, ["agent", "select", "glm-coder"])).code, 1)
  assert.equal(await readFile(filename, "utf8"), before)
  assert.equal((await run(filename, ["agent", "select", "code-review"])).code, 0, "reviewers stay selectable")
})

test("coders may share a worker slot; reviewers still may not, and an unpinned coordinator on the same server is refused", async (t) => {
  const shared = teamRegistry()
  shared.specialists["second-coder"] = { kind: "agent", role: "coder", enabled: true, model: shared.specialists["glm-coder"].model, profile: "Tests" }
  assert.deepEqual(slotConflicts(shared), [], "two coders take turns on one slot through the team scheduler")
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-team-cli-"))
  removeLast(t, directory)
  const filename = path.join(directory, "workflow.json")
  await saveRegistry(filename, shared)
  const added = await run(filename, ["agent", "add", "third-coder", "--model", "lan/glm-coder-slot-2", "--role", "coder", "--profile", "Docs"])
  assert.equal(added.code, 0, added.errors)
  const mixed = teamRegistry()
  mixed.specialists["glm-coder"].model = mixed.specialists["code-review"].model
  assert.match(slotConflicts(mixed)[0], /code-review and glm-coder both use slot 1/, "a reviewer and a coder do not share yet")
  const unpinned = teamRegistry()
  delete unpinned.providers.lan.models.glm.slot
  assert.match(slotConflicts(unpinned).join("\n"), /Coder glm-coder uses slot 2 on 192\.168\.231\.21:8080, but the main model there has no slot; pin the main model first/)
  const { freezeTask } = await import("../src/team-config.js")
  assert.throws(() => freezeTask(unpinned, "glm-coder"), /main model there has no slot; pin the main model first/)
})

test("team mail is wired only when a coder is enabled", async () => {
  const { COORDINATOR_MAIL_GUIDE } = await import("../src/team-mail.js")
  const { teamGuide } = await import("../src/team-guide.js")
  const config = buildConfig(teamRegistry(), "/tmp/registry.json", "/tmp/project")
  const mail = config.plugin.find((item) => Array.isArray(item) && String(item[0]).endsWith("/mail-plugin.js"))
  assert.deepEqual(mail[1], { workspace: "/tmp/project", coordinator: "nurel", chatAgents: [] })
  // Main's prompt carries the mail rules each turn needs; the whole guide is the team guide's mail section.
  assert.match(config.agent.nurel.prompt, /\n## Mail\nWhen a coder is awaiting your answer, reply with workflow_message[^\n]*A \[N new messages …\] note in a tool result means unread mail: read it with workflow_inbox\./)
  assert.equal(teamGuide({}).sections.mail, COORDINATOR_MAIL_GUIDE)
  const reviewersOnly = teamRegistry()
  reviewersOnly.specialists["glm-coder"].enabled = false
  const plain = buildConfig(reviewersOnly, "/tmp/registry.json", "/tmp/project")
  assert.equal(plain.plugin.some((item) => Array.isArray(item) && String(item[0]).endsWith("/mail-plugin.js")), false)
  assert.doesNotMatch(plain.agent.nurel.prompt, /Team mail|workflow_message/)
})
