import { test } from "node:test"
import { createHash } from "node:crypto"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setImmediate } from "node:timers/promises"
import { summaryFrames } from "../src/summary-frames.js"
import { cacheLayoutStore } from "../src/cache-layout-store.js"
import { generationFetch } from "../src/generation-runtime.js"
import generationPlugin from "../src/generation-plugin.js"
import { summaryPrefixStore } from "../src/summary-prefix-store.js"
import { prefixState } from "../src/prefix-trace.js"
import { CAPABILITIES, transcript, useRuntime } from "../src/engine/index.js"
import { removeLast } from "./fixtures/remove-last.js"

// A cold session (no completed normal turn's proof) has no cached conversation to continue, so it looks nothing up.
for (const cold of [false, true]) test(`an SDK ignoring the ${cold ? "cold native" : "verified prefix"} summary deadline falls back to Native's own request and cannot admit a late success`, { timeout: 6000 }, (t) =>
  withHeldSummary(t, async ({ send, held, state, frames, token, head, prefix }) => {
    if (cold) delete prefix.historyProof
    const original = JSON.stringify(head)
    const response = await send()
    assert.equal(response.status, 200)
    await response.text()
    assert.equal(frames.current(token), false)
    assert.equal(state.dispatches, 1)
    assert.deepEqual(state.sent.messages.map((message) => message.content), ["The native envelope is not yet validated"],
      "the unverified summary goes as Native's own serialized request, without the session's system prompt or tools")
    assert.equal(state.sent.tools, undefined)
    assert.equal(state.calls, cold ? 0 : 1)
    held.resolve({ data: [{ info: { role: "assistant", agent: transcript.summaryAgent, mode: transcript.summaryAgent,
      summary: true, sessionID: "ses_deadline", parentID: "msg_marker", modelID: "fixture", providerID: "lan", path: { cwd: "/fixture" } } }] })
    await setImmediate()
    assert.equal(state.calls, cold ? 0 : 1, "late SDK success cannot start another lookup")
    assert.equal(state.dispatches, 1)
    assert.equal(JSON.stringify(head), original)
  }))

test("caller cancellation bounds an SDK ignoring abort and consumes its late rejection", (t) =>
  withHeldSummary(t, async ({ send, held, started, state, frames, token }) => {
    const controller = new AbortController()
    const pending = send(controller.signal)
    await started.promise
    const reason = new DOMException("The caller stopped the summary", "AbortError")
    controller.abort(reason)
    await assert.rejects(pending, (error) => error === reason)
    assert.equal(frames.current(token), false)
    held.reject(new Error("Late SDK failure after cancellation"))
    await setImmediate()
    assert.equal(state.calls, 1)
    assert.equal(state.dispatches, 0)
  }))

test("disposal stops a held identity lookup, sends the summary as Native built it and prevents new captures", (t) =>
  withHeldSummary(t, async ({ send, held, started, state, frames, token, head, model }) => {
    const pending = send()
    await started.promise
    frames.dispose()
    assert.equal(frames.current(token), false)
    const response = await pending
    assert.equal(response.status, 200)
    await response.text()
    held.resolve({ data: [] })
    await setImmediate()
    assert.equal(state.calls, 1)
    assert.equal(state.dispatches, 1)
    assert.deepEqual(state.sent.messages.map((message) => message.content), ["The native envelope is not yet validated"])
    frames.history(head)
    const headers = {}
    frames.headers({ sessionID: "ses_deadline", agent: "nurel", message: { id: "msg_original" }, model }, headers)
    assert.equal(headers["x-nurel-frame"], undefined)
  }))

test("an oversized native head retains bounded request binding without retaining a full capture", (t) =>
  withHeldSummary(t, async ({ frames, token, head, model, body }) => {
    const oversized = [{ ...head[0], parts: [{ ...head[0].parts[0], text: "x".repeat(16 * 1024 * 1024) }] }]
    assert.doesNotThrow(() => frames.history(oversized))
    const headers = {}
    frames.headers({ sessionID: "ses_deadline", agent: "nurel", message: { id: "msg_original" }, model }, headers)
    assert.ok(headers["x-nurel-frame"])
    assert.equal(frames.current(token), false)
    const prepared = await frames.prepare(headers["x-nurel-frame"], body, { session: "ses_deadline", reference: "lan/fixture" })
    assert.deepEqual(prepared, { body }, "an uncaptured head cannot certify a normal prefix")
    frames.forget(headers["x-nurel-frame"])
    assert.equal(frames.current(headers["x-nurel-frame"]), false)
    assert.equal(oversized[0].parts[0].text.length, 16 * 1024 * 1024)
  }))

test("a normal turn's proof is the digest of each message as sent, which is what a summary checks", (t) =>
  withHeldSummary(t, async ({ body, prefix }) => {
    const sha = (text) => createHash("sha256").update(text).digest("hex")
    assert.deepEqual(prefix.historyProof.messages, body.messages.map((message) => sha(JSON.stringify(message))))
    assert.equal(prefix.historyProof.fields, sha("{}"))
  }))

for (const text of ["Plain evidence", "Evidence that spells the stand-in \u0000nurel-data-url:0 itself"]) test(`a captured head is the history as it was: ${text.includes("stand-in") ? "text spelling the data URL stand-in" : "plain text"}`, (t) =>
  withHeldSummary(t, async ({ frames, model }) => {
    const head = [{ info: { id: "msg_text", role: "user", sessionID: "ses_deadline" }, parts: [{ id: "prt_text", sessionID: "ses_deadline", messageID: "msg_text", type: "text", text }] }]
    frames.history(head)
    const headers = {}
    frames.headers({ sessionID: "ses_deadline", agent: "nurel", message: { id: "msg_text" }, model }, headers)
    const prepared = await frames.prepare(headers["x-nurel-frame"], { model: "wire-fixture", messages: [{ role: "system", content: "Frozen system" }, { role: "user", content: text }] },
      { session: "ses_deadline", reference: "lan/fixture" })
    assert.ok(prepared.proof, "the frame's copy converts to exactly the sent wire")
  }))

test("a disposed instance leaves a summary as Native built it, even without a captured token", (t) =>
  withHeldSummary(t, async ({ frames, body, state }) => {
    frames.dispose()
    assert.deepEqual(await frames.prepare(undefined, body, { session: "ses_deadline", reference: "lan/fixture", summary: true }), { body })
    assert.equal(state.calls, 0)
  }))

for (const binding of ["session", "reference"]) test(`a current frame with a contradictory ${binding} grounds nothing: the summary goes as Native built it, before any identity lookup`, (t) =>
  withHeldSummary(t, async ({ frames, token, body, state }) => {
    const prepared = await frames.prepare(token, body, { session: "ses_deadline", reference: "lan/fixture", summary: true,
      [binding]: binding === "session" ? "ses_other" : "lan/other" })
    assert.deepEqual(prepared, { body })
    assert.equal(state.calls, 0)
  }))

test("an unmeasured wire model or part format keeps Native fallback with the same request binding", (t) =>
  withHeldSummary(t, async ({ frames, head, model, body, state }) => {
    frames.history([{ ...head[0], parts: [{ type: "future-part", content: "Native serialized this part" }] }])
    const headers = {}
    frames.headers({ sessionID: "ses_deadline", agent: transcript.summaryAgent, message: { id: "msg_marker" }, model }, headers)
    const native = { ...body, model: "future-wire-model" }
    assert.deepEqual(await frames.prepare(headers["x-nurel-frame"], native, { session: "ses_deadline", reference: "lan/fixture", summary: true }), { body: native })
    assert.equal(state.calls, 0)
  }))

