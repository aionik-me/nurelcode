import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { cancelQueued, createResumeRetry, editQueued, promptStatusLine, queuedHelpLine, queuedLockDir, sendNow, waitingHint } from "../src/send-now.js"
import { interruptedTurn } from "../src/status.js"
import { withLock } from "../src/lock.js"
import { ownParts } from "../src/engine/v1/parts.js"
import { uiSessions } from "../src/engine/v1/sessions.js"

const user = (id) => ({ id, role: "user" })
const reply = (id, done = true, error) => ({ id, role: "assistant", time: { created: 1, ...(done ? { completed: 2 } : {}) }, ...(error ? { error: { name: error } } : {}) })
const sessions = (messages, status) => uiSessions({ state: { session: { messages: () => messages, status: () => status ? { type: status } : undefined, get: () => undefined }, path: { directory: "/p" } }, client: {} })

test("waiting messages: those after the reply in progress while busy, after the last reply when idle, and whether the user's stop left them", () => {
  assert.deepEqual(sessions([user("u1"), reply("a1", false), user("u2"), user("u3")], "busy").waiting("s"), { ids: ["u2", "u3"], stopped: false })
  // Between steps (no reply in progress yet) the turn is about to read them: nothing is queued.
  assert.deepEqual(sessions([user("u1"), reply("a1"), user("u2")], "busy").waiting("s").ids, [])
  // A turn that has not made its first reply yet is answering that message, not queueing it.
  assert.deepEqual(sessions([user("u1")], "busy").waiting("s").ids, [])
  assert.deepEqual(sessions([user("u1"), reply("a1", true, "MessageAbortedError"), user("u2")], "idle").waiting("s"), { ids: ["u2"], stopped: true })
  assert.deepEqual(sessions([user("u1"), reply("a1"), user("u2")], "idle").waiting("s"), { ids: ["u2"], stopped: false })
  assert.deepEqual(sessions([user("u1"), reply("a1")], "idle").waiting("s"), { ids: [], stopped: false })
})

test("the line beside the prompt says what waits and how to send it", () => {
  assert.equal(waitingHint({ ids: ["u2", "u3"], stopped: false }, true, "ctrl+x enter"), "2 queued · ctrl+x enter sends now")
  assert.equal(waitingHint({ ids: ["u2"], stopped: false }, true, "ctrl+x s"), "1 queued · ctrl+x s sends now")
  assert.equal(waitingHint({ ids: ["u2"], stopped: false }, true, ""), "1 queued · palette sends now")
  assert.equal(waitingHint({ ids: ["u2"], stopped: true }, false, "ctrl+x enter"), "your message is unanswered · ctrl+x enter sends")
  assert.equal(waitingHint({ ids: ["u2"], stopped: true }, false, ""), "your message is unanswered · palette sends")
  // A message just sent waits a moment for its turn: nothing to say.
  assert.equal(waitingHint({ ids: ["u2"], stopped: false }, false, "ctrl+x enter"), undefined)
  assert.equal(waitingHint({ ids: [], stopped: false }, true, "ctrl+x enter"), undefined)
})

