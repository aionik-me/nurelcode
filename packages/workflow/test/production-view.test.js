import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { fork } from "node:child_process"
import { once } from "node:events"
import { tmpdir } from "node:os"
import path from "node:path"
import { productionDetails, productionItems, productionLog, productionNotices } from "../src/ui/production-model.js"
import { productionCommand } from "../src/production-command.js"
import { runProductionReview, brief } from "../src/production-review.js"
import { addGrant, annotateAction, createAction, listActions, listGrants, moveAction, readAction, readPolicy } from "../src/production-records.js"
import { saveRegistry } from "../src/registry.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

// The Production view's model, its CLI twin and the advisory reviewer: the most pressing waiting
// step first, every item in plain words with nothing secret, the user deciding from either, grants
// that cover exactly what was chosen and can be revoked, and a reviewer whose verdict lands on the
// step without deciding it.

const TASK = `task-${"c".repeat(32)}`
async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-production-view-")))
  removeLast(t, directory)
  await mkdir(path.join(directory, ".nurel"), { recursive: true })
  const registry = path.join(directory, "registry.json")
  await saveRegistry(registry, teamRegistry())
  return { directory, registry }
}
const step = (directory, overrides = {}) => createAction(directory, { kind: "command", requester: { role: "coder", agent: "glm-coder", taskID: TASK, title: "Ship it", sessionID: "ses_coder", callID: "call_1" },
  coordinator: "ses_main", action: { command: "kubectl apply -f k8s/", cwd: "/w" }, risk: { level: "production", category: "deploy", reason: "kubectl apply changes a Kubernetes cluster" },
  binding: "b", policy: "p", ...overrides })

