import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import path from "node:path"
import { execFile, execFileSync } from "node:child_process"
import { promisify } from "node:util"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { teamStore } from "../src/team-store.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"
import { teamRegistry } from "./fixtures/team-registry.js"

const execute = promisify(execFile)
const executable = process.env.NURELCODE_TEST_OPENCODE
const text = (message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)
// A manifest long enough that main's edit near the top and task B's near the end rebase cleanly.
const manifest = (test, version) => `{\n  "name": "fixture",\n  "scripts": { "test": "${test}" },\n${Array.from({ length: 12 }, (_, index) => `  "field${index}": "value ${index}",\n`).join("")}  "version": "${version}"\n}\n`
const BASE = manifest("node --test test/**/*.test.js", "1.0.0")
const MAIN = manifest("node --test", "1.0.0")
const TASK_B = manifest("node --test test/**/*.test.js", "1.1.0")

// The user's stuck project, scripted against the installed runtime. main fixes package.json in the
// main checkout and leaves it uncommitted; the team setup fills node_modules in every checkout.
// Task A changes another file: it merges while main's edit stays exactly as it was. Task B changes
// package.json too: only it waits, main is told why and commits its edit with workflow_commit_main,
// and task B then merges with no further integrate call.
async function teamServer(t, project) {
  const requests = []
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${name}_${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  const state = { step: 0, polls: 0 }
  const coordinator = (body) => {
    const last = body.messages.at(-1)?.role === "tool" ? text(body.messages.at(-1)) : ""
    // A tool result can carry a mail notice after its JSON: a root notice sent while the previous call
    // finished (task A's merge notice) is told on the next result, which may be this start.
    if (state.pending === "startA") state.a = JSON.parse(last.split("\n")[0]).id
    if (state.pending === "startB") state.b = JSON.parse(last.split("\n")[0]).id
    if (state.pending === "write") state.write = last
    state.pending = undefined
    const next = (name, args, pending) => { state.pending = pending; return call(name, args) }
    if (state.step === 0) { state.step = 1; return next("read", { filePath: "package.json" }) }
    if (state.step === 1) { state.step = 2; return next("write", { filePath: "package.json", content: MAIN }, "write") }
    // A scratch file of main's where task A will add one: untracked, so only task A waits on it.
    if (state.step === 2) { state.step = 3; return next("write", { filePath: "src/api/extra.js", content: "main's scratch\n" }) }
    if (!state.a) return next("workflow_task_start", { agent: "glm-coder", title: "Set the account", prompt: "Set the exported account in src/api/account.js to 2, commit it and request a code-review.", paths: ["src/api/**"] }, "startA")
    if (!state.aMerged && /"state":"merged"/.test(last) && last.includes(state.a)) {
      state.aMerged = true
      // The main checkout as task A's merge left it.
      state.afterA = { manifest: readFileSync(path.join(project, "package.json"), "utf8"), account: readFileSync(path.join(project, "src/api/account.js"), "utf8"),
        extra: readFileSync(path.join(project, "src/api/extra.js"), "utf8"),
        status: execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: project, encoding: "utf8" }), head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: project, encoding: "utf8" }).trim() }
    }
    if (!state.aMerged) {
      if (state.polls++ > 600) return { content: "Gave up on task A." }
      if (!state.removed && /"status":"dirty"/.test(last)) {
        state.removed = true
        state.untrackedStatus = last
        return next("bash", { command: "rm src/api/extra.js", description: "Remove my scratch file in the task's way" })
      }
      if (!state.aIntegrated && /"state":"ready"/.test(last)) { state.aIntegrated = true; return next("workflow_task_integrate", { task_id: state.a }) }
      return next("workflow_task_status", { task_id: state.a })
    }
    if (!state.b) return next("workflow_task_start", { agent: "glm-coder", title: "Bump the version (TASK-B)", prompt: "TASK-B: set the version in package.json to 1.1.0, commit it and request a code-review.", paths: ["package.json"] }, "startB")
    if (/"state":"merged"/.test(last) && last.includes(state.b)) return { content: "Both tasks finished." }
    if (state.polls++ > 1200) return { content: "Gave up on task B." }
    if (!state.inbox && state.bIntegrated && /new (?:urgent )?messages?/i.test(last)) { state.inbox = true; return next("workflow_inbox", {}) }
    if (!state.committed && /"status":"dirty"/.test(last)) {
      state.committed = true
      state.blockedStatus = last
      return next("workflow_commit_main", { files: ["package.json"], message: "chore: run the tests with node --test" })
    }
    if (!state.bIntegrated && /"state":"ready"/.test(last)) { state.bIntegrated = true; return next("workflow_task_integrate", { task_id: state.b }) }
    return next("workflow_task_status", { task_id: state.b })
  }
  // Each coder and reviewer session follows its script by how many tool results it has seen.
  const coder = (body) => {
    const steps = body.messages.filter((message) => message.role === "tool").length
    const b = JSON.stringify(body.messages).includes("TASK-B")
    const file = b ? "package.json" : "src/api/account.js"
    return [call("read", { filePath: file }), call("write", { filePath: file, content: b ? TASK_B : "export const account = 2\n" }),
      ...b ? [] : [call("write", { filePath: "src/api/extra.js", content: "export const extra = 1\n" })],
      call("workflow_task_commit", { message: b ? "chore: version 1.1.0" : "feat: set the account to 2" }), call("workflow_review_request", { reviewer: "code-review" })][steps] ?? { content: "coder finished." }
  }
  const reviewer = (body) => [call("workflow_review_diff", {}), call("workflow_review_verdict", { approved: true, findings: "The change does what the task asks; no defects." })][body.messages.filter((message) => message.role === "tool").length] ?? { content: "reviewer finished." }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === "GET" && request.url === "/slots") return response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([0, 1, 2].map((id) => ({ id, is_processing: false }))))
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") return response.writeHead(404).end()
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push(body)
    const role = ["coordinator", "reviewer", "coder"][body.id_slot]
    // Pace the coordinator's status polls so the coder, reviewer and gate can work.
    if (role === "coordinator" && state.a) await new Promise((resolve) => setTimeout(resolve, 250))
    const delta = role === "coordinator" ? coordinator(body) : role === "coder" ? coder(body) : reviewer(body)
    response.writeHead(200, { "content-type": "text/event-stream" })
    response.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { requests, state, url: `http://127.0.0.1:${server.address().port}/v1` }
}

