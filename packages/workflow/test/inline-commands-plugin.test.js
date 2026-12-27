import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { EventEmitter } from "node:events"
import { setTimeout as sleep } from "node:timers/promises"
import { teamStore } from "../src/team-store.js"
import { buildConfig } from "../src/config.js"
import { validateRegistry } from "../src/registry.js"
import { goalRefused, goalSender, goalSetMessage, loadGoal, newSubmission, readableGoal, sendUserGoal, setUserGoal, takeCriteriaAsk, updateGoal } from "../src/goal.js"
import { withLock } from "../src/lock.js"
import goalPlugin from "../src/goal-plugin.js"
import { removeLast } from "./fixtures/remove-last.js"

// status: the runtime's session status map, which lists busy sessions only.
async function setup(t, status = {}) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-inline-commands-")))
  removeLast(t, directory)
  const calls = { publish: [], toasts: [], status: 0, prompts: [] }
  // The TUI hears the command events the plugin publishes, as the runtime's event stream carries them.
  const events = new EventEmitter()
  const client = {
    tui: { publish: async (request) => { calls.publish.push(request.body); events.emit("command", request.body.properties?.command) }, showToast: async (request) => { calls.toasts.push(request.body) } },
    session: {
      status: async () => { calls.status++; return { data: status } },
      promptAsync: async (request) => { calls.prompts.push(request); return { data: undefined } },
    },
  }
  const plugin = (await import("../src/inline-commands-plugin.js")).default
  const options = { workspace: directory, coordinator: "nurel", chatAgents: ["thinker"], team: true }
  const hooks = await plugin({ directory, client }, options)
  const goals = await goalPlugin({ directory, client }, options)
  const message = (text, agent, sessionID) => [{ sessionID, agent, messageID: "msg_user", model: { providerID: "lan", modelID: "glm" } },
    { message: { id: "msg_user", sessionID, role: "user" }, parts: [{ type: "text", text }] }]
  // As the runtime calls it: the message's parts, which only become main's once every hook passes.
  const send = (text, agent = "nurel", sessionID = "ses_main") => hooks["chat.message"](...message(text, agent, sessionID))
  // Every plugin's hook in launch order, as the runtime runs them: a refusal stops the rest.
  const admit = async (text, agent = "nurel", sessionID = "ses_main") => {
    const [input, output] = message(text, agent, sessionID)
    await hooks["chat.message"](input, output)
    await goals["chat.message"](input, output)
    return output.parts.filter((part) => part.synthetic).map((part) => part.text).join("\n")
  }
  return { directory, calls, events, hooks, send, admit }
}

// The refusal is undefined: the runtime prints any other rejection to the terminal, over the TUI.
const refused = (reason) => reason === undefined

const requests = async (directory) => {
  const folder = (await teamStore(directory)).records("council-requests")
  return Promise.all((await folder.list({ namesOnly: true })).map((name) => folder.read(name)))
}

const settled = async (condition) => {
  for (let tries = 0; tries < 200 && !condition(); tries++) await sleep(10)
  assert.ok(condition())
}

test("an inline /btw question is recorded for the council plugin and the TUI, and refused so main never gets it", async (t) => {
  const s = await setup(t)
  await assert.rejects(s.send("/btw what does score() return?\nand why"), refused)
  const [request] = await requests(s.directory)
  assert.deepEqual({ ...request, id: undefined, createdAt: undefined }, { version: 1, id: undefined, kind: "btw", question: "what does score() return?\nand why", urgency: "urgent",
    owner: "ses_main", createdAt: undefined, status: "pending" })
  assert.match(request.id, /^creq-[a-f0-9]{8}$/)
  assert.deepEqual(s.calls.publish, [{ type: "tui.command.execute", properties: { command: `nurel.btw:${request.id}` } }])
  await assert.rejects(s.send("/btw  from a chat agent", "thinker"), refused, "a chat agent talks in main's session too")
  assert.equal((await requests(s.directory)).length, 2)
})

