import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { compactionInput } from "../src/compaction.js"
import { COMPACTED_NUDGE, CONTEXT_NUDGE, CUT_OFF_NUDGE, RUN_OUTCOME_VARIABLE, cutOffLimit, cutOffRecovery, failedCompaction, repeatedCompaction, turnCompaction, turnEnd } from "../src/cut-off.js"
import { THINKING_ERROR } from "../src/thinking-watch.js"
import cutOffPlugin from "../src/cut-off-plugin.js"
import { workflowStatus, agentStatusLabel } from "../src/status.js"
import { attachSession } from "../src/team-attach.js"
import { teamStore } from "../src/team-store.js"
import { outputReserve } from "../src/output-budget.js"
import { sessionUsage } from "../src/usage.js"
import { turnStarted, userWrote } from "../src/user-waiting.js"
import { CAPABILITIES, EVENTS, transcript } from "../src/engine/index.js"
import { OUTAGE_CONTINUE, outageCleared, outageWait, takeOutageNote } from "../src/model-outage.js"
import { saveRegistry } from "../src/registry.js"
import { removeLast } from "./fixtures/remove-last.js"

const OUTPUT = 16384
const CONTEXT = 524288
const asked = (id = "msg_user", session = "ses_main") => ({
  info: { id, sessionID: session, role: "user", time: { created: Date.now() - 113000 }, agent: "nurel", model: { providerID: "nurel", modelID: "main" } },
  parts: [{ id: `prt_${id}`, type: "text", text: "can you create a highly detailed 3d render of a ww1 biplane? use blender" }],
})
const cut = ({ id = "msg_cut", parentID = "msg_user", session = "ses_main", parts = [], ...info } = {}) => ({
  info: { id, sessionID: session, parentID, role: "assistant", mode: "nurel", agent: "nurel", path: { cwd: "/project", root: "/" }, cost: 0,
    tokens: { total: 33111, input: 16727, output: OUTPUT, reasoning: 0, cache: { write: 0, read: 0 } }, providerID: "nurel", modelID: "main",
    time: { created: Date.now() - 112000, completed: Date.now() - 50 }, finish: "length", ...info },
  parts: [{ type: "step-start" }, { type: "reasoning", text: "The user wants a highly detailed 3D render of a WW1 biplane using Blender. ".repeat(750) }, ...parts,
    { type: "step-finish", reason: "length", tokens: { total: 33111, input: 16727, output: OUTPUT, reasoning: 0, cache: { write: 0, read: 0 } }, cost: 0 }],
})
// A reply cut off after `used` tokens of prompt and output; filled: one that took all the room its
// request asked for, everything its context leaves but the reserve (src/output-budget.js).
const after = (used, options = {}) => cut({ tokens: { total: used, input: used - OUTPUT, output: OUTPUT, reasoning: 0, cache: { write: 0, read: 0 } }, ...options })
const filled = (options) => after(CONTEXT - outputReserve(CONTEXT), options)
const nudge = (id = "msg_nudge", session = "ses_main", text = CUT_OFF_NUDGE) => ({
  info: { id, sessionID: session, role: "user", time: { created: Date.now() - 40 }, agent: "nurel", model: { providerID: "nurel", modelID: "main" } },
  parts: [{ id: `prt_${id}`, type: "text", text, synthetic: true }],
})
// The runtime's automatic compaction before it answers a continue: its marker, summary and own continue.
const compaction = (session = "ses_main") => [
  { info: { id: "msg_compact", sessionID: session, role: "user", time: { created: Date.now() - 30 }, agent: "nurel", model: { providerID: "nurel", modelID: "main" } },
    parts: [{ id: "prt_compact", type: "compaction", auto: true }] },
  { info: { id: "msg_summary", sessionID: session, parentID: "msg_compact", role: "assistant", agent: "compaction", mode: "compaction", summary: true, finish: "stop",
    providerID: "nurel", modelID: "main", tokens: { input: 30000, output: 4000, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: Date.now() - 25, completed: Date.now() - 20 } },
  parts: [{ type: "text", text: "Summary" }] },
  { info: { id: "msg_continue", sessionID: session, role: "user", time: { created: Date.now() - 15 }, agent: "nurel", model: { providerID: "nurel", modelID: "main" } },
    parts: [{ id: "prt_continue", type: "text", text: transcript.continueText, synthetic: true }] },
]
// The runtime's compaction of a full reply as that reply ends: its marker and summary, before any continue.
const compacted = (id, session = "ses_main") => compaction(session).slice(0, 2).map((message) => ({ ...message,
  info: { ...message.info, id: `${message.info.id}_${id}`, ...(message.info.parentID ? { parentID: `msg_compact_${id}` } : {}) } }))
const usage = (messages, context = CONTEXT) => sessionUsage(messages.map((message) => message.info), [], undefined, context)
const decide = (messages, { context = CONTEXT, output = OUTPUT } = {}) => cutOffRecovery(messages, usage(messages, context), output)

test("a reply that hit its output cap while still thinking and did nothing is continued once, then reported", () => {
  assert.equal(decide([asked(), cut()]), "continue", "the live stall continues")
  assert.equal(decide([nudge(), cut({ id: "msg_again", parentID: "msg_nudge" })]), "report", "cut off again straight after the continue: reported, not continued")
  // Main made progress after the continue (a tool step) before its next cut-off: that one is a new cut-off.
  const step = { info: { ...cut({ id: "msg_step", parentID: "msg_nudge" }).info, finish: "tool-calls" }, parts: [{ type: "tool", tool: "write", state: { status: "completed" } }] }
  assert.equal(decide([step, cut({ id: "msg_later", parentID: "msg_nudge" })]), "continue")
  assert.equal(decide([asked(), cut({ parts: [{ type: "text", text: "I'll write the script in parts." }] })]), "continue", "a few words still did nothing")
  assert.equal(decide([asked(), cut({ parts: [{ type: "text", text: "A long answer. ".repeat(60) }] })]), undefined, "a cut answer is the user's to continue")
  assert.equal(decide([asked(), cut({ parts: [{ type: "tool", tool: "write", state: { status: "error" } }] })]), undefined, "a reply that called a tool did something")
})

test("a reply that filled the context is continued once, after the runtime compacts the session; without automatic compaction it waits for /compact", () => {
  const live = [asked(), cut()]
  assert.equal(cutOffLimit(live[1].info, usage(live, 33111), OUTPUT), "context")
  assert.equal(decide(live, { context: 33111 }), "continue", "a full context is compacted and continued")
  assert.equal(decide([asked(), cut({ parts: [{ type: "text", text: "A long answer. ".repeat(60) }] })], { context: 33111 }), "continue", "however far the reply got")
  assert.equal(cutOffRecovery(live, usage(live, 33111), OUTPUT, false, false), undefined, "without automatic compaction, /compact is the user's")
  // A request that asked for the room its context left (src/output-budget.js) and stopped short of
  // the server's own output cap filled the context once its usage reached it; one that reached that
  // cap hit its output limit, however full.
  const full = [asked(), filled()]
  assert.equal(cutOffLimit(full[1].info, usage(full), undefined, true), "context")
  assert.equal(cutOffLimit(full[1].info, usage(full), 20000, true), "context")
  assert.equal(cutOffLimit(full[1].info, usage(full), OUTPUT, true), "output")
  assert.equal(cutOffLimit(live[1].info, usage(live), OUTPUT, true), "output")
  // The continue's reply cut again, with the runtime's compaction between them: reported.
  const again = [nudge("msg_nudge", "ses_main", CONTEXT_NUDGE), ...compaction(), cut({ id: "msg_again", parentID: "msg_continue" })]
  assert.equal(cutOffRecovery(again, usage(again, 33111), OUTPUT), "report")
  // A fixed cap the room shrank below says nothing certain; nor does an unknown cap.
  assert.equal(decide(live, { output: 20000 }), undefined, "a cap the room shrank below the budget says the context is nearly full")
  assert.equal(decide(live, { output: null }), undefined, "an unknown cap cannot show the output limit ended it")
  assert.equal(decide([...live, asked("msg_next")]), undefined, "the user wrote after it")
  assert.equal(decide([asked(), cut({ agent: "compaction", mode: "compaction", summary: true })]), undefined)
  assert.equal(decide([asked(), cut({ finish: "stop" })]), undefined)
  assert.equal(decide([asked(), cut({ error: { name: "MessageAbortedError" } })]), undefined)
})

