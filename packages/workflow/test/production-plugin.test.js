import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import productionPlugin from "../src/production-plugin.js"
import { annotateAction, createAction, listActions, moveAction, readAction } from "../src/production-records.js"
import { decideStep } from "../src/production-guard.js"
import { saveRegistry } from "../src/registry.js"
import { productionWatch } from "../src/production-watch.js"
import { readTeamLog } from "../src/team-log.js"
import { loadLessons } from "../src/lessons.js"
import { createServer } from "node:http"
import { once } from "node:events"
import { execFile } from "node:child_process"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

// Main's own production steps through the plugin's real hooks: a step is refused until main sends it
// again confirmed (a first comment line with its impact, rollback and verification), recorded as a
// decision bound to that exact step, used once; the project's approval setting can hand the decision
// to the user; a write to a file production.json declares live is refused with how to stage and
// publish it, and an undeclared deploy file gets guidance only. Nothing here runs a command: the
// hooks only admit or refuse the call.

async function rootFixture(t, production) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-production-plugin-")))
  removeLast(t, workspace)
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  if (production) await writeFile(path.join(workspace, ".nurel", "production.json"), JSON.stringify(typeof production === "function" ? production(workspace) : production))
  const registry = path.join(workspace, "registry.json")
  await saveRegistry(registry, teamRegistry())
  const toasts = []
  const client = { tui: { async showToast({ body }) { toasts.push(body) } } }
  const hooks = await productionPlugin({ directory: workspace, client }, { workspace, registry })
  let calls = 0
  const shell = (command, sessionID = "ses_main") => ({ call: { tool: "bash", sessionID, callID: `call_${++calls}` }, args: { command, description: "Run" } })
  const write = (filePath, sessionID = "ses_main") => ({ call: { tool: "edit", sessionID, callID: `call_${++calls}` }, args: { filePath, oldString: "a", newString: "b" } })
  const before = (item) => hooks["tool.execute.before"](item.call, { args: item.args })
  const after = (item, output = { title: "", output: "ok", metadata: { exit: 0 } }) => hooks["tool.execute.after"]({ ...item.call, args: item.args }, output).then(() => output)
  // A command sent again confirmed: its first line names the plan.
  const confirmed = (command, sessionID = "ses_main") => shell(`# production: impact ${plan.impact}; rollback ${plan.rollback}; verify ${plan.verification}\n${command}`, sessionID)
  return { workspace, hooks, toasts, shell, write, before, after, confirmed, client }
}

const plan = { impact: "The API restarts; requests fail for a few seconds", rollback: "systemctl restart the previous unit file kept in /etc/systemd/system/api.service.bak", verification: "curl the health endpoint until it answers 200" }