test("queue hint goes first on the status line and survives narrow widths and long activity labels", () => {
  const hint = waitingHint({ ids: ["u2"], stopped: false }, true, "ctrl+x s")
  const activity = "Running Bash · npm test --verbose packages/workflow/test/team-review-runner.test.js"
  const wide = promptStatusLine({ queued: hint, status: activity, paste: "ctrl+v pastes images", sidebar: "ctrl+x b sidebar", width: 200 })
  assert.ok(wide.startsWith(`${hint} · `), `queue hint comes first: ${wide}`)
  assert.ok(wide.includes(activity))
  const narrow = promptStatusLine({ queued: hint, status: activity, paste: "ctrl+v pastes images", sidebar: "ctrl+x b sidebar", width: 80 })
  assert.ok(narrow.startsWith(`${hint} · `), `queue hint comes first on 80 cols: ${narrow}`)
  assert.ok(narrow.length <= 80 - 24, `fits beside the prompt footer on 80 cols: ${narrow.length}`)
  assert.ok(narrow.endsWith("…"), `long activity truncates instead of pushing the queue hint off: ${narrow}`)
  const tiny = promptStatusLine({ queued: hint, status: activity, paste: "ctrl+v pastes images", sidebar: "ctrl+x b sidebar", width: 52 })
  assert.equal(tiny, hint, "very narrow terminal keeps the full queue hint intact")
  assert.equal(promptStatusLine({ status: "Ready", paste: "ctrl+v pastes images", sidebar: "ctrl+x b sidebar", width: 80 }),
    "Ready · ctrl+v pastes images · ctrl+x b sidebar", "non-queued status line stays unchanged")
  assert.equal(queuedHelpLine({ sendNow: "ctrl+x s" }), "  Queued          Send (ctrl+x s), Cancel or Edit queued message (Session in palette)")
  assert.equal(queuedHelpLine({ sendNow: "", cancel: "ctrl+x backspace", edit: "ctrl+x e" }),
    "  Queued          Send, Cancel (ctrl+x backspace) or Edit (ctrl+x e) queued message (Session in palette)")
})

test("the parts sent again are the user's own: their text, files and mentions, not what was added", () => {
  const text = (value, extra = {}) => ({ type: "text", text: value, ...extra })
  const parts = [text("look at IMG-ab12 and this"), { type: "file", mime: "image/png", url: "data:image/png;base64,AA", filename: "clip.png", id: "p2" },
    { type: "file", mime: "text/plain", url: "file:///p/a.js", filename: "a.js", source: { type: "file", path: "a.js", text: { value: "@a.js", start: 0, end: 5 } } },
    text("Called the Read tool with a.js", { synthetic: true }), { type: "agent", name: "explore" }, { type: "step-start" },
    text("Images this message names, from the project's image library:\nIMG-ab12", { synthetic: true }), { type: "file", mime: "image/png", url: "data:image/png;base64,BB", filename: "IMG-ab12.png" }]
  assert.deepEqual(ownParts(parts), [text("look at IMG-ab12 and this"), { type: "file", mime: "image/png", url: "data:image/png;base64,AA", filename: "clip.png" },
    { type: "file", mime: "text/plain", url: "file:///p/a.js", filename: "a.js", source: { type: "file", path: "a.js", text: { value: "@a.js", start: 0, end: 5 } } }, { type: "agent", name: "explore" }])
  // A peer's message keeps the mark that it is not the user's own words.
  const peer = { nurelPeer: true, nurelBridge: "key-1" }
  assert.deepEqual(ownParts([text("[Bridge] a peer asks", { metadata: peer })]), [text("[Bridge] a peer asks", { metadata: peer })])
})

const steps = (calls, extra = {}) => ({ stop: async (id) => calls.push(`stop ${id}`), resend: async (id, messageID) => { calls.push(`resend ${id} ${messageID}`); return true }, ...extra })

test("send now stops the step, waits for the turn to end, then sends the newest waiting message again", async () => {
  const calls = []
  let state = "busy"
  let ids = ["u2", "u3"]
  const result = await sendNow({ sessionID: "s", state: () => state, waiting: () => ({ ids }), ...steps(calls), wait: async () => { calls.push("wait"); state = "idle" } })
  assert.deepEqual(result, { sent: 2 })
  assert.deepEqual(calls, ["stop s", "wait", "resend s u3"])
  // Idle, what the user's stop left unanswered goes without stopping anything.
  calls.length = 0
  ids = ["u4"]
  assert.deepEqual(await sendNow({ sessionID: "s", state: () => "idle", waiting: () => ({ ids }), ...steps(calls) }), { sent: 1 })
  assert.deepEqual(calls, ["resend s u4"])
})