// A model whose server publishes no output limit (serverOutput): its requests ask for the room their
// context leaves, and its server may still cut a reply at a limit it does not disclose.
test("a reply that asked for its room filled the context near it, and well short of it was cut by its server's own limit", () => {
  // Where the runtime compacts a server-output model's session (its limit.input, src/config.js).
  const point = compactionInput({}, { outputMode: "server", context: CONTEXT })
  const read = (reply, output) => cutOffLimit(reply.info, usage([asked(), reply]), output, true)
  assert.equal(read(filled()), "context")
  assert.equal(read(after(point)), "context", "at the runtime's compaction point: the runtime compacts it as it ends")
  assert.equal(read(after(point - 1)), "output", "short of it nothing is compacted: a limit the server keeps cut it")
  assert.equal(read(cut()), "output", "33K of a 512K context")
  assert.equal(read(cut(), 20000), "output", "short of the cap the server published, and of the context")
  // The output advice, then: continued once while it did nothing, then reported; a cut answer is the user's.
  const decideRoom = (messages) => cutOffRecovery(messages, usage(messages), undefined, true)
  assert.equal(decideRoom([asked(), cut()]), "continue")
  assert.equal(decideRoom([nudge(), cut({ id: "msg_again", parentID: "msg_nudge" })]), "report")
  assert.equal(decideRoom([asked(), cut({ parts: [{ type: "text", text: "A long answer. ".repeat(60) }] })]), undefined)
  // A context the runtime does not know (0) says nothing either way: the room reads as filled, as before.
  assert.equal(cutOffLimit(cut().info, usage([asked(), cut()], 0), undefined, true), "context")
})

test("a full reply the runtime compacted as it ended is NurelCode's to continue once, and a second in a row is reported", () => {
  const live = [asked(), filled(), ...compacted("first")]
  assert.deepEqual(turnEnd(live), live.slice(0, 2), "the turn ended on the cut reply; the runtime compacted after it")
  assert.equal(cutOffRecovery(live, usage(live), undefined, true), "continue")
  const again = [nudge("msg_nudge", "ses_main", CONTEXT_NUDGE), filled({ id: "msg_again", parentID: "msg_nudge" }), ...compacted("again")]
  assert.equal(cutOffRecovery(again, usage(again), undefined, true), "report")
  assert.equal(cutOffRecovery(live, usage(live), undefined, true, false), undefined, "without automatic compaction, nothing")
  // A compaction the user ran, or one that failed, ended the turn itself.
  const [marker, summary] = compacted("other")
  const manual = [asked(), filled(), { ...marker, parts: [{ ...marker.parts[0], auto: false }] }, summary]
  assert.equal(turnEnd(manual), manual)
  const failed = [asked(), filled(), marker, { ...summary, info: { ...summary.info, error: { name: "UnknownError", data: { message: "incomplete summary" } } } }]
  assert.equal(turnEnd(failed), failed)
  assert.equal(cutOffRecovery(failed, usage(failed), undefined, true), undefined)
  // An in-progress or incomplete summary (for instance when session.idle fires before error is persisted)
  // must not be treated as a completed compaction either.
  for (const incomplete of [
    { ...summary, info: { ...summary.info, time: { created: summary.info.time.created }, finish: undefined }, parts: [] },
    { ...summary, info: { ...summary.info, finish: undefined }, parts: [] },
    { ...summary, info: { ...summary.info, finish: "length" } },
    { ...summary, parts: [{ type: "reasoning", text: "Only reasoning" }] },
  ]) {
    const trace = [asked(), filled(), marker, incomplete]
    assert.equal(turnEnd(trace), trace)
    assert.equal(cutOffRecovery(trace, usage(trace), undefined, true), undefined)
    assert.equal(turnCompaction([wake(), ended(202027), marker, incomplete], usage([wake(), ended(202027), marker, incomplete], F1_CONTEXT), F1_POINT), undefined)
  }
})

test("main's status says when it ran out of output twice", () => {
  const roster = { main: { id: "nurel", output: OUTPUT }, specialists: [] }
  const status = (messages) => workflowStatus(roster, { sessionStatus: "idle", lastMessage: messages.at(-1).info, recent: messages.slice(-2), mainUsage: usage(messages) }).main
  assert.equal(agentStatusLabel(status([asked(), cut()])), "cut off (output limit: type continue)")
  const twice = status([nudge(), cut({ id: "msg_again", parentID: "msg_nudge" })])
  assert.equal(agentStatusLabel(twice), "cut off (out of output twice: ask for a smaller step)")
  assert.match(twice.detail, /^Main ran out of output twice while thinking \(16,384 tokens each time\)/)
  // A roster that asks for its room reads a cut short of the server's cap, near the context, as a full context.
  const room = { main: { id: "nurel", output: CONTEXT, cut: { room: true } }, specialists: [] }
  const full = workflowStatus(room, { sessionStatus: "idle", lastMessage: filled().info, recent: [asked(), filled()], mainUsage: usage([asked(), filled()]) }).main
  assert.equal(agentStatusLabel(full), "cut off (context full: compacting, then continuing)")
  // Well short of the context, with no output limit published: a limit its server keeps cut it.
  const short = workflowStatus(room, { sessionStatus: "idle", lastMessage: cut().info, recent: [asked(), cut()], mainUsage: usage([asked(), cut()]) }).main
  assert.equal(agentStatusLabel(short), "cut off (output limit: type continue)")
  assert.equal(short.detail, "The last reply was cut off after 16,384 output tokens by a limit its server keeps, well short of the context (33,111 of 524,288 tokens). Type continue to let the agent finish.")
  const shortTwice = [nudge(), cut({ id: "msg_again", parentID: "msg_nudge" })]
  const ranOut = workflowStatus(room, { sessionStatus: "idle", lastMessage: shortTwice.at(-1).info, recent: shortTwice, mainUsage: usage(shortTwice) }).main
  assert.equal(agentStatusLabel(ranOut), "cut off (out of output twice: ask for a smaller step)")
  assert.match(ranOut.detail, /^Main ran out of output twice while thinking \(16,384 tokens each time, at a limit its server keeps\)/)
  // Behind the runtime's compaction, filled twice in a row.
  const twiceFull = [nudge("msg_nudge", "ses_main", CONTEXT_NUDGE), filled({ id: "msg_again", parentID: "msg_nudge" }), ...compacted("again")]
  const reported = workflowStatus(room, { sessionStatus: "idle", lastMessage: twiceFull.at(-1).info, recent: twiceFull, mainUsage: usage(twiceFull) }).main
  assert.equal(agentStatusLabel(reported), "cut off (context full twice: ask for a smaller step)")
})

