import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { actionsForKey, addGrant, annotateAction, bindingOf, coveringGrant, createAction, decideAction, listActions, listGrants, moveAction, openActions, readAction, readPolicy, recentActions, recoverActions, revokeGrant } from "../src/production-records.js"
import { removeLast } from "./fixtures/remove-last.js"

// The production guard's durable records: one record per action, updated in place; the first
// decision wins and binds to the exact action; who may decide follows the project's approval
// setting; a crash leaves nothing that can be replayed by accident; grants cover exactly what the
// user chose. Each test works in a private folder.

async function workspace(t, production) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-production-records-")))
  removeLast(t, directory)
  await mkdir(path.join(directory, ".nurel"), { recursive: true })
  if (production) await writeFile(path.join(directory, ".nurel", "production.json"), JSON.stringify(production))
  return directory
}

const TASK = `task-${"a".repeat(32)}`
const OTHER = `task-${"b".repeat(32)}`
function fields(overrides = {}) {
  return { kind: "command", requester: { role: "coder", agent: "glm-coder", taskID: TASK, title: "Ship it", sessionID: "ses_coder", callID: "call_1" }, coordinator: "ses_main",
    action: { command: "PGPASSWORD=hunter2 psql -h db.prod.example.com -c 'DROP TABLE t'", cwd: "/w", tool: "shell" },
    risk: { level: "production", category: "database", reason: "DROP TABLE on db.prod.example.com", inference: false },
    binding: bindingOf(["x"]), policy: "p1", ...overrides }
}