test("a history past 16 MB of image attachments still frames its summary, which goes out without them instead of being refused", async (t) => {
  const { response, sent, frame } = await withSummary(t, { head: largeHead(), vision: true })
  assert.ok(frame, "image bytes do not count toward the capture limit")
  assert.equal(response.status, 200)
  await response.text()
  assert.equal(sent.length, 1)
  const content = sent[0].messages.at(-1).content
  assert.equal(content[0].text, NATIVE_SUMMARY)
  assert.deepEqual(content.slice(1).map((part) => part.text), new Array(3).fill("[image omitted to fit the summary request]"),
    "the frame kept the images by reference; only fitting set aside what no measured image budget allows")
})

for (const fallback of ["no frame", "no frozen layout", "an unverified identity", "an unproven provider format"]) test(`a summary with ${fallback} falls back to Native's own request`, async (t) => {
  const { response, sent } = await withSummary(t, { head: fallback === "no frame" ? undefined : largeHead(0), layout: fallback !== "no frozen layout",
    proof: fallback === "an unproven provider format" ? { codec: "another-codec", fields: "", messages: [] } : undefined })
  assert.equal(response.status, 200)
  await response.text()
  assert.deepEqual(sent.map((body) => body.messages.map((message) => message.content)), [[NATIVE_SUMMARY]])
  assert.equal(sent[0].tools, undefined)
})

test("a summary after a failed one restores the turns it hid from the stored session and is sent; only an unreadable session is refused, with one step", async (t) => {
  const failed = (tail) => [
    { info: { id: "msg_marker_old", role: "user", sessionID: "ses_large" }, parts: [{ id: "prt_marker_old", sessionID: "ses_large", messageID: "msg_marker_old", type: "compaction", auto: true,
      ...(tail ? { tail_start_id: "msg_reads" } : {}) }] },
    { info: { id: "msg_failed", role: "assistant", sessionID: "ses_large", parentID: "msg_marker_old", agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true,
      providerID: "lan", modelID: "fixture", error: { name: "APIError", data: { message: "Refused" } } }, parts: [] },
    ...largeHead(0),
  ]
  // The stored session, oldest first, and what the runtime shows of it: only the failed marker's tail.
  const earlier = [
    { info: { id: "msg_first", role: "user", sessionID: "ses_large" }, parts: [{ id: "prt_first", sessionID: "ses_large", messageID: "msg_first", type: "text", text: "Fix the leak in src/db/pool.js" }] },
    { info: { id: "msg_first_reply", role: "assistant", sessionID: "ses_large", parentID: "msg_first", providerID: "lan", modelID: "fixture", finish: "stop", time: { created: 1, completed: 2 } },
      parts: [{ id: "prt_first_reply", sessionID: "ses_large", messageID: "msg_first_reply", type: "text", text: "Connections in src/db/pool.js are never released." }] },
  ]
  const [marker, summary, user, reads] = failed(true)
  const patched = []
  const stored = [...earlier, user, reads, marker, summary]
  const original = structuredClone(stored)
  const restored = await withSummary(t, { head: [marker, summary, reads], client: storedSession(stored, patched) })
  assert.deepEqual(restored.shown.map((message) => message.info.id), ["msg_first", "msg_first_reply", "msg_user", "msg_reads"],
    "the hidden turns come back in order; the failed summary and its marker hold nothing to summarize")
  assert.equal(restored.response.status, 200)
  await restored.response.text()
  assert.equal(restored.sent.length, 1)
  assert.deepEqual(patched, [], "nothing is written to the session")
  assert.deepEqual(stored, original, "every stored record, the failed summary and its marker included, stays as it was")
  const lineage = await withSummary(t, { head: [marker, summary, reads], client: storedSession([...earlier, user, reads, { ...marker, parts: [{ ...marker.parts[0], tail_start_id: "msg_unknown" }] }, summary], patched) })
  assert.equal(lineage.response.status, 400, "a failed marker whose tail names no earlier message of the session restores nothing")
  await lineage.response.text()
  const unreadable = { session: { get: async () => ({ data: { id: "ses_large" } }), messages: async () => ({ error: { name: "UnknownError" } }), message: async () => ({ data: undefined }) } }
  const hidden = await withSummary(t, { head: failed(true), client: unreadable })
  assert.equal(hidden.response.status, 400)
  const message = (await hidden.response.json()).error.message
  assert.match(message, /an earlier summary in this session failed and hides the turns before it from the model, and NurelCode could not read the stored session this time to restore them/)
  assert.match(message, /; history was preserved\. Run \/compact to try again\.$/)
  assert.doesNotMatch(message, /\/undo/)
  assert.equal(hidden.sent.length, 0)
  for (const boundary of ["reference", "disposed", "forgotten", "evicted"]) {
    const beforeSend = ({ frames, headers, model }) => {
      if (boundary === "reference") { headers["x-nurel-generation"] = "lan/other"; return }
      if (boundary === "disposed") return frames.dispose()
      if (boundary === "forgotten") return frames.forget(headers["x-nurel-frame"])
      for (const index of Array.from({ length: 65 }, (_, index) => index)) {
        const session = `ses_other_${index}`
        frames.history([{ info: { id: `msg_${index}`, role: "user", sessionID: session }, parts: [{ id: `prt_${index}`, type: "text", sessionID: session, messageID: `msg_${index}`, text: "Other session" }] }])
        frames.headers({ sessionID: session, agent: "nurel", message: { id: `msg_${index}` }, model }, {})
      }
    }
    const refused = await withSummary(t, { head: failed(true), client: unreadable, beforeSend })
    assert.equal(refused.response.status, 400, `${boundary}: retiring a cache proof cannot make its hidden history safe to summarize`)
    assert.match((await refused.response.json()).error.message, /an earlier summary in this session failed/)
    assert.equal(refused.sent.length, 0)
    const healthy = await withSummary(t, { head: failed(false), beforeSend })
    assert.equal(healthy.response.status, 200, `${boundary}: a complete head still falls back to the plain request`)
    await healthy.response.text()
    assert.equal(healthy.sent.length, 1)
  }
  const other = await withSummary(t, { head: failed(true), client: unreadable,
    beforeSend: ({ headers }) => { headers[CAPABILITIES.sessionHeader] = "ses_unrelated" } })
  assert.equal(other.response.status, 200, "a different target session does not inherit the source frame's hidden-history refusal")
  await other.response.text()
  const normal = await withSummary(t, { head: failed(true), client: unreadable, agent: "nurel" })
  assert.equal(normal.response.status, 200, "an ordinary request may still proceed with the runtime's tail while storage cannot be read")
  await normal.response.text()
  const kept = await withSummary(t, { head: failed(false) })
  assert.equal(kept.response.status, 200, "a failed summary whose marker kept no tail leaves the whole history in view")
  await kept.response.text()
  assert.equal(kept.sent.length, 1)
  const oversized = failed(true)
  oversized.at(-1).parts[0].state.output = "x".repeat(17 * 1024 * 1024)
  const bounded = await withSummary(t, { head: oversized })
  assert.equal(bounded.response.status, 400, "known hidden history is refused even when the full head exceeds the capture limit")
  assert.equal(bounded.sent.length, 0)
  const unknown = failed(true)
  unknown[0].info.extension = unknown
  const unmeasured = await withSummary(t, { head: unknown })
  assert.equal(unmeasured.response.status, 400, "uncapturable third-party metadata does not erase a known failed-tail selection")
  assert.equal(unmeasured.sent.length, 0)
})

