import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdtemp, mkdir, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { randomUUID } from "node:crypto"
import { HOST, processMark } from "../src/lock.js"
import { teamStore } from "../src/team-store.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

const moduleURL = new URL("../src/team-runner.js", import.meta.url).href

async function fixture(t, { running = true } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-team-runner-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  let task = await store.createTask({ coordinator, snapshot: snapshot(), title: "Implement account API", prompt: "Build accounts", baseCommit: "a".repeat(40), baseTree: "b".repeat(40) })
  if (running) {
    await mkdir(task.worktree, { recursive: true })
    task = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
    task = await store.transition(task.id, { revision: task.revision, state: "running", phase: "executing" })
  }
  const { createTaskRunner } = await import(moduleURL)
  return { workspace, store, task, runner: createTaskRunner(store), actor: running ? await store.actor({ sessionID: "ses_coder", directory: task.worktree }) : null }
}

test("separate runner instances admit exactly one live owner and never age out a live claim", async (t) => {
  const { store, task, runner } = await fixture(t)
  const { createTaskRunner } = await import(moduleURL)
  const other = createTaskRunner(store)
  const results = await Promise.all([runner.acquire(task.id), other.acquire(task.id)])
  assert.equal(results.filter((result) => result.acquired).length, 1)
  const held = results.find((result) => result.acquired)
  const record = await store.records("runners").read(`${task.id}.json`)
  await store.records("runners").write(`${task.id}.json`, { ...record, claimedAt: 1 })
  assert.deepEqual(await other.acquire(task.id), { acquired: false, reason: "busy" })
  await runner.release(held.ticket)
  assert.equal((await other.acquire(task.id)).acquired, true)
  await assert.rejects(runner.check(held.ticket), /owner|token|claim/i)
})

test("a claim written in another boot of this machine names a process that has ended, whoever has its pid now", { skip: !processMark().boot && "this machine's boot cannot be read" }, async (t) => {
  const { store, task, runner } = await fixture(t)
  const { createTaskRunner } = await import(moduleURL)
  await runner.acquire(task.id)
  const prior = await store.records("runners").read(`${task.id}.json`)
  // pid 1 always runs; a claim of another boot cannot be its.
  await store.records("runners").write(`${task.id}.json`, { ...prior, pid: 1, host: HOST, token: randomUUID(), boot: "00000000-0000-4000-8000-000000000000" })
  const adopted = await createTaskRunner(store).acquire(task.id)
  assert.equal(adopted.acquired, true)
  assert.equal(adopted.interrupted, true)
})

test("same-PID records without a live local token can be adopted by another Instance", async (t) => {
  const { store, task, runner } = await fixture(t)
  const held = await runner.acquire(task.id)
  const prior = await store.records("runners").read(`${task.id}.json`)
  await store.records("runners").write(`${task.id}.json`, { ...prior, token: randomUUID() })
  const adopted = await runner.acquire(task.id)
  assert.equal(adopted.acquired, true)
  assert.equal(adopted.interrupted, true)
  await assert.rejects(runner.check(held.ticket), /owner|token|claim/i)
})

test("a failed durable release still ends local ownership and permits adoption", { skip: process.getuid?.() === 0 }, async (t) => {
  const { store, task, runner } = await fixture(t)
  const held = await runner.acquire(task.id)
  const folder = path.join(store.directory, "runners")
  await chmod(folder, 0o500)
  try { await assert.rejects(runner.release(held.ticket), /EACCES|EPERM/) } finally { await chmod(folder, 0o700) }
  assert.equal((await store.records("runners").read(`${task.id}.json`)).status, "active", "the failed write left the disk claim active")
  await assert.rejects(runner.check(held.ticket), /owner|token|claim/i)
  const adopted = await runner.acquire(task.id)
  assert.equal(adopted.acquired, true)
  assert.equal(adopted.interrupted, true)
})

test("unique session creation intents survive interrupted preparation", async (t) => {
  const { task, runner } = await fixture(t, { running: false })
  const first = await runner.acquire(task.id)
  const intent = await runner.sessionIntent(first.ticket)
  assert.equal(intent.directory, task.worktree)
  assert.equal(intent.parentID, task.coordinator.sessionID)
  assert.ok(intent.title.includes(task.operation))
  await runner.release(first.ticket, { interrupted: true })
  const next = await runner.acquire(task.id)
  assert.equal(next.interrupted, true)
  assert.deepEqual(await runner.sessionIntent(next.ticket), intent)
})