test("the plugin continues main's cut-off turn once, and never while the user writes or drafts, while it compacts or runs, or for an old turn", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-cut-off-")))
  removeLast(t, workspace)
  const sessions = {}
  const prompts = []
  const toasts = []
  const client = {
    session: {
      messages: async (request) => ({ data: sessions[request.path.id].messages.slice(-request.query.limit) }),
      get: async (request) => ({ data: { id: request.path.id, time: { ...(sessions[request.path.id].compacting ? { compacting: Date.now() } : {}) } } }),
      status: async () => ({ data: Object.fromEntries(Object.entries(sessions).filter(([, item]) => item.busy).map(([id]) => [id, { type: "busy" }])) }),
      promptAsync: async (request) => { prompts.push(request); return { data: true } },
    },
    tui: { showToast: async (request) => { toasts.push(request.body) } },
  }
  // nurel/small's context is what the live reply used (16,727 in, 16,384 out): full.
  const hooks = await cutOffPlugin({ directory: workspace, client }, { workspace, coordinator: "nurel",
    models: { "nurel/main": { context: CONTEXT, output: OUTPUT }, "nurel/small": { context: 33111, output: OUTPUT } } })
  // Runtime 1.4.3 and 1.19.3 both tell a plugin when a session goes idle, in either event.
  const idle = (sessionID) => Promise.all([hooks.event({ event: { type: "session.idle", properties: { sessionID } } }),
    hooks.event({ event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } } })])

  sessions.ses_main = { messages: [asked(), cut()] }
  await idle("ses_main")
  assert.equal(prompts.length, 1, "continued once for both idle events")
  assert.deepEqual(prompts[0], { path: { id: "ses_main" }, query: { directory: workspace }, body: { agent: "nurel", model: { providerID: "nurel", modelID: "main" },
    parts: [{ type: "text", text: CUT_OFF_NUDGE, synthetic: true }] } }, "a synthetic part, which is not the user's go-ahead for a pause")
  assert.equal(toasts.at(-1).variant, "info")
  await idle("ses_main")
  assert.equal(prompts.length, 1, "the same cut-off is never continued twice")
  sessions.ses_main.messages.push(nudge(), cut({ id: "msg_again", parentID: "msg_nudge" }))
  await idle("ses_main")
  assert.equal(prompts.length, 1, "a second cut-off in a row stops")
  assert.match(toasts.at(-1).message, /^Main ran out of output twice while thinking and did nothing; NurelCode continued it once and stopped there/)
  assert.equal(toasts.at(-1).variant, "error")

  const store = await teamStore(workspace)
  const cases = {
    ses_drafting: { setup: () => attachSession(store, "ses_drafting", true), toast: /Send your message to continue/ },
    ses_wrote: { setup: () => userWrote("ses_wrote", "msg_typed"), toast: /Send your message to continue/ },
    ses_compacting: { compacting: true },
    ses_busy: { busy: true },
    ses_old: { completed: Date.now() - 600000 },
  }
  for (const [id, item] of Object.entries(cases)) {
    await item.setup?.()
    sessions[id] = { compacting: item.compacting, busy: item.busy, messages: [asked("msg_user", id),
      cut({ id: `msg_cut_${id}`, session: id, ...(item.completed ? { time: { created: item.completed - 1000, completed: item.completed } } : {}), ...(item.modelID ? { modelID: item.modelID } : {}) })] }
    await idle(id)
    assert.equal(prompts.length, 1, id)
    if (item.toast) assert.match(toasts.at(-1).message, item.toast, id)
  }
  // A reply that filled the context is continued with the context advice: the runtime compacts first.
  sessions.ses_full = { messages: [asked("msg_user", "ses_full"), cut({ id: "msg_cut_full", session: "ses_full", modelID: "small" })] }
  await idle("ses_full")
  assert.equal(prompts.length, 2)
  assert.deepEqual(prompts[1].body.parts, [{ type: "text", text: CONTEXT_NUDGE, synthetic: true }])
  assert.match(toasts.at(-1).message, /filled the context\. NurelCode continued it once on the compacted session\.$/)
  prompts.pop()
  // A turn of the user's own session that was not main's (a helper's child session) is never touched.
  sessions.ses_child = { messages: [asked("msg_user", "ses_child"), cut({ id: "msg_cut_child", session: "ses_child", agent: "code-review" })] }
  await idle("ses_child")
  assert.equal(prompts.length, 1)
  // The same stall in another main session still continues: each refusal above was its own.
  sessions.ses_other = { messages: [asked("msg_user", "ses_other"), cut({ id: "msg_cut_other", session: "ses_other" })] }
  await idle("ses_other")
  assert.deepEqual(prompts.map((prompt) => prompt.path.id), ["ses_main", "ses_other"])
})

// The live failure: the runtime compacts a reply that filled the context as it ends and would add a
// generic continue of its own, after every such reply. NurelCode holds that back and continues once.
test("after the runtime compacts a full reply, its own continue is held back for NurelCode's one continue, and a second in a row is reported", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-cut-compacted-")))
  removeLast(t, workspace)
  const prompts = []
  const toasts = []
  const messages = [asked(), filled(), ...compacted("first")]
  const client = {
    session: { messages: async (request) => ({ data: messages.slice(-request.query.limit) }), get: async () => ({ data: { id: "ses_main", time: {} } }),
      status: async () => ({ data: {} }), promptAsync: async (request) => { prompts.push(request); return { data: true } } },
    tui: { showToast: async (request) => { toasts.push(request.body) } },
  }
  const hooks = await cutOffPlugin({ directory: workspace, client }, { workspace, coordinator: "nurel", models: { "nurel/main": { context: CONTEXT, room: true } } })
  const resumes = async (sessionID = "ses_main") => {
    const output = { enabled: true }
    await hooks["experimental.compaction.autocontinue"]({ sessionID, agent: "nurel", message: messages.at(-2).info, overflow: false }, output)
    return output.enabled
  }
  const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_main" } } })
  assert.equal(await resumes(), false, "the runtime adds no continue of its own")
  await idle()
  assert.deepEqual(prompts.map((prompt) => prompt.body.parts), [[{ type: "text", text: CONTEXT_NUDGE, synthetic: true }]])
  assert.match(toasts.at(-1).message, /^Main's reply filled the context\. NurelCode continued it once on the compacted session\.$/)
  await idle()
  assert.equal(prompts.length, 1, "the same full reply is never continued twice")
  messages.push(nudge("msg_nudge", "ses_main", CONTEXT_NUDGE), filled({ id: "msg_again", parentID: "msg_nudge" }), ...compacted("again"))
  assert.equal(await resumes(), false, "nor after the second")
  await idle()
  assert.equal(prompts.length, 1, "a second full reply in a row stops")
  assert.match(toasts.at(-1).message, /^Main filled the context twice in a row; NurelCode compacted and continued it once and stopped there/)
  // A compaction after a step NurelCode leaves alone, or in another agent's session, keeps the runtime's continue.
  messages.push(asked("msg_later"), { info: { ...cut({ id: "msg_step", parentID: "msg_later" }).info, finish: "tool-calls" }, parts: [{ type: "tool", tool: "write", state: { status: "completed" } }] },
    ...compacted("step"))
  assert.equal(await resumes(), true)
  messages.push(asked("msg_coder"), cut({ id: "msg_coder_cut", parentID: "msg_coder", agent: "coder" }), ...compacted("coder"))
  assert.equal(await resumes(), true)
})