test("the generation plugin's history hook gives every request back the turns a failed summary hid, read across pages of the stored session, until a summary succeeds", async (t) => {
  const previous = CAPABILITIES.version
  useRuntime("1.19.3")
  t.after(() => useRuntime(previous))
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-summary-restore-"))
  removeLast(t, workspace)
  const session = "ses_restore"
  const user = (id, text) => ({ info: { id, role: "user", sessionID: session }, parts: [{ id: `prt_${id}`, sessionID: session, messageID: id, type: "text", text }] })
  const reply = (id, parentID, text) => ({ info: { id, role: "assistant", sessionID: session, parentID, providerID: "lan", modelID: "fixture", finish: "stop", time: { created: 1, completed: 2 } },
    parts: [{ id: `prt_${id}`, sessionID: session, messageID: id, type: "text", text }] })
  const turns = Array.from({ length: 75 }, (_, index) => String(index).padStart(3, "0"))
    .flatMap((index) => [user(`msg_${index}`, `Step ${index}`), reply(`msg_${index}_reply`, `msg_${index}`, `Done with step ${index}`)])
  const marker = { info: { id: "msg_marker", role: "user", sessionID: session },
    parts: [{ id: "prt_marker", sessionID: session, messageID: "msg_marker", type: "compaction", auto: true, tail_start_id: "msg_070" }] }
  const failed = { info: { id: "msg_failed", role: "assistant", sessionID: session, parentID: "msg_marker", agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true,
    providerID: "lan", modelID: "fixture", error: { name: "APIError", data: { message: "Refused" } }, time: { created: 3, completed: 4 } }, parts: [] }
  const next = user("msg_next", "Continue with the release notes.")
  const patched = []
  const hooks = await generationPlugin({ directory: "/fixture", client: storedSession([...turns, marker, failed, next], patched) }, { workspace, models: {}, providers: [] })
  // What the runtime shows after the failed summary: its marker and reply, then only the marker's tail.
  const view = [marker, failed, ...turns.slice(140), next]
  assert.deepEqual(transcript.activeHistory([...turns, marker, failed, next].toReversed(), true).map((message) => message.info.id), view.map((message) => message.info.id),
    "the fixture is the runtime's own selection")
  const output = { messages: structuredClone(view) }
  await hooks["experimental.chat.messages.transform"]({}, output)
  assert.deepEqual(output.messages.map((message) => message.info.id), [...turns, next].map((message) => message.info.id))
  assert.equal(output.messages.find((message) => message.info.id === "msg_next"), output.messages.at(-1), "the runtime's own copies stay in the request")
  // The runtime goes on cutting at the failed tail, so the next request is restored the same way.
  const again = { messages: structuredClone(view) }
  await hooks["experimental.chat.messages.transform"]({}, again)
  assert.deepEqual(again.messages, output.messages)
  // A pending revert's messages are not the session's: the turn it reverts restores nothing.
  const reverted = await generationPlugin({ directory: "/fixture", client: storedSession([...turns, marker, failed, next], patched, { messageID: "msg_next" }) }, { workspace, models: {}, providers: [] })
  const undone = { messages: structuredClone(view) }
  await reverted["experimental.chat.messages.transform"]({}, undone)
  assert.deepEqual(undone.messages.map((message) => message.info.id), view.map((message) => message.info.id))
  // Once a summary succeeds, it is the cut, and nothing is hidden or read.
  const marker2 = { info: { id: "msg_marker2", role: "user", sessionID: session },
    parts: [{ id: "prt_marker2", sessionID: session, messageID: "msg_marker2", type: "compaction", auto: true, tail_start_id: "msg_next" }] }
  const summary2 = { info: { id: "msg_summary2", role: "assistant", sessionID: session, parentID: "msg_marker2", agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true,
    providerID: "lan", modelID: "fixture", finish: "stop", time: { created: 5, completed: 6 } }, parts: [{ id: "prt_summary2", sessionID: session, messageID: "msg_summary2", type: "text", text: "Checkpoint." }] }
  const after = transcript.activeHistory([...turns, marker, failed, next, marker2, summary2].toReversed(), true)
  assert.deepEqual(after.map((message) => message.info.id), ["msg_marker2", "msg_summary2", "msg_next"])
  const later = { messages: structuredClone(after) }
  await hooks["experimental.chat.messages.transform"]({}, later)
  assert.deepEqual(later.messages, after)
  assert.deepEqual(patched, [], "nothing is ever written to the session")
})

test("a failed marker's tail on an older page is read before its lineage is judged; a target that is newer or never found still restores nothing", async () => {
  const session = "ses_pages"
  const message = (index, role, fields, part) => ({ info: { id: `msg_${String(index).padStart(4, "0")}`, sessionID: session, role, ...fields },
    parts: [{ id: `prt_${index}`, sessionID: session, messageID: `msg_${String(index).padStart(4, "0")}`, ...part }] })
  const history = (tail) => [message(0, "user", {}, { type: "text", text: "OLDEST-PAGINATED-FINDING" }),
    message(1, "assistant", { parentID: "msg_0000", time: { created: 1, completed: 2 }, finish: "stop" }, { type: "text", text: "Verified oldest finding" }),
    message(2, "user", {}, { type: "text", text: "Current retained user" }),
    ...Array.from({ length: 100 }, (_, index) => message(3 + index, "assistant", { parentID: "msg_0002", time: { created: 1, completed: 2 }, finish: "stop" }, { type: "text", text: `Small tail step ${index}` })),
    message(103, "user", {}, { type: "compaction", auto: true, tail_start_id: tail }),
    { info: { id: "msg_0104", sessionID: session, role: "assistant", parentID: "msg_0103", agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true,
      error: { name: "APIError", data: { message: "Deliberate refusal" } } }, parts: [] }]
  const lookup = async (tail) => {
    const pages = []
    const client = storedSession(history(tail), [])
    const messages = client.session.messages
    client.session.messages = (request) => { pages.push(request.query.before); return messages(request) }
    return { result: await transcript.hiddenTurns(client, { sessionID: session, directory: "/fixture", signal: AbortSignal.timeout(5000) }), pages }
  }
  const older = await lookup("msg_0002")
  assert.deepEqual(older.result?.hidden.map((entry) => entry.info.id), ["msg_0000", "msg_0001"])
  assert.deepEqual(older.result.failed, new Set(["msg_0103", "msg_0104"]))
  assert.equal(older.pages.length, 2, "the next page is read for the tail")
  assert.match((await lookup("msg_0104")).result?.unreadable, /names no earlier message/, "a tail that is not an earlier message")
  assert.match((await lookup("msg_none")).result?.unreadable, /names no earlier message/, "a tail no page holds")
})

test("a hidden-turn lookup ends with its deadline or the instance, even when the SDK ignores its signal, and nothing late is read or restored", async (t) => {
  const previous = CAPABILITIES.version
  useRuntime("1.19.3")
  t.after(() => useRuntime(previous))
  const session = "ses_cancelled_restore"
  const part = (id, fields) => ({ id: `prt_${id}`, sessionID: session, messageID: id, ...fields })
  const stored = [
    { info: { id: "msg_old", sessionID: session, role: "user" }, parts: [part("msg_old", { type: "text", text: "Old verified finding" })] },
    { info: { id: "msg_tail", sessionID: session, role: "user" }, parts: [part("msg_tail", { type: "text", text: "Current retained work" })] },
    { info: { id: "msg_marker", sessionID: session, role: "user" }, parts: [part("msg_marker", { type: "compaction", auto: true, tail_start_id: "msg_tail" })] },
    { info: { id: "msg_failed", sessionID: session, role: "assistant", parentID: "msg_marker", summary: true, agent: transcript.summaryAgent, mode: transcript.summaryAgent,
      error: { name: "APIError", data: { message: "Refused" } } }, parts: [] },
  ]
  const held = (calls) => {
    const gate = Promise.withResolvers()
    return { gate, client: { session: {
      get: (request) => { calls.push("get"); return gate.promise },
      messages: (request) => { calls.push("messages"); return Promise.resolve({ data: structuredClone(stored) }) },
    } } }
  }
  const calls = []
  const deadline = held(calls)
  const controller = new AbortController()
  const lookup = transcript.hiddenTurns(deadline.client, { sessionID: session, directory: "/fixture", signal: controller.signal })
  await setImmediate()
  assert.deepEqual(calls, ["get"], "the session read is under way")
  const reason = new DOMException("The lookup deadline passed", "TimeoutError")
  controller.abort(reason)
  await assert.rejects(lookup, (error) => error === reason, "the wait ends with its signal")
  deadline.gate.resolve({ data: { id: session } })
  await setImmediate()
  assert.deepEqual(calls, ["get"], "a late session read starts no page read")
  // The same through the request restore, ended by the instance's disposal.
  const disposed = []
  const instance = held(disposed)
  const frames = summaryFrames({ directory: "/fixture", client: instance.client }, "/fixture")
  const view = [stored[2], stored[3], stored[1]]
  const restoring = frames.restore(view)
  await setImmediate()
  assert.deepEqual(disposed, ["get"])
  frames.dispose()
  assert.equal(await restoring, undefined)
  instance.gate.resolve({ data: { id: session } })
  await setImmediate()
  assert.deepEqual(disposed, ["get"])
})