test("send now with nothing waiting, nothing to send again, or a turn that does not stop says why", async () => {
  const calls = []
  assert.match((await sendNow({ sessionID: "s", state: () => "busy", waiting: () => ({ ids: [] }), ...steps(calls) })).why, /no message of yours is waiting/)
  assert.match((await sendNow({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: [] }), ...steps(calls) })).why, /every message of yours here has its answer/)
  assert.deepEqual(calls, [])
  assert.match((await sendNow({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: ["u2"] }), ...steps(calls, { resend: async () => false }) })).why, /nothing of yours to send again/)
  assert.match((await sendNow({ sessionID: "s", state: () => "busy", waiting: () => ({ ids: ["u2"] }), settleMs: 0, wait: async () => {}, ...steps(calls) })).why, /did not stop in time/)
  assert.deepEqual(calls, ["stop s"])
})

test("a second send now while one is under way in the same session sends nothing; another session's goes", async () => {
  const calls = []
  const released = Promise.withResolvers()
  const held = steps(calls, { resend: async (id, messageID) => { calls.push(`resend ${id} ${messageID}`); await released.promise; return true } })
  const first = sendNow({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: ["u2"] }), ...held })
  assert.deepEqual(await sendNow({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: ["u2"] }), ...steps(calls) }), { sent: 0, why: "it is being sent already" })
  assert.deepEqual(await sendNow({ sessionID: "t", state: () => "idle", waiting: () => ({ ids: ["v2"] }), ...steps(calls) }), { sent: 1 })
  released.resolve()
  assert.deepEqual(await first, { sent: 1 })
  assert.deepEqual(calls, ["resend s u2", "resend t v2"])
  // Once one ends, failed or not, the session sends again.
  await assert.rejects(sendNow({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: ["u3"] }), ...steps(calls, { resend: async () => { throw new Error("refused") } }) }), /refused/)
  assert.deepEqual(await sendNow({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: ["u3"] }), ...steps(calls) }), { sent: 1 })
})

const cancelSteps = (calls, extra = {}) => ({
  stop: async (id) => calls.push(`stop ${id}`),
  inspect: (_id, messageID) => ({ id: messageID, empty: false, peer: false, nonText: false, text: `msg ${messageID}` }),
  remove: async (id, messageID) => calls.push(`remove ${id} ${messageID}`),
  resume: async (id) => calls.push(`resume ${id}`),
  ...extra,
})

test("cancel queued message while busy stops, confirms idle, deletes the captured target and resumes main", async () => {
  const calls = []
  let state = "busy"
  let ids = ["u2", "u3"]
  const result = await cancelQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids }), ...cancelSteps(calls),
    wait: async () => { calls.push("wait"); state = "idle" } })
  assert.deepEqual(result, { cancelled: true, messageID: "u3", stopped: true, resumed: true })
  assert.deepEqual(calls, ["stop s", "wait", "remove s u3", "resume s"])
})

test("cancel queued message when already idle deletes the captured target without stopping or resuming", async () => {
  const calls = []
  const result = await cancelQueued({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: ["u2"] }), ...cancelSteps(calls) })
  assert.deepEqual(result, { cancelled: true, messageID: "u2", stopped: false, resumed: false })
  assert.deepEqual(calls, ["remove s u2"])
})

test("cancel pins the preflight target ID across a stop even if a newer message arrives, and reports gone without touching newer work", async () => {
  const calls = []
  let state = "busy"
  let ids = ["u2"]
  // A newer message u3 arrives while stopping, while u2 is still waiting: delete u2, not u3.
  const keptNewer = await cancelQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids }), ...cancelSteps(calls),
    wait: async () => { state = "idle"; ids = ["u2", "u3"] } })
  assert.deepEqual(keptNewer, { cancelled: true, messageID: "u2", stopped: true, resumed: true })
  assert.deepEqual(calls, ["stop s", "remove s u2", "resume s"])
  // Target u2 disappears during stop (main read it) while u3 arrives: report no longer queued, resume, never delete u3.
  calls.length = 0
  state = "busy"
  ids = ["u2"]
  const gone = await cancelQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids }), ...cancelSteps(calls),
    wait: async () => { state = "idle"; ids = ["u3"] } })
  assert.equal(gone.cancelled, false)
  assert.equal(gone.gone, true)
  assert.equal(gone.messageID, "u2")
  assert.equal(gone.resumed, true)
  assert.match(gone.why, /no longer queued/)
  assert.deepEqual(calls, ["stop s", "resume s"])
})

