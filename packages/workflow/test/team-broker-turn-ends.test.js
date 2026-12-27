import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { setTimeout as delay } from "node:timers/promises"
import { readInbox } from "../src/team-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { remindUnsubmitted } from "../src/team-reminders.js"
import { pauseTeam } from "../src/team-pause.js"
import { createTeamBroker } from "../src/team-broker.js"

const execute = promisify(execFile)

// A broker on a real repository, whose native client answers each prompt with one final reply: its
// finish (controls.finish) and parts (controls.finalParts); controls.pause holds the reply until it
// resolves. controls.onRegistry runs at each registry read.
async function fixture(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-broker-ends-")))
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const git = (args) => execute("git", args, { cwd: workspace })
  await git(["init", "-q"])
  await git(["config", "user.name", "Fixture"])
  await git(["config", "user.email", "fixture@invalid.example"])
  await mkdir(path.join(workspace, "src/api"), { recursive: true })
  await writeFile(path.join(workspace, "src/api/account.js"), "export const account = 1\n")
  await git(["add", "."])
  await git(["commit", "-qm", "fixture base"])
  const registry = teamRegistry()
  const calls = []
  const sessions = []
  const controls = { transcript: [] }
  const client = { session: {
    async list(args) { return { data: sessions.filter((item) => item.directory === args.query.directory && item.title.includes(args.query.search)) } },
    async create(args) {
      const created = { id: `ses_child_${sessions.length}`, directory: args.query.directory, title: args.body.title, parentID: args.body.parentID }
      sessions.push(created)
      return { data: created }
    },
    async messages(args) { return { data: controls.transcript.slice(-args.query.limit) } },
    async status() { return { data: {} } },
    async abort(args) { calls.push({ method: "abort", args }); return { data: true } },
    async prompt(args) {
      calls.push({ method: "prompt", args })
      const actor = await broker.store.actor({ sessionID: args.path.id, directory: args.query.directory })
      const prompts = calls.filter((call) => call.method === "prompt").length
      const bound = await broker.runner.bind(actor, { partID: args.body.parts[0].id, messageID: args.body.messageID ?? `msg_native_user_${prompts}` })
      controls.boundPrompts = prompts
      if (controls.pause) await controls.pause
      const info = { id: `msg_native_answer_${prompts}`, sessionID: args.path.id, parentID: bound.messageID, role: "assistant", agent: "nurel-writer",
        modelID: args.body.model.modelID, providerID: args.body.model.providerID, finish: controls.finish ?? "stop", time: { completed: Date.now() } }
      controls.transcript = [{ info, parts: controls.finalParts ?? [{ type: "text", text: "Coding task finished" }] }]
      return { data: controls.transcript[0] }
    },
  } }
  const broker = await createTeamBroker({ workspace, client, readRegistry: async () => { await controls.onRegistry?.(); return registry }, bootstrap: async () => {} })
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await broker.registerCoordinator(coordinator)
  const start = () => broker.start(coordinator, { agent: "glm-coder", title: "Implement accounts", prompt: "Build the account API", paths: ["src/api/**"] })
  return { workspace, broker, calls, controls, registry, coordinator, start }
}

async function waitFor(check) {
  while (!await check()) await delay(10)
}

// The runtime ends a turn on a reply cut off at a length limit as if it had stopped, and sending the same
// input again returns that same reply (test/team-broker.test.js, the stall cut off while thinking): a
// cut reply that already wrote or called tools could never move on either.
test("a coder reply cut off at the output limit after it wrote and called tools completes unsubmitted, and the coder is reminded once to check and go on in smaller steps", async (t) => {
  const setup = await fixture(t)
  Object.assign(setup.controls, { finish: "length", finalParts: [
    { type: "tool", tool: "write", callID: "call_write", state: { status: "completed", input: { filePath: "src/api/account.js" }, output: "ok" } },
    { type: "text", text: `Now the routes. ${"The account routes take an id and return its record. ".repeat(20)}` }] })
  const task = await setup.start()
  assert.equal((await setup.broker.wait(task.id)).error, undefined)
  const completion = await setup.broker.runner.latestCompletion(task.id)
  assert.deepEqual([completion.completionOutcome, completion.cutOff], ["unsubmitted", "partial"])
  assert.equal((await setup.broker.store.task(task.id)).phase, "executing", "not interrupted")
  const coordinator = await setup.broker.store.actor(setup.coordinator)
  assert.match((await readInbox(setup.broker.store, coordinator)).messages[0].body, /glm-coder ended its turn without submitting a candidate .*: its reply hit the output limit before it finished, so its last step may be incomplete/)
  const remind = () => setup.broker.store.task(task.id).then((current) => remindUnsubmitted({ store: setup.broker.store, broker: setup.broker, directory: setup.workspace }, current, "code-review", new Set()))
  assert.ok((await remind()).id)
  const reminders = await setup.broker.store.records("root-reminders").read(`${task.id}.json`)
  assert.match(reminders.turns[0].body, /^Automatic team reminder: Your last reply hit the output limit before it finished, so its last step may be incomplete\. Check the files it changed, then go on from there in smaller steps\./)
  await setup.broker.wait(task.id)
  assert.equal(setup.controls.boundPrompts, 2, "the reminder woke the coder once")
  await remind()
  assert.match((await readInbox(setup.broker.store, coordinator)).messages.at(-1).body, /had its reply cut off at the output limit twice in a row, the second time straight after its reminder/)
})