// With the stored session unreadable, an ordinary request whose history a failed summary cut goes as the
// runtime built it, with only the tail: nothing stored is lost, and refusing it left the session nowhere to
// go while the read kept failing. Only a summary of that tail is refused (above).
test("a normal request whose hidden turns cannot be restored goes as the runtime built it; a later healthy read restores them", async (t) => {
  const previous = CAPABILITIES.version
  useRuntime("1.19.3")
  t.after(() => useRuntime(previous))
  const session = "ses_hidden_normal"
  const old = { info: { id: "msg_old", sessionID: session, role: "user" }, parts: [{ id: "prt_old", sessionID: session, messageID: "msg_old", type: "text", text: "OLDEST-FINDING" }] }
  const tail = { info: { id: "msg_tail", sessionID: session, role: "user" }, parts: [{ id: "prt_tail", sessionID: session, messageID: "msg_tail", type: "text", text: "ONLY-RETAINED-TAIL" }] }
  const marker = { info: { id: "msg_marker", sessionID: session, role: "user" }, parts: [{ id: "prt_marker", sessionID: session, messageID: "msg_marker", type: "compaction", auto: true, tail_start_id: "msg_tail" }] }
  const failed = { info: { id: "msg_failed", sessionID: session, role: "assistant", parentID: "msg_marker", summary: true, agent: transcript.summaryAgent, mode: transcript.summaryAgent,
    error: { name: "APIError", data: { message: "Original failed summary" } } }, parts: [] }
  const client = storedSession([old, tail, marker, failed], [])
  const healthy = client.session.get
  client.session.get = async () => ({ error: { name: "UnknownError", data: { message: "Temporary control-read outage" } } })
  const frames = summaryFrames({ client, directory: "/fixture" }, "/fixture")
  t.after(() => frames.dispose())
  const model = { id: "fixture", providerID: "lan", api: { id: "fixture", npm: "@ai-sdk/openai-compatible" }, capabilities: {} }
  const dispatched = []
  const fetcher = generationFetch(async (_url, init) => { dispatched.push(JSON.parse(init.body)); return summaryStream() }, { "lan/fixture": { context: 30000 } },
    { prepareFrame: frames.prepare, currentFrame: frames.current, forgetFrame: frames.forget })
  const turn = async (view) => {
    const shown = await frames.restore(view) ?? view
    frames.history(shown)
    const headers = { "x-nurel-generation": "lan/fixture", "x-nurel-agent": "nurel", [CAPABILITIES.sessionHeader]: session }
    frames.headers({ sessionID: session, agent: "nurel", message: { id: "msg_tail" }, model }, headers)
    const response = await fetcher("http://fixture.invalid/v1/chat/completions", { headers, body: JSON.stringify({ model: "fixture", stream: true,
      messages: [{ role: "system", content: "Native system" }, ...shown.filter((message) => message.parts[0]?.type === "text").map((message) => ({ role: "user", content: message.parts[0].text }))] }) })
    return { response, shown }
  }
  const unavailable = await turn([marker, failed, tail])
  assert.equal(unavailable.response.status, 200)
  await unavailable.response.text()
  client.session.get = healthy
  const restored = await turn([marker, failed, tail])
  assert.equal(restored.response.status, 200)
  await restored.response.text()
  assert.deepEqual(dispatched.map((body) => body.messages.map((message) => message.content)), [["Native system", "ONLY-RETAINED-TAIL"], ["Native system", "OLDEST-FINDING", "ONLY-RETAINED-TAIL"]])
  const whole = await turn([old, tail])
  assert.equal(whole.response.status, 200)
  await whole.response.text()
  assert.equal(dispatched.length, 3)
})

