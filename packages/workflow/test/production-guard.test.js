import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { teamStore } from "../src/team-store.js"
import { createTaskRunner } from "../src/team-runner.js"
import { taskToolHooks } from "../src/team-tool-hooks.js"
import { createTaskWorktree, runGit } from "../src/team-worktree.js"
import { unreadUrgent } from "../src/team-mail.js"
import { readTeamLog } from "../src/team-log.js"
import { inactiveFor } from "../src/team-watch.js"
import { outageCleared, outageFailed } from "../src/model-outage.js"
import { addGrant, listActions, moveAction, readAction } from "../src/production-records.js"
import { productionItems } from "../src/ui/production-model.js"
import { HOLD_TITLE, decideStep, holdCoderShell } from "../src/production-guard.js"
import { snapshot } from "./fixtures/team-snapshot.js"

// A coder's production step through its real tool hooks: it waits for a decision before admission
// (no task claim, no side effect), runs once when approved, stays refused when denied, is released
// when its task stops or its call ends, goes stale when what it was judged on changes, and a grant
// decides it at once. Main and the user decide through the same records. The "command" is never run:
// the hooks only admit it; the runtime, which would run it, is a stand-in.

async function coderFixture(t, { bash = null, production } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-production-guard-")))
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  await runGit(workspace, ["init", "-q"])
  await runGit(workspace, ["config", "user.name", "Fixture"])
  await runGit(workspace, ["config", "user.email", "fixture@nurel.invalid"])
  await mkdir(path.join(workspace, "scripts"), { recursive: true })
  await writeFile(path.join(workspace, "scripts", "ship.sh"), "rsync -az dist/ deploy@web1.example.com:/srv/app\n")
  await runGit(workspace, ["add", "."])
  await runGit(workspace, ["commit", "-qm", "base"])
  const store = await teamStore(workspace)
  if (production) await writeFile(path.join(workspace, ".nurel", "production.json"), JSON.stringify(production))
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const frozen = snapshot()
  frozen.permission.bash = bash
  const oid = (value) => runGit(workspace, ["rev-parse", value]).then((bytes) => bytes.toString().trim())
  const task = await store.createTask({ coordinator, snapshot: frozen, title: "Ship the API", prompt: "Implement", baseCommit: await oid("HEAD"), baseTree: await oid("HEAD^{tree}") })
  await createTaskWorktree(workspace, task)
  const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
  const runner = createTaskRunner(store)
  const owner = await runner.acquire(task.id)
  t.after(() => runner.release(owner.ticket).catch(() => {}))
  const admission = await runner.admit(owner.ticket, { kind: "task", text: task.prompt, system: "Frozen profile" })
  const actor = { sessionID: "ses_coder", directory: task.worktree }
  await runner.bind(actor, { partID: admission.payload.parts[0].id, messageID: "msg_user" })
  // The runtime as the hooks see it: the coder's current message with its tool parts, the part route
  // the waiting title is written through, and the toasts the user would see.
  const parts = new Map()
  const titles = []
  const toasts = []
  const client = {
    session: { async messages() { return { data: [{ info: { id: "msg_assistant", role: "assistant", agent: "nurel-writer", sessionID: actor.sessionID, parentID: "msg_user",
      providerID: task.snapshot.model.providerID, modelID: task.snapshot.model.alias, time: {} }, parts: [...parts.values()].map((item) => structuredClone(item)) }] } } },
    _client: { async patch({ body }) { titles.push(body.state.title ?? body.state.status); parts.set(body.callID, body); return { data: body } } },
    tui: { async showToast({ body }) { toasts.push(body) } },
  }
  const tool = Object.assign((definition) => definition, { schema: anySchema() })
  const hooks = await taskToolHooks({ input: { directory: actor.directory, client }, store, runner, tool })
  const call = (callID, command) => {
    parts.set(callID, { id: `prt_${callID}`, sessionID: actor.sessionID, messageID: "msg_assistant", type: "tool", tool: "bash", callID,
      state: { status: "running", input: { command, description: "Run" }, time: { start: Date.now() } } })
    return { call: { sessionID: actor.sessionID, callID, tool: "bash" }, args: { command, description: "Run" } }
  }
  const before = (item) => hooks["tool.execute.before"](item.call, { args: item.args })
  const after = (item, output = { title: "", output: "done", metadata: { exit: 0 } }) => hooks["tool.execute.after"]({ ...item.call, args: item.args }, output)
  const claims = () => store.records(`tool-claims/${task.id}`).list()
  const main = { store, client }
  return { workspace, store, task, client, hooks, call, before, after, claims, titles, toasts, main }
}

