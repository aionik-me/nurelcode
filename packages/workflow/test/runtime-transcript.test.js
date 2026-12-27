import { test } from "node:test"
import assert from "node:assert/strict"
import { EXPECTATIONS, requestSession, transcript, useRuntime } from "../src/engine/index.js"
import { STEP_LIMIT_NOTICE, isStepLimitNotice, withoutStepLimitEcho } from "../src/step-limit.js"
import { CONTINUE_TEXT, compactionUser, synthetic } from "../src/team-lineage.js"
import { workflowStatus } from "../src/status.js"

test("provider state reads only the pinned affinity identity and leaves caller validation intact", () => {
  assert.equal(requestSession(new Headers({ "X-Session-Affinity": "ses_current" })), "ses_current")
  assert.equal(requestSession(new Headers()), null)
  assert.equal(requestSession(new Headers({ "x-session-id": "ses_candidate", "x-parent-session-id": "ses_parent" })), null)
  assert.equal(requestSession(new Headers({ "x-session-affinity": "not a native id" })), "not a native id")
})

test("displayed abort diagnostics keep their native meaning without conferring retry evidence", () => {
  const roster = { main: { id: "nurel" }, specialists: [{ id: "code-review", kind: "agent", enabled: true }] }
  const status = (error) => workflowStatus(roster, { parts: [{ type: "tool", tool: "task", state: {
    status: "error", input: { subagent_type: "code-review" }, error,
  } }] }).specialists[0]
  for (const error of ["MessageAbortedError", "MessageAbortedError: Aborted.", "Aborted.",
    "Background task ses_contract failed: MessageAbortedError: Aborted."]) {
    assert.equal(status(error).status, "interrupted")
    assert.equal(status(error).detail, error, "the complete diagnostic remains available")
  }
  for (const error of ["MessageAbortedErrorish", "MessageAbortedError: timeout", "APIError", "ContentFilterError"])
    assert.equal(status(error).status, "error")
  assert.equal(transcript.isAbortDiagnostic(undefined), false)
})

test("summary identity requires every native marker and does not imply completion", () => {
  const summary = { role: "assistant", agent: "compaction", mode: "compaction", summary: true, time: { created: 1 } }
  assert.equal(transcript.isSummary(summary), true)
  assert.equal(transcript.isRunning(summary), true)
  assert.equal(transcript.isFinished(summary), false)
  for (const change of [{ role: "user" }, { agent: "nurel-writer" }, { mode: "subagent" }, { summary: false }, { summary: "true" }])
    assert.equal(transcript.isSummary({ ...summary, ...change }), false, JSON.stringify(change))
  assert.equal(transcript.isSummary(undefined), false)
  assert.equal([summary].filter(transcript.isSummary).length, 1, "predicates can be passed to array methods")
  assert.equal(transcript.isSummary({ ...summary, finish: "length", error: { name: "APIError" } }), true, "identity does not authorize a failed summary")
})

test("compaction turn recognition includes manual markers while admission requires automatic markers", () => {
  const marker = { info: { role: "user" }, parts: [{ type: "compaction", auto: true }] }
  assert.equal(transcript.isCompactionUser(marker), true)
  assert.equal(compactionUser(marker), true)
  assert.equal([marker].filter(transcript.isAutoCompaction).length, 1)
  const manual = { ...marker, parts: [{ type: "compaction", auto: false }] }
  assert.equal(transcript.isCompactionUser(manual), true)
  assert.equal(compactionUser(manual), false)
  for (const changed of [undefined, {}, { ...marker, info: { role: "assistant" } }, { ...marker, parts: [] }, { ...marker, parts: [null] },
    { ...marker, parts: [...marker.parts, { type: "text", text: "extra" }] }]) {
    assert.equal(transcript.isCompactionUser(changed), false)
    assert.equal(transcript.isAutoCompaction(changed), false)
  }
  assert.equal(compactionUser({ ...marker, parts: [{ type: "compaction", auto: "true" }] }), false)
})