test("/btw alone opens the TUI's dialog, an overlong question is refused with a toast, and anything else passes untouched", async (t) => {
  const s = await setup(t)
  await assert.rejects(s.send("/btw   "), refused)
  assert.deepEqual(s.calls.publish, [{ type: "tui.command.execute", properties: { command: "nurel.btw" } }])
  await assert.rejects(s.send(`/btw ${"x".repeat(4001)}`), refused)
  assert.match(s.calls.toasts[0].message, /under 4000 characters/)
  for (const text of ["/btwx not a side question", "Tell me about /btw", "[From /btw] Q: x\nA: y", "/goalkeeper Ship it", "Set /goal Ship it"]) await assert.doesNotReject(s.send(text), text)
  await assert.doesNotReject(s.send("/btw from a coder", "coder-e"), "only main's agents ask side questions")
  await assert.doesNotReject(s.send("/goal from a coder", "coder-e"), "only main's agents set the goal")
  await assert.doesNotReject(s.hooks["chat.message"]({ sessionID: "ses_main", agent: "nurel" }, { message: { role: "user" }, parts: [{ type: "text", synthetic: true, text: "/btw synthetic" }] }))
  assert.deepEqual(await requests(s.directory), [], "nothing else is recorded")
  assert.equal((await loadGoal(s.directory)).goal, null)
})