test("a coder cannot clear a shared port and can still inspect the listener", async (t) => {
  const fixture = await coderFixture(t)
  for (const [index, command] of ["lsof -ti :5337 | xargs kill -9", "kill -9 $(lsof -tiTCP:5337)", "fuser -k 5337/tcp", "npx kill-port 5337"].entries()) {
    await assert.rejects(fixture.before(fixture.call(`stop${index}`, command)), /selected by port.*free port/)
  }
  assert.equal((await fixture.claims()).length, 0)
  const look = fixture.call("look", "lsof -i :5337")
  await fixture.before(look)
  await fixture.after(look)
  const filtered = fixture.call("filtered", "npm run lint | tail -10")
  const output = { output: "errors", metadata: { exit: 0 } }
  await fixture.before(filtered)
  await fixture.after(filtered, output)
  assert.match(output.output, /last pipeline stage/)
})

const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }))
async function until(check, label, timeout = 10000) {
  const deadline = Date.now() + timeout
  while (!await check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`)
    await setTimeout(10)
  }
}
const pending = async (workspace) => (await listActions(workspace)).find((record) => record.state === "pending")

test("a coder's production step waits before admission, runs once main approves it, and its record says how it ended", async (t) => {
  const fixture = await coderFixture(t)
  const step = fixture.call("call_deploy", "kubectl apply -f k8s/")
  const held = settle(fixture.before(step))
  await until(() => pending(fixture.workspace), "the pending record")
  const record = await pending(fixture.workspace)
  assert.deepEqual([record.requester.taskID, record.requester.callID, record.risk.category, record.coordinator], [fixture.task.id, "call_deploy", "deploy", "ses_main"])
  assert.deepEqual(await fixture.claims(), [], "nothing is admitted, so no task claim or slot is held while it waits")
  await until(() => fixture.titles.includes(HOLD_TITLE), "the waiting title")
  assert.equal(inactiveFor(fixture.task.id), 0, "the wait counts as work, not a stall")
  const urgent = async () => (await unreadUrgent(fixture.store, await fixture.store.actor({ sessionID: "ses_main", directory: fixture.workspace }))).urgent.length
  await until(async () => await urgent() === 1, "one urgent message to wake an idle main")
  assert.match(fixture.toasts[0].message, /Held for main's production review/)
  await assert.rejects(fixture.before(step), /already being checked/)
  assert.equal((await listActions(fixture.workspace)).length, 1)
  assert.equal(await urgent(), 1)
  // The team view shows the wait on the task's card and in Mission control's log.
  const { readTeamView } = await import("../src/team-view.js")
  const { taskWarning } = await import("../src/team-panel.js")
  const view = await readTeamView(fixture.store, { sessionID: "ses_main" })
  assert.equal(view.production.pending[0].id, record.id)
  assert.equal(taskWarning(view.tasks.find((row) => row.id === fixture.task.id)), `Waiting for main's production review · ${fixture.task.agent} (task ${fixture.task.id}) \`kubectl apply -f k8s/\``)
  assert.equal((await Promise.race([held, setTimeout(100).then(() => "still held")])), "still held")

  const decided = await decideStep(fixture.main, { id: record.id, by: "main", who: "ses_main", approve: true, reason: "Staging is drained; rollback is kubectl rollout undo" })
  assert.equal(decided.state, "approved")
  const released = await held
  assert.ok(!released.error, released.error?.message)
  assert.equal((await fixture.claims()).length, 1, "admitted after the decision")
  assert.equal((await readAction(fixture.workspace, record.id)).state, "started", "the approval is used")
  await fixture.after(step)
  const done = await readAction(fixture.workspace, record.id)
  assert.deepEqual([done.state, done.outcome.exit, done.outcome.failed], ["completed", 0, false])
  assert.deepEqual(done.history.map((entry) => entry.state), ["pending", "approved", "started", "completed"])
  const log = (await readTeamLog(path.join(fixture.workspace, ".nurel", "team"))).filter((entry) => entry.from === "production").map((entry) => entry.detail)
  assert.ok(log.some((line) => line.startsWith("Held for main's production review")) && log.some((line) => line.includes("approved by main")) && log.some((line) => line.includes("done")), log.join("\n"))
})