// /compact after a failed summary was refused for good once the stored session could never give the
// hidden turns back: "Run /compact to try again" never worked.
test("a summary whose hidden turns can never be read back is refused once with why and what the next does, which goes; one not read this time is refused each time", async (t) => {
  const previous = CAPABILITIES.version
  useRuntime("1.19.3")
  t.after(() => useRuntime(previous))
  const session = "ses_lost"
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-summary-lost-"))
  removeLast(t, directory)
  const part = (id, fields) => ({ id: `prt_${id}`, sessionID: session, messageID: id, ...fields })
  const tail = { info: { id: "msg_tail", sessionID: session, role: "user" }, parts: [part("msg_tail", { type: "text", text: "ONLY-RETAINED-TAIL" })] }
  // The marker's tail names a message the session never stored.
  const marker = { info: { id: "msg_marker", sessionID: session, role: "user" }, parts: [part("msg_marker", { type: "compaction", auto: true, tail_start_id: "msg_gone" })] }
  const failed = { info: { id: "msg_failed", sessionID: session, role: "assistant", parentID: "msg_marker", summary: true, agent: transcript.summaryAgent, mode: transcript.summaryAgent,
    error: { name: "APIError", data: { message: "Original failed summary" } } }, parts: [] }
  const model = { id: "fixture", providerID: "lan", api: { id: "fixture", npm: "@ai-sdk/openai-compatible" }, capabilities: {} }
  const summarize = async (client) => {
    const frames = summaryFrames({ client, directory: "/fixture" }, directory)
    t.after(() => frames.dispose())
    const sent = []
    const fetcher = generationFetch(async (_url, init) => { sent.push(JSON.parse(init.body)); return summaryStream() }, { "lan/fixture": { context: 30000 } },
      { prepareFrame: frames.prepare, currentFrame: frames.current, forgetFrame: frames.forget })
    const attempt = async () => {
      const view = [marker, failed, tail]
      frames.history(await frames.restore(view) ?? view)
      const headers = { "x-nurel-generation": "lan/fixture", "x-nurel-agent": transcript.summaryAgent, [CAPABILITIES.sessionHeader]: session }
      frames.headers({ sessionID: session, agent: transcript.summaryAgent, message: { id: "msg_marker" }, model }, headers)
      const response = await fetcher("http://fixture.invalid/v1/chat/completions", { headers, body: JSON.stringify({ model: "fixture", stream: true, messages: [{ role: "user", content: NATIVE_SUMMARY }] }) })
      return { status: response.status, text: await response.text() }
    }
    return { attempt, sent }
  }
  const lost = await summarize(storedSession([tail, marker, failed], []))
  const told = await lost.attempt()
  assert.equal(told.status, 400)
  assert.match(JSON.parse(told.text).error.message, /NurelCode cannot read them back \(a failed summary's stored marker names no earlier message to keep from\), so the next summary covers only the turns after them/)
  assert.equal(lost.sent.length, 0)
  const next = await lost.attempt()
  assert.equal(next.status, 200, "the next /compact summarizes what the model sees")
  assert.equal(lost.sent.length, 1)
  const outage = await summarize({ session: { get: async () => ({ data: { id: session } }), messages: async () => ({ error: { name: "UnknownError" } }), message: async () => ({ data: undefined }) } })
  for (const round of [1, 2]) {
    const refused = await outage.attempt()
    assert.equal(refused.status, 400, `round ${round}`)
    assert.match(JSON.parse(refused.text).error.message, /could not read the stored session this time to restore them.*Run \/compact to try again\.$/)
  }
  assert.equal(outage.sent.length, 0)
})

test("a normal request with a retired capture cannot dispatch after Instance disposal", (t) =>
  withHeldSummary(t, async ({ frames, model, body }) => {
    const headers = { "x-nurel-generation": "lan/fixture", "x-nurel-agent": "nurel", [CAPABILITIES.sessionHeader]: "ses_deadline" }
    frames.headers({ sessionID: "ses_deadline", agent: "nurel", message: { id: "msg_original" }, model }, headers)
    const state = { calls: 0 }
    const request = generationFetch(async () => { state.calls++; return Response.json({}) }, { "lan/fixture": {} }, {
      prepareFrame: (token, body, context) => frames.prepare(token, body, context), currentFrame: frames.current, forgetFrame: frames.forget,
    })
    const pending = request("http://fixture.invalid/v1/chat/completions", { headers, body: JSON.stringify({ ...body, stream: true }) })
    frames.dispose()
    const response = await pending
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.type, "nurel_generation_retired")
    assert.equal(state.calls, 0)
  }))

test("known metadata-only assistants disappear from completed normal parity while unknown parts still refuse conversion", (t) =>
  withHeldSummary(t, async ({ frames, head, model, body }) => {
    for (const kinds of [[], ["step-start", "step-finish"], ["patch", "snapshot", "retry"]]) {
      const row = { info: { id: "msg_metadata", role: "assistant", sessionID: "ses_deadline", providerID: "lan", modelID: "fixture" },
        parts: kinds.map((type, index) => ({ id: `prt_meta_${index}`, sessionID: "ses_deadline", messageID: "msg_metadata", type })) }
      assert.deepEqual(transcript.modelMessages([...head, row], model), transcript.modelMessages(head, model))
      frames.history([...head, row])
      const headers = {}
      frames.headers({ sessionID: "ses_deadline", agent: "nurel", message: { id: "msg_original" }, model }, headers)
      const prepared = await frames.prepare(headers["x-nurel-frame"], body, { session: "ses_deadline", reference: "lan/fixture" })
      assert.ok(prepared.proof, "normal-wire equality remains provable with omitted metadata rows")
      assert.equal(transcript.modelMessages([...head, { ...row, parts: [{ type: "future-kind" }] }], model), undefined)
      assert.equal(transcript.modelMessages([...head, { ...row, parts: [{ type: "text", text: "" }] }], model), undefined,
        "unmeasured empty visible-part conversion remains unsupported")
    }
  }))

test("file markers, switched reasoning and Native recovery rows preserve their measured rendering", (t) =>
  withHeldSummary(t, async ({ model, head }) => {
    const assistant = { info: { role: "assistant", providerID: model.providerID, modelID: model.id },
      parts: [{ type: "reasoning", text: "Original thinking." }, { type: "text", text: "Visible evidence." }] }
    for (const mime of ["text/plain", "application/x-directory"]) assert.deepEqual(transcript.modelMessages([{ ...head[0], parts: [
      ...head[0].parts, { type: "file", mime, url: "file:///private/evidence" }, { type: "text", text: "Expanded native evidence" },
    ] }], model), [{ role: "user", content: [{ type: "text", text: "Keep the original evidence" }, { type: "text", text: "Expanded native evidence" }] }])
    assert.deepEqual(transcript.modelMessages([{ ...assistant, info: { ...assistant.info, modelID: "prior-model" } }], model),
      [{ role: "assistant", content: "Original thinking.Visible evidence." }])
    assert.equal(transcript.modelMessages([{ ...assistant, info: { ...assistant.info, modelID: "prior-model" },
      parts: [{ ...assistant.parts[0], metadata: { unmeasured: true } }] }], model), undefined)
    assert.deepEqual(transcript.modelMessages([{ ...assistant, info: { ...assistant.info, error: { name: "APIError" } } }], model), [])
    assert.deepEqual(transcript.modelMessages([{ ...assistant, info: { ...assistant.info, error: { name: "MessageAbortedError" } } }], model),
      [{ role: "assistant", content: "Visible evidence.", reasoning_content: "Original thinking." }])
    assert.deepEqual(transcript.modelMessages([{ ...assistant, info: { ...assistant.info, error: { name: "MessageAbortedError" } },
      parts: [{ type: "step-start" }, assistant.parts[0]] }], model), [])
    assert.equal(transcript.modelMessages([{ ...head[0], parts: [{ type: "file", mime: "application/pdf", url: "file:///unknown.pdf" }] }], model), undefined)
    for (const status of ["pending", "running"]) assert.deepEqual(transcript.modelMessages([{ ...assistant,
      parts: [{ type: "tool", tool: "read", callID: "call_interrupted", state: { status, input: {} } }] }], model),
    [{ role: "assistant", content: "", tool_calls: [{ id: "call_interrupted", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "call_interrupted", content: "[Tool execution was interrupted]" }])
  }))

for (const failure of ["network", "503"]) test(`a ${failure} retry keeps its frame until the successful stream finishes`, (t) =>
  withHeldSummary(t, async ({ frames, head, model, body }) => {
    const headers = { "x-nurel-generation": "lan/fixture", "x-nurel-agent": "nurel", [CAPABILITIES.sessionHeader]: "ses_deadline" }
    frames.headers({ sessionID: "ses_deadline", agent: "nurel", message: { id: "msg_original" }, model }, headers)
    const token = headers["x-nurel-frame"]
    const state = { calls: 0 }
    const request = generationFetch(async () => {
      if (state.calls++ === 0) {
        if (failure === "network") throw new TypeError("Transient connection failure")
        return Response.json({ error: "Loading" }, { status: 503 })
      }
      return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Completed reply" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } })
    }, { "lan/fixture": {} }, { prepareFrame: (token, body, context) => frames.prepare(token, body, context), currentFrame: frames.current, forgetFrame: frames.forget })
    const send = () => request("http://fixture.invalid/v1/chat/completions", { headers, body: JSON.stringify({ ...body, stream: true }) })
    if (failure === "network") await assert.rejects(send(), /Transient connection failure/)
    if (failure === "503") assert.equal((await send()).status, 503)
    assert.equal(frames.current(token), true)
    const response = await send()
    await response.text()
    assert.equal(state.calls, 2)
    assert.equal(frames.current(token), false)
    assert.equal(head[0].parts[0].text, "Keep the original evidence")
  }))

for (const outcome of ["nonstream", "http400", "stream error", "unsupported route"]) test(`${outcome} releases its captured native frame`, (t) =>
  withHeldSummary(t, async ({ frames, model, body }) => {
    const headers = { "x-nurel-generation": "lan/fixture", "x-nurel-agent": "nurel", [CAPABILITIES.sessionHeader]: "ses_deadline" }
    frames.headers({ sessionID: "ses_deadline", agent: "nurel", message: { id: "msg_original" }, model }, headers)
    const token = headers["x-nurel-frame"]
    const request = generationFetch(async (_url, init) => {
      assert.equal(new Headers(init.headers).get("x-nurel-frame"), null)
      if (outcome === "stream error") return new Response(new ReadableStream({ start(controller) { controller.error(new Error("Broken provider stream")) } }),
        { headers: { "content-type": "text/event-stream" } })
      return Response.json({}, { status: outcome === "http400" ? 400 : 200 })
    }, { "lan/fixture": {} }, { prepareFrame: (token, body, context) => frames.prepare(token, body, context), currentFrame: frames.current, forgetFrame: frames.forget })
    const response = await request(`http://fixture.invalid/v1/${outcome === "unsupported route" ? "embeddings" : "chat/completions"}`,
      { headers, body: JSON.stringify({ ...body, stream: outcome !== "nonstream" }) })
    if (outcome === "stream error") await assert.rejects(response.text(), /Broken provider stream/)
    assert.equal(frames.current(token), false)
  }))

test("completed prefix fields and proof describe the final successful wire after a template retry", async (t) => {
  const fixture = await normalPrefix(t)
  fixture.answers.push(Response.json({ error: { message: "extra inputs are not permitted: chat_template_kwargs" } }, { status: 400 }))
  await fixture.send({ ...fixture.body, chat_template_kwargs: { preserve_thinking: true } })
  assert.equal(fixture.sent.length, 2)
  assert.equal(fixture.sent[0].chat_template_kwargs.preserve_thinking, true)
  assert.equal(fixture.sent[1].chat_template_kwargs, undefined)
  const saved = await fixture.store.load(fixture.key)
  assert.equal(saved.fields.chat_template_kwargs, undefined, "the rejected template setting is not carried after restart")
  assert.deepEqual(saved.historyProof, await fixture.proof(fixture.sent[1]), "the completed certificate names the accepted final body")
})

for (const failure of ["http400", "network", "stream error"]) test(`a failed normal ${failure} preserves the completed prefix and certificate until a later success`, async (t) => {
  const fixture = await normalPrefix(t)
  await fixture.send(fixture.body)
  const before = await fixture.store.load(fixture.key)
  const failed = failure === "http400" ? Response.json({ error: { message: "Manual refusal" } }, { status: 400 })
    : failure === "network" ? new Error("Network refused")
    : new Response(new ReadableStream({ start(controller) { controller.error(new Error("Broken stream")) } }), { headers: { "content-type": "text/event-stream" } })
  fixture.answers.push(failed)
  const pending = fixture.send({ ...fixture.body, reasoning_effort: "high" })
  if (failure === "http400") assert.equal((await pending).status, 400)
  if (failure !== "http400") await assert.rejects(pending, /Network refused|Broken stream/)
  assert.deepEqual(await fixture.store.load(fixture.key), before, "a failed attempt cannot promote new fields beside an old proof")
  await fixture.send({ ...fixture.body, reasoning_effort: "low" })
  const completed = await fixture.store.load(fixture.key)
  assert.equal(completed.fields.reasoning_effort, "low", "a later completed request can still replace the prefix")
  assert.deepEqual(completed.historyProof, await fixture.proof(fixture.sent.at(-1)))
})

for (const streaming of [true, false]) test(`a superseded normal ${streaming ? "stream" : "response"} cannot replace a newer completed prefix, calibration or trace`, { timeout: 6000 }, async (t) => {
  const fixture = await normalPrefix(t)
  await fixture.send(fixture.body)
  const reached = Promise.withResolvers()
  const released = Promise.withResolvers()
  const held = {}
  fixture.answers.push(() => {
    reached.resolve()
    return streaming ? new Response(new ReadableStream({ start(controller) { held.controller = controller } }), { headers: { "content-type": "text/event-stream" } }) : released.promise
  })
  const older = fixture.send({ ...fixture.body, stream: streaming, reasoning_effort: "low" })
  await reached.promise
  await fixture.send({ ...fixture.body, reasoning_effort: "high" })
  const latest = await fixture.store.load(fixture.key)
  const trace = await fixture.prefixes.loadTrace("ses_wire")
  assert.equal(latest.fields.reasoning_effort, "high")
  assert.ok(latest.historyProof)
  const terminal = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Older answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 90, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`
  if (streaming) { held.controller.enqueue(new TextEncoder().encode(terminal)); held.controller.close() }
  if (!streaming) released.resolve(new Response(terminal, { headers: { "content-type": "text/event-stream" } }))
  await older
  assert.deepEqual(await fixture.store.load(fixture.key), latest, "an old terminal cannot roll back the completed pair or its calibration")
  assert.deepEqual(await fixture.prefixes.loadTrace("ses_wire"), trace, "the latest trace stays bound to the newer completed request")
})

for (const superseded of [false, true]) test(`live request metrics ${superseded ? "cannot replace a newer completed request" : "still reach the current request's caller"}`, async (t) => {
  const clock = { now: 0 }
  const live = []
  const fixture = await normalPrefix(t, { now: () => clock.now, onLive: (record) => live.push(record) })
  const held = {}
  fixture.answers.push(new Response(new ReadableStream({ start(controller) { held.controller = controller } }), { headers: { "content-type": "text/event-stream" } }))
  const response = await fixture.open({ ...fixture.body, reasoning_effort: "low" })
  const reader = response.body.getReader()
  held.controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "x" } }] })}\n\n`))
  await reader.read()
  if (superseded) await fixture.send({ ...fixture.body, reasoning_effort: "high" })
  clock.now = 2000
  held.controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Visible streamed output. ".repeat(10) }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`))
  held.controller.close()
  await reader.read()
  assert.equal((await reader.read()).done, true)
  assert.equal(live.length, superseded ? 0 : 1)
  if (!superseded) assert.equal(live[0].live.outputMs, 2000)
})

test("the latest completed request keeps useful prefix fields and calibration after its frame is evicted", { timeout: 6000 }, async (t) => {
  const fixture = await normalPrefix(t)
  await fixture.send(fixture.body)
  const reached = Promise.withResolvers()
  const held = {}
  fixture.answers.push(() => {
    reached.resolve()
    return new Response(new ReadableStream({ start(controller) { held.controller = controller } }), { headers: { "content-type": "text/event-stream" } })
  })
  const pending = fixture.send({ ...fixture.body, reasoning_effort: "high" })
  await reached.promise
  fixture.evict()
  held.controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Latest answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`))
  held.controller.close()
  await pending
  const saved = await fixture.store.load(fixture.key)
  assert.equal(saved.fields.reasoning_effort, "high")
  assert.ok(saved.charsPerToken >= 1.5 && saved.charsPerToken <= 8)
  assert.equal(saved.historyProof, undefined, "eviction loses structural proof, without discarding the actually completed wire fields")
})

// The cache-reuse form goes only where the frame proves the cached conversation and only as it is, when it
// fits; every doubt or failure sends the runtime's own request instead, within the same request.
test("a proven cached conversation is summarized in its cache-reuse form: the completed wire, its tools and one new instruction", async (t) => {
  const session = await provenSession(t)
  const response = await session.summarize()
  assert.equal(response.status, 200)
  await response.text()
  assert.equal(session.sent.length, 2)
  const [normal, summary] = session.sent
  assert.equal(JSON.stringify(summary.messages.slice(0, -1)), JSON.stringify(normal.messages), "the summary extends the cached conversation byte for byte")
  assert.deepEqual([summary.tools, summary.tool_choice], [normal.tools, normal.tool_choice])
  assert.match(summary.messages.at(-1).content, /^Create a new anchored summary[\s\S]*## Primary request and intent/)
})

test("an automatic summary whose cached prefix no longer matches the history goes as the runtime's own request", async (t) => {
  const session = await provenSession(t)
  const response = await session.summarize("Keep the edited evidence")
  assert.equal(response.status, 200)
  await response.text()
  const summary = session.sent[1]
  assert.deepEqual(summary.messages.map((message) => message.role), ["user"])
  assert.match(summary.messages[0].content, /^Here is the conversation so far:\n\n<conversation>\n\[User\]: Keep the edited evidence\n/)
  assert.equal(summary.tools, undefined)
  assert.deepEqual(session.guards, [])
})

test("a cache-reuse form its carried tools make too large for the context is dropped silently for the runtime's own request", async (t) => {
  const tools = [{ type: "function", function: { name: "read", description: "d".repeat(300000), parameters: { type: "object" } } }]
  const session = await provenSession(t, { context: 100000, tools })
  const response = await session.summarize()
  assert.equal(response.status, 200)
  assert.match(await response.text(), /Visible summary\./)
  assert.equal(session.sent.length, 2)
  assert.equal(session.sent[0].tools[0].function.description.length, 300000)
  assert.deepEqual(session.sent[1].messages.map((message) => message.role), ["user"])
  assert.equal(session.sent[1].tools, undefined)
  assert.equal(session.sent[1].tool_choice, undefined)
})

// The session's own tool_choice goes with the cache-reuse form, "none" included; a call answering it falls back all the same.
for (const toolChoice of ["auto", "none"]) test(`a cache-reuse summary (tool_choice ${toolChoice}) that opens with a tool call is answered by the runtime's own request, and the runtime reads only the summary`, async (t) => {
  const session = await provenSession(t, { toolChoice })
  const call = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "Let me completely rebuild it from scratch." } }] })}\n\n`
    + `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] } }] })}\n\n`
    + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`
  session.replies.push(() => new Response(call, { headers: { "content-type": "text/event-stream" } }))
  const text = await (await session.summarize()).text()
  assert.equal(session.sent.length, 3, "the normal request, the cache-reuse form, then the plain request")
  assert.ok(session.sent[1].tools.length)
  assert.equal(session.sent[1].tool_choice, toolChoice)
  assert.deepEqual(session.sent[2].messages.map((message) => message.role), ["user"], "the plain request is the runtime's serialized one")
  assert.equal(session.sent[2].tool_choice, undefined)
  assert.equal(session.sent[2].tools, undefined)
  assert.doesNotMatch(text, /tool_calls/)
  assert.match(text, /Visible summary\./)
  assert.match(text, /data: \[DONE\]\n\n$/)
  await setImmediate()
  assert.deepEqual(session.guards.map((entry) => [entry.guard, entry.outcome]), [["summary", "plain"]])
})