test("main's own production step is refused until confirmed, then runs once, exactly as confirmed", async (t) => {
  const root = await rootFixture(t)
  await assert.rejects(root.before(root.shell("systemctl restart nginx")), /^Error: Not run: this is a production step \(service: systemctl restart nginx acts on a running service\)\.\nIf it should run, confirm it: run it again with this first line, then the same command:\n# production: impact <what can break, for whom>; rollback <a verified recovery path, or irreversible>; verify <how you will confirm it worked>\nWeigh: What can break/)
  assert.deepEqual(await listActions(root.workspace), [], "a refusal records nothing")
  await assert.rejects(root.before(root.shell("# production: impact the API restarts\nsystemctl restart nginx")), /Its confirmation line leaves out rollback, verification/)
  const run = root.confirmed("systemctl restart nginx")
  await root.before(run)
  const [record] = await listActions(root.workspace)
  assert.deepEqual([record.state, record.requester.role, record.decision.by, record.plan.rollback, record.action.command], ["started", "main", "main", plan.rollback, "systemctl restart nginx"], "the plan is recorded as main's decision before it runs")
  assert.ok(root.toasts.some((toast) => /Main runs a production step/.test(toast.message)), "the user sees main run it")
  await root.after(run, { title: "", output: "", metadata: { exit: 1 } })
  const done = await readAction(root.workspace, record.id)
  assert.deepEqual([done.state, done.outcome.failed, done.outcome.exit], ["completed", true, 1])
  assert.ok(root.toasts.some((toast) => /failed \(exit 1\)/.test(toast.message)), "a failure is a material outcome")
  await assert.rejects(root.before(root.shell("systemctl restart nginx")), /Not run: this is a production step/, "a confirmation is used once")
  const other = root.confirmed("systemctl restart postgresql", "ses_other")
  await root.before(other)
  assert.equal((await listActions(root.workspace)).length, 2, "each confirmed step is its own record")
})

test("local work passes untouched; a step worth a second look gets one line with its first result", async (t) => {
  const root = await rootFixture(t)
  for (const command of ["npm test", "rm -rf build", "git status", "curl -s http://localhost:4100/health", "# production: impact none; rollback none; verify none\nnpm test"]) await root.before(root.shell(command))
  const first = root.shell("rm -rf /tmp/build-cache")
  await root.before(first)
  assert.match((await root.after(first)).output, /\[Production guard\] deletes \/(?:private\/)?tmp\/build-cache recursively in a shared temp folder/)
  const second = root.shell("rm -rf /tmp/other-cache")
  await root.before(second)
  assert.equal((await root.after(second)).output, "ok", "said once per kind")
  assert.deepEqual(await listActions(root.workspace), [])
})

// git status --porcelain once decided this: past its 1 MB output or 5 s, "dirty" was unknown and
// git reset --hard counted as caution, not production.
test("git reset --hard is a production step over uncommitted work, and when the checkout's state cannot be told", async (t) => {
  const root = await rootFixture(t)
  await assert.rejects(root.before(root.shell("git reset --hard")), /production step \(data-loss: git reset --hard discards the checkout's uncommitted work\)/, "not a repository: cannot tell")
  const git = (...args) => new Promise((resolve, reject) => execFile("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root.workspace }, (error) => error ? reject(error) : resolve()))
  await git("init", "-q")
  await writeFile(path.join(root.workspace, "app.js"), "one\n")
  await git("add", "app.js")
  await assert.rejects(root.before(root.shell("git reset --hard")), /production step/, "no commit yet: cannot tell")
  await git("commit", "-q", "-m", "first")
  await root.before(root.shell("git reset --hard"))
  await writeFile(path.join(root.workspace, "untracked.txt"), "kept by a reset\n")
  await root.before(root.shell("git reset --hard"))
  await writeFile(path.join(root.workspace, "app.js"), "two\n")
  await assert.rejects(root.before(root.shell("git reset --hard")), /production step/, "a changed tracked file")
})

test("where the user approves production steps, main's confirmed step waits for their decision", async (t) => {
  const root = await rootFixture(t, { approval: "user" })
  await assert.rejects(root.before(root.confirmed("kubectl apply -f k8s/")), /Not run yet: this project leaves production approval to the user .*waits for their decision in \/production, with your plan/)
  const [record] = await listActions(root.workspace)
  assert.deepEqual([record.state, record.plan.impact], ["pending", plan.impact])
  await assert.rejects(root.before(root.shell("kubectl apply -f k8s/")), /waits for the user's decision/)
  await decideStep({ workspace: root.workspace, client: root.client }, { id: record.id, by: "user", approve: true, reason: "Reviewed the manifest" })
  await root.before(root.shell("kubectl apply -f k8s/"))
  assert.equal((await readAction(root.workspace, record.id)).state, "started")
})

test("a write to a file production.json declares live is refused with how to stage and publish it; an undeclared deploy file gets guidance", async (t) => {
  const root = await rootFixture(t, (workspace) => ({ paths: [path.join(workspace, "live")] }))
  const live = path.join(root.workspace, "live", "nginx.conf")
  await assert.rejects(root.before(root.write(live)), /^Error: Not written: .*live\/nginx\.conf is declared live in \.nurel\/production\.json.*Write a staged copy outside the live paths \(such as staging\/nginx\.conf in the project\), check it, then publish it with a shell step/s)
  const copy = path.join(root.workspace, "staging", "nginx.conf")
  const staging = root.write(copy)
  await root.before(staging)
  assert.match((await root.after(staging)).output, /staging\/nginx\.conf can take an instance down .*nginx -t/, "the staged copy gets what checks it")
  await assert.rejects(root.before(root.shell(`cp ${copy} ${live}`)), /Not run: this is a production step \(data-loss: writes .*declared in/, "publishing it is a production step to confirm")
  await root.before(root.confirmed(`cp ${copy} ${live}`))
  const again = root.write(path.join(root.workspace, "deploy", "nginx.conf"))
  await root.before(again)
  assert.equal((await root.after(again)).output, "ok", "once per kind of file")
})

test("the plugin guards only the workspace root, and settles the records a process left behind", async (t) => {
  const root = await rootFixture(t)
  const coder = await productionPlugin({ directory: path.join(root.workspace, ".nurel"), client: root.client }, { workspace: root.workspace })
  assert.deepEqual(coder, {}, "a coder's or reviewer's Instance has its own guard")
  const record = await createAction(root.workspace, { kind: "command", state: "approved", requester: { role: "main", sessionID: "ses_main" }, coordinator: "ses_main",
    action: { command: "fly deploy", cwd: root.workspace }, risk: { level: "production", category: "deploy", reason: "fly deploy" }, binding: "b", policy: "p" })
  await moveAction(root.workspace, record.id, ["approved"], "started")
  const file = path.join(root.workspace, ".nurel", "production", "actions", `${record.id}.json`)
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), holder: { pid: 999999, host: (await readAction(root.workspace, record.id)).holder.host } }))
  const settling = await productionPlugin({ directory: root.workspace, client: root.client }, { workspace: root.workspace })
  t.after(() => settling.dispose())
  // The settling runs in the background and ends with its notice: the user's toast follows the team
  // log's note, which is written into the workspace after the record. Waited for, not timed.
  const deadline = Date.now() + 60000
  while (!root.toasts.some((toast) => toast.message.includes(`${record.id} may have run`)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal((await readAction(root.workspace, record.id)).state, "unknown")
})

test("main's step cut off while it ran is unknown", async (t) => {
  const root = await rootFixture(t)
  const run = root.confirmed("terraform apply -auto-approve")
  await root.before(run)
  const [record] = await listActions(root.workspace)
  await root.hooks.event({ event: { type: "message.part.updated", properties: { part: { id: "prt_1", sessionID: run.call.sessionID, messageID: "msg_1", type: "tool", tool: "bash", callID: run.call.callID,
    state: { status: "error", error: "Tool execution aborted", metadata: { interrupted: true } } } } } })
  assert.equal((await readAction(root.workspace, record.id)).state, "unknown")
})

test("main's step whose outcome was lost is tried again only once main says what it found; no grant covers the retry", async (t) => {
  const root = await rootFixture(t)
  const { addGrant } = await import("../src/production-records.js")
  await addGrant(root.workspace, { tasks: null, categories: ["service"] })
  const first = root.confirmed("systemctl restart nginx")
  await root.before(first)
  const [lost] = await listActions(root.workspace)
  assert.equal(lost.decision.by, "grant")
  await root.hooks.event({ event: { type: "message.part.updated", properties: { part: { id: "prt_1", sessionID: first.call.sessionID, messageID: "msg_1", type: "tool", tool: "bash", callID: first.call.callID,
    state: { status: "error", error: "Tool execution aborted", metadata: { interrupted: true } } } } } })
  assert.equal((await readAction(root.workspace, lost.id)).state, "unknown")
  await assert.rejects(root.before(root.confirmed("systemctl restart nginx")), new RegExp(`An earlier attempt \\(${lost.id}\\) may have run .*; reconciled <what you found>`, "s"))
  const reconciled = root.shell(`# production: impact ${plan.impact}; rollback ${plan.rollback}; verify ${plan.verification}; reconciled nginx is down, the restart never happened\nsystemctl restart nginx`)
  await root.before(reconciled)
  const retry = (await listActions(root.workspace)).find((record) => record.id !== lost.id)
  assert.deepEqual([retry.state, retry.prior, retry.decision.by], ["started", lost.id, "main"], "main decides it, not the grant")
  assert.equal((await readAction(root.workspace, lost.id)).reconciled.by, "main")
})

test("the same call again never makes another production step: it gets the recorded one, started, completed or unknown", async (t) => {
  const root = await rootFixture(t)
  const run = root.confirmed("systemctl restart nginx")
  await root.before(run)
  await assert.rejects(root.before(run), /this call's production step pa-\w+ is already running/, "started")
  await root.after(run)
  await assert.rejects(root.before(run), /this call already made production step pa-\w+, which completed/, "completed")
  const lost = root.confirmed("systemctl restart postgresql")
  await root.before(lost)
  await root.hooks.event({ event: { type: "message.part.updated", properties: { part: { id: "prt_9", sessionID: lost.call.sessionID, messageID: "msg_9", type: "tool", tool: "bash", callID: lost.call.callID,
    state: { status: "error", error: "Tool execution aborted", metadata: { interrupted: true } } } } } })
  const reconciledReplay = { call: lost.call, args: { command: `# production: impact ${plan.impact}; rollback ${plan.rollback}; verify ${plan.verification}; reconciled it looked down\nsystemctl restart postgresql`, description: "Run" } }
  await assert.rejects(root.before(reconciledReplay), /outcome was lost: it may have happened/, "unknown, even with a reconciliation line: a replay is not a new decision")
  assert.equal((await listActions(root.workspace)).length, 2, "no replay published a step")
  const retry = root.shell(reconciledReplay.args.command)
  await root.before(retry)
  const unknown = (await listActions(root.workspace)).find((record) => record.state === "unknown")
  assert.equal((await listActions(root.workspace)).find((record) => record.requester.callID === retry.call.callID).prior, unknown.id, "a new call keeps the link to the lost attempt")
})

test("an incident reaches the user and main, and one observed after a step becomes a lesson with undo", async (t) => {
  const health = { status: 200 }
  const server = createServer((request, response) => response.writeHead(health.status).end())
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const root = await rootFixture(t, { checks: [`api http http://127.0.0.1:${server.address().port}/health 200`] })
  await root.hooks["chat.message"]({ sessionID: "ses_main", agent: "nurel" }, { message: { id: "msg_1", role: "user" }, parts: [] })
  await root.hooks.event({ event: { type: "session.status", properties: { sessionID: "ses_main", status: { type: "busy" } } } })
  const watch = productionWatch(root.workspace)
  assert.ok(watch?.active, "a lead at work starts the watch")
  const run = root.confirmed("systemctl restart nginx")
  await root.before(run)
  await root.after(run)
  const [confirmed] = await listActions(root.workspace)
  health.status = 502
  await watch.tick()
  await watch.tick()
  for (let tries = 0; tries < 100 && !root.toasts.some((toast) => /\[Production watch\]/.test(toast.message)); tries++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.match(root.toasts.find((toast) => /\[Production watch\]/.test(toast.message)).message, /api .* is failing its health check \(HTTP 502, expected 200\).*Observed after: main `systemctl restart nginx`/)
  const log = (await readTeamLog(path.join(root.workspace, ".nurel", "team"))).filter((entry) => entry.from === "production").map((entry) => entry.detail)
  assert.ok(log.some((line) => line.startsWith("[Production watch] api")), log.join("\n"))
  const next = root.shell("git status")
  await root.before(next)
  assert.match((await root.after(next)).output, /\[Production watch\] api .*cause unconfirmed/, "main hears it with its next tool result when no team mail can carry it")
  for (let tries = 0; tries < 100 && !(await loadLessons(root.workspace)).length; tries++) await new Promise((resolve) => setTimeout(resolve, 10))
  const [lesson] = await loadLessons(root.workspace)
  assert.match(lesson.text, /^api \(.*\) went down \d+ s after main `systemctl restart nginx`; cause unconfirmed\./)
  await root.hooks.event({ event: { type: "session.status", properties: { sessionID: "ses_main", status: { type: "idle" } } } })
  assert.ok(watch.leaseUntil > Date.now(), "the step's lease keeps it looking a while")
  assert.equal((await readAction(root.workspace, confirmed.id)).state, "completed")
})

test("a review asked for after the plugin started is taken up by itself, without any file-change event", async (t) => {
  const root = await rootFixture(t)
  // A reviewer that answers: the session the plugin starts gets a verdict.
  root.client.session = {
    async create() { return { data: { id: "ses_review" } } },
    async prompt() { return { data: { parts: [{ type: "text", text: "The step names no rollback.\nVERDICT: deny" }] } } },
  }
  const record = await createAction(root.workspace, { kind: "command", requester: { role: "coder", agent: "glm-coder", taskID: "task-1", title: "Ship it", sessionID: "ses_coder", callID: "call_1" },
    coordinator: "ses_main", action: { command: "kubectl apply -f k8s/", cwd: root.workspace }, risk: { level: "production", category: "deploy", reason: "kubectl apply changes a Kubernetes cluster" }, binding: "b", policy: "p" })
  await annotateAction(root.workspace, record.id, { review: { state: "requested", by: "user", at: Date.now() } })
  const deadline = Date.now() + 10000
  while ((await readAction(root.workspace, record.id)).review.state !== "done" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
  const reviewed = await readAction(root.workspace, record.id)
  assert.deepEqual([reviewed.state, reviewed.review.state, reviewed.review.verdict?.approve], ["pending", "done", false], "the plugin looked at the open steps on its own and ran the review")
})