test("cancel requires positive idle (busy to unknown refuses at bound), refuses unknown at preflight, and separates cancel from resume failure", async () => {
  const calls = []
  let state = "busy"
  // S413: busy -> unknown must never count as settled idle before deleting.
  const unknownAfterStop = await cancelQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids: ["u2"] }), settleMs: 0, ...cancelSteps(calls),
    stop: async (id) => { calls.push(`stop ${id}`); state = "unknown" }, wait: async () => {} })
  assert.equal(unknownAfterStop.cancelled, false)
  assert.match(unknownAfterStop.why, /did not stop in time/)
  assert.deepEqual(calls, ["stop s"])
  // Preflight unknown refuses before stopping anything.
  calls.length = 0
  const unknownPreflight = await cancelQueued({ sessionID: "s", state: () => "unknown", waiting: () => ({ ids: ["u2"] }), ...cancelSteps(calls) })
  assert.equal(unknownPreflight.cancelled, false)
  assert.match(unknownPreflight.why, /status is unknown/)
  assert.deepEqual(calls, [])
  // Runtime delete refusal propagates without claiming cancelled or resuming.
  calls.length = 0
  await assert.rejects(cancelQueued({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: ["u2"] }),
    ...cancelSteps(calls, { remove: async () => { throw new Error("session busy") } }) }), /session busy/)
  assert.deepEqual(calls, [])
  // Successful cancel + failed resume reports both outcomes distinctly.
  calls.length = 0
  state = "busy"
  const resumeFailed = await cancelQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids: ["u2"] }),
    ...cancelSteps(calls, { resume: async () => { throw new Error("server down") } }),
    wait: async () => { state = "idle" } })
  assert.deepEqual(resumeFailed, { cancelled: true, messageID: "u2", stopped: true, resumed: false, resumeError: "server down" })
  assert.deepEqual(calls, ["stop s", "remove s u2"])
})

test("send now and cancel share both in-process and cross-UI serialization guards", async (t) => {
  const calls = []
  const held = Promise.withResolvers()
  const first = cancelQueued({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: ["u2"] }),
    ...cancelSteps(calls, { remove: async (id, messageID) => { calls.push(`remove ${id} ${messageID}`); await held.promise } }) })
  assert.deepEqual(await sendNow({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: ["u2"] }), ...steps(calls) }),
    { sent: 0, why: "it is being sent already" })
  assert.deepEqual(await cancelQueued({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: ["u2"] }), ...cancelSteps(calls) }),
    { cancelled: false, why: "another queued message action is already under way" })
  held.resolve()
  assert.equal((await first).cancelled, true)
  // Cross-UI lock contention: another UI holding the session's lock file refuses before stopping anything.
  const lockDir = await mkdtemp(path.join(tmpdir(), "nurel-queued-lock-"))
  t.after(() => rm(lockDir, { recursive: true, force: true }))
  const otherUI = Promise.withResolvers()
  const lockHeld = Promise.withResolvers()
  const holder = withLock(path.join(lockDir, "ses_cross.lock"), async () => {
    lockHeld.resolve()
    await otherUI.promise
  }, { timeoutMs: 5000, operation: "other-ui" })
  await lockHeld.promise
  calls.length = 0
  const blocked = await cancelQueued({ sessionID: "ses_cross", lockDir, lockTimeoutMs: 20, state: () => "busy", waiting: () => ({ ids: ["u2"] }), ...cancelSteps(calls) })
  assert.equal(blocked.cancelled, false)
  assert.match(blocked.why, /already under way/)
  assert.deepEqual(calls, [], "refused before stopping when another UI holds the session lock")
  otherUI.resolve()
  await holder
})