test("frozen admissions bind native users only through their stable input part and actor directory", async (t) => {
  const { store, task, runner, actor } = await fixture(t)
  const held = await runner.acquire(task.id)
  const admitted = await runner.admit(held.ticket, { kind: "task", text: task.prompt, system: "Frozen profile and mail guide" })
  assert.equal(admitted.status, "admitted")
  assert.deepEqual(admitted.payload.model, { providerID: "lan", modelID: "writer" })
  assert.equal(admitted.payload.snapshotDigest, task.snapshotDigest)
  await assert.rejects(runner.bind(actor, { partID: "prt_unknown", messageID: "msg_user" }), /part|admission/i)
  await assert.rejects(runner.bind({ ...actor, directory: store.workspace }, { partID: admitted.payload.parts[0].id, messageID: "msg_user" }), /directory|identity/i)
  const bound = await runner.bind(actor, { partID: admitted.payload.parts[0].id, messageID: "msg_user" })
  assert.equal(bound.messageID, "msg_user")
  assert.equal((await runner.bind(actor, { partID: admitted.payload.parts[0].id, messageID: "msg_user" })).id, admitted.id)
  await assert.rejects(runner.bind(actor, { partID: admitted.payload.parts[0].id, messageID: "msg_other" }), /different|bound/i)
  assert.equal((await runner.current(actor, "msg_user")).id, admitted.id)
  await assert.rejects(runner.current(actor, "msg_other"), /admission|user/i)
})

test("a dead process claim adopts the exact admission and keeps snapshot, session, counters and deadline", async (t) => {
  const { store, workspace, task, runner } = await fixture(t)
  const script = `const {teamStore}=await import(${JSON.stringify(new URL("../src/team-store.js", import.meta.url).href)}); const {createTaskRunner}=await import(${JSON.stringify(moduleURL)}); const runner=createTaskRunner(await teamStore(process.argv[1])); const held=await runner.acquire(process.argv[2]); const admission=await runner.admit(held.ticket,{kind:'task',text:'Exact original input',system:'Frozen system'}); process.stdout.write(JSON.stringify({held,admission})+'\\n');`
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, workspace, task.id], { stdio: ["ignore", "pipe", "pipe"] })
  let output = ""
  child.stdout.on("data", (chunk) => { output += chunk })
  const [code] = await once(child, "close")
  assert.equal(code, 0)
  const prior = JSON.parse(output)
  const before = await store.task(task.id)
  const recovered = await runner.acquire(task.id)
  assert.equal(recovered.interrupted, true)
  const admission = await runner.admit(recovered.ticket, { resume: true })
  assert.deepEqual(admission, prior.admission)
  await assert.rejects(runner.admit(recovered.ticket, { kind: "mail", text: "New input", system: "Changed system" }), /unfinished|resume/i)
  const after = await store.task(task.id)
  for (const key of ["sessionID", "snapshotDigest", "deadlineAt", "startedAt", "counters"]) assert.deepEqual(after[key], before[key])
  assert.notEqual(recovered.ticket.token, prior.held.ticket.token)
  await assert.rejects(runner.release(prior.held.ticket), /owner|claim|token/i)
})

test("completed admissions are never replayed; a new admission freezes fresh input", async (t) => {
  const { task, runner, actor } = await fixture(t)
  const held = await runner.acquire(task.id)
  await assert.rejects(runner.complete(held.ticket, undefined, { assistantID: "msg_answer" }), /Invalid task admission ID/)
  const first = await runner.admit(held.ticket, { kind: "task", text: "First", system: "Frozen" })
  await assert.rejects(runner.complete(held.ticket, first.id, { assistantID: "msg_answer" }), /bound|native user/i)
  await runner.bind(actor, { partID: first.payload.parts[0].id, messageID: "msg_user" })
  const completed = await runner.complete(held.ticket, first.id, { assistantID: "msg_answer" })
  assert.deepEqual(await runner.complete(held.ticket, first.id, { assistantID: "msg_answer" }), completed, "completion retry is idempotent after its pointer cleared")
  await assert.rejects(runner.complete(held.ticket, first.id, { assistantID: "msg_other" }), /different|completion/i)
  await assert.rejects(runner.admit(held.ticket, { resume: true }), /no unfinished|completed/i)
  const next = await runner.admit(held.ticket, { kind: "mail", text: "Mailbox wake", system: "Frozen" })
  assert.notEqual(next.id, first.id)
  assert.notEqual(next.payload.parts[0].id, first.payload.parts[0].id)
  assert.equal(next.payload.sequence, 2)
})