test("synthetic continuation requires exact native text and carries no frozen system of its own", () => {
  const continuation = { info: { role: "user" }, parts: [{ type: "text", text: CONTINUE_TEXT, synthetic: true }] }
  assert.equal(synthetic(continuation), true)
  assert.equal(CONTINUE_TEXT, transcript.continueText)
  assert.equal(synthetic({ ...continuation, parts: [{ ...continuation.parts[0], metadata: { compaction_continue: true } }] }), true)
  for (const changed of [{ ...continuation, info: { role: "assistant" } }, { ...continuation, info: { role: "user", system: "FROZEN" } },
    { ...continuation, parts: [{ ...continuation.parts[0], synthetic: false }] },
    { ...continuation, parts: [{ ...continuation.parts[0], text: CONTINUE_TEXT + " and push" }] },
    { ...continuation, parts: [{ type: "text", text: "Anything", synthetic: true, metadata: { compaction_continue: true } }] },
    { ...continuation, parts: [...continuation.parts, { type: "text", text: "extra" }] }])
    assert.equal(synthetic(changed), false)
})

test("successful final evidence requires a positive safe timestamp and excludes tools, summaries and errors", () => {
  const final = { role: "assistant", time: { completed: 2 }, finish: "stop" }
  assert.equal(transcript.isFinished(final), true)
  assert.equal(transcript.isRunning(final), false)
  for (const completed of [undefined, null, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "2"])
    assert.equal(transcript.isFinished({ ...final, time: { completed } }), false, String(completed))
  for (const change of [{ role: "user" }, { finish: "tool-calls" }, { finish: "length" }, { finish: "error" },
    { error: { name: "APIError" } }, { summary: true }])
    assert.equal(transcript.isFinished({ ...final, ...change }), false)
  assert.equal(transcript.isRunning({ role: "assistant", time: {} }), true)
  assert.equal(transcript.isRunning({ role: "assistant", error: { name: "MessageAbortedError" } }), false)
  assert.equal(transcript.isRunning({ role: "user" }), false)
  assert.equal(transcript.isRunning(undefined), false)
})

test("native failures normalize names and numeric status without treating unknown names as known kinds", () => {
  for (const [name, kind] of [["MessageAbortedError", "aborted"], ["ContextOverflowError", "overflow"], ["APIError", "api"],
    ["ContentFilterError", "filtered"], ["StructuredOutputError", "other"], ["toString", "other"], ["__proto__", "other"]])
    assert.deepEqual(transcript.failure({ role: "assistant", error: { name, data: { statusCode: 429 } } }), { kind, status: 429 })
  for (const statusCode of [undefined, "503", 1.5, NaN])
    assert.deepEqual(transcript.failure({ role: "assistant", error: { name: "APIError", data: { statusCode } } }), { kind: "api", status: undefined })
  assert.equal(transcript.failure({ role: "user", error: { name: "APIError" } }), undefined)
  assert.equal(transcript.failure({ role: "assistant" }), undefined)
  assert.equal(transcript.failure(undefined), undefined)
})

test("default summary request recognition is exact and cannot identify custom prompts or confer authority", (t) => {
  useRuntime("1.19.4")
  t.after(() => useRuntime(undefined))
  const text = "Create a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.\n<conversation>Focus on what comes next.</conversation>"
  assert.equal(transcript.summaryRequest({ messages: [{ role: "system", content: "Native summary" }, { role: "user", content: text }] }), true)
  assert.equal(transcript.summaryRequest({ messages: [{ role: "user", content: [{ type: "text", text }] }] }), true)
  for (const body of [undefined, null, {}, { messages: {} }, { messages: [] }, { messages: [{ role: "assistant", content: text }] },
    { messages: [{ role: "user", content: "Summarize this task" }] },
    { messages: [{ role: "user", content: "Quoted: " + text }] },
    { messages: [{ role: "user", content: text }, { role: "user", content: "Continue" }] }])
    assert.equal(transcript.summaryRequest(body), false)
})

test("step-limit matching and adapter expectations retain the native vocabulary", () => {
  assert.equal(STEP_LIMIT_NOTICE, transcript.stepLimitNotice)
  assert.equal(isStepLimitNotice(STEP_LIMIT_NOTICE.replace(/\s+/g, " ")), true)
  assert.equal(withoutStepLimitEcho("</think>\n" + STEP_LIMIT_NOTICE + "\nWork is saved."), "Work is saved.")
  assert.deepEqual(EXPECTATIONS.transcript.summary, { role: "assistant", agent: "compaction", mode: "compaction", summary: true })
  assert.deepEqual(EXPECTATIONS.transcript.compactionPart, { type: "compaction", auto: true })
  assert.equal(EXPECTATIONS.transcript.continueText, CONTINUE_TEXT)
  assert.equal(EXPECTATIONS.transcript.stepLimitNotice, STEP_LIMIT_NOTICE)
})