test("an inline /goal sets the goal at once, toasts it and is refused, so the goal plugin never sets it again; busy main gets the ask with its next message, once", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  await assert.rejects(s.admit("/goal Ship login safely; keep !`echo literal` as text"), refused)
  const ledger = await loadGoal(s.directory)
  assert.deepEqual([ledger.goal.id, ledger.goal.statement, ledger.counters.goal, ledger.history.filter((item) => item.change.startsWith("set goal")).length],
    ["G1", "Ship login safely; keep !`echo literal` as text", 1, 1], "set once, by the inline plugin alone")
  assert.deepEqual(s.calls.toasts, [{ title: "Goal", message: "Goal G1 set: Ship login safely; keep !`echo literal` as text · main will add acceptance criteria, which you may undo in /goal", variant: "success" }])
  await settled(() => s.calls.status === 1)
  await sleep(20)
  assert.deepEqual(s.calls.prompts, [], "a busy main is not woken")
  assert.match(await s.admit("continue", "nurel", "ses_fork"), /^\[Goal ledger snapshot G1/, "a fork running as main's agent does not take main's ask")
  const next = await s.admit("Also keep it fast")
  assert.match(next, /^The user set goal G1: Ship login safely; keep !`echo literal` as text\nIt has no acceptance criteria yet: add 1-5 measurable acceptance criteria with workflow_goal_plan \(action add\), then continue\. They apply at once; the user sees them in \/goal and may undo them\./)
  assert.match(next, /\[Goal ledger snapshot G1/)
  assert.doesNotMatch(await s.admit("And the one after"), /The user set goal/, "the ask reaches main once")
})

test("an idle main is woken once with the ask, as the agent and model the user typed to; the wake's own admission does not repeat it", async (t) => {
  const s = await setup(t)
  await assert.rejects(s.send("/goal Ship the snake game", "thinker"), refused)
  await settled(() => s.calls.prompts.length === 1)
  assert.deepEqual(s.calls.prompts[0], { path: { id: "ses_main" }, query: { directory: s.directory }, body: { agent: "thinker", model: { providerID: "lan", modelID: "glm" },
    parts: [{ type: "text", text: "The user set goal G1: Ship the snake game\nAdd 1-5 measurable acceptance criteria with workflow_goal_plan (action add); they apply at once, and the user may undo them in /goal. Then carry out the goal now. Verify existing work first, continue through the remaining criteria and record evidence.", synthetic: true }] } })
  const wake = await s.admit(s.calls.prompts[0].body.parts[0].text, "thinker")
  assert.doesNotMatch(wake, /The user set goal/)
  assert.match(wake, /Acceptance criteria needed/, "the snapshot still says what is missing")
  assert.equal((await loadGoal(s.directory)).goal.criteriaAsk, undefined)
})

test("an invalid inline /goal toasts the reason and leaves the goal unchanged; /goal alone opens the TUI's goal dialog", async (t) => {
  const s = await setup(t)
  await setUserGoal(s.directory, "Keep the current goal", "ses_main")
  const before = await loadGoal(s.directory)
  await assert.rejects(s.admit(`/goal ${"x".repeat(1001)}`), refused)
  assert.deepEqual(s.calls.toasts, [{ title: "Goal unchanged", message: "A goal needs a statement of at most 1000 characters", variant: "error" }])
  await assert.rejects(s.send("/goal \t "), refused)
  assert.deepEqual(s.calls.publish, [{ type: "tui.command.execute", properties: { command: "nurel.goal" } }])
  assert.deepEqual(await loadGoal(s.directory), before)
  assert.deepEqual(s.calls.prompts, [])
})

// The TUI's /goal (its dialog with a session open, or typed in the chat) sends /goal:<id> STATEMENT
// through the runtime's prompt route. It counts once the plugin's nurel.goal:<id> event confirms the
// id, or the ledger records it where the TUI shares the project. Main is busy in these tests, so the
// plugin's optional wake stays out of them.
const unreachable = [() => Promise.reject(new TypeError("fetch failed")), async () => ({ error: { name: "UnknownError" } })]
const unconfirmed = /The runtime has not confirmed the goal\. Your text is kept; sending it again is safe\./
const goalsSet = (ledger) => ledger.history.filter((item) => item.change.startsWith("set goal")).map((item) => item.change)
// What the TUI passes sendUserGoal: the confirmation event for this submission, and its own view of the ledger.
const io = (s, submission, send, ledger = () => loadGoal(s.directory)) => ({ send, ledger, grace: 50,
  confirmed: confirmation(s, submission) })
const confirmation = (s, submission) => new Promise((resolve) => s.events.on("command", (command) => {
  if (command === `nurel.goal:${submission}`) resolve("set")
  if (command === `nurel.goal:${submission}:refused`) resolve("refused")
}))
// Submission ids carry the time they were made (newSubmission), so each test makes its own.
const [FIRST, LATE, LOST, LOST_EVENT, AGAIN, BLANK, OLD, AFAR] = Array.from({ length: 8 }, () => newSubmission())
const DAY = 24 * 60 * 60 * 1000
// A remote TUI: no project folder of its own to read the ledger from.
const remote = () => Promise.reject(Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" }))

test("a healthy goal is confirmed by the server alone, with no ledger the TUI can read, as on a remote machine", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  const lines = []
  // The runtime answers a refused line with an opaque error at most; the confirmation is the plugin's event.
  await sendUserGoal("Ship login safely", FIRST, io(s, FIRST, (line) => lines.push(line) && s.send(line).catch(() => ({ error: {} })), remote))
  assert.deepEqual(lines, [`/goal:${FIRST} Ship login safely`])
  const ledger = await loadGoal(s.directory)
  assert.deepEqual([ledger.goal.id, ledger.goal.statement, ledger.goal.criteriaAsk, goalsSet(ledger)], ["G1", "Ship login safely", { session: "ses_main" }, ["set goal G1: Ship login safely"]])
  assert.deepEqual(s.calls.publish.map((item) => item.properties.command), [`nurel.goal:${FIRST}`])
  assert.equal(s.calls.toasts.at(-1).message, "Goal G1 set: Ship login safely · main will add acceptance criteria, which you may undo in /goal", "the healthy path is unchanged")
  // A plain /goal from another client still sets its goal, with no event.
  await assert.rejects(s.send("/goal Ship the next thing"), refused)
  assert.deepEqual([(await loadGoal(s.directory)).goal.id, s.calls.publish.length], ["G2", 1])
})

test("a goal sent while the runtime cannot be reached is not confirmed, locally or remotely, and sending the same submission again sets exactly one goal", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  await setUserGoal(s.directory, "Keep the current goal", "ses_main")
  const before = await loadGoal(s.directory)
  for (const send of unreachable) for (const ledger of [undefined, remote])
    await assert.rejects(sendUserGoal("Ship login safely", FIRST, io(s, FIRST, send, ledger)), unconfirmed)
  assert.deepEqual(await loadGoal(s.directory), before, "nothing was set, nothing replaced")
  await sendUserGoal("Ship login safely", FIRST, io(s, FIRST, (line) => s.send(line), remote))
  const ledger = await loadGoal(s.directory)
  assert.deepEqual([ledger.goal.id, ledger.goal.statement, ledger.counters.goal], ["G2", "Ship login safely", 2], "the retry replaced the goal once")
  assert.deepEqual(goalsSet(ledger), ["set goal G1: Keep the current goal", "set goal G2: Ship login safely"])
})