test("cancel skips newer peer and empty messages, preserving peers and refusing peer-only queues before stopping", async () => {
  const calls = []
  const meta = new Map([
    ["u_owner", { id: "u_owner", empty: false, peer: false, nonText: false, text: "owner note" }],
    ["u_peer", { id: "u_peer", empty: false, peer: true, nonText: false, text: "[Bridge] peer asks" }],
    ["u_empty", { id: "u_empty", empty: true, peer: false, nonText: false, text: "" }],
  ])
  let state = "busy"
  const pickedOwner = await cancelQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids: ["u_owner", "u_peer", "u_empty"] }),
    ...cancelSteps(calls, { inspect: (_id, messageID) => meta.get(messageID) }),
    wait: async () => { state = "idle" } })
  assert.deepEqual(pickedOwner, { cancelled: true, messageID: "u_owner", stopped: true, resumed: true })
  assert.deepEqual(calls, ["stop s", "remove s u_owner", "resume s"], "deleted owner's message and left peer/empty rows untouched")
  // Queue with only peer or empty rows refuses before stopping anything.
  calls.length = 0
  const peerOnly = await cancelQueued({ sessionID: "s", state: () => "busy", waiting: () => ({ ids: ["u_peer", "u_empty"] }),
    ...cancelSteps(calls, { inspect: (_id, messageID) => meta.get(messageID) }) })
  assert.equal(peerOnly.cancelled, false)
  assert.match(peerOnly.why, /only peer or system messages/)
  assert.deepEqual(calls, [], "did not stop when only peer/system messages were queued")
})

test("a failed cancel restart keeps the stopped turn retryable even with another queued user row, and marks seen only on success", async () => {
  const calls = []
  const seen = []
  let failOnce = true
  const recentRows = [
    { info: { id: "a1", role: "assistant", error: { name: "MessageAbortedError" }, time: { created: 1, completed: 2 } }, parts: [] },
    { info: { id: "u_other", role: "user" }, parts: [] },
  ]
  const retry = createResumeRetry({
    say: async (sessionID, text) => {
      calls.push(`say ${sessionID} ${text}`)
      if (failOnce) { failOnce = false; throw new Error("server busy") }
    },
    markSeen: (messageID) => seen.push(messageID),
    recent: () => interruptedTurn(recentRows),
  })
  // Even though u_other hides a1 from interruptedTurn(), cancelRetry binds a retryable turn to this session.
  assert.equal(interruptedTurn(recentRows), undefined)
  let state = "busy"
  const cancelled = await cancelQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids: ["u_other", "u_drop"] }),
    ...cancelSteps(calls, { resume: (id) => retry.resumeAfterCancel(id) }),
    wait: async () => { state = "idle" } })
  assert.equal(cancelled.cancelled, true)
  assert.equal(cancelled.resumed, false)
  assert.equal(cancelled.resumeError, "server busy")
  assert.deepEqual(seen, [], "failed restart never records the turn as seen")
  assert.ok(retry.pending("s"), "failed restart remains bound for the Resume retry action")
  // Invoking the retry succeeds and clears pending.
  await retry.retry("s")
  assert.equal(retry.pending("s"), undefined)
  assert.equal(calls.filter((line) => line.startsWith("say s ")).length, 2)
  // When interruptedTurn does find the aborted assistant, markSeen runs only after say succeeds.
  let rejectFirst = true
  const retry3 = createResumeRetry({
    say: async () => { if (rejectFirst) { rejectFirst = false; throw new Error("transient") } },
    markSeen: (messageID) => seen.push(messageID),
    recent: () => interruptedTurn([recentRows[0]]),
  })
  await assert.rejects(retry3.resumeAfterCancel("s2"), /transient/)
  assert.deepEqual(seen, [], "markSeen not called before say succeeds")
  assert.equal(retry3.pending("s2")?.messageID, "a1")
  await retry3.retry("s2")
  assert.deepEqual(seen, ["a1"], "markSeen called once retry succeeds")
  assert.equal(retry3.pending("s2"), undefined)
  // S437: if another turn ran and finished while another chat was open, pending retry is invalidated.
  let latestAssistant = "a1"
  const retry4 = createResumeRetry({
    say: async () => { throw new Error("offline") },
    markSeen: (messageID) => seen.push(messageID),
    recent: () => interruptedTurn([recentRows[0]]),
    canRetry: (_sessionID, turn) => latestAssistant === turn.messageID,
  })
  await assert.rejects(retry4.resumeAfterCancel("s3"), /offline/)
  assert.equal(retry4.pending("s3")?.messageID, "a1")
  latestAssistant = "a2"
  assert.equal(retry4.pending("s3"), undefined, "stale pending retry clears once a newer assistant turn exists")
  assert.equal(retry4.retry("s3"), undefined)
})