test("the most pressing waiting step comes first, and each says what changes, the risk, why, the plan, who asked and its history, redacted", async (t) => {
  const { directory } = await workspace(t)
  const deploy = await step(directory)
  const loss = await step(directory, { action: { command: "PGPASSWORD=hunter2 psql -h db.prod.example.com -c 'DROP TABLE orders'", cwd: "/w" }, risk: { level: "production", category: "database", reason: "DROP TABLE on db.prod.example.com" } })
  const stuck = await step(directory, { action: { command: "helm upgrade api ./chart", cwd: "/w" } })
  await annotateAction(directory, stuck.id, { mainUnavailable: { since: Date.now(), why: "main's model is down" } })
  const done = await step(directory, { state: "approved", action: { command: "fly deploy", cwd: "/w" } })
  await moveAction(directory, done.id, ["approved"], "started")
  await moveAction(directory, done.id, ["started"], "completed", { patch: { outcome: { exit: 0, failed: false, at: Date.now() } } })
  const view = productionItems({ actions: await listActions(directory), grants: [] })
  assert.deepEqual(view.pending.map((item) => item.id), [stuck.id, loss.id, deploy.id], "main unavailable first, then data at risk, then the oldest")
  assert.deepEqual(view.pending.map((item) => item.tone), ["warning", "error", "warning"])
  assert.match(view.pending[0].description, /^main's model is down · you can decide · waiting for a decision since/)
  assert.deepEqual([view.recent[0].id, view.recent[0].tone], [done.id, "success"])
  const details = productionDetails(await readAction(directory, loss.id))
  for (const part of ["What will change", "  Command: PGPASSWORD=<redacted> psql -h db.prod.example.com -c 'DROP TABLE orders'", "Risk: DATABASE", "Why it was flagged: DROP TABLE on db.prod.example.com",
    "Plan\n  None stated yet.", "Asked by: glm-coder, task", "History\n"]) assert.ok(details.includes(part), `${part}\n---\n${details}`)
  assert.ok(!details.includes("hunter2"))
  assert.deepEqual(productionNotices({ pending: [{ id: "a", mainUnavailable: true }, { id: "b" }], incidents: [{ check: "api", kind: "down" }] }),
    [{ text: "2 production steps wait, 1 you can decide · /production", color: "warning" }, { text: "api failing · /production", color: "error" }])
  assert.equal(productionLog({ pending: [{ id: "x", line: "main `fly deploy`", taskID: null }], incidents: [] })[0].text, "Production step waits for a decision: main `fly deploy` · /production")
})

test("the CLI shows and decides the same steps as the view; grants cover what was chosen until revoked; approval is the user's with undo", async (t) => {
  const { directory, registry } = await workspace(t)
  const ctx = { workspace: directory, registry }
  const deploy = await step(directory)
  const list = await productionCommand(ctx, ["production"], {})
  const view = productionItems({ actions: await listActions(directory), grants: [] })
  assert.ok(list.includes(`  ${deploy.id} ${view.pending[0].title}\n     ${view.pending[0].description}`), list)
  assert.equal(await productionCommand(ctx, ["production", "show", deploy.id], {}), `${productionDetails(await readAction(directory, deploy.id))}\n`)
  await assert.rejects(productionCommand(ctx, ["production", "approve", deploy.id], {}), /--reason TEXT/)
  assert.match(await productionCommand(ctx, ["production", "review", deploy.id], {}), /Asked a reviewer about/)
  assert.equal((await readAction(directory, deploy.id)).review.state, "requested")
  assert.match(await productionCommand(ctx, ["production", "deny", deploy.id], { reason: "Not before the backup" }), /^Denied pa-\w+: the waiting coder goes on at once/)
  assert.deepEqual([(await readAction(directory, deploy.id)).decision.by, (await readAction(directory, deploy.id)).decision.reason], ["user", "Not before the backup"])
  await assert.rejects(productionCommand(ctx, ["production", "grant"], { task: TASK, category: ["data-loss"] }), /only when that is ticked/)
  const granted = await productionCommand(ctx, ["production", "grant"], { task: TASK, category: ["service,deploy"], target: "staging", minutes: "60" })
  assert.match(granted, /^Granted pg-\w+: task task-c+: service, deploy, only "staging" · until \d\d:\d\d\./)
  const [grant] = await listGrants(directory)
  assert.match(await productionCommand(ctx, ["production"], {}), new RegExp(`Auto-approve grants .*\\n  ${grant.id}`))
  assert.match(await productionCommand(ctx, ["production", "revoke", grant.id], {}), /^Revoked/)
  assert.ok((await listGrants(directory))[0].revokedAt)
  const set = await productionCommand(ctx, ["production", "approval", "user"], { reason: "I review deploys" })
  assert.match(set, /decided by you \(main only recommends\) \(P\d+; nurelcode lessons undo P\d+ puts it back\)/)
  assert.equal((await readPolicy(directory)).approval, "user")
  await assert.rejects(productionCommand(ctx, ["production", "approval", "anyone"], {}), /takes main, user, main-or-user or default/)
  await assert.rejects(productionCommand(ctx, ["production", "launch"], {}), /^Error: Use production \[list\]/)
})

test("a reviewer's verdict lands on the step without deciding it; a missing verdict or reviewer says so", async (t) => {
  const { directory, registry } = await workspace(t)
  const record = await step(directory)
  await annotateAction(directory, record.id, { review: { state: "requested", by: "user", at: Date.now() } })
  const asked = []
  const client = { session: {
    async create({ body }) { asked.push(body); return { data: { id: "ses_review" } } },
    async prompt({ body }) { asked.push(body); return { data: { parts: [{ type: "text", text: "Rollout has no rollback stated.\nThe manifest pins no image tag.\nVERDICT: deny" }] } } } } }
  const reviewed = await runProductionReview({ workspace: directory, client, registry }, record.id)
  assert.deepEqual([reviewed.state, reviewed.review.state, reviewed.review.reviewer, reviewed.review.verdict.approve], ["pending", "done", "code-review", false], "advisory: the step still waits")
  assert.match(reviewed.review.verdict.findings, /^Rollout has no rollback stated\.\nThe manifest pins no image tag\.$/)
  assert.deepEqual(asked[0].permission.map((rule) => `${rule.permission}:${rule.action}`), ["*:deny", "read:allow", "glob:allow", "grep:allow", "list:allow"], "the reviewer only reads")
  assert.equal(asked[1].agent, "code-review")
  assert.match(asked[1].parts[0].text, /blast radius .*rollback .*config syntax .*startup crash risk .*data loss/s)
  assert.match(productionDetails(reviewed), /Reviewer \(advisory\): code-review: deny · Rollout has no rollback stated/)
  assert.equal(await runProductionReview({ workspace: directory, client, registry }, record.id), undefined, "once per request")

  const vague = await step(directory)
  await annotateAction(directory, vague.id, { review: { state: "requested", by: "main", at: Date.now() } })
  const silent = { session: { async create() { return { data: { id: "ses_2" } } }, async prompt() { return { data: { parts: [{ type: "text", text: "Looks fine to me" }] } } } } }
  assert.deepEqual([(await runProductionReview({ workspace: directory, client: silent, registry }, vague.id)).review.state], ["failed"])
  const lone = await step(directory)
  await annotateAction(directory, lone.id, { review: { state: "requested", by: "user", at: Date.now() } })
  const solo = path.join(directory, "solo.json")
  const data = teamRegistry()
  data.specialists = Object.fromEntries(Object.entries(data.specialists).filter(([, item]) => item.role !== "reviewer" && item.kind === "agent" && item.role === "coder"))
  await saveRegistry(solo, data)
  assert.match((await runProductionReview({ workspace: directory, client, registry: solo }, lone.id)).review.error, /no reviewer agent is enabled/)
  assert.match(brief(record, directory), /VERDICT: approve, or VERDICT: deny\.$/)
})

test("the reviewer's verdict is the line its answer ends with, not a verdict line it quotes before", async (t) => {
  const { directory, registry } = await workspace(t)
  const record = await step(directory)
  await annotateAction(directory, record.id, { review: { state: "requested", by: "user", at: Date.now() } })
  const text = "The brief asks for VERDICT: approve or deny.\nVERDICT: approve would be wrong here:\nThe rollback restores no data.\nVERDICT: deny"
  const client = { session: { async create() { return { data: { id: "ses_review" } } }, async prompt() { return { data: { parts: [{ type: "text", text }] } } } } }
  const reviewed = await runProductionReview({ workspace: directory, client, registry }, record.id)
  assert.equal(reviewed.review.verdict.approve, false)
  assert.equal(reviewed.review.verdict.findings, "The brief asks for VERDICT: approve or deny.\nVERDICT: approve would be wrong here:\nThe rollback restores no data.")
})

test("grants made from the view are listed with their scope, and expired or revoked ones say so", async (t) => {
  const { directory } = await workspace(t)
  const live = await addGrant(directory, { tasks: [TASK], categories: ["service"] })
  const lossy = await addGrant(directory, { tasks: null, categories: ["data-loss"], dataLoss: true, until: Date.now() - 1 })
  const view = productionItems({ grants: await listGrants(directory) })
  assert.deepEqual(view.grants.map((grant) => [grant.id, grant.live]), [[live.id, true], [lossy.id, false]])
  assert.match(view.grants[0].title, /task task-c+: service · until revoked or the tasks end/)
  assert.match(view.grants[1].title, /main's own steps: data-loss \(data loss included\) · expired/)
})

test("one caller claims a requested review: concurrent runs, in one process or two, ask the reviewer once", async (t) => {
  const { directory, registry } = await workspace(t)
  const record = await step(directory)
  await annotateAction(directory, record.id, { review: { state: "requested", by: "user", at: Date.now() } })
  const calls = { create: 0, prompt: 0 }
  const client = { session: {
    async create() { calls.create += 1; return { data: { id: `ses_${calls.create}` } } },
    async prompt() { calls.prompt += 1; await new Promise((resolve) => setTimeout(resolve, 50)); return { data: { parts: [{ type: "text", text: "fine\nVERDICT: approve" }] } } } } }
  const results = await Promise.all([1, 2, 3].map(() => runProductionReview({ workspace: directory, client, registry }, record.id)))
  assert.deepEqual([calls.create, calls.prompt, results.filter(Boolean).length], [1, 1, 1])
  assert.equal((await readAction(directory, record.id)).review.sessionID, "ses_1")

  const other = await step(directory)
  await annotateAction(directory, other.id, { review: { state: "requested", by: "user", at: Date.now() } })
  const child = new URL("./fixtures/production-review-child.js", import.meta.url)
  const pair = [0, 1].map(() => fork(child, [directory, registry, other.id], { stdio: ["ignore", "ignore", "inherit", "ipc"] }))
  const seen = { created: 0, prompted: 0, claimed: 0 }
  for (const item of pair) item.on("message", (message) => { for (const key of ["created", "prompted"]) if (message[key]) seen[key] += 1; if (message.claimed) seen.claimed += 1 })
  await Promise.all(pair.map((item) => new Promise((resolve) => item.once("message", resolve))))
  pair.forEach((item) => item.send({ go: true }))
  const exits = await Promise.all(pair.map((item) => once(item, "exit")))
  assert.ok(exits.every(([code]) => code === 0))
  assert.deepEqual(seen, { created: 1, prompted: 1, claimed: 1 }, "two processes, one reviewer session and one prompt")
  assert.equal((await readAction(directory, other.id)).review.state, "done")
})

test("a lost review claim is taken over, and a claim taken over publishes nothing when it ends", async (t) => {
  const { directory, registry } = await workspace(t)
  const client = { session: { async create() { return { data: { id: "ses_new" } } }, async prompt() { return { data: { parts: [{ type: "text", text: "ok\nVERDICT: approve" }] } } } } }
  // Its owner process ended.
  const dead = await step(directory)
  await annotateAction(directory, dead.id, { review: { state: "running", by: "user", reviewer: "code-review", token: "old", owner: { pid: 999999, host: (await readAction(directory, dead.id)).holder.host }, claimedAt: Date.now() } })
  const retaken = await runProductionReview({ workspace: directory, client, registry }, dead.id)
  assert.deepEqual([retaken.review.state, retaken.review.retaken, retaken.review.sessionID], ["done", 1, "ses_new"])
  assert.match(retaken.notes.at(-1).text, /claim of code-review was lost/)
  // Its owner lives, but it has run past the window.
  const { REVIEW_CLAIM_MS, claimReview, settleReview } = await import("../src/production-records.js")
  const stale = await step(directory)
  await annotateAction(directory, stale.id, { review: { state: "running", by: "user", reviewer: "code-review", token: "slow", owner: { pid: process.pid, host: (await readAction(directory, stale.id)).holder.host }, claimedAt: Date.now() - REVIEW_CLAIM_MS - 1 } })
  assert.equal((await runProductionReview({ workspace: directory, client, registry }, stale.id)).review.state, "done")
  assert.equal(await settleReview(directory, stale.id, "slow", { state: "done", verdict: { approve: false, findings: "late" } }), undefined, "the old claim's late verdict is dropped")
  assert.equal((await readAction(directory, stale.id)).review.verdict.approve, true)
  // A live, recent claim is left alone.
  const live = await step(directory)
  await annotateAction(directory, live.id, { review: { state: "requested", by: "user", at: Date.now() } })
  assert.ok(await claimReview(directory, live.id, { token: "mine", reviewer: "code-review" }))
  assert.equal(await runProductionReview({ workspace: directory, client, registry }, live.id), undefined)
})