test("an accepted goal whose reply is lost while its save waits is not confirmed; the retry with the same submission leaves exactly one goal", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  // Reading a ledger makes no folder, and the lock below is taken before any goal is saved.
  await mkdir(path.join(s.directory, ".nurel"))
  const held = Promise.withResolvers()
  const locked = Promise.withResolvers()
  // The ledger's lock is held, so the server's first save has begun but cannot finish yet.
  const holder = withLock(path.join(s.directory, ".nurel/goal.json.lock"), async () => { locked.resolve(); await held.promise }, { timeoutMs: 15000 })
  await locked.promise
  const admissions = []
  const admit = (line) => {
    admissions.push(s.send(line).catch((reason) => reason))
    return admissions.at(-1)
  }
  const accepted = (line) => {
    admit(line)
    return Promise.reject(new TypeError("fetch failed"))
  }
  await assert.rejects(sendUserGoal("Ship login safely", LATE, io(s, LATE, accepted)), unconfirmed, "the outcome is unknown, not refused")
  const retry = sendUserGoal("Ship login safely", LATE, io(s, LATE, admit, remote))
  held.resolve()
  await holder
  await retry
  assert.deepEqual(await Promise.all(admissions), [undefined, undefined], "both admissions were refused as handled")
  const ledger = await loadGoal(s.directory)
  assert.deepEqual([ledger.goal.id, ledger.counters.goal, goalsSet(ledger)], ["G1", 1, ["set goal G1: Ship login safely"]], "one goal after both saves")
  assert.deepEqual(s.calls.toasts.map((item) => item.message.slice(0, 11)), ["Goal G1 set", "Goal G1 set"], "one goal; the resend is told it stands")
  // A later retry of that submission, even after another goal replaced it, sets nothing and is confirmed, without a "set" toast.
  await setUserGoal(s.directory, "Another goal", "ses_main")
  await sendUserGoal("Ship login safely", LATE, io(s, LATE, (line) => s.send(line), remote))
  assert.deepEqual(goalsSet(await loadGoal(s.directory)), ["set goal G1: Ship login safely", "set goal G2: Another goal"])
  assert.equal(s.calls.toasts.length, 2)
})

test("a resend of a goal whose toast and event the TUI missed is told the goal is set, once, with no second goal and no wake", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  const id = newSubmission()
  // The first send: the server sets G1 and toasts while the remote TUI is still reconnecting.
  await assert.rejects(s.send(`/goal:${id} Ship it`), refused)
  const [toasts, statusReads] = [s.calls.toasts.length, s.calls.status]
  const admitted = []
  await sendUserGoal("Ship it", id, io(s, id, (line) => admitted.push(s.send(line).catch((reason) => reason)) && admitted[0], remote))
  // The event confirms the resend; the toast follows it within the same admission.
  await Promise.all(admitted)
  assert.deepEqual(s.calls.toasts.slice(toasts), [{ title: "Goal", message: goalSetMessage({ id: "G1", statement: "Ship it" }), variant: "success" }])
  assert.deepEqual([(await loadGoal(s.directory)).counters.goal, s.calls.status, s.calls.prompts], [1, statusReads, []], "no second goal, no wake")
})