test("original admitted system survives completion, later input and runner reacquisition byte for byte", async (t) => {
  const { store, task, runner, actor } = await fixture(t)
  assert.equal(await runner.originalAdmission(task.id), undefined)
  const held = await runner.acquire(task.id)
  const system = "Frozen original profile\n\nUnicode: 审查 🌲\nTrailing spaces  \n"
  const first = await runner.admit(held.ticket, { kind: "task", text: task.prompt, system })
  await runner.bind(actor, { partID: first.payload.parts[0].id, messageID: "msg_original" })
  await runner.complete(held.ticket, first.id, { assistantID: "msg_original_answer" })
  const mail = await runner.admit(held.ticket, { kind: "mail", text: "Later message", system: "Changed harness instructions" })
  await runner.bind(actor, { partID: mail.payload.parts[0].id, messageID: "msg_mail" })
  await runner.complete(held.ticket, mail.id, { assistantID: "msg_mail_answer" })
  await runner.release(held.ticket)
  const { createTaskRunner } = await import(moduleURL)
  const recovered = createTaskRunner(store)
  const next = await recovered.acquire(task.id)
  const original = await recovered.originalAdmission(task.id)
  assert.equal(original.id, first.id)
  assert.equal(original.payload.system, system)
  assert.equal(original.status, "completed")
  assert.equal((await recovered.inspect(task.id)).record.originalAdmissionID, first.id)
  await recovered.release(next.ticket)
})

test("legacy original admission lookup validates one unique sequence-one task payload and refuses ambiguity", async (t) => {
  const { store, task, runner, actor } = await fixture(t)
  const held = await runner.acquire(task.id)
  const first = await runner.admit(held.ticket, { kind: "task", text: task.prompt, system: "Original" })
  await runner.bind(actor, { partID: first.payload.parts[0].id, messageID: "msg_original" })
  await runner.complete(held.ticket, first.id, { assistantID: "msg_answer" })
  const records = store.records("runners")
  const record = await records.read(`${task.id}.json`)
  delete record.originalAdmissionID
  await records.write(`${task.id}.json`, record)
  assert.equal((await runner.originalAdmission(task.id)).id, first.id)
  const duplicate = { ...await store.records(`admissions/${task.id}`).read(`${first.id}.json`), id: `admission-${"f".repeat(32)}` }
  await store.records(`admissions/${task.id}`).publish(`${duplicate.id}.json`, duplicate)
  await assert.rejects(runner.originalAdmission(task.id), /ambiguous original/i)
})

test("original admission lookup refuses damaged payloads, wrong pointers and missing originals", async (t) => {
  const { store, task, runner, actor } = await fixture(t)
  const held = await runner.acquire(task.id)
  const first = await runner.admit(held.ticket, { kind: "task", text: task.prompt, system: "Original" })
  await runner.bind(actor, { partID: first.payload.parts[0].id, messageID: "msg_original" })
  await runner.complete(held.ticket, first.id, { assistantID: "msg_answer" })
  const mail = await runner.admit(held.ticket, { kind: "mail", text: "Later", system: "New system" })
  const records = store.records("runners")
  const original = await records.read(`${task.id}.json`)
  await records.write(`${task.id}.json`, { ...original, originalAdmissionID: mail.id })
  await assert.rejects(runner.originalAdmission(task.id), /original task admission/i)
  await records.write(`${task.id}.json`, { ...original, originalAdmissionID: `admission-${"e".repeat(32)}` })
  await assert.rejects(runner.originalAdmission(task.id), /admission identity/i)
  await records.write(`${task.id}.json`, original)
  const admissions = store.records(`admissions/${task.id}`)
  await admissions.write(`${first.id}.json`, { ...first, payload: { ...first.payload, system: "Tampered" } })
  await assert.rejects(runner.originalAdmission(task.id), /admission identity or digest/i)
})