test("two attached UIs with different XDG_STATE_HOME values resolve to the same host-stable queue lock", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "nurel-queued-home-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dirA = queuedLockDir({ HOME: home, XDG_STATE_HOME: path.join(home, "state-a") })
  const dirB = queuedLockDir({ HOME: home, XDG_STATE_HOME: path.join(home, "state-b") })
  assert.equal(dirA, dirB, "carried-look attaches with distinct XDG_STATE_HOME share one host-stable lock folder")
  await mkdir(dirA, { recursive: true, mode: 0o700 })
  const lockHeld = Promise.withResolvers()
  const release = Promise.withResolvers()
  const holder = withLock(path.join(dirA, "ses_attach.lock"), async () => {
    lockHeld.resolve()
    await release.promise
  }, { timeoutMs: 5000, operation: "ui-a" })
  await lockHeld.promise
  const calls = []
  const blocked = await cancelQueued({ sessionID: "ses_attach", lockDir: dirB, lockTimeoutMs: 20, state: () => "busy", waiting: () => ({ ids: ["u2"] }), ...cancelSteps(calls) })
  assert.equal(blocked.cancelled, false)
  assert.match(blocked.why, /already under way/)
  assert.deepEqual(calls, [], "second UI refused before calling stop")
  release.resolve()
  await holder
})

const editSteps = (calls, extra = {}) => ({
  stop: async (id) => calls.push(`stop ${id}`),
  inspect: (_id, messageID) => ({ id: messageID, empty: false, peer: false, nonText: false, text: `draft for ${messageID}` }),
  remove: async (id, messageID) => calls.push(`remove ${id} ${messageID}`),
  resume: async (id) => calls.push(`resume ${id}`),
  prompt: () => ({ ok: true, sameSession: true, focused: true, draft: { text: "", held: false } }),
  setDraft: (text) => { calls.push(`draft ${text}`); return true },
  ...extra,
})

test("edit queued message places text in prompt first, then deletes captured target without resuming", async () => {
  const calls = []
  let state = "busy"
  const result = await editQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids: ["u2"] }),
    ...editSteps(calls), wait: async () => { calls.push("wait"); state = "idle" } })
  assert.deepEqual(result, { edited: true, stopped: true, messageID: "u2", text: "draft for u2" })
  assert.deepEqual(calls, ["stop s", "wait", "draft draft for u2", "remove s u2"])
})