// The wrong wording this fixes: a model with no published output limit, its reply cut by its server
// well short of the context, was told its context filled and was compacted, which never happened.
test("a reply its server cut well short of the context, on a model with no published output limit, gets the output advice", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-cut-server-")))
  removeLast(t, workspace)
  const prompts = []
  const toasts = []
  const messages = [asked(), cut()]
  const client = {
    session: { messages: async (request) => ({ data: messages.slice(-request.query.limit) }), get: async () => ({ data: { id: "ses_main", time: {} } }),
      status: async () => ({ data: {} }), promptAsync: async (request) => { prompts.push(request); return { data: true } } },
    tui: { showToast: async (request) => { toasts.push(request.body) } },
  }
  const hooks = await cutOffPlugin({ directory: workspace, client }, { workspace, coordinator: "nurel", models: { "nurel/main": { context: CONTEXT, room: true } } })
  const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_main" } } })
  await idle()
  assert.deepEqual(prompts.map((prompt) => prompt.body.parts), [[{ type: "text", text: CUT_OFF_NUDGE, synthetic: true }]])
  assert.equal(toasts.at(-1).message, "Main's reply hit its output limit while still thinking. NurelCode continued it once.")
  messages.push(nudge(), cut({ id: "msg_again", parentID: "msg_nudge" }))
  await idle()
  assert.equal(prompts.length, 1, "a second cut-off in a row stops")
  assert.equal(toasts.at(-1).message, "Main ran out of output twice while thinking and did nothing; NurelCode continued it once and stopped there. Ask for a smaller first step, or raise the output limit its server keeps.")
  assert.ok(toasts.every((toast) => !/context/.test(toast.message)), "nothing says the context filled or was compacted")
})

test("without automatic compaction the plugin leaves a full context to /compact", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-cut-manual-")))
  removeLast(t, workspace)
  const prompts = []
  const messages = [asked(), cut()]
  const client = {
    session: { messages: async (request) => ({ data: messages.slice(-request.query.limit) }), get: async () => ({ data: { id: "ses_main", time: {} } }),
      status: async () => ({ data: {} }), promptAsync: async (request) => { prompts.push(request); return { data: true } } },
    tui: { showToast: async () => {} },
  }
  const hooks = await cutOffPlugin({ directory: workspace, client }, { workspace, coordinator: "nurel", autoCompaction: false, models: { "nurel/main": { context: 33111, output: OUTPUT } } })
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_main" } } })
  assert.deepEqual(prompts, [])
})

const F1_CONTEXT = 262144
const F1_POINT = 157286
const wake = (id = "msg_wake", session = "ses_main") => ({
  info: { id, sessionID: session, role: "user", time: { created: Date.now() - 45000 }, agent: "nurel", model: { providerID: "nurel", modelID: "main" } },
  parts: [{ id: `prt_${id}`, type: "text", synthetic: true, text: "[Team] Urgent mail from coordinator. Read it with workflow_inbox and act on it." }],
})
const ended = (used, { id = "msg_stop", parentID = "msg_wake", session = "ses_main", ...info } = {}) => ({
  info: { id, sessionID: session, parentID, role: "assistant", mode: "nurel", agent: "nurel", path: { cwd: "/project", root: "/" }, cost: 0,
    tokens: { total: used, input: used - 2048 - 623, output: 489, reasoning: 134, cache: { write: 0, read: 2048 } }, providerID: "nurel", modelID: "main",
    time: { created: Date.now() - 40000, completed: Date.now() - 50 }, finish: "stop", ...info },
  parts: [{ type: "step-start" }, { type: "text", text: "Stopping — context is at 96% and one more result would cut me off mid-decision." }, { type: "step-finish", reason: "stop" }],
})
const toolStep = (used, id, parentID) => ({ ...ended(used, { id, parentID, finish: "tool-calls" }),
  parts: [{ type: "tool", tool: "workflow_inbox", state: { status: "completed", output: "{}" } }] })
const point = (messages, at = F1_POINT) => turnCompaction(messages, usage(messages, F1_CONTEXT), at)

test("a turn main ended itself past the point is compacted between turns, then continued once; a continue answered past the point again is reported", () => {
  assert.equal(point([wake(), ended(202027)]), "compact", "the live stop")
  assert.equal(point([wake(), ended(150000)]), undefined, "short of the point the turn simply ended")
  assert.equal(point([wake(), ended(202027)], null), undefined, "a model with no point: unknown context, or automatic compaction off")
  assert.equal(point([wake(), toolStep(202027, "msg_step", "msg_wake")]), undefined, "a step is not the end of a turn")
  assert.equal(point([wake(), { ...ended(202027), info: { ...ended(202027).info, finish: "length" } }]), undefined, "a cut-off reply is the cut-off recovery's")
  const live = [wake(), ended(202027), ...compacted("first")]
  assert.equal(point(live), "continue", "compacted after it")
  // The continue's first reply already past the point: the summary left no room, or main stopped again at once.
  const again = [nudge("msg_nudge", "ses_main", COMPACTED_NUDGE), ended(170000, { id: "msg_again", parentID: "msg_nudge" })]
  assert.equal(point(again), "report")
  assert.equal(point([...again, ...compacted("again")]), "report")
  const roomless = [nudge("msg_nudge", "ses_main", COMPACTED_NUDGE), toolStep(160000, "msg_first", "msg_nudge"), ended(170000, { id: "msg_again", parentID: "msg_nudge" })]
  assert.equal(point(roomless), "report")
  // A continue that found room and did a turn's work before ending past the point again is a new turn to compact.
  const worked = [nudge("msg_nudge", "ses_main", COMPACTED_NUDGE), toolStep(40000, "msg_first", "msg_nudge"), ended(170000, { id: "msg_again", parentID: "msg_nudge" })]
  assert.equal(point(worked), "compact")
  // A wake between the continue and the stop makes it that wake's turn.
  assert.equal(point([nudge("msg_nudge", "ses_main", COMPACTED_NUDGE), ended(170000, { id: "msg_first", parentID: "msg_nudge" }), wake("msg_wake_2"), ended(171000, { id: "msg_again", parentID: "msg_wake_2" })]), "compact")
})