test("installed runtime: unrelated uncommitted work never holds a merge up; an overlapping edit or an untracked file in the way holds only its task until resolved; setup's node_modules never stops a review", { skip: !executable, timeout: 420000 }, async (t) => {
  await withRuntimeFixture({ name: "team-merge-unblock", timeout: 420000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data/opencode", "state", "cache", "project/src/api"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const git = async (args) => (await execute("git", args, { cwd: project })).stdout.trim()
    await git(["init", "-q", "-b", "main"])
    await git(["config", "user.name", "Merge fixture"])
    await git(["config", "user.email", "fixture@invalid.example"])
    await writeFile(path.join(project, "src/api/account.js"), "export const account = 1\n")
    await writeFile(path.join(project, "package.json"), BASE)
    await writeFile(path.join(project, ".gitignore"), "node_modules/\n")
    await git(["add", "."])
    await git(["commit", "-qm", "fixture base"])
    const server = await teamServer(t, project)
    const registry = teamRegistry()
    registry.providers.lan.baseURL = server.url
    // Setup fills node_modules, as npm install does; no artifact paths are declared.
    registry.team = { ...registry.team, worktreeSetup: "mkdir -p node_modules/dep && printf 'module.exports = 1\\n' > node_modules/dep/index.js",
      test: "test -f node_modules/dep/index.js" }
    delete registry.team.worktreeArtifacts
    const filename = path.join(directory, "registry.json")
    await writeFile(filename, JSON.stringify(registry))
    await writeFile(path.join(directory, "data/opencode/auth.json"), JSON.stringify({ lan: { type: "api", key: "fixture" } }))
    const config = buildConfig(registry, filename, project)
    const { stdout } = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--", "Fix the test script, then have glm-coder set the account to 2 and bump the version"], { cwd: project, env: {
      ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"), OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    } }, { name: "team-merge-unblock", timeout: 400000 })
    const logs = await Promise.all((await readdir(path.join(directory, "data/opencode/log")).catch(() => [])).map((name) => readFile(path.join(directory, "data/opencode/log", name), "utf8")))
    assert.doesNotMatch(logs.join("\n"), /failed to load plugin|plugin config hook failed/)
    assert.match(stdout, /Both tasks finished\./)
    const tools = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.type === "tool_use").map((event) => event.part)
    const of = (name) => tools.filter((part) => part.tool === name)
    const { state } = server
    // Main's own edit in the main checkout says at once what it holds up and how to commit it.
    assert.match(state.write, /\[Team\] The main checkout now has uncommitted changes to package\.json\. A task that changes the same files cannot merge while they stay\..*workflow_commit_main/s)
    // Task A changed another file: it merged with main's edit uncommitted, and the edit survived byte for byte.
    const store = await teamStore(project)
    const a = await store.task(state.a)
    assert.equal(a.state, "merged", JSON.stringify(a.lastError ?? a.state))
    assert.equal(state.afterA.head, a.candidate.commit, "HEAD and main advanced to task A's candidate")
    assert.equal(state.afterA.account, "export const account = 2\n", "task A's file arrived")
    assert.equal(state.afterA.extra, "export const extra = 1\n", "and the file it adds, once main's scratch file was out of its way")
    // Before that, main's untracked file where task A adds one held only task A, with the path named.
    assert.match(state.untrackedStatus, /This task adds src\/api\/extra\.js, which exists untracked in the main checkout and would be overwritten/)
    assert.equal(of("workflow_task_integrate").filter((part) => part.state.input.task_id === a.id).length, 1, "task A merged once the path was free, without another integrate call")
    assert.equal(state.afterA.manifest, MAIN, "main's uncommitted edit is exactly as it was")
    assert.equal(state.afterA.status, " M package.json\n")
    assert.equal((await store.records("integration-queue").read(`${a.id}.json`)).status, "merged")
    // Task B changes package.json too: only it waited, with the overlapping file named.
    const b = await store.task(state.b)
    assert.match(state.blockedStatus, /package\.json has uncommitted changes in the main checkout, and this task changes it too/)
    const mailbox = store.records(`mail/coordinator-${a.coordinator.sessionID}`)
    const messages = await Promise.all((await mailbox.list({ namesOnly: true })).filter((name) => /^\d{12}\.json$/.test(name)).map((name) => mailbox.read(name)))
    const waits = messages.filter((message) => /waits: package\.json has an uncommitted change/.test(message.body))
    assert.equal(waits.length, 1, "one notice for the one blocked task")
    assert.equal(waits[0].urgent, true)
    assert.ok(waits[0].body.startsWith(`Automatic team notice: glm-coder's task "Bump the version (TASK-B)" (${b.id}) waits: package.json has an uncommitted change in the main checkout, and the task changes it too. Other tasks keep merging.`), waits[0].body)
    // Task A's only notice was about the path it adds, never about main's unrelated package.json edit.
    const aWaits = messages.filter((message) => message.body.includes(a.id) && /waits:/.test(message.body))
    assert.equal(aWaits.length, 1)
    assert.match(aWaits[0].body, /waits: it adds src\/api\/extra\.js, which exists untracked in the main checkout, and merging would overwrite it\./)
    // main committed its edit; task B then merged with no further integrate call.
    const [commit] = of("workflow_commit_main")
    assert.equal(commit?.state.status, "completed", JSON.stringify(commit?.state))
    // A mailbox note may follow the result when mail arrives during the call.
    assert.deepEqual(JSON.parse(commit.state.output.split("\n\n[")[0]).files, ["package.json"])
    assert.equal(of("workflow_task_integrate").filter((part) => part.state.input.task_id === b.id).length, 1, "task B merged without another integrate call")
    assert.equal(b.state, "merged", JSON.stringify(b.lastError ?? b.state))
    assert.equal((await store.records("integration-queue").read(`${b.id}.json`)).status, "merged")
    assert.equal(await readFile(path.join(project, "package.json"), "utf8"), manifest("node --test", "1.1.0"), "main's edit and task B's change are both in")
    assert.equal(await git(["status", "--porcelain", "--untracked-files=no"]), "", "the main checkout is clean")
    assert.match(await git(["log", "--format=%s", "-4"]), /chore: run the tests with node --test/)
    // The setup's node_modules was allowed in every checkout without declaring it.
    for (const task of [a, b]) {
      assert.ok(task.snapshot.team.artifacts.some((item) => ["node_modules", "**/node_modules"].includes(item)), JSON.stringify(task.snapshot.team.artifacts))
      assert.equal((await store.records(`review-checks/${task.approvalID ?? task.reviewID}`).read("test.json"))?.status, "passed")
    }
  })
})