test("edit refuses before stopping when prompt is unfocused, dirty, message has attachments/peer metadata, or status is unknown", async () => {
  const calls = []
  const unfocused = await editQueued({ sessionID: "s", state: () => "busy", waiting: () => ({ ids: ["u2"] }),
    ...editSteps(calls, { prompt: () => ({ ok: true, sameSession: true, focused: false, draft: { text: "", held: false } }) }) })
  assert.equal(unfocused.edited, false)
  assert.match(unfocused.why, /focus the chat prompt/)
  const dirtyText = await editQueued({ sessionID: "s", state: () => "busy", waiting: () => ({ ids: ["u2"] }),
    ...editSteps(calls, { prompt: () => ({ ok: true, sameSession: true, focused: true, draft: { text: "already typing", held: false } }) }) })
  assert.equal(dirtyText.edited, false)
  assert.equal(dirtyText.why, "clear or send what is in the prompt first")
  const dirtyHeld = await editQueued({ sessionID: "s", state: () => "busy", waiting: () => ({ ids: ["u2"] }),
    ...editSteps(calls, { prompt: () => ({ ok: true, sameSession: true, focused: true, draft: { text: "", held: true } }) }) })
  assert.equal(dirtyHeld.edited, false)
  assert.equal(dirtyHeld.why, "clear or send what is in the prompt first")
  const attached = await editQueued({ sessionID: "s", state: () => "busy", waiting: () => ({ ids: ["u2"] }),
    ...editSteps(calls, { inspect: () => ({ id: "u2", empty: false, peer: false, nonText: true, text: "with image" }) }) })
  assert.equal(attached.edited, false)
  assert.match(attached.why, /attachments or mentions/)
  const peer = await editQueued({ sessionID: "s", state: () => "busy", waiting: () => ({ ids: ["u2"] }),
    ...editSteps(calls, { inspect: () => ({ id: "u2", empty: false, peer: true, nonText: false, text: "[Bridge] hi" }) }) })
  assert.equal(peer.edited, false)
  assert.match(peer.why, /peer/)
  const unknown = await editQueued({ sessionID: "s", state: () => "unknown", waiting: () => ({ ids: ["u2"] }), ...editSteps(calls) })
  assert.equal(unknown.edited, false)
  assert.match(unknown.why, /status is unknown/)
  assert.deepEqual(calls, [], "every preflight refusal happens before stopping anything")
})

test("edit revalidates session, focus, draft and exact target ID after stop, and never takes a newer message", async () => {
  const calls = []
  let state = "busy"
  let promptState = { ok: true, sameSession: true, focused: true, draft: { text: "", held: false } }
  // User switches sessions while stop settles: keep message in transcript.
  const leftSession = await editQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids: ["u2"] }),
    ...editSteps(calls, { prompt: () => promptState }),
    wait: async () => { state = "idle"; promptState = { ok: true, sameSession: false, focused: true, draft: { text: "", held: false } } } })
  assert.equal(leftSession.edited, false)
  assert.match(leftSession.why, /no longer focused on this session/)
  assert.deepEqual([leftSession.resumed, calls], [true, ["stop s", "resume s"]], "main is restarted: the message is still queued")
  // User starts typing while stop settles: refuse before placing or deleting.
  calls.length = 0
  state = "busy"
  promptState = { ok: true, sameSession: true, focused: true, draft: { text: "", held: false } }
  const typedDuringStop = await editQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids: ["u2"] }),
    ...editSteps(calls, { prompt: () => promptState }),
    wait: async () => { state = "idle"; promptState = { ok: true, sameSession: true, focused: true, draft: { text: "new draft", held: false } } } })
  assert.equal(typedDuringStop.edited, false)
  assert.equal(typedDuringStop.why, "clear or send what is in the prompt first")
  assert.deepEqual([typedDuringStop.resumed, calls], [true, ["stop s", "resume s"]])
  // Target u2 disappears during stop while u3 arrives: report gone, resume main, never touch u3.
  calls.length = 0
  state = "busy"
  let ids = ["u2"]
  const gone = await editQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids }),
    ...editSteps(calls), wait: async () => { state = "idle"; ids = ["u3"] } })
  assert.equal(gone.edited, false)
  assert.equal(gone.gone, true)
  assert.equal(gone.resumed, true)
  assert.match(gone.why, /no longer queued/)
  assert.deepEqual(calls, ["stop s", "resume s"])
})