test("the plugin compacts main's turn that ended past the point, with the runtime's own summary, and continues it once on the compacted session", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-turn-compaction-")))
  removeLast(t, workspace)
  const sessions = { ses_main: { messages: [wake(), ended(202027)] } }
  const prompts = []
  const summaries = []
  const toasts = []
  const client = {
    session: {
      messages: async (request) => ({ data: sessions[request.path.id].messages.slice(-request.query.limit) }),
      get: async (request) => ({ data: { id: request.path.id, time: {} } }),
      status: async () => ({ data: {} }),
      promptAsync: async (request) => { prompts.push(request); return { data: true } },
      summarize: async (request) => { summaries.push(request); return { data: true } },
    },
    tui: { showToast: async (request) => { toasts.push(request.body) } },
  }
  const hooks = await cutOffPlugin({ directory: workspace, client }, { workspace, coordinator: "nurel", models: { "nurel/main": { context: F1_CONTEXT, room: true, compactAt: F1_POINT } } })
  const idle = (sessionID = "ses_main") => Promise.all([hooks.event({ event: { type: "session.idle", properties: { sessionID } } }),
    hooks.event({ event: { type: "session.status", properties: { sessionID, status: { type: "idle" } } } })])
  const resumes = async (sessionID = "ses_main") => {
    const output = { enabled: true }
    await hooks["experimental.compaction.autocontinue"]({ sessionID, agent: "nurel", message: sessions[sessionID].messages.at(-2).info, overflow: false }, output)
    return output.enabled
  }

  await idle()
  assert.deepEqual(summaries, [{ path: { id: "ses_main" }, query: { directory: workspace }, body: { providerID: "nurel", modelID: "main", auto: true } }],
    "compacted once for both idle events, marked automatic")
  assert.deepEqual(prompts, [], "nothing is sent before the summary")
  assert.equal(toasts.at(-1).message, "Main's turn ended with its context nearly full (77% full); NurelCode is compacting it so the next turn has room.")
  await idle()
  assert.equal(summaries.length, 1, "the same turn is compacted once")

  sessions.ses_main.messages.push(...compacted("first"))
  assert.equal(await resumes(), false, "the runtime adds no continue of its own")
  await idle()
  assert.deepEqual(prompts.map((prompt) => prompt.body), [{ agent: "nurel", model: { providerID: "nurel", modelID: "main" }, parts: [{ type: "text", text: COMPACTED_NUDGE, synthetic: true }] }])
  assert.equal(toasts.at(-1).message, "NurelCode compacted main's context and continued its turn once.")
  await idle()
  assert.equal(prompts.length, 1, "continued once")

  // Main answers the continue by stopping past the point at once: reported, not compacted and continued again.
  sessions.ses_main.messages.push(nudge("msg_nudge", "ses_main", COMPACTED_NUDGE), ended(170000, { id: "msg_again", parentID: "msg_nudge" }))
  await idle()
  assert.equal(summaries.length, 1)
  assert.equal(prompts.length, 1)
  assert.equal(toasts.at(-1).variant, "error")
  assert.equal(toasts.at(-1).message, "Main's context was still nearly full after NurelCode compacted it and continued it once, so NurelCode stopped there. Ask for a smaller next step, or start a new session.")

  // Short of the point, the turn simply ended; a user writing or drafting keeps the session as it is.
  sessions.ses_short = { messages: [wake("msg_wake", "ses_short"), ended(150000, { id: "msg_stop_short", session: "ses_short" })] }
  await idle("ses_short")
  userWrote("ses_wrote", "msg_typed")
  await attachSession(await teamStore(workspace), "ses_drafting", true)
  for (const id of ["ses_wrote", "ses_drafting"]) {
    sessions[id] = { messages: [wake("msg_wake", id), ended(202027, { id: `msg_stop_${id}`, session: id })] }
    await idle(id)
  }
  assert.equal(summaries.length, 1)
  assert.equal(prompts.length, 1)
  assert.match(toasts.at(-1).message, /^Main's context was still nearly full/, "nothing said for them")

  // A compaction the runtime ran mid-turn, after a step, keeps its own continue.
  sessions.ses_step = { messages: [wake("msg_wake", "ses_step"), toolStep(210000, "msg_step", "msg_wake"), ...compacted("step", "ses_step")] }
  assert.equal(await resumes("ses_step"), true)
  // So does one it ran by itself as a finished reply ended past its own point (209,715): NurelCode
  // continues only the compactions it asked for.
  sessions.ses_native = { messages: [wake("msg_wake", "ses_native"), ended(212000, { id: "msg_stop_native", session: "ses_native" }), ...compacted("native", "ses_native")] }
  assert.equal(await resumes("ses_native"), true)
  await idle("ses_native")
  assert.equal(prompts.length, 1)
  assert.equal(summaries.length, 1)
  // A summary the runtime would not start is said, and the runtime still compacts the session once it fills.
  client.session.summarize = async () => ({ error: { name: "BadRequest" } })
  sessions.ses_refused = { messages: [wake("msg_wake", "ses_refused"), ended(202027, { id: "msg_stop_refused", session: "ses_refused" })] }
  await idle("ses_refused")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(toasts.at(-1).message, "NurelCode could not compact main's context now; it is compacted once it fills.")
})

test("failed automatic compaction retries once on a fresh marker, then reports without a compacted note if the retry also fails", async (t) => {
  const [m1, s1] = compacted("fail1")
  const failed1 = { ...s1, info: { ...s1.info, finish: undefined, error: { name: "UnknownError", data: { message: "no visible summary text" } } }, parts: [] }
  const [m2, s2] = compacted("fail2")
  const failed2 = { ...s2, info: { ...s2.info, finish: undefined, error: { name: "UnknownError", data: { message: "no visible summary text" } } }, parts: [] }
  const uncompleted = { ...s1, info: { ...s1.info, finish: undefined, time: { created: s1.info.time.created } }, parts: [] }

  assert.equal(failedCompaction([wake(), ended(202027), m1, uncompleted]), undefined, "premature idle before error/completed triggers nothing")
  assert.equal(failedCompaction([wake(), ended(202027), m1, failed1]), "retry")
  assert.equal(failedCompaction([wake(), ended(202027), m1, failed1, m2, failed2]), "report")
  assert.equal(failedCompaction([wake(), ended(202027), { ...m1, parts: [{ ...m1.parts[0], auto: false }] }, failed1]), undefined, "manual compaction is not retried automatically")

  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-compaction-retry-")))
  removeLast(t, workspace)
  const sessions = { ses_main: { messages: [wake(), ended(202027), m1, uncompleted] } }
  const prompts = []
  const summaries = []
  const toasts = []
  const client = {
    session: {
      messages: async (request) => ({ data: sessions[request.path.id].messages.slice(-request.query.limit) }),
      get: async (request) => ({ data: { id: request.path.id, time: {} } }),
      status: async () => ({ data: {} }),
      promptAsync: async (request) => { prompts.push(request); return { data: true } },
      summarize: async (request) => { summaries.push(request); return { data: true } },
    },
    tui: { showToast: async (request) => { toasts.push(request.body) } },
  }
  const hooks = await cutOffPlugin({ directory: workspace, client }, { workspace, coordinator: "nurel", compactionRetryMs: 0,
    models: { "nurel/main": { context: F1_CONTEXT, room: true, compactAt: F1_POINT } } })
  const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_main" } } })

  // Premature idle before error/completed is persisted does nothing and posts no compacted note.
  await idle()
  assert.equal(prompts.length, 0)
  assert.equal(summaries.length, 0)

  // First terminal failure triggers one summarizeSession retry on a fresh marker, no compacted note.
  sessions.ses_main.messages = [wake(), ended(202027), m1, failed1]
  await idle()
  assert.equal(prompts.length, 0)
  assert.equal(summaries.length, 1)
  assert.deepEqual(summaries[0].body, { providerID: "nurel", modelID: "main", auto: true })
  assert.match(toasts.at(-1).message, /retrying it once on a fresh marker/)
  await idle()
  assert.equal(summaries.length, 1, "same failed summary is retried at most once")

  // Second consecutive failure reports plainly and stops retrying.
  sessions.ses_main.messages.push(m2, failed2)
  await idle()
  assert.equal(prompts.length, 0)
  assert.equal(summaries.length, 1)
  assert.equal(toasts.at(-1).variant, "warning")
  assert.match(toasts.at(-1).message, /compaction failed twice; the session continues uncompacted/)
  await hooks.dispose()

  // turnEnd() strips failed compaction pairs only when followed by a completed automatic compaction,
  // so a successful harness retry continues identically to a first-time compaction.
  const base = [wake(), ended(202027)]
  const [m3, s3] = compacted("ok")
  assert.deepEqual(turnEnd([...base, m1, failed1, m3, s3]), base, "single failed pair before succeeded compaction stripped")
  assert.deepEqual(turnEnd([...base, m1, failed1, m2, failed2, m3, s3]), base, "multiple failed pairs stripped")
  const failedOnly = [...base, m1, failed1]
  assert.equal(turnEnd(failedOnly), failedOnly, "failed pair alone is never treated as compacted")
  const doubleFailed = [...base, m1, failed1, m2, failed2]
  assert.equal(turnEnd(doubleFailed), doubleFailed, "two failed pairs without a succeeded compaction stay unstripped")
  const unfailedPair = [...base, m1, uncompleted, m3, s3]
  assert.deepEqual(turnEnd(unfailedPair), [...base, m1, uncompleted], "incomplete non-error summary is not stripped")
  assert.equal(turnCompaction([...base, m1, failed1, m3, s3], usage([...base, m1, failed1, m3, s3], F1_CONTEXT), F1_POINT), "continue")
  assert.equal(turnCompaction(failedOnly, usage(failedOnly, F1_CONTEXT), F1_POINT), undefined)

  // End-to-end plugin pass after a successful harness retry: runtime's bare continuation is suppressed
  // and exactly one COMPACTED_NUDGE is sent.
  const retrySessions = { ses_retry: { messages: [wake("msg_w", "ses_retry"), ended(202027, { id: "msg_r", session: "ses_retry" })] } }
  const retryPrompts = []
  const retrySummaries = []
  const retryClient = {
    session: {
      messages: async (request) => ({ data: retrySessions[request.path.id].messages.slice(-request.query.limit) }),
      get: async (request) => ({ data: { id: request.path.id, time: {} } }),
      status: async () => ({ data: {} }),
      promptAsync: async (request) => { retryPrompts.push(request); return { data: true } },
      summarize: async (request) => { retrySummaries.push(request); return { data: true } },
    },
    tui: { showToast: async () => {} },
  }
  const retryHooks = await cutOffPlugin({ directory: workspace, client: retryClient }, { workspace, coordinator: "nurel", compactionRetryMs: 0,
    models: { "nurel/main": { context: F1_CONTEXT, room: true, compactAt: F1_POINT } } })
  const retryIdle = () => retryHooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_retry" } } })
  await retryIdle()
  assert.equal(retrySummaries.length, 1, "initial turn compaction requested")
  const [rm1, rs1] = compacted("rf1", "ses_retry")
  const rFailed = { ...rs1, info: { ...rs1.info, finish: undefined, error: { name: "UnknownError", data: { message: "no visible summary text" } } }, parts: [] }
  retrySessions.ses_retry.messages.push(rm1, rFailed)
  await retryIdle()
  assert.equal(retrySummaries.length, 2, "harness retry requested on fresh marker")
  assert.equal(retryPrompts.length, 0, "no compacted note after failed compaction")
  const [rm2, rs2] = compacted("rok", "ses_retry")
  retrySessions.ses_retry.messages.push(rm2, rs2)
  const out = { enabled: true }
  await retryHooks["experimental.compaction.autocontinue"]({ sessionID: "ses_retry", agent: "nurel", message: rm2.info, overflow: false }, out)
  assert.equal(out.enabled, false, "runtime bare continuation suppressed after harness retry succeeds")
  await retryIdle()
  assert.equal(retryPrompts.length, 1, "exactly one COMPACTED_NUDGE sent")
  assert.equal(retryPrompts[0].body.parts[0].text, COMPACTED_NUDGE)
  await retryHooks.dispose()
})