test("a denied step is refused with main's reason and stays refused; ordinary commands never wait", async (t) => {
  const fixture = await coderFixture(t)
  const quick = fixture.call("call_build", "npm run build")
  await fixture.before(quick)
  await fixture.after(quick)
  assert.deepEqual(await listActions(fixture.workspace), [], "no record for local work")

  const step = fixture.call("call_helm", "helm upgrade api ./chart")
  const held = settle(fixture.before(step))
  await until(() => pending(fixture.workspace), "the pending record")
  const record = await pending(fixture.workspace)
  await decideStep(fixture.main, { id: record.id, by: "main", who: "ses_main", approve: false, reason: "Not during the sale" })
  assert.match((await held).error?.message ?? "", /main denied this production step .*Not during the sale/)
  assert.deepEqual(await fixture.claims(), [])
  const again = await settle(fixture.before(fixture.call("call_helm_2", "helm upgrade api ./chart")))
  assert.match(again.error?.message ?? "", /denied this exact production step .*It stays denied/)
  assert.equal((await listActions(fixture.workspace)).length, 1, "the repeat asks nobody again")
})

test("the task's own refusal wins: a command its frozen policy refuses never reaches main", async (t) => {
  const fixture = await coderFixture(t, { bash: ["npm *"] })
  const refused = await settle(fixture.before(fixture.call("call_apply", "kubectl apply -f k8s/")))
  assert.match(refused.error?.message ?? "", /outside its frozen permission scope/)
  assert.deepEqual(await listActions(fixture.workspace), [])
})

test("a held step is released when its task stops or its call ends, and never runs", async (t) => {
  const fixture = await coderFixture(t)
  const step = fixture.call("call_abort", "terraform apply -auto-approve")
  const held = settle(fixture.before(step))
  await until(() => pending(fixture.workspace), "the first pending record")
  const first = await pending(fixture.workspace)
  await fixture.hooks.event({ event: { type: "message.part.updated", properties: { part: { id: "prt_call_abort", sessionID: "ses_coder", messageID: "msg_assistant", type: "tool", tool: "bash",
    callID: "call_abort", state: { status: "error", error: "Tool execution aborted", metadata: { interrupted: true } } } } } })
  assert.match((await held).error?.message ?? "", /call ended while production step/)
  assert.equal((await readAction(fixture.workspace, first.id)).state, "cancelled")

  const second = settle(fixture.before(fixture.call("call_cancel", "terraform destroy -auto-approve")))
  await until(() => pending(fixture.workspace), "the second pending record")
  const record = await pending(fixture.workspace)
  const current = await fixture.store.task(fixture.task.id)
  await fixture.store.transition(fixture.task.id, { revision: current.revision, state: "cancelled", phase: "ended", lastError: "Cancelled by coordinator; private work retained" })
  assert.match((await second).error?.message ?? "", /task stopped accepting work/)
  assert.equal((await readAction(fixture.workspace, record.id)).state, "cancelled")
  await assert.rejects(decideStep(fixture.main, { id: record.id, by: "main", who: "ses_main", approve: true, reason: "late" }), /already cancelled/, "a late decision changes nothing")
  assert.deepEqual(await fixture.claims(), [])
})