test("a goal the server saved counts as set when its reply is lost, by its event or by the shared ledger, so the user is not asked to send it again", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  const lost = (line) => s.send(line).catch(() => undefined).then(() => Promise.reject(new TypeError("fetch failed")))
  await sendUserGoal("Ship more", LOST, io(s, LOST, lost, remote))
  // The event lost too: the ledger this TUI shares records the id.
  await sendUserGoal("Ship it all", LOST_EVENT, { ...io(s, LOST_EVENT, lost), confirmed: new Promise(() => {}) })
  // A new submission of the same text is the user asking again, not a retry.
  await assert.rejects(sendUserGoal("Ship it all", AGAIN, io(s, AGAIN, unreachable[0])), unconfirmed)
  await assert.rejects(sendUserGoal("   ", BLANK, io(s, BLANK, (line) => s.send(line))), /statement/, "a blank goal is not sent")
  assert.deepEqual(goalsSet(await loadGoal(s.directory)), ["set goal G1: Ship more", "set goal G2: Ship it all"])
})

test("a submission's receipt outlives the goal history's display bound, so replaying an old id after 200 newer goals sets nothing", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  await setUserGoal(s.directory, "The old command", "ses_main", OLD)
  for (let index = 1; index <= 200; index++) await setUserGoal(s.directory, `Newer goal ${index}`, "ses_main", newSubmission())
  const before = await loadGoal(s.directory)
  assert.deepEqual([before.goal.id, before.goal.statement, before.history.length, goalsSet(before).includes("set goal G1: The old command")], ["G201", "Newer goal 200", 200, false], "the display history rotated")
  await assert.rejects(s.send(`/goal:${OLD} The old command`), refused)
  const after = await loadGoal(s.directory)
  assert.deepEqual([after.goal.id, after.goal.statement, after.counters.goal], ["G201", "Newer goal 200", 201], "the newer goal stays")
  assert.equal(s.calls.publish.at(-1).properties.command, `nurel.goal:${OLD}`, "the replay is confirmed")
  assert.deepEqual(after.receipts[OLD].goal, "G1")
  // The local fallback reads the receipt too.
  await sendUserGoal("The old command", OLD, { ...io(s, OLD, unreachable[0]), confirmed: new Promise(() => {}) })
})

test("a retry made more than 30 days ago is refused, not set again, even once its receipt is pruned; the newer goal stays", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  // A was set 31 days ago (its receipt with it), then B replaced it.
  const old = newSubmission(Date.now() - 31 * DAY)
  await setUserGoal(s.directory, "Goal A", "ses_main")
  await updateGoal(s.directory, (ledger) => { ledger.receipts = { [old]: { goal: "G1", at: new Date(Date.now() - 31 * DAY - 60000).toISOString() } } })
  await setUserGoal(s.directory, "Goal B", "ses_main", newSubmission())
  assert.equal(Object.hasOwn((await loadGoal(s.directory)).receipts, old), false, "A's receipt went with B's write")
  await assert.rejects(sendUserGoal("Goal A", old, io(s, old, (line) => s.send(line), remote)), (error) => error.refused === true && /nothing was set/.test(error.message))
  const ledger = await loadGoal(s.directory)
  assert.deepEqual([ledger.goal.id, ledger.goal.statement, ledger.counters.goal], ["G2", "Goal B", 2], "B stays")
  assert.equal(s.calls.publish.at(-1).properties.command, `nurel.goal:${old}:refused`)
  assert.deepEqual(s.calls.toasts.at(-1), { title: "Goal unchanged", message: "This goal was sent more than 30 days ago and was not confirmed; nothing was set. Send it again as a new goal.", variant: "error" })
})