// The audit's case: a 32,768-token main whose new session's prompt alone (29,721 tokens) is past where
// the runtime compacts it: each summary's continue was compacted again at its first step, a summary per step.
test("a runtime compaction on the first step after a summary stops the turn instead of compacting it at every step", async (t) => {
  const SMALL_POINT = 19660
  const looping = [wake(), toolStep(26000, "msg_first", "msg_wake"), ...compaction(), toolStep(26000, "msg_again", "msg_continue"), ...compacted("again")]
  assert.equal(repeatedCompaction(looping, SMALL_POINT), 26000 - 623, "the continue's first step was already past the point: no room was made")
  assert.equal(repeatedCompaction(looping, undefined), 26000 - 623, "where the point is unknown, the repetition alone")
  assert.equal(repeatedCompaction([wake(), toolStep(26000, "msg_first", "msg_wake"), ...compaction(), toolStep(9000, "msg_again", "msg_continue"), ...compacted("again")], SMALL_POINT), undefined,
    "a summary that made room: that step compacted for its own output")
  assert.equal(repeatedCompaction([...compaction(), toolStep(9000, "msg_one", "msg_continue"), toolStep(26000, "msg_two", "msg_continue"), ...compacted("again")], SMALL_POINT), undefined,
    "work between the two compactions")
  assert.equal(repeatedCompaction([...compaction(), toolStep(26000, "msg_again", "msg_continue")], SMALL_POINT), undefined, "no compaction after it")
  assert.equal(repeatedCompaction([wake(), ended(30000), ...compacted("first"), nudge("msg_nudge", "ses_main", COMPACTED_NUDGE), toolStep(26000, "msg_again", "msg_nudge"), ...compacted("again")], SMALL_POINT),
    26000 - 623, "after NurelCode's own continue as well")

  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-repeated-compaction-")))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const sessions = { ses_main: looping, ses_room: [wake(), toolStep(26000, "msg_first", "msg_wake"), ...compaction(), toolStep(9000, "msg_again", "msg_continue"), ...compacted("again")] }
  const toasts = []
  const client = {
    session: { messages: async (request) => ({ data: sessions[request.path.id].slice(-request.query.limit) }), get: async (request) => ({ data: { id: request.path.id, time: {} } }),
      status: async () => ({ data: {} }), promptAsync: async () => ({ data: true }) },
    tui: { showToast: async (request) => { toasts.push(request.body) } },
  }
  const hooks = await cutOffPlugin({ directory: workspace, client }, { workspace, coordinator: "nurel", models: { "nurel/main": { context: 32768, room: true, compactAt: SMALL_POINT } } })
  const resumes = async (sessionID) => {
    const output = { enabled: true }
    await hooks["experimental.compaction.autocontinue"]({ sessionID, agent: "nurel", message: sessions[sessionID].at(-2).info, overflow: true }, output)
    return output.enabled
  }
  assert.equal(await resumes("ses_main"), false, "the runtime does not continue into another compaction")
  assert.equal(toasts.length, 1)
  assert.equal(toasts[0].variant, "error")
  assert.equal(toasts[0].message, "Main's context on nurel/main was still nearly full right after a summary (its prompt alone 25,377 tokens), so NurelCode stopped the turn instead of compacting it again at every step. Start a new session, or choose a model with a larger context with /models.")
  assert.equal(await resumes("ses_main"), false)
  assert.equal(toasts.length, 1, "said once")
  assert.equal(await resumes("ses_room"), true, "a summary that made room keeps the runtime's continue")
})