test("a cache-reuse summary the server refuses is answered by the runtime's own request within the same request", async (t) => {
  const session = await provenSession(t)
  session.replies.push(() => Response.json({ error: { message: "tools are not supported for this deployment" } }, { status: 400 }))
  const response = await session.summarize()
  assert.equal(response.status, 200)
  assert.match(await response.text(), /Visible summary\./)
  assert.equal(session.sent.length, 3)
  assert.ok(session.sent[1].tools.length)
  assert.equal(session.sent[2].tools, undefined)
})

// Real frame conversion, durable prefix storage and stream completion; the
// provider boundary supplies controlled responses without global seams.
async function normalPrefix(t, timing = {}) {
  const previous = CAPABILITIES.version
  useRuntime("1.19.3")
  t.after(() => useRuntime(previous))
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-normal-prefix-"))
  removeLast(t, directory)
  await (await cacheLayoutStore(directory)).admit("ses_wire", undefined, 0)
  const model = { id: "fixture", providerID: "lan", api: { id: "wire-fixture", npm: "@ai-sdk/openai-compatible" }, capabilities: { interleaved: false } }
  const head = [{ info: { id: "msg_wire", role: "user", sessionID: "ses_wire" }, parts: [{ id: "prt_wire", sessionID: "ses_wire", messageID: "msg_wire", type: "text", text: "Original evidence" }] }]
  const frames = summaryFrames({ directory: "/fixture", client: {} }, directory)
  t.after(() => frames.dispose())
  const captured = []
  const capture = () => {
    frames.history(head)
    const headers = { "x-nurel-generation": "lan/fixture", "x-nurel-agent": "nurel", [CAPABILITIES.sessionHeader]: "ses_wire" }
    frames.headers({ sessionID: "ses_wire", agent: "nurel", message: { id: "msg_wire" }, model }, headers)
    captured.push(headers["x-nurel-frame"])
    return headers
  }
  const body = { model: "wire-fixture", stream: true, messages: [{ role: "system", content: "Frozen system" }, { role: "user", content: "Original evidence" }] }
  const store = summaryPrefixStore(directory)
  const prefixes = prefixState(directory)
  const url = `http://${path.basename(directory)}.invalid/v1/chat/completions`
  const answers = []
  const sent = []
  const wrapped = generationFetch(async (_url, init) => {
    sent.push(JSON.parse(init.body))
    const answer = answers.shift()
    if (answer instanceof Error) throw answer
    if (typeof answer === "function") return answer()
    return answer ?? new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Completed answer" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }, { "lan/fixture": { repetitionGuard: false } }, {
    prefixStore: store, prefixState: prefixes, now: timing.now, onLive: timing.onLive,
    prepareFrame: (token, body, context) => frames.prepare(token, body, context), currentFrame: frames.current, forgetFrame: frames.forget,
  })
  const open = (body) => wrapped(url, { headers: capture(), body: JSON.stringify(body) })
  return { answers, sent, body, store, prefixes, open, evict: () => frames.forget(captured.at(-1)), key: JSON.stringify([url, body.model, undefined, "ses_wire"]),
    async send(body) {
      const response = await open(body)
      await response.text()
      return response
    },
    async proof(body) { return (await frames.prepare(capture()["x-nurel-frame"], body, { session: "ses_wire", reference: "lan/fixture" })).proof },
  }
}