test("an approval goes stale when a script it was judged on changes before it runs", async (t) => {
  const fixture = await coderFixture(t)
  const script = path.join(fixture.task.worktree, "scripts", "ship.sh")
  const held = settle(fixture.before(fixture.call("call_ship", "sh scripts/ship.sh")))
  await until(() => pending(fixture.workspace), "the pending record")
  const record = await pending(fixture.workspace)
  assert.deepEqual(record.inspected.map((item) => item.file), [script], "the script read is bound into the decision")
  await writeFile(script, "rsync -az dist/ deploy@web2.example.com:/srv/app\n")
  await decideStep(fixture.main, { id: record.id, by: "main", who: "ses_main", approve: true, reason: "web1 only" })
  assert.match((await held).error?.message ?? "", /changed after it was approved/)
  assert.equal((await readAction(fixture.workspace, record.id)).state, "cancelled")
  assert.deepEqual(await fixture.claims(), [])
})

test("changing an inspected script to a lower-risk command still invalidates its approval", async (t) => {
  const fixture = await coderFixture(t)
  const held = settle(fixture.before(fixture.call("call_change", "sh scripts/ship.sh")))
  await until(() => pending(fixture.workspace), "the pending record")
  const record = await pending(fixture.workspace)
  await writeFile(path.join(fixture.task.worktree, "scripts", "ship.sh"), "echo local\n")
  await decideStep(fixture.main, { id: record.id, by: "main", who: "ses_main", approve: true, reason: "Original script only" })
  assert.match((await held).error?.message ?? "", /changed after it was approved/)
  assert.deepEqual(await fixture.claims(), [])
})

test("lost coordinator mail is reported and never authorizes the step", async (t) => {
  const fixture = await coderFixture(t)
  await fixture.store.records("mail/coordinator-ses_main").write("pending-delivery.json", { version: 0 })
  const held = settle(fixture.before(fixture.call("call_mail", "systemctl restart nginx")))
  await until(() => fixture.toasts.some((toast) => toast.message.includes("Could not confirm delivery")), "delivery notice")
  const record = await pending(fixture.workspace)
  assert.ok(!record.mainUnavailable)
  assert.deepEqual(await fixture.claims(), [])
  await decideStep(fixture.main, { id: record.id, by: "user", approve: false, reason: "Hold for investigation" })
  assert.match((await held).error?.message ?? "", /denied/)
})

test("a slow decision offers the user a choice without claiming that main went offline", async (t) => {
  const fixture = await coderFixture(t, { production: { approval: "main" } })
  const held = settle(fixture.before(fixture.call("call_slow", "systemctl restart nginx")))
  await until(() => pending(fixture.workspace), "the pending record")
  const record = await pending(fixture.workspace)
  await moveAction(fixture.workspace, record.id, ["pending"], "pending", { patch: { at: Date.now() - 95000 } })
  await until(async () => (await pending(fixture.workspace))?.mainUnavailable, "the 90-second choice", 3500)
  const slow = await pending(fixture.workspace)
  assert.match(productionItems({ actions: [slow] }).pending[0].description, /90 s.*you can decide/i)
  assert.equal(slow.mainUnavailable.kind, "timeout")
  await decideStep(fixture.main, { id: record.id, by: "main", who: "ses_main", approve: true, reason: "Checked after finishing another review" })
  assert.ok(!(await held).error)
})

test("the user decides when main's model is down; the first decision wins", async (t) => {
  const fixture = await coderFixture(t, { production: { approval: "main" } })
  outageFailed("ses_main", { reference: "lan/glm", upstream: "glm", name: "glm" }, { kind: "engine" })
  t.after(() => outageCleared("ses_main"))
  const held = settle(fixture.before(fixture.call("call_restart", "systemctl restart nginx")))
  await until(async () => (await pending(fixture.workspace))?.mainUnavailable, "main marked unavailable")
  const record = await pending(fixture.workspace)
  assert.match(record.mainUnavailable.why, /model is down/)
  await until(() => fixture.toasts.some((toast) => /you can decide it in \/production/.test(toast.message)), "the user's notice")
  await decideStep(fixture.main, { id: record.id, by: "user", approve: true, reason: "I checked nginx -t on the box" })
  assert.ok(!(await held).error)
  await assert.rejects(decideStep(fixture.main, { id: record.id, by: "main", who: "ses_main", approve: false, reason: "too late" }), /already/, "main's later word does not count")
})