test("receipts outlive their ids by the clock skew allowed, and a fresh id dedupes as before", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  const fresh = newSubmission()
  await setUserGoal(s.directory, "First", "ses_main", fresh)
  assert.equal(await setUserGoal(s.directory, "First", "ses_main", fresh), undefined, "a fresh id sets nothing twice")
  const kept = newSubmission(Date.now() - 29 * DAY)
  const pruned = newSubmission(Date.now() - 31 * DAY)
  await updateGoal(s.directory, (ledger) => {
    ledger.receipts[kept] = { goal: "G1", at: new Date(Date.now() - 30.5 * DAY).toISOString() }
    ledger.receipts[pruned] = { goal: "G1", at: new Date(Date.now() - 31.5 * DAY).toISOString() }
  })
  await setUserGoal(s.directory, "Second", "ses_main", newSubmission())
  const receipts = (await loadGoal(s.directory)).receipts
  assert.deepEqual([kept, pruned].map((id) => Object.hasOwn(receipts, id)), [true, false], "pruned only past 30 days and the skew")
  assert.equal(await setUserGoal(s.directory, "First", "ses_main", kept), undefined, "a kept receipt still dedupes")
  assert.equal((await loadGoal(s.directory)).goal.id, "G2")
})

test("a malformed, old-format or future submission is refused and sets nothing", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  await setUserGoal(s.directory, "Keep me", "ses_main")
  for (const id of ["zzzz", "a1b2c3d4e5f6", "", newSubmission(Date.now() + 2 * DAY), `${newSubmission()}0`]) {
    await assert.rejects(s.send(`/goal:${id} Replace it`), refused)
    assert.equal(s.calls.publish.at(-1).properties.command, `nurel.goal:${id}:refused`, id)
    assert.match(s.calls.toasts.at(-1).message, /not valid here, or ahead of this server's clock; nothing was set/)
  }
  await assert.rejects(setUserGoal(s.directory, "Replace it", "ses_main", "a1b2c3d4e5f6"), (error) => error.code === "ESUBMISSION")
  const ledger = await loadGoal(s.directory)
  assert.deepEqual([ledger.goal.id, ledger.goal.statement, ledger.receipts], ["G1", "Keep me", undefined])
})

// The TUI's sender, hearing the plugin's events as the TUI's command listener does unless the event is missed.
const sender = (s, io, { hears = true } = {}) => {
  const send = goalSender({ grace: 50, toast: () => {}, ...io })
  if (hears) s.events.on("command", send.heard)
  return send
}

test("the TUI's sender drops a refused submission, so sending the text again sets it as a new goal", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  const clock = { now: Date.now() - 31 * DAY }
  const lines = []
  const send = sender(s, { ledger: remote, now: () => clock.now })
  const deliver = (line) => lines.push(line) && s.send(line)
  // Offline first: the text keeps its submission for the retry.
  await assert.rejects(send("Ship it", unreachable[0]), unconfirmed)
  // The retry comes after that submission aged past 30 days: refused, nothing set.
  clock.now = Date.now()
  await assert.rejects(send("Ship it", deliver), (error) => error.refused === true)
  assert.equal((await loadGoal(s.directory)).goal, null)
  await send("Ship it", deliver)
  const [stale, renewed] = lines.map((line) => line.match(/^\/goal:([a-f0-9]{16}) Ship it$/)[1])
  assert.notEqual(stale, renewed, "the text went again as a new submission")
  assert.ok(Date.now() - parseInt(renewed.slice(0, 11), 16) < DAY)
  const ledger = await loadGoal(s.directory)
  assert.deepEqual([ledger.goal.id, ledger.goal.statement, Object.keys(ledger.receipts)], ["G1", "Ship it", [renewed]])
})