test("the first decision wins, and the record keeps its history", async (t) => {
  const directory = await workspace(t)
  const record = await createAction(directory, fields())
  assert.equal(record.state, "pending")
  assert.ok(!JSON.stringify(record).includes("hunter2"), "a command is stored redacted")
  const approved = await decideAction(directory, record.id, { by: "main", who: "ses_main", approve: true, reason: "Backed up; rollback is the restore" })
  assert.deepEqual([approved.state, approved.decision.by], ["approved", "main"])
  await assert.rejects(decideAction(directory, record.id, { by: "user", approve: false, reason: "no" }), /already approved \(approved by main: Backed up/)
  await assert.rejects(decideAction(directory, record.id, { by: "main", who: "ses_main", approve: true, reason: "" }), /needs a reason/)
  const started = await moveAction(directory, record.id, ["approved"], "started", { by: "coder" })
  assert.equal(started.state, "started")
  assert.equal(await moveAction(directory, record.id, ["approved"], "started"), undefined, "an approval is used once")
  const done = await moveAction(directory, record.id, ["started"], "completed", { patch: { outcome: { exit: 0, failed: false, at: Date.now() } } })
  assert.deepEqual(done.history.map((entry) => entry.state), ["pending", "approved", "started", "completed"])
  assert.deepEqual((await listActions(directory)).map((item) => item.id), [record.id])
  assert.equal((await recentActions(directory)).length, 1)
})

test("another main session cannot decide a step that is not its own", async (t) => {
  const directory = await workspace(t)
  const record = await createAction(directory, fields())
  await assert.rejects(decideAction(directory, record.id, { by: "main", who: "ses_other", approve: true, reason: "ok" }), /another main session/)
  assert.equal((await readAction(directory, record.id)).state, "pending")
})

test("approval follows the project's setting: main, user, or whoever decides first", async (t) => {
  const user = await workspace(t, { approval: "user" })
  const waiting = await createAction(user, fields())
  await assert.rejects(decideAction(user, waiting.id, { by: "main", who: "ses_main", approve: true, reason: "Looks safe" }), /the user decides in \/production/)
  const noted = await readAction(user, waiting.id)
  assert.deepEqual([noted.state, noted.notes[0].text], ["pending", "Main recommends approving: Looks safe"], "main only annotates")
  assert.equal((await decideAction(user, waiting.id, { by: "user", approve: false, reason: "Not during business hours" })).state, "denied")

  const mainOnly = await workspace(t, { approval: "main" })
  const held = await createAction(mainOnly, fields())
  await assert.rejects(decideAction(mainOnly, held.id, { by: "user", approve: true, reason: "go" }), /approval is main's/)
  await annotateAction(mainOnly, held.id, { mainUnavailable: { since: Date.now(), why: "main has not answered for 90 s" } })
  assert.equal((await decideAction(mainOnly, held.id, { by: "user", approve: true, reason: "Main is down; I checked it" })).decision.by, "user", "the user decides once main is unavailable")

  const either = await workspace(t)
  assert.equal((await readPolicy(either)).approval, "main-or-user")
  const open = await createAction(either, fields())
  assert.equal((await decideAction(either, open.id, { by: "user", approve: true, reason: "fine" })).decision.by, "user")
})

test("a crash leaves no step to replay: pending ones are cancelled, started ones unknown", async (t) => {
  const directory = await workspace(t)
  const pending = await createAction(directory, fields())
  const started = await createAction(directory, fields({ state: "approved" }))
  await moveAction(directory, started.id, ["approved"], "started")
  const live = await createAction(directory, fields())
  // Their process is gone: a pid nothing runs as.
  for (const id of [pending.id, started.id]) {
    const file = path.join(directory, ".nurel", "production", "actions", `${id}.json`)
    const record = JSON.parse(await readFile(file, "utf8"))
    await writeFile(file, JSON.stringify({ ...record, holder: { pid: 999999, host: record.holder.host } }))
  }
  const changed = await recoverActions(directory)
  assert.deepEqual(Object.fromEntries(changed.map((record) => [record.id, record.state])), { [pending.id]: "cancelled", [started.id]: "unknown" })
  assert.equal((await readAction(directory, live.id)).state, "pending", "a live caller's step waits on")
  assert.match((await readAction(directory, started.id)).history.at(-1).note, /may have happened/)
})

test("the production settings' version moves with the surfaces and with who decides", async (t) => {
  const directory = await workspace(t, { hosts: ["prod.example.com"] })
  const first = await readPolicy(directory)
  await writeFile(path.join(directory, ".nurel", "production.json"), JSON.stringify({ hosts: ["prod.example.com"], approval: "main-or-user" }))
  assert.equal((await readPolicy(directory)).version, first.version, "the default written out is the same authority")
  await writeFile(path.join(directory, ".nurel", "production.json"), JSON.stringify({ hosts: ["prod.example.com"], approval: "user" }))
  const second = await readPolicy(directory)
  assert.notEqual(second.version, first.version, "who decides is part of what a decision rests on")
  assert.equal(second.approval, "user")
  await writeFile(path.join(directory, ".nurel", "production.json"), JSON.stringify({ hosts: ["prod.example.com", "db.example.com"] }))
  assert.notEqual((await readPolicy(directory)).version, first.version)
  await writeFile(path.join(directory, ".nurel", "production.json"), "{ not json")
  const damaged = await readPolicy(directory)
  assert.deepEqual([damaged.production, damaged.approval], [undefined, "main-or-user"])
  assert.match(damaged.error, /JSON/)
})

test("a grant covers exactly the tasks and categories chosen, data loss only when ticked, until revoked", async (t) => {
  const directory = await workspace(t)
  await assert.rejects(addGrant(directory, { tasks: [TASK], categories: ["service", "data-loss"] }), /only when that is ticked/)
  const grant = await addGrant(directory, { tasks: [TASK], categories: ["service"], target: "staging" })
  const action = (overrides) => ({ requester: { role: "coder", taskID: TASK }, risk: { category: "service" }, action: { command: "systemctl restart staging-api" }, ...overrides })
  const grants = await listGrants(directory)
  assert.equal(coveringGrant(grants, action())?.id, grant.id)
  assert.equal(coveringGrant(grants, action({ requester: { role: "coder", taskID: OTHER } })), undefined, "another task")
  assert.equal(coveringGrant(grants, action({ risk: { category: "deploy" } })), undefined, "another category")
  assert.equal(coveringGrant(grants, action({ action: { command: "systemctl restart prod-api" } })), undefined, "another target")
  const loss = await addGrant(directory, { tasks: [TASK], categories: ["data-loss"], dataLoss: true })
  assert.equal(coveringGrant(await listGrants(directory), action({ risk: { category: "data-loss" }, action: { command: "rm -rf /srv/x" } }))?.id, loss.id)
  assert.equal(coveringGrant(await listGrants(directory), action({ requester: { role: "main", taskID: null } })), undefined, "a task grant never covers main's own steps")
  await revokeGrant(directory, grant.id)
  assert.equal(coveringGrant(await listGrants(directory), action()), undefined, "revoked")
  const expired = await addGrant(directory, { tasks: [TASK], categories: ["service"], until: Date.now() - 1 })
  assert.equal(coveringGrant(await listGrants(directory), action()), undefined, `expired ${expired.id}`)
  const own = await addGrant(directory, { tasks: null, categories: ["service"] })
  assert.equal(coveringGrant(await listGrants(directory), action({ requester: { role: "main", taskID: null } }))?.id, own.id, "main's own steps, when chosen")
})

test("the same grant asked again while it stands is the one recorded, not a second", async (t) => {
  const directory = await workspace(t)
  // Two Enters on the same choice in /production, the second while the first writes.
  const [first, second] = await Promise.all([
    addGrant(directory, { tasks: [TASK], categories: ["service"], note: "from pa-1" }),
    addGrant(directory, { tasks: [TASK], categories: ["service"], note: "from pa-1" }),
  ])
  assert.equal(second.id, first.id)
  assert.equal((await listGrants(directory)).length, 1)
  assert.equal((await addGrant(directory, { tasks: [TASK], categories: ["service", "service"] })).id, first.id, "the same cover, whatever its note")
  assert.notEqual((await addGrant(directory, { tasks: [TASK], categories: ["deploy"] })).id, first.id, "another category is another grant")
  assert.notEqual((await addGrant(directory, { tasks: [TASK], categories: ["service"], target: "staging" })).id, first.id, "as is another target")
  await revokeGrant(directory, first.id)
  assert.notEqual((await addGrant(directory, { tasks: [TASK], categories: ["service"] })).id, first.id, "a revoked grant is granted anew")
  assert.equal((await listGrants(directory)).length, 4)
})

test("production settings apply at once with undo; undo refuses to overwrite an edit made since; approval is the user's", async (t) => {
  const { applyProjectChange, undoProjectChange } = await import("../src/goal.js")
  const directory = await workspace(t)
  const first = await applyProjectChange(directory, { action: "setting", payload: { setting: "production.hosts", paths: ["prod.example.com"] }, reason: "the API runs there", by: "nurel" })
  assert.deepEqual((await readPolicy(directory)).production, { hosts: ["prod.example.com"] })
  await applyProjectChange(directory, { action: "setting", payload: { setting: "production.checks", paths: ["api http https://prod.example.com/health"] }, reason: "watch it", by: "nurel" })
  await assert.rejects(applyProjectChange(directory, { action: "setting", payload: { setting: "production.approval", value: "main" }, reason: "faster", by: "nurel" }), /the user's to set/)
  const mode = await applyProjectChange(directory, { action: "setting", payload: { setting: "production.approval", value: "user" }, reason: "I decide", by: "user" })
  assert.equal((await readPolicy(directory)).approval, "user")
  await undoProjectChange(directory, mode.id, { by: "user" })
  assert.equal((await readPolicy(directory)).approval, "main-or-user")
  await writeFile(path.join(directory, ".nurel", "production.json"), JSON.stringify({ hosts: ["prod.example.com", "db.example.com"], checks: ["api http https://prod.example.com/health"] }))
  await assert.rejects(undoProjectChange(directory, first.id, { by: "user" }), /changed in \.nurel\/production\.json since/, "an edit made since is never overwritten")
})

test("a grant never covers or decides a retry of a step whose outcome was lost", async (t) => {
  const directory = await workspace(t)
  await addGrant(directory, { tasks: [TASK], categories: ["database"], dataLoss: true })
  const retry = await createAction(directory, fields({ prior: "pa-0123456789abcdef" }))
  assert.equal(coveringGrant(await listGrants(directory), retry), undefined)
  await assert.rejects(decideAction(directory, retry.id, { by: "grant", approve: true, reason: "auto" }), /A grant never approves/)
  assert.equal((await readAction(directory, retry.id)).state, "pending")
})

// A step's index and the open index once fell back to an empty list on any failure: a damaged file
// threw past the fallback on every step of that key, and an unreadable one was overwritten with only
// the newest record, so a retry was no longer checked against the attempt whose outcome was lost.
test("a damaged index is rebuilt from the records and set aside; an unreadable one is never overwritten", async (t) => {
  const directory = await workspace(t)
  const key = "deploy-api"
  const first = await createAction(directory, fields({ action: { command: "deploy api", cwd: "/w", tool: "shell", key } }))
  await moveAction(directory, first.id, ["pending"], "started")
  await moveAction(directory, first.id, ["started"], "unknown")
  const second = await createAction(directory, fields({ action: { command: "deploy api", cwd: "/w", tool: "shell", key } }))
  const keys = path.join(directory, ".nurel", "production", "keys")
  const open = path.join(directory, ".nurel", "production", "open.json")
  await writeFile(path.join(keys, `${key}.json`), "")
  await writeFile(open, "{\"ids\": ")
  assert.deepEqual((await actionsForKey(directory, key)).map((record) => record.id), [second.id, first.id], "read from the records while damaged")
  assert.deepEqual((await openActions(directory)).map((record) => record.id), [second.id])
  const warnings = []
  const warned = (warning) => warnings.push(warning.message)
  process.on("warning", warned)
  t.after(() => process.off("warning", warned))
  const third = await createAction(directory, fields({ action: { command: "deploy api", cwd: "/w", tool: "shell", key } }))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual((await actionsForKey(directory, key)).map((record) => record.id).sort(), [first.id, second.id, third.id].sort())
  assert.deepEqual((await openActions(directory)).map((record) => record.id).sort(), [second.id, third.id].sort())
  assert.equal((await readdir(keys)).filter((name) => name.startsWith(`${key}.json.damaged-`)).length, 1, "the damaged index is kept aside")
  assert.equal(warnings.filter((message) => /was damaged; it was set aside/.test(message)).length, 2)
  // An index that cannot be read is an error, never replaced by one holding only the new record.
  await chmod(path.join(keys, `${key}.json`), 0o000)
  t.after(() => chmod(path.join(keys, `${key}.json`), 0o600))
  await assert.rejects(createAction(directory, fields({ action: { command: "deploy api", cwd: "/w", tool: "shell", key } })), /EACCES/)
  await chmod(path.join(keys, `${key}.json`), 0o600)
  assert.equal((await actionsForKey(directory, key)).length, 3)
})