test("a grant the user made approves at once, covers only what it names, and the step still leaves its record", async (t) => {
  const fixture = await coderFixture(t)
  await addGrant(fixture.workspace, { tasks: [fixture.task.id], categories: ["service"], note: "staging restarts" })
  const step = fixture.call("call_staging", "systemctl restart nginx")
  const run = await settle(fixture.before(step))
  assert.ok(!run.error, run.error?.message)
  await fixture.after(step)
  const [record] = await listActions(fixture.workspace)
  assert.deepEqual([record.state, record.decision.by], ["completed", "grant"])
  assert.ok(fixture.toasts.some((toast) => /done/.test(toast.message)), "its outcome is noticed")
  assert.ok(!fixture.toasts.some((toast) => /Held/.test(toast.message)), "nothing waited")
  const other = settle(fixture.before(fixture.call("call_deploy", "kubectl apply -f k8s/")))
  await until(() => pending(fixture.workspace), "a step outside the grant waits")
  await decideStep(fixture.main, { id: (await pending(fixture.workspace)).id, by: "main", who: "ses_main", approve: false, reason: "not now" })
  assert.ok((await other).error)
})

test("a settings change cannot downgrade a step already judged production", async (t) => {
  const fixture = await coderFixture(t, { production: { hosts: ["localhost:5433"] } })
  const command = "psql -h localhost -p 5433 -c 'update orders set paid = true'"
  const held = settle(fixture.before(fixture.call("call_sql", command)))
  await until(() => pending(fixture.workspace), "the pending record")
  await decideStep(fixture.main, { id: (await pending(fixture.workspace)).id, by: "main", who: "ses_main", approve: false, reason: "That is the live database" })
  assert.ok((await held).error)
  // The tunnel is taken out of production.json: the same step is still reviewed, now afresh.
  await writeFile(path.join(fixture.workspace, ".nurel", "production.json"), JSON.stringify({ hosts: [] }))
  const again = settle(fixture.before(fixture.call("call_sql_2", command)))
  await until(async () => (await listActions(fixture.workspace)).filter((record) => record.state === "pending").length === 1, "a fresh review")
  const fresh = await pending(fixture.workspace)
  assert.equal(fresh.risk.level, "production")
  await decideStep(fixture.main, { id: fresh.id, by: "main", who: "ses_main", approve: false, reason: "still live" })
  assert.ok((await again).error)
})

test("a step cut off while it ran becomes unknown, and trying it again tells main so", async (t) => {
  const fixture = await coderFixture(t)
  const step = fixture.call("call_migrate", "fly deploy")
  const held = settle(fixture.before(step))
  await until(() => pending(fixture.workspace), "the pending record")
  const record = await pending(fixture.workspace)
  await decideStep(fixture.main, { id: record.id, by: "main", who: "ses_main", approve: true, reason: "go" })
  assert.ok(!(await held).error)
  await fixture.hooks.event({ event: { type: "message.part.updated", properties: { part: { id: "prt_call_migrate", sessionID: "ses_coder", messageID: "msg_assistant", type: "tool", tool: "bash",
    callID: "call_migrate", state: { status: "error", error: "Tool execution aborted", metadata: { interrupted: true } } } } } })
  await until(async () => (await readAction(fixture.workspace, record.id)).state === "unknown", "the unknown outcome")
  const retry = settle(fixture.before(fixture.call("call_migrate_2", "fly deploy")))
  await until(async () => (await listActions(fixture.workspace)).some((item) => item.state === "pending"), "the retry's review")
  const again = await pending(fixture.workspace)
  assert.equal(again.prior, record.id, "the retry names the attempt whose outcome was lost")
  // The record is written before main's mail goes, so the mail is waited for.
  const mailbox = path.join(fixture.workspace, ".nurel", "team", "mail", "coordinator-ses_main")
  const bodies = async () => {
    const unread = await unreadUrgent(fixture.store, await fixture.store.actor({ sessionID: "ses_main", directory: fixture.workspace }))
    return Promise.all(unread.urgent.map((message) => readFile(path.join(mailbox, `${message.id}.json`), "utf8").then((text) => JSON.parse(text).body)))
  }
  await until(async () => (await bodies()).some((body) => body.includes(`An earlier attempt (${record.id}) may have run`)), "main told of the lost outcome")
  await decideStep(fixture.main, { id: again.id, by: "main", who: "ses_main", approve: false, reason: "checking the release first" })
  assert.ok((await retry).error)
})