// Exercise the real frame/proof/layout/provider pipeline with a controlled SDK
// boundary. No runtime process, endpoint, global seam or ordinary-history file.
async function withHeldSummary(t, work) {
  const previous = CAPABILITIES.version
  useRuntime("1.19.3")
  t.after(() => useRuntime(previous))
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-summary-frame-"))
  removeLast(t, directory)
  await (await cacheLayoutStore(directory)).admit("ses_deadline", undefined, 0)
  const held = Promise.withResolvers()
  const started = Promise.withResolvers()
  const state = { calls: 0, dispatches: 0 }
  const frames = summaryFrames({ directory: "/fixture", client: { session: {
    messages: () => { state.calls++; started.resolve(); return held.promise },
    message: () => { state.calls++; throw new Error("A late lookup must not run") },
  } } }, directory)
  t.after(() => frames.dispose())
  const model = { id: "fixture", providerID: "lan", api: { id: "wire-fixture", npm: "@ai-sdk/openai-compatible" }, capabilities: { interleaved: false } }
  const head = [{ info: { id: "msg_original", role: "user", sessionID: "ses_deadline" },
    parts: [{ id: "prt_original", sessionID: "ses_deadline", messageID: "msg_original", type: "text", text: "Keep the original evidence" }] }]
  frames.history(head)
  const normal = {}
  frames.headers({ sessionID: "ses_deadline", agent: "nurel", message: { id: "msg_original" }, model }, normal)
  const body = { model: "wire-fixture", messages: [{ role: "system", content: "Frozen system" }, { role: "user", content: "Keep the original evidence" }] }
  const prepared = await frames.prepare(normal["x-nurel-frame"], body, { session: "ses_deadline", reference: "lan/fixture" })
  assert.ok(prepared.proof)
  const headers = { "x-nurel-generation": "lan/fixture", "x-nurel-agent": transcript.summaryAgent, [CAPABILITIES.sessionHeader]: "ses_deadline" }
  frames.headers({ sessionID: "ses_deadline", agent: transcript.summaryAgent, message: { id: "msg_marker" }, model }, headers)
  const prefix = { system: body.messages.slice(0, 1), fields: {}, historyProof: prepared.proof }
  const fetch = generationFetch(async (_url, init) => {
    state.dispatches++
    state.sent = JSON.parse(init.body)
    return summaryStream()
  }, { "lan/fixture": { context: 524288 } }, {
    prefixStore: { load: async () => prefix },
    prepareFrame: (token, request, context) => frames.prepare(token, request, context), currentFrame: frames.current, forgetFrame: frames.forget,
  })
  return work({ frames, token: headers["x-nurel-frame"], held, started, state, head, model, body, prefix,
    send: (signal) => fetch("http://fixture.invalid/v1/chat/completions", { headers, signal,
      body: JSON.stringify({ model: "wire-fixture", messages: [{ role: "user", content: "The native envelope is not yet validated" }] }) }) })
}