test("each send's confirmation is settled however it ends, and a goal the ledger confirmed is told with the server's toast text once", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  const toasts = []
  const missed = sender(s, { ledger: () => loadGoal(s.directory), toast: (message) => toasts.push(message) }, { hears: false })
  // The event stream reconnected late: the ledger confirms, and the user is told here.
  await missed("Ship login safely", (line) => s.send(line))
  assert.deepEqual([missed.confirmations.size, toasts], [0, [s.calls.toasts.at(-1).message]], "settled, with the server's own toast text")
  assert.match(toasts[0], /^Goal G1 set: Ship login safely · /)
  await assert.rejects(missed("Ship more", unreachable[0]), unconfirmed)
  assert.equal(missed.confirmations.size, 0, "a failed send leaves nothing behind")
  // Confirmed by the event, the server's toast is the only one.
  const heard = sender(s, { ledger: () => loadGoal(s.directory), toast: (message) => toasts.push(message) })
  await heard("Ship it all", (line) => s.send(line))
  assert.deepEqual([heard.confirmations.size, toasts.length, (await loadGoal(s.directory)).goal.id], [0, 1, "G2"])
})

test("only a refusal before the write is reported as refused; after any other error the sender keeps its submission and the retry sets one goal", async (t) => {
  assert.deepEqual([{ code: "ESUBMISSION" }, { code: "EGOALSTATEMENT" }, { code: "EBADF" }, new Error("lock lost"), undefined].map(goalRefused), [true, true, false, false, false])
  const s = await setup(t, { ses_main: { type: "busy" } })
  await assert.rejects(setUserGoal(s.directory, " ", "ses_main", newSubmission()), (error) => goalRefused(error), "a blank statement is refused before the write")
  const lines = []
  // The server committed the goal and its receipt, then failed (as a lock's cleanup may): no event, an error reply.
  const committedThenFailed = async (line) => {
    lines.push(line)
    const typed = line.match(/^\/goal:([a-f0-9]{16}) ([\s\S]*)$/)
    await setUserGoal(s.directory, typed[2], "ses_main", typed[1])
    throw Object.assign(new Error("EBADF: bad file descriptor, close"), { code: "EBADF" })
  }
  const send = sender(s, { ledger: remote })
  await assert.rejects(send("Ship login safely", committedThenFailed), unconfirmed, "an unknown outcome, not a refusal")
  await send("Ship login safely", (line) => lines.push(line) && s.send(line))
  assert.equal(lines[0].slice(0, 22), lines[1].slice(0, 22), "the retry reused the submission")
  const ledger = await loadGoal(s.directory)
  assert.deepEqual([ledger.goal.id, ledger.counters.goal, goalsSet(ledger)], ["G1", 1, ["set goal G1: Ship login safely"]], "one goal")
  assert.equal(s.calls.publish.some((item) => item.properties.command.endsWith(":refused")), false)
})

test("a TUI that cannot read the project's ledger opens /goal on setting one, which the server's event confirms", async (t) => {
  const s = await setup(t, { ses_main: { type: "busy" } })
  await setUserGoal(s.directory, "Readable here", "ses_main")
  assert.equal((await readableGoal(s.directory)).goal.id, "G1", "a shared project shows its goal")
  // A folder this process may not enter, as the remote sandbox denies the client's view of the project.
  const denied = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-denied-")))
  await mkdir(path.join(denied, "project"))
  await chmod(denied, 0o000)
  t.after(async () => { await chmod(denied, 0o700); await rm(denied, { recursive: true, force: true }) })
  await assert.rejects(loadGoal(path.join(denied, "project")), /EACCES|EPERM/)
  assert.deepEqual([await readableGoal(path.join(denied, "project")), await readableGoal(undefined)], [undefined, undefined], "the dialog opens on setting a goal")
  await sendUserGoal("Set from afar", AFAR, io(s, AFAR, (line) => s.send(line), () => loadGoal(path.join(denied, "project"))))
  assert.deepEqual([(await loadGoal(s.directory)).goal.id, (await loadGoal(s.directory)).goal.statement], ["G2", "Set from afar"])
})