test("a stable admission ID adopts an orphan published before its active-pointer write", async (t) => {
  const setup = await fixture(t)
  const id = `admission-${"d".repeat(32)}`
  const failure = { pending: true }
  const store = { ...setup.store, records: (folder) => {
    const records = setup.store.records(folder)
    return { ...records, write: (name, record) => {
      if (folder === "runners" && record.activeAdmissionID === id && failure.pending) { failure.pending = false; throw new Error("Simulated crash before admission pointer") }
      return records.write(name, record)
    } }
  } }
  const { createTaskRunner } = await import(moduleURL)
  const runner = createTaskRunner(store)
  const held = await runner.acquire(setup.task.id)
  const input = { id, kind: "task", text: "Exact durable input", system: "Original system", planNotes: true }
  await assert.rejects(runner.admit(held.ticket, input), /Simulated crash/)
  const orphan = await setup.store.records(`admissions/${setup.task.id}`).read(`${id}.json`)
  assert.equal((await runner.inspect(setup.task.id)).record.nextSequence, 1)
  await assert.rejects(runner.admit(held.ticket, { ...input, text: "Changed retry" }), /orphan|differs/i)
  const adopted = await runner.admit(held.ticket, input)
  assert.deepEqual(adopted, orphan)
  assert.equal((await runner.inspect(setup.task.id)).record.activeAdmissionID, id)
  assert.equal((await runner.inspect(setup.task.id)).record.nextSequence, 2)
})

test("terminal tasks cannot acquire runners or dispatch resumed admissions", async (t) => {
  const { store, task, runner, actor } = await fixture(t)
  const held = await runner.acquire(task.id)
  const admitted = await runner.admit(held.ticket, { kind: "task", text: "First", system: "Frozen" })
  await runner.bind(actor, { partID: admitted.payload.parts[0].id, messageID: "msg_user" })
  const fresh = await store.task(task.id)
  await store.transition(task.id, { revision: fresh.revision, state: "cancelled", phase: "ended" })
  await assert.rejects(runner.acquire(task.id), /terminal|ended/i)
  await assert.rejects(runner.current(actor, "msg_user"), /terminal|ended/i)
  await assert.rejects(runner.admit(held.ticket, { resume: true }), /terminal|ended/i)
})

test("an elapsed task deadline is never reset on ownership recovery, and a setup window an earlier release kept ends nothing", async (t) => {
  const { store, task, runner } = await fixture(t)
  const held = await runner.acquire(task.id)
  await runner.admit(held.ticket, { kind: "task", text: "First", system: "Frozen" })
  await runner.release(held.ticket, { interrupted: true })
  const taskRecord = await store.records("tasks").read(`${task.id}.json`)
  await store.records("tasks").write(`${task.id}.json`, { ...taskRecord, deadlineAt: 1 })
  await assert.rejects(runner.acquire(task.id), /Task time limit reached: .* nothing extends it\. Next: start a new task with workflow_task_start continue_from/)
  const queued = await fixture(t, { running: false })
  const preparing = await queued.runner.acquire(queued.task.id)
  await queued.runner.release(preparing.ticket, { interrupted: true })
  const prior = await queued.store.records("runners").read(`${queued.task.id}.json`)
  // Release 168 kept the setup window its first claim began in the runner record, long past here.
  await queued.store.records("runners").write(`${queued.task.id}.json`, { ...prior, setupDeadlineAt: 1 })
  const resumed = await queued.runner.acquire(queued.task.id)
  assert.equal((await queued.runner.sessionIntent(resumed.ticket)).directory, queued.task.worktree)
  assert.equal(Object.hasOwn(await queued.store.records("runners").read(`${queued.task.id}.json`), "setupDeadlineAt"), false, "a claim keeps no setup window")
})

test("modified admission payloads fail closed without overwriting the damaged record", async (t) => {
  const { store, task, runner, actor } = await fixture(t)
  const held = await runner.acquire(task.id)
  const admitted = await runner.admit(held.ticket, { kind: "task", text: "First", system: "Frozen" })
  const records = store.records(`admissions/${task.id}`)
  await records.write(`${admitted.id}.json`, { ...admitted, payload: { ...admitted.payload, system: "tampered" } })
  await assert.rejects(runner.bind(actor, { partID: admitted.payload.parts[0].id, messageID: "msg_user" }), /digest|damaged|corrupt/i)
  assert.equal((await records.read(`${admitted.id}.json`)).payload.system, "tampered")
})