test("a grant never restarts a step whose outcome was lost: the retry waits for main or the user, whose approval reconciles it", async (t) => {
  const fixture = await coderFixture(t)
  await addGrant(fixture.workspace, { tasks: [fixture.task.id], categories: ["service"], note: "restarts" })
  const first = fixture.call("call_first", "systemctl restart nginx")
  assert.ok(!(await settle(fixture.before(first))).error, "the grant approves the first attempt")
  const [started] = await listActions(fixture.workspace)
  assert.deepEqual([started.state, started.decision.by], ["started", "grant"])
  await fixture.hooks.event({ event: { type: "message.part.updated", properties: { part: { id: "prt_call_first", sessionID: "ses_coder", messageID: "msg_assistant", type: "tool", tool: "bash",
    callID: "call_first", state: { status: "error", error: "Tool execution aborted", metadata: { interrupted: true } } } } } })
  await until(async () => (await readAction(fixture.workspace, started.id)).state === "unknown", "the lost outcome")
  const retry = settle(fixture.before(fixture.call("call_retry", "systemctl restart nginx")))
  await until(() => pending(fixture.workspace), "the retry waits for a decision")
  const held = await pending(fixture.workspace)
  assert.deepEqual([held.prior, held.decision], [started.id, null], "the grant does not cover it")
  assert.equal((await Promise.race([retry, setTimeout(150).then(() => "still held")])), "still held")
  await assert.rejects(decideStep(fixture.main, { id: held.id, by: "grant", approve: true, reason: "auto" }), /A grant never approves/)
  await decideStep(fixture.main, { id: held.id, by: "main", who: "ses_main", approve: true, reason: "systemctl status shows nginx down since the cut-off; restarting is safe" })
  assert.ok(!(await retry).error)
  const reconciled = await readAction(fixture.workspace, started.id)
  assert.deepEqual([reconciled.state, reconciled.reconciled.by, reconciled.reconciled.retry], ["unknown", "main", held.id], "the lost attempt records its reconciliation")
  const next = fixture.call("call_next", "systemctl restart nginx")
  assert.ok(!(await settle(fixture.before(next))).error, "once reconciled, the grant covers the step again")
})

test("a change of who decides asks again for a held step main approved but that has not run", async (t) => {
  const fixture = await coderFixture(t, { production: { approval: "main-or-user" } })
  const held = settle(fixture.before(fixture.call("call_restart", "systemctl restart nginx")))
  await until(() => pending(fixture.workspace), "the pending record")
  const record = await pending(fixture.workspace)
  // Main's approval, made just before the user hands production approval to themselves.
  await writeFile(path.join(fixture.workspace, ".nurel", "production.json"), JSON.stringify({ approval: "user" }))
  await moveAction(fixture.workspace, record.id, ["pending"], "approved", { patch: { decision: { by: "main", who: "ses_main", approve: true, reason: "fine", at: Date.now() } } })
  await until(async () => { const current = await readAction(fixture.workspace, record.id); return current.state === "pending" && current.reauthorize }, "the step asks again")
  const reopened = await readAction(fixture.workspace, record.id)
  assert.deepEqual([reopened.decision, reopened.reauthorize.why, reopened.reauthorize.was.by], [null, "who decides changed", "main"])
  assert.deepEqual(await fixture.claims(), [], "it did not run on the stale approval")
  assert.match(productionItems({ actions: [reopened] }).pending[0].description, /^Approval needed again: who decides changed · /)
  // The notice follows the reopened record, so it is waited for rather than read at once.
  await until(() => fixture.toasts.some((toast) => /Approval needed again \(who decides changed\)/.test(toast.message)), "the notice that it asks again")
  const main = await fixture.store.actor({ sessionID: "ses_main", directory: fixture.workspace })
  await until(async () => (await unreadUrgent(fixture.store, main)).urgent.length === 2, "the revised request reaching main", 3500)
  await assert.rejects(decideStep(fixture.main, { id: record.id, by: "main", who: "ses_main", approve: true, reason: "again" }), /the user decides in \/production/)
  await decideStep(fixture.main, { id: record.id, by: "user", approve: true, reason: "Checked nginx -t" })
  assert.ok(!(await held).error)
  assert.equal((await readAction(fixture.workspace, record.id)).state, "started")
})