const NATIVE_SUMMARY = "Here is the conversation so far: the serialized native history."

function summaryStream() {
  return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Visible summary." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } })
}

// A user's request, then three reads of renders whose images (each `megabytes` of PNG bytes)
// the runtime keeps as data URLs, as a session of Blender renders does.
function largeHead(megabytes = 5) {
  const session = "ses_large"
  return [
    { info: { id: "msg_user", role: "user", sessionID: session }, parts: [{ id: "prt_user", sessionID: session, messageID: "msg_user", type: "text", text: "Review the renders." }] },
    { info: { id: "msg_reads", role: "assistant", sessionID: session, providerID: "lan", modelID: "fixture" }, parts: [0, 1, 2].map((index) => ({
      id: `prt_read_${index}`, sessionID: session, messageID: "msg_reads", type: "tool", tool: "read", callID: `call_read_${index}`,
      state: { status: "completed", input: { filePath: `renders/view-${index}.png` }, output: "Image read successfully", title: "", metadata: {}, time: { start: 1, end: 2 },
        attachments: megabytes ? [{ id: `prt_image_${index}`, sessionID: session, messageID: "msg_reads", type: "file", mime: "image/png",
          url: `data:image/png;base64,${Buffer.alloc(megabytes * 1024 * 1024, index + 1).toString("base64")}` }] : [] } })) },
  ]
}

// One summary request through the real frame, frozen layout and provider pipeline, after the
// runtime handed `head` to the hooks. Its SDK finds no running summary, so identity stays
// unverified; the completed normal prefix carries `proof` when given.
async function withSummary(t, { head, layout = true, vision = false, proof, client, beforeSend, agent = transcript.summaryAgent } = {}) {
  const previous = CAPABILITIES.version
  useRuntime("1.19.3")
  t.after(() => useRuntime(previous))
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-summary-fallback-"))
  removeLast(t, directory)
  if (layout) await (await cacheLayoutStore(directory)).admit("ses_large", undefined, 0)
  const frames = summaryFrames({ directory: "/fixture", client: client ?? { session: { messages: async () => ({ data: [] }), message: async () => ({ data: undefined }) } } }, directory)
  t.after(() => frames.dispose())
  const model = { id: "fixture", providerID: "lan", api: { id: "wire-fixture", npm: "@ai-sdk/openai-compatible" }, capabilities: { interleaved: false } }
  const sent = []
  const fetch = generationFetch(async (_url, init) => { sent.push(JSON.parse(init.body)); return summaryStream() }, Object.fromEntries(["lan/fixture", "lan/other"].map((reference) => [reference, { context: 524288, ...(vision ? { vision } : {}) }])), {
    prefixStore: { load: async () => ({ system: [{ role: "system", content: "Frozen system" }], fields: {}, ...(proof ? { historyProof: proof } : {}) }) },
    prepareFrame: (token, request, context) => frames.prepare(token, request, context), currentFrame: frames.current, forgetFrame: frames.forget,
  })
  const headers = { "x-nurel-generation": "lan/fixture", "x-nurel-agent": agent, [CAPABILITIES.sessionHeader]: "ses_large" }
  // As the generation plugin's history hook does: restore first, then capture.
  const shown = head && (await frames.restore(head) ?? head)
  if (head) {
    frames.history(shown)
    frames.headers({ sessionID: "ses_large", agent, message: { id: "msg_marker" }, model }, headers)
  }
  const frame = headers["x-nurel-frame"]
  await beforeSend?.({ frames, headers, model })
  const response = await fetch("http://fixture.invalid/v1/chat/completions", { headers,
    body: JSON.stringify({ model: "wire-fixture", stream: true, messages: [{ role: "user", content: NATIVE_SUMMARY }] }) })
  return { response, sent, frame, shown }
}

// A session whose completed normal turn proved its wire, through the real frame, frozen layout, prefix and
// provider pipeline, then its summary as the runtime sends it: the head's serialized envelope, while the
// runtime's summary assistant runs. `replies` answers each provider request after the normal turn in turn (a
// complete stream once it runs out); `summarize(text)` summarizes a head whose user wrote text.
async function provenSession(t, { context = 524288, tools = [{ type: "function", function: { name: "read", parameters: { type: "object" } } }], toolChoice = "auto" } = {}) {
  const previous = CAPABILITIES.version
  useRuntime("1.19.3")
  t.after(() => useRuntime(previous))
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-proven-summary-"))
  removeLast(t, directory)
  await (await cacheLayoutStore(directory)).admit("ses_proven", undefined, 0)
  const running = { id: "msg_summary", role: "assistant", agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true, sessionID: "ses_proven",
    parentID: "msg_marker", providerID: "lan", modelID: "fixture", path: { cwd: "/fixture" }, time: { created: 1 } }
  const frames = summaryFrames({ directory: "/fixture", client: { session: {
    messages: async () => ({ data: [{ info: running, parts: [] }] }),
    message: async (request) => ({ data: request.path.messageID === "msg_marker"
      ? { info: { id: "msg_marker", role: "user", sessionID: "ses_proven" }, parts: [{ type: "compaction", auto: true }] } : undefined }),
  } } }, directory)
  t.after(() => frames.dispose())
  const model = { id: "fixture", providerID: "lan", api: { id: "wire-fixture", npm: "@ai-sdk/openai-compatible" }, capabilities: { interleaved: false } }
  const head = (text) => [{ info: { id: "msg_original", role: "user", sessionID: "ses_proven" }, parts: [{ id: "prt_original", sessionID: "ses_proven", messageID: "msg_original", type: "text", text }] }]
  const sent = []
  const replies = []
  const guards = []
  const fetch = generationFetch(async (_url, init) => { sent.push(JSON.parse(init.body)); return replies.shift()?.() ?? summaryStream() }, { "lan/fixture": { context, repetitionGuard: false } }, {
    onGuard: (entry) => guards.push(entry), prepareFrame: (token, request, context) => frames.prepare(token, request, context), currentFrame: frames.current, forgetFrame: frames.forget,
  })
  const turn = (agent, messageID, text, body) => {
    frames.history(head(text))
    const headers = { "x-nurel-generation": "lan/fixture", "x-nurel-agent": agent, [CAPABILITIES.sessionHeader]: "ses_proven" }
    frames.headers({ sessionID: "ses_proven", agent, message: { id: messageID }, model }, headers)
    return fetch("http://fixture.invalid/v1/chat/completions", { headers, body: JSON.stringify(body) })
  }
  await (await turn("nurel", "msg_original", "Keep the original evidence", { model: "wire-fixture", stream: true, tools, tool_choice: toolChoice,
    messages: [{ role: "system", content: "Frozen system" }, { role: "user", content: "Keep the original evidence" }] })).text()
  return { sent, replies, guards, summarize: (text = "Keep the original evidence") => turn(transcript.summaryAgent, "msg_marker", text, { model: "wire-fixture", stream: true,
    messages: [{ role: "user", content: `Here is the conversation so far:\n\n<conversation>\n[User]: ${text}\n</conversation>\n\nCreate a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.\n\n${transcript.summaryTemplate}` }] }) }
}

// A runtime SDK client over a stored session (oldest first), paged newest first as the runtime pages
// it, with an optional pending revert, that records any part written through the runtime's part route.
function storedSession(stored, patched, revert) {
  return {
    session: {
      get: async (request) => ({ data: { id: request.path.id, ...revert ? { revert } : {} } }),
      messages: async (request) => {
        const end = request.query.before ? Number(request.query.before) : stored.length
        const start = Math.max(0, end - request.query.limit)
        return { data: structuredClone(stored.slice(start, end)), response: { headers: new Headers(start > 0 ? { "x-next-cursor": String(start) } : {}) } }
      },
      message: async () => ({ data: undefined }),
    },
    _client: { patch: async (request) => { patched.push(structuredClone(request)); return { data: request.body } } },
  }
}