test("runner recovery refuses impossible admitted, bound and completed record states", async (t) => {
  for (const change of [{ status: "admitted", messageID: "msg_impossible" }, { status: "bound", messageID: null }, { status: "completed", messageID: "msg_user" }]) {
    const { store, task, runner, actor } = await fixture(t)
    const held = await runner.acquire(task.id)
    const admitted = await runner.admit(held.ticket, { kind: "task", text: "First", system: "Frozen" })
    const records = store.records(`admissions/${task.id}`)
    await records.write(`${admitted.id}.json`, { ...admitted, ...change })
    await assert.rejects(runner.bind(actor, { partID: admitted.payload.parts[0].id, messageID: "msg_user" }), /damaged|admission|identity/i)
    assert.deepEqual(await records.read(`${admitted.id}.json`), { ...admitted, ...change })
  }
})

test("planning admissions cannot bind or dispatch until their durable notes are frozen once", async (t) => {
  const { task, runner, actor } = await fixture(t)
  const held = await runner.acquire(task.id)
  const planned = await runner.admit(held.ticket, { kind: "task", text: "Original assignment", system: "Frozen system", planNotes: true })
  await assert.rejects(runner.bind(actor, { partID: planned.payload.parts[0].id, messageID: "msg_user" }), /not frozen/i)
  const frozen = await runner.freeze(held.ticket, planned.id, ["Original mailbox snapshot"])
  assert.equal(frozen.stage, "frozen")
  assert.equal(frozen.payload.parts[0].text, "Original assignment\n\nOriginal mailbox snapshot")
  assert.deepEqual(await runner.freeze(held.ticket, planned.id, ["Later mailbox snapshot"]), frozen)
  await runner.bind(actor, { partID: planned.payload.parts[0].id, messageID: "msg_user" })
  assert.equal((await runner.current(actor, "msg_user")).id, planned.id)
})

test("unconfirmed native stops retain their owner until explicit native-idle evidence is recorded", async (t) => {
  const { store, task, runner } = await fixture(t)
  const held = await runner.acquire(task.id)
  const latest = await store.task(task.id)
  await store.transition(task.id, { revision: latest.revision, state: "timed-out", phase: "ended" })
  await runner.markStop(held.ticket, { status: "unconfirmed", detail: "Native abort disconnected" })
  await assert.rejects(runner.release(held.ticket), /unconfirmed/)
  assert.equal((await runner.inspect(task.id)).record.status, "active")
  await runner.markStop(held.ticket, { status: "confirmed", detail: "Native loop verified idle" })
  await runner.release(held.ticket, { interrupted: true })
  assert.equal((await runner.inspect(task.id)).record.status, "interrupted")
  await assert.rejects(runner.acquire(task.id), /terminal|ended/)
})

// A stall stop the runtime never confirmed was no stop: its owner goes on with the turn (src/team-broker.js watchStall).
test("only its owner withdraws a stop the runtime never confirmed, and then the turn's claim releases as any other", async (t) => {
  const { task, runner } = await fixture(t)
  const held = await runner.acquire(task.id)
  await runner.markStop(held.ticket, { status: "unconfirmed", detail: "Native abort disconnected" })
  await assert.rejects(runner.withdrawStop({ ...held.ticket, token: randomUUID() }), /different owner/)
  assert.equal((await runner.inspect(task.id)).record.nativeStop.status, "unconfirmed", "another token withdraws nothing")
  await runner.withdrawStop(held.ticket)
  const watched = (await runner.inspect(task.id)).record
  assert.deepEqual([watched.status, watched.token, Object.hasOwn(watched, "nativeStop")], ["active", held.ticket.token, false])
  await runner.release(held.ticket)
  assert.equal((await runner.inspect(task.id)).record.status, "idle")
  const again = await runner.acquire(task.id)
  await runner.markStop(again.ticket, { status: "confirmed", detail: "Native loop verified idle" })
  await assert.rejects(runner.withdrawStop(again.ticket), /confirmed native stop is not withdrawn/)
})