test("a coder's same call again never makes another production step, whatever state the first reached", async (t) => {
  const fixture = await coderFixture(t)
  await addGrant(fixture.workspace, { tasks: [fixture.task.id], categories: ["service"] })
  const replay = async (step) => {
    const again = fixture.call(step.call.callID, step.args.command)
    return settle(fixture.hooks["tool.execute.before"](again.call, { args: again.args }))
  }
  const done = fixture.call("call_done", "systemctl restart nginx")
  await fixture.before(done)
  assert.match((await replay(done)).error?.message ?? "", /is already running/, "started")
  await fixture.after(done)
  assert.match((await replay(done)).error?.message ?? "", /which completed/, "completed")
  const lost = fixture.call("call_lost", "systemctl restart nginx")
  await fixture.before(lost)
  await fixture.hooks.event({ event: { type: "message.part.updated", properties: { part: { id: "prt_call_lost", sessionID: "ses_coder", messageID: "msg_assistant", type: "tool", tool: "bash",
    callID: "call_lost", state: { status: "error", error: "Tool execution aborted", metadata: { interrupted: true } } } } } })
  await until(async () => (await listActions(fixture.workspace)).some((record) => record.state === "unknown"), "the lost outcome")
  assert.match((await replay(lost)).error?.message ?? "", /outcome was lost/, "unknown")
  assert.equal((await listActions(fixture.workspace)).length, 2, "no replay published a step or reached a grant")
})

// A schema stand-in that takes any chain of calls: the coder's tools describe their arguments with it.
function anySchema() {
  const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain })
  return chain
}

test("two independent production callers racing the same granted call start only once", async (t) => {
  const fixture = await coderFixture(t)
  await addGrant(fixture.workspace, { tasks: [fixture.task.id], categories: ["service"] })
  const step = fixture.call("call_race", "systemctl restart nginx")
  const both = Promise.withResolvers()
  let arrivals = 0
  const permitted = async () => {
    if (++arrivals === 2) both.resolve(true)
    return both.promise
  }
  const begin = () => holdCoderShell(fixture.main, { task: fixture.task, call: step.call, command: step.args.command, permitted })
  const results = await Promise.allSettled([begin(), begin()])
  assert.equal(results.filter((item) => item.status === "fulfilled").length, 1)
  assert.match(results.find((item) => item.status === "rejected").reason.message, /Not run again/)
  assert.deepEqual((await listActions(fixture.workspace)).map((item) => item.state), ["started"])
})

test("a grant cannot start a script edited between inspection and the permission check", async (t) => {
  const fixture = await coderFixture(t)
  const script = path.join(fixture.task.worktree, "scripts", "ship.sh")
  await writeFile(script, "systemctl restart nginx\n")
  await addGrant(fixture.workspace, { tasks: [fixture.task.id], categories: ["service"] })
  const step = fixture.call("call_changed", "sh scripts/ship.sh")
  await assert.rejects(holdCoderShell(fixture.main, {
    task: fixture.task, call: step.call, command: step.args.command,
    async permitted() {
      await writeFile(script, "echo different\n")
      return true
    },
    stopped: () => "unexpected wait for a decision",
  }), /changed after it was approved/)
  const [record] = await listActions(fixture.workspace)
  assert.equal(record.decision.by, "grant")
  assert.equal(record.state, "cancelled")
})