test("the criteria ask is taken exactly once, in the session the goal was set in; a goal set outside a session is any session's", async (t) => {
  const s = await setup(t)
  await setUserGoal(s.directory, "Ship password reset", "ses_main")
  assert.equal(await takeCriteriaAsk(s.directory, "ses_other"), undefined)
  const taken = await Promise.all([1, 2, 3, 4].map(() => takeCriteriaAsk(s.directory, "ses_main")))
  assert.deepEqual(taken.filter(Boolean).map((goal) => goal.id), ["G1"])
  await setUserGoal(s.directory, "Ship the next thing")
  assert.equal((await takeCriteriaAsk(s.directory, "ses_new"))?.id, "G2")
})

test("the inline-commands plugin loads first, exports only its plugin and stays out of task and review Instances", async (t) => {
  const s = await setup(t)
  assert.deepEqual(Object.keys(await import("../src/inline-commands-plugin.js")), ["default"])
  const registry = validateRegistry({ version: 1, main: "lan/glm", providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9100/v1", models: { glm: { id: "glm", tools: true, context: 32768 } } } },
    specialists: { coder: { kind: "agent", role: "coder", enabled: true, model: "lan/glm", description: "Coder", profile: "General implementation" } } })
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp")
  assert.deepEqual(config.plugin[0], [new URL("../src/inline-commands-plugin.js", import.meta.url).href, { workspace: path.resolve("/tmp"), coordinator: "nurel", chatAgents: [], team: true }],
    "before the team and goal plugins, so a refused /btw or /goal is never admitted as main's turn")
  const task = path.join(s.directory, ".nurel", "worktrees", `task-${"a".repeat(32)}`)
  await mkdir(task, { recursive: true })
  assert.deepEqual(await (await import("../src/inline-commands-plugin.js")).default({ directory: task, client: {} }, { workspace: s.directory }), {})
})

test("a first inline goal binds the keeper to its session without a separate chat message", async (t) => {
  const { readKeeper } = await import("../src/goal-keeper-state.js")
  const s = await setup(t)
  await s.hooks["chat.message"]({ sessionID: "ses_peer", agent: "nurel", messageID: "msg_peer" },
    { message: { id: "msg_peer", sessionID: "ses_peer", role: "user" }, parts: [{ type: "text", text: "/goal Other", metadata: { nurelPeer: true } }] })
  assert.equal((await loadGoal(s.directory)).goal, null)
  await assert.rejects(s.send("/goal Build the editor"), refused)
  const store = await teamStore(s.directory)
  assert.equal((await store.actor({ sessionID: "ses_main", directory: s.directory })).role, "coordinator")
  const record = await readKeeper(store)
  assert.equal(record.owner.sessionID, "ses_main")
  assert.equal(record.owner.messageID, "msg_user")
  assert.equal(record.owner.headless, false)
  await settled(() => s.calls.prompts.length === 1)
})

test("visual goals give Main the checks once, including when Main was busy", async (t) => {
  const game = await setup(t)
  await assert.rejects(game.send("/goal Build a first-person shooter set on a ridge"), refused)
  await settled(() => game.calls.prompts.length === 1)
  const text = game.calls.prompts[0].body.parts[0].text
  assert.match(text, /View\(play\)/)
  assert.match(text, /player distance/)
  assert.doesNotMatch(await game.admit("continue"), /View\(play\)/)

  const site = await setup(t, { ses_main: { type: "busy" } })
  await assert.rejects(site.send("/goal Build a responsive game studio website"), refused)
  const ask = await site.admit("continue")
  assert.match(ask, /View\(phone\).*View\(touch\)/)
  assert.doesNotMatch(ask, /View\(play\)/)
  assert.doesNotMatch(await site.admit("continue"), /View\(phone\)/)

  const study = await setup(t)
  await assert.rejects(study.send("/goal Review a game and compare its controls"), refused)
  await settled(() => study.calls.prompts.length === 1)
  assert.doesNotMatch(study.calls.prompts[0].body.parts[0].text, /View\(/)
})