test("main's status says when its context stayed full after NurelCode compacted and continued it", () => {
  const roster = { main: { id: "nurel", output: F1_CONTEXT, cut: { room: true }, compactAt: F1_POINT }, specialists: [] }
  const status = (messages) => workflowStatus(roster, { sessionStatus: "idle", lastMessage: messages.at(-1).info, recent: messages.slice(-6), mainUsage: usage(messages, F1_CONTEXT) }).main
  assert.equal(status([wake(), ended(202027)]).status, "idle", "compacting between turns is no cut-off")
  const again = status([nudge("msg_nudge", "ses_main", COMPACTED_NUDGE), ended(170000, { id: "msg_again", parentID: "msg_nudge" })])
  assert.equal(agentStatusLabel(again), "cut off (context full twice: ask for a smaller step)")
  assert.equal(again.detail, "Main's context was still nearly full (170,000 of 262,144 tokens) after NurelCode compacted it and continued it once, so NurelCode stopped there. Ask for a smaller next step, or start a new session.")
})

// A run's process ends at the runtime's first idle, before a read could finish: the plugin notes each
// of main's replies in the run's session as it completes, from its events alone, for the launcher.
test("in a run the plugin notes how main's replies end, for its launcher to continue the turn", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-cut-run-")))
  const file = path.join(workspace, "outcome.jsonl")
  const previous = process.env[RUN_OUTCOME_VARIABLE]
  process.env[RUN_OUTCOME_VARIABLE] = file
  t.after(() => {
    if (previous === undefined) delete process.env[RUN_OUTCOME_VARIABLE]
    if (previous !== undefined) process.env[RUN_OUTCOME_VARIABLE] = previous
    return rm(workspace, { recursive: true, force: true })
  })
  const prompts = []
  const client = { session: { promptAsync: async (request) => { prompts.push(request); return { data: true } } }, tui: { showToast: async () => {} } }
  const hooks = await cutOffPlugin({ directory: workspace, client }, { workspace, coordinator: "nurel",
    models: { "nurel/main": { context: CONTEXT, output: OUTPUT }, "nurel/room": { context: CONTEXT, room: true } } })
  const updated = (info) => hooks.event({ event: { type: "message.updated", properties: { info } } })
  const part = (part) => hooks.event({ event: { type: "message.part.updated", properties: { part } } })
  await hooks["chat.message"]({ sessionID: "ses_run", agent: "nurel" }, { message: { id: "msg_user", sessionID: "ses_run" }, parts: [] })
  // Another session's reply (a council member forked from main) is not the run's.
  await updated(cut({ id: "msg_elsewhere", session: "ses_fork" }).info)
  await part({ id: "prt_r", messageID: "msg_cut", sessionID: "ses_run", type: "reasoning", text: "Planning" })
  await updated({ ...cut({ session: "ses_run" }).info, time: { created: Date.now() - 1000 } })
  await updated(cut({ session: "ses_run" }).info)
  await part({ id: "prt_t", messageID: "msg_tool", sessionID: "ses_run", type: "tool", tool: "write", state: { status: "error" } })
  await updated(cut({ id: "msg_tool", session: "ses_run" }).info)
  // The runtime updates a completed reply again (its cost, its summary): its parts were read with the
  // first, and it is no stalled reply now for want of them.
  await updated(cut({ id: "msg_tool", session: "ses_run" }).info)
  await updated(cut({ id: "msg_room", session: "ses_run", modelID: "room" }).info)
  await updated(filled({ id: "msg_room_full", session: "ses_run", modelID: "room" }).info)
  // The runtime compacting the run's session after a reply to continue adds no continue of its own:
  // the run ends there, for the launcher's continue.
  const resumes = async (sessionID) => {
    const output = { enabled: true }
    await hooks["experimental.compaction.autocontinue"]({ sessionID, agent: "nurel", overflow: false }, output)
    return output.enabled
  }
  assert.deepEqual([await resumes("ses_run"), await resumes("ses_fork")], [false, true])
  // A reply the thinking watchdog reported is noted as stopped, for the launcher to end the run on.
  await updated({ ...cut({ id: "msg_watch", session: "ses_run" }).info, finish: undefined, error: { name: "UnknownError", data: { message: `${THINKING_ERROR} It reached about 4,200 tokens.` } } })
  // A reply a model outage ended is noted as one, for the launcher to continue once the model serves.
  await updated({ ...cut({ id: "msg_outage", session: "ses_run" }).info, finish: undefined, error: { name: "APIError", data: { message: "NurelCode: the request reached a model behind the nurel gateway and failed there (upstream_error); no reply came back, so no tool of it ran." } } })
  await updated(cut({ id: "msg_done", session: "ses_run", finish: "stop" }).info)
  assert.equal(await resumes("ses_run"), true)
  const notes = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.deepEqual(notes.map((note) => [note.messageID, note.finish, note.cut ?? null, note.continue]), [
    ["msg_cut", "length", "output", true], ["msg_tool", "length", "output", false], ["msg_room", "length", "output", true], ["msg_room_full", "length", "context", true],
    ["msg_watch", null, null, false], ["msg_outage", null, null, false], ["msg_done", "stop", null, false]])
  assert.deepEqual(notes.filter((note) => note.stopped).map((note) => [note.messageID, note.stopped]), [["msg_watch", "thinking"]])
  assert.deepEqual(notes.filter((note) => note.outage).map((note) => [note.messageID, note.outage]), [["msg_outage", { kind: "engine", code: "upstream_error" }]])
  assert.deepEqual(notes[0].tokens, cut().info.tokens)
  assert.deepEqual([notes[0].sessionID, notes[0].agent, notes[0].providerID, notes[0].modelID], ["ses_run", "nurel", "nurel", "main"])
  await hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_run" } } })
  assert.deepEqual(prompts, [], "the launcher continues a run's turn, never the run's own process")
})

for (const [index, changed] of ["a new user message", "a user message whose next turn already began", "a new unsent draft", "Instance disposal"].entries()) {
  test(`a cut-off recovery waiting on session reads yields to ${changed}`, { timeout: 5000 }, async (t) => {
    const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-cut-race-")))
    removeLast(t, workspace)
    const sessionID = `ses_cut_race_${index}`
    const store = await teamStore(workspace)
    const messages = [asked("msg_user", sessionID), cut({ session: sessionID })]
    const entered = Promise.withResolvers()
    const status = Promise.withResolvers()
    t.after(() => status.resolve({ data: {} }))
    const prompts = []
    const toasts = []
    const client = {
      session: {
        messages: async (request) => ({ data: messages.slice(-request.query.limit) }),
        get: async () => ({ data: { id: sessionID, time: {} } }),
        status: () => { entered.resolve(); return status.promise },
        promptAsync: async (request) => { prompts.push(request); return { data: true } },
      },
      tui: { showToast: async (request) => { toasts.push(request.body) } },
    }
    const hooks = await cutOffPlugin({ directory: workspace, client }, { workspace, coordinator: "nurel",
      models: { "nurel/main": { context: CONTEXT, output: OUTPUT } } })
    const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID } } })
    const recovery = idle()
    await entered.promise
    if (index < 2) {
      userWrote(sessionID, "msg_new")
      if (index === 1) turnStarted(sessionID, "msg_new")
    }
    if (index === 2) await attachSession(store, sessionID, true)
    if (index === 3) {
      if (CAPABILITIES.disposeHook) await hooks.dispose?.()
      if (CAPABILITIES.disposedEvent) await hooks.event({ event: { type: EVENTS.disposed, properties: { directory: workspace } } })
    }
    status.resolve({ data: {} })
    await recovery
    assert.equal(prompts.length, 0, "an earlier idle snapshot cannot overrule a later user or lifecycle event")
    if (index === 3) {
      assert.deepEqual(toasts, [], "a disposed plugin produces no late UI output")
      messages.splice(0, messages.length, asked("msg_later", sessionID), cut({ id: "msg_later_cut", parentID: "msg_later", session: sessionID }))
      await idle()
      assert.equal(prompts.length, 0, "later idle events do not revive a disposed plugin")
    }
  })
}