test("a coder that ends its turn without submitting while the team pauses is not reported to main", async (t) => {
  const setup = await fixture(t)
  const held = Promise.withResolvers()
  setup.controls.pause = held.promise
  const task = await setup.start()
  await waitFor(async () => setup.controls.boundPrompts === 1)
  await pauseTeam(setup.broker.store, { reason: "GPU maintenance" })
  held.resolve()
  assert.equal((await setup.broker.wait(task.id)).error, undefined)
  assert.equal((await setup.broker.runner.latestCompletion(task.id)).completionOutcome, "unsubmitted")
  const coordinator = await setup.broker.store.actor(setup.coordinator)
  assert.deepEqual((await readInbox(setup.broker.store, coordinator)).messages.filter((message) => /without submitting/.test(message.body)), [])
})

// The live case: a coder waiting out an outage while the team was paused for it. Its prompt is bound by
// the deadline the task had then; the resume's credit moved it later, so the prompt goes on. Only Date
// is held: a millisecond before the deadline as the prompt is sent, then past it while the team is
// paused. No real time passes.
test("a coder's prompt whose deadline passes while the team is paused waits for the resume, and the pause's credit lets it go on", async (t) => {
  const setup = await fixture(t)
  setup.registry.team = { ...setup.registry.team, maxTaskMinutes: 60 }
  const held = Promise.withResolvers()
  setup.controls.pause = held.promise
  const store = setup.broker.store
  const clock = { armed: false, deadline: undefined, pauseReads: 0 }
  const task = await setup.start()
  // The coder's turn reads the registry just before its prompt, once its input is frozen (its stall
  // watch, the outage wait's model), and its prompt then reads the task's deadline: from that read on,
  // the clock stands a millisecond before the deadline.
  const read = store.task
  store.task = async (id, ...rest) => {
    const record = await read(id, ...rest)
    if (clock.armed === "next") {
      clock.armed = true
      clock.deadline = record.deadlineAt
      t.mock.timers.enable({ apis: ["Date"], now: record.deadlineAt - 1 })
    }
    return record
  }
  const records = store.records
  store.records = (name) => {
    const folder = records(name)
    return name === "pause" ? { ...folder, read: (...args) => { clock.pauseReads++; return folder.read(...args) } } : folder
  }
  t.after(() => Object.assign(store, { task: read, records }))
  setup.controls.onRegistry = async () => {
    const admission = (await setup.broker.runner.inspect(task.id)).admission
    if (!clock.armed && admission?.stage === "frozen" && admission.status === "admitted") clock.armed = "next"
  }
  await waitFor(async () => setup.controls.boundPrompts === 1)
  await pauseTeam(store, { reason: "model outage", by: "auto" })
  clock.pauseReads = 0
  t.mock.timers.setTime(clock.deadline + 1)
  // The prompt's bound came and found the team paused, or, as before, ended the turn.
  await waitFor(async () => clock.pauseReads > 0 || setup.calls.some((call) => call.method === "abort"))
  const before = await read(task.id)
  await store.creditPause(task.id, { revision: before.revision, ms: 3600000 })
  await records("pause").remove("state.json")
  held.resolve()
  const result = await setup.broker.wait(task.id)
  assert.equal(result.error, undefined)
  const after = await read(task.id)
  assert.deepEqual([after.state, after.phase], ["running", "executing"])
  assert.ok(!setup.calls.some((call) => call.method === "abort"), "the coder was not stopped")
})