test("L101: edit placement failure leaves message untouched and resumes; delete failure keeps text in prompt; second edit refused", async () => {
  // 1. Placement failure (ack false): nothing deleted, main resumed because Edit interrupted a busy turn.
  const calls = []
  let state = "busy"
  const placementFailed = await editQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids: ["u2"] }),
    ...editSteps(calls, { setDraft: () => false }),
    wait: async () => { state = "idle" } })
  assert.deepEqual(placementFailed, { edited: false, placementFailed: true, stopped: true, messageID: "u2", resumed: true,
    why: "could not put the queued message in the prompt; it is still queued" })
  assert.deepEqual(calls, ["stop s", "resume s"], "message was not deleted and main resumed")
  // Placement failure when already idle does not resume an already-stopped chat.
  calls.length = 0
  const idlePlacementFailed = await editQueued({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: ["u2"] }),
    ...editSteps(calls, { setDraft: () => { throw new Error("editor destroyed") } }) })
  assert.equal(idlePlacementFailed.placementFailed, true)
  assert.equal(idlePlacementFailed.resumed, false)
  assert.deepEqual(calls, [])
  // 2. Delete failure after placement: text is in the prompt, no resume, deleteFailed reported cleanly.
  calls.length = 0
  let promptText = ""
  state = "busy"
  const deleteFailed = await editQueued({ sessionID: "s", state: () => state, waiting: () => ({ ids: ["u2", "u3"] }),
    ...editSteps(calls, {
      prompt: () => ({ ok: true, sameSession: true, focused: true, draft: { text: promptText, held: false } }),
      setDraft: (text) => { calls.push(`draft ${text}`); promptText = text; return true },
      remove: async () => { throw new Error("connection lost") },
    }),
    wait: async () => { state = "idle" } })
  assert.deepEqual(deleteFailed, { edited: false, placed: true, deleteFailed: true, stopped: true, messageID: "u3",
    text: "draft for u3", why: "connection lost" })
  assert.equal(promptText, "draft for u3", "draft is in the prompt even though delete failed")
  assert.deepEqual(calls, ["stop s", "draft draft for u3"], "placed before delete and did not auto-resume")
  // Unconfirmed delete envelope (empty/false ack -> remove throws) routes to the same deleteFailed uncertainty state.
  let unconfirmedDraft = ""
  const unconfirmedDelete = await editQueued({ sessionID: "s_ack", state: () => "idle", waiting: () => ({ ids: ["u4"] }),
    ...editSteps(calls, {
      prompt: () => ({ ok: true, sameSession: true, focused: true, draft: { text: unconfirmedDraft, held: false } }),
      setDraft: (text) => { unconfirmedDraft = text; return true },
      remove: async () => { throw new Error("the message removal could not be confirmed") },
    }) })
  assert.deepEqual(unconfirmedDelete, { edited: false, placed: true, deleteFailed: true, stopped: false, messageID: "u4",
    text: "draft for u4", why: "the message removal could not be confirmed" })
  assert.equal(unconfirmedDraft, "draft for u4")
  // 3. Second edit while the first edit's text is in the prompt is refused before stopping by the dirty-prompt rule.
  calls.length = 0
  const secondEdit = await editQueued({ sessionID: "s", state: () => "busy", waiting: () => ({ ids: ["u2", "u3"] }),
    ...editSteps(calls, { prompt: () => ({ ok: true, sameSession: true, focused: true, draft: { text: promptText, held: false } }) }) })
  assert.equal(secondEdit.edited, false)
  assert.equal(secondEdit.why, "clear or send what is in the prompt first")
  assert.deepEqual(calls, [], "second edit refused before stopping while first edit text is in the prompt")
})

test("edit skips newer peer messages to select the owner's message", async () => {
  const calls = []
  const meta = new Map([
    ["u_owner", { id: "u_owner", empty: false, peer: false, nonText: false, text: "owner edit" }],
    ["u_peer", { id: "u_peer", empty: false, peer: true, nonText: false, text: "[Bridge] peer" }],
  ])
  const result = await editQueued({ sessionID: "s", state: () => "idle", waiting: () => ({ ids: ["u_owner", "u_peer"] }),
    ...editSteps(calls, { inspect: (_id, messageID) => meta.get(messageID) }) })
  assert.deepEqual(result, { edited: true, stopped: false, messageID: "u_owner", text: "owner edit" })
  assert.deepEqual(calls, ["draft owner edit", "remove s u_owner"])
})