const OUTAGE_ERRORS = {
  broken: { name: "UnknownError", data: { message: "NurelCode: the answer from the nurel gateway broke off while the model was answering; that reply is lost, and a tool call it had not finished was not run." } },
  engine: { name: "APIError", data: { message: "NurelCode: the request reached a model behind the nurel gateway and failed there (upstream_error); no reply came back, so no tool of it ran.", statusCode: 400 } },
}
const lostReply = (id, parentID, error, session = "ses_main") => ({
  info: { id, sessionID: session, parentID, role: "assistant", mode: "nurel", agent: "nurel", providerID: "nurel", modelID: "main", error,
    time: { created: Date.now() - 2000, completed: Date.now() - 100 } },
  parts: [{ type: "step-start" }, { type: "reasoning", text: "(the props' (the hangar's (the massing (" },
    ...(error === OUTAGE_ERRORS.broken ? [{ type: "tool", tool: "edit", callID: "call_edit", state: { status: "completed", input: { filePath: "src/hangar.js" }, output: "Edit applied", time: { start: 1, end: 2 } } }] : [])],
})

test("main's turn a model outage ended goes on by itself: one synthetic continue, sent again for each try, whose request waits for the model while the chat and status line say so", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-cut-outage-")))
  removeLast(t, workspace)
  const registry = path.join(workspace, "workflow.json")
  await saveRegistry(registry, { version: 1, main: "nurel/main", specialists: {}, providers: { nurel: { kind: "nurel", baseURL: "http://gateway.invalid/v1", apiKeyEnv: "NUREL_CONNECT_KEY",
    models: { main: { id: "@main", tools: true, gateway: { role: "main", serves: "flashnext", state: "ready", streams: 1 } } } } } })
  const sessions = {}
  const prompts = []
  const toasts = []
  const client = {
    session: {
      messages: async (request) => ({ data: sessions[request.path.id].messages.slice(-request.query.limit) }),
      get: async (request) => ({ data: { id: request.path.id, time: {} } }),
      status: async () => ({ data: {} }),
      promptAsync: async (request) => { prompts.push(request); return { data: true } },
    },
    tui: { showToast: async (request) => { toasts.push(request.body) } },
  }
  const hooks = await cutOffPlugin({ directory: workspace, client }, { workspace, registry, coordinator: "nurel", models: { "nurel/main": { context: CONTEXT, output: OUTPUT } } })
  const idle = (sessionID) => hooks.event({ event: { type: "session.idle", properties: { sessionID } } })
  t.after(() => ["ses_main", "ses_wrote", "ses_drafting"].forEach(outageCleared))

  sessions.ses_main = { messages: [asked(), lostReply("msg_lost", "msg_user", OUTAGE_ERRORS.broken)] }
  await idle("ses_main")
  assert.equal(prompts.length, 1, "continued at once, with no message from the user")
  assert.deepEqual(prompts[0].body, { agent: "nurel", model: { providerID: "nurel", modelID: "main" }, parts: [{ type: "text", text: OUTAGE_CONTINUE, synthetic: true }] })
  assert.equal(toasts.at(-1).message, "Retrying main's reply in 5 s · Esc stops. flashnext: the answer broke off; sooner if it serves again.")
  // The continue's request waits for the model (src/team-plugin.js hold) until the time this wait gives.
  assert.deepEqual([outageWait("ses_main").tries, outageWait("ses_main").model.name], [1, "flashnext"])
  assert.match(takeOutageNote("ses_main"), /these tool calls had already run: edit src\/hangar\.js\./, "the edit the lost reply ran is named to main's model")

  // While it waits, main's status line says what it waits for, and since when.
  const roster = { main: { id: "nurel", model: "flashnext", output: OUTPUT }, specialists: [] }
  const continued = { info: { id: "msg_outage", sessionID: "ses_main", role: "user", time: { created: Date.now() - 50 }, agent: "nurel", model: { providerID: "nurel", modelID: "main" } },
    parts: [{ id: "prt_outage", type: "text", text: OUTAGE_CONTINUE, synthetic: true }] }
  const waiting = { info: { id: "msg_waiting", sessionID: "ses_main", parentID: "msg_outage", role: "assistant", agent: "nurel", providerID: "nurel", modelID: "main", time: { created: Date.now() } }, parts: [{ type: "step-start" }] }
  const recent = [asked(), lostReply("msg_lost", "msg_user", OUTAGE_ERRORS.broken), continued, waiting]
  const since = new Date(recent[1].info.time.created).toTimeString().slice(0, 5)
  const shown = workflowStatus(roster, { sessionStatus: "busy", lastMessage: waiting.info, recent }).main
  assert.equal(agentStatusLabel(shown), `waiting for flashnext (failing since ${since})`)
  assert.match(shown.detail, /Press Esc to stop waiting/)
  // Once the model answers again, it is running as ever.
  const answering = { ...waiting, parts: [{ type: "step-start" }, { type: "reasoning", text: "The hangar first." }] }
  assert.equal(workflowStatus(roster, { sessionStatus: "busy", lastMessage: answering.info, recent: [...recent.slice(0, -1), answering] }).main.status, "running")

  // A try that fails again sends that same continue again: a long outage adds no messages.
  sessions.ses_main.messages.push(continued, lostReply("msg_failed_again", "msg_outage", OUTAGE_ERRORS.engine))
  await idle("ses_main")
  assert.equal(prompts.length, 2)
  assert.equal(prompts[1].body.messageID, "msg_outage")
  assert.deepEqual(prompts[1].body.parts, [{ id: "prt_outage", type: "text", text: OUTAGE_CONTINUE, synthetic: true }])
  assert.equal(outageWait("ses_main").tries, 2)
  assert.match(toasts.at(-1).message, /^Retrying main's reply in 10 s · Esc stops\. flashnext: upstream_error;/)
  // A reply that finished ends the wait.
  sessions.ses_main.messages.push({ info: { id: "msg_done", sessionID: "ses_main", parentID: "msg_outage", role: "assistant", agent: "nurel", providerID: "nurel", modelID: "main",
    finish: "stop", time: { created: Date.now() - 10, completed: Date.now() - 5 } }, parts: [{ type: "text", text: "Done." }] })
  await idle("ses_main")
  assert.equal(outageWait("ses_main"), undefined)

  // A message the user wrote, or is writing, wins: no continue; their message continues the turn and
  // waits for the model the same way, and main's status line says so while it is idle.
  const store = await teamStore(workspace)
  userWrote("ses_wrote", "msg_typed")
  await attachSession(store, "ses_drafting", true)
  for (const id of ["ses_wrote", "ses_drafting"]) {
    sessions[id] = { messages: [asked("msg_user", id), lostReply(`msg_lost_${id}`, "msg_user", OUTAGE_ERRORS.engine, id)] }
    await idle(id)
    assert.equal(prompts.length, 2, id)
    assert.equal(toasts.at(-1).message, "flashnext failed main's reply (upstream_error). Your message continues the turn, and waits for flashnext while it is down.", id)
    assert.equal(outageWait(id).tries, 1, id)
  }
  const idleShown = workflowStatus(roster, { sessionStatus: "idle", lastMessage: sessions.ses_wrote.messages.at(-1).info, recent: sessions.ses_wrote.messages }).main
  assert.equal(agentStatusLabel(idleShown), "model outage (flashnext failed; your message continues the turn)")
})