test("a confirmed stop release can repair a failed write after its local token was cleared", async (t) => {
  const { store, task, runner } = await fixture(t)
  const held = await runner.acquire(task.id)
  await runner.markStop(held.ticket, { status: "confirmed", detail: "Original native loop confirmed idle" })
  const folder = path.join(store.directory, "runners")
  await chmod(folder, 0o500)
  try { await assert.rejects(runner.release(held.ticket), /EACCES|EPERM/) } finally { await chmod(folder, 0o700) }
  assert.equal((await runner.inspect(task.id)).record.status, "active")
  await assert.rejects(runner.release(held.ticket), /local owner|token/)
  await runner.releaseConfirmedStop(held.ticket)
  assert.equal((await runner.inspect(task.id)).record.status, "interrupted")
  await runner.releaseConfirmedStop(held.ticket)
  await assert.rejects(runner.releaseConfirmedStop({ ...held.ticket, token: "forged" }), /different runner/)
})

test("a coder's runner checks wait out a store operation midway and then answer without a turn of the lock", async (t) => {
  const { store, task, runner, actor } = await fixture(t)
  const held = await runner.acquire(task.id)
  const admitted = await runner.admit(held.ticket, { kind: "task", text: task.prompt, system: "Frozen profile and mail guide" })
  await runner.bind(actor, { partID: admitted.payload.parts[0].id, messageID: "msg_user" })
  const { readLockDiagnostics } = await import(new URL("../src/lock.js", import.meta.url).href)
  // Another team operation holds the lock: the checks wait for it rather than read beside it.
  const release = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const holder = store.withStoreLock(async () => { entered.resolve(); await release.promise }, { operation: "other coder" })
  await entered.promise
  const checks = Promise.all([runner.current(actor, "msg_user"), runner.inspect(task.id), runner.check(held.ticket)])
  const early = await Promise.race([checks, new Promise((resolve) => setTimeout(resolve, 200, "waiting"))])
  release.resolve()
  await holder
  const answered = await checks
  assert.equal(early, "waiting")
  assert.deepEqual([answered[0].id, answered[1].admission.id, answered[2].admission.id], [admitted.id, admitted.id, admitted.id])
  assert.equal((await readLockDiagnostics(path.join(store.directory, "locks/store.lock"))).current.operation, "other coder", "they took no turn of their own")
})

test("a coder's owned read is kept while its records stay, and its deadline and runner owner are checked every time", async (t) => {
  const { store, task, runner, actor } = await fixture(t)
  const held = await runner.acquire(task.id)
  const admitted = await runner.admit(held.ticket, { kind: "task", text: task.prompt, system: "Frozen profile and mail guide" })
  await runner.bind(actor, { partID: admitted.payload.parts[0].id, messageID: "msg_user" })
  const { withFileCalls } = await import("./fixtures/file-calls.js")
  assert.equal((await runner.bound(actor)).id, admitted.id)
  const again = await withFileCalls(store.directory, () => runner.current(actor, "msg_user"), ["readFile"])
  assert.deepEqual([again.result.id, again.calls.readFile], [admitted.id, 0], "unchanged records are looked at, not read")
  // Its owner gone (the claim released in this process), the kept read no longer answers.
  await runner.release(held.ticket)
  await assert.rejects(runner.current(actor, "msg_user"), /live owner/)
})

// A runner record with this process's pid and another claim is this process's own only when its mark
// names this machine, or none, as an older NurelCode's did: one naming a machine in another shape, or
// another machine, is a pid of a process elsewhere, never adopted as this process's claim.
for (const kind of ["damaged", "foreign", "older"])
  test(`a runner record with this pid and a ${kind} machine mark is ${kind === "older" ? "" : "never "}this process's own claim`, { skip: !processMark().machine && "this machine's identity cannot be read" }, async (t) => {
    const { store, task, runner } = await fixture(t)
    await runner.acquire(task.id)
    const prior = await store.records("runners").read(`${task.id}.json`)
    const machine = { damaged: "bad machine", foreign: prior.machine === "f".repeat(32) ? "e".repeat(32) : "f".repeat(32), older: undefined }[kind]
    await store.records("runners").write(`${task.id}.json`, { ...prior, token: randomUUID(), machine })
    const { createTaskRunner } = await import(moduleURL)
    assert.equal((await createTaskRunner(store).acquire(task.id)).acquired, kind === "older")
  })
