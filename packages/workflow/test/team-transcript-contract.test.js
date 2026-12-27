import { test } from "node:test"
import assert from "node:assert/strict"
import { reviewFinalEvidence, reviewInfrastructureEvidence } from "../src/team-review-input.js"

// Inject only the durable runner and SDK boundaries. Exercise the production evidence
// readers and lineage checks without running a runtime, provider or gate command.
function fixture() {
  const actor = { role: "reviewer", reviewID: "review_contract", sessionID: "ses_review", directory: "/private/review", agent: "code-review",
    snapshot: { model: { reference: "lan/reviewer" } } }
  const input = { id: "input_contract", digest: "frozen", stage: "frozen", status: "bound", messageID: "msg_user", deadlineAt: Date.now() + 60000 }
  const state = { messages: [], reads: [], checks: 0 }
  const options = {
    reviewRunner: {
      async inspect(id) { assert.equal(id, actor.reviewID); return { input } },
      async current(current, messageID) {
        assert.equal(current, actor)
        assert.equal(messageID, input.messageID)
        state.checks++
        return input
      },
    },
    client: { session: { async messages(request) {
      assert.equal(request.path.id, actor.sessionID)
      assert.equal(request.query.directory, actor.directory)
      state.reads.push(request)
      return { data: request.query.limit ? state.messages.slice(-request.query.limit) : state.messages }
    } } },
  }
  const final = { id: "msg_final", role: "assistant", sessionID: actor.sessionID, agent: actor.agent, parentID: input.messageID,
    providerID: "lan", modelID: "reviewer", time: { completed: 2 }, finish: "stop" }
  state.messages.push({ info: final, parts: [{ type: "text", text: "Reviewed" }] })
  return { actor, input, state, options, final }
}

test("review final validation retains frozen model and exact latest transcript checks", async () => {
  const f = fixture()
  assert.deepEqual(await reviewFinalEvidence(f.options, f.actor, f.final), { userID: "msg_user", assistantID: "msg_final", finished: true })
  assert.equal(f.state.reads.length, 1)
  f.state.messages[0].info = { ...f.final, id: "msg_later" }
  await assert.rejects(reviewFinalEvidence(f.options, f.actor, f.final), /changed before settlement/)
  await assert.rejects(reviewFinalEvidence(f.options, f.actor, { ...f.final, modelID: "other" }), /completed frozen reviewer/)
})

test("review finals refuse malformed completion evidence before any SDK lookup", async () => {
  const f = fixture()
  for (const completed of [undefined, null, 0, -1, 1.5, "2", Infinity])
    await assert.rejects(reviewFinalEvidence(f.options, f.actor, { ...f.final, time: { completed } }), /completed frozen reviewer/)
  for (const changed of [{ ...f.final, summary: true }, { ...f.final, role: "user" }, { ...f.final, agent: "other" },
    { ...f.final, finish: "content-filter", error: { name: "ContentFilterError" } }, { ...f.final, error: { name: "UnknownError" } }])
    await assert.rejects(reviewFinalEvidence(f.options, f.actor, changed), /completed frozen reviewer/)
  assert.equal(f.state.reads.length, 0)
  assert.equal(f.state.checks, 0)
})

// The live failure: the runtime ends its loop on a reply cut off at a length limit and returns
// that turn. It is the reviewer's final, not a finished one, so the runner nudges it for its
// verdict instead of leaving the review interrupted.
test("a completed reviewer turn that did not stop normally is unfinished final evidence", async () => {
  for (const changed of [{ finish: "length" }, { finish: "unknown" }, { finish: "other" }]) {
    const f = fixture()
    const final = { ...f.final, ...changed }
    f.state.messages[0].info = final
    assert.deepEqual(await reviewFinalEvidence(f.options, f.actor, final), { userID: "msg_user", assistantID: "msg_final", finished: false })
    assert.equal(f.state.reads.length, 1)
  }
})

test("only admitted abort, overflow and numeric transient API failures retire review infrastructure", async () => {
  for (const error of [{ name: "MessageAbortedError" }, { name: "ContextOverflowError" },
    { name: "APIError", data: { statusCode: 429 } }, { name: "APIError", data: { statusCode: 503 } }]) {
    const f = fixture()
    const assistant = { ...f.final, finish: "error", error }
    f.state.messages[0].info = assistant
    const deadline = f.input.deadlineAt
    const evidence = await reviewInfrastructureEvidence(f.options, f.actor, assistant)
    assert.equal(evidence.reason, error.name === "MessageAbortedError" ? "aborted" : "native-error")
    assert.equal(evidence.errorName, error.name)
    assert.equal(evidence.userID, f.input.messageID)
    assert.equal(evidence.status, error.data?.statusCode ?? null)
    assert.equal(f.input.deadlineAt, deadline)
    assert.equal(f.state.reads.length, 1)
  }
})

test("filtered, permanent and malformed API failures cannot acquire infrastructure retry evidence", async () => {
  for (const error of [{ name: "ContentFilterError" }, { name: "StructuredOutputError" }, { name: "toString" },
    { name: "APIError", data: { statusCode: 400 } }, { name: "APIError", data: { statusCode: "503" } },
    { name: "APIError", data: { statusCode: 503.5 } }]) {
    const f = fixture()
    assert.equal(await reviewInfrastructureEvidence(f.options, f.actor, { ...f.final, finish: "error", error }), undefined)
    assert.equal(f.state.reads.length, 0)
    assert.equal(f.state.checks, 0)
  }
})

test("review infrastructure retirement still requires complete, current and matching native evidence", async () => {
  const f = fixture()
  const failed = { ...f.final, finish: "error", error: { name: "MessageAbortedError" } }
  await assert.rejects(reviewInfrastructureEvidence(f.options, f.actor, { ...failed, time: {} }), /not its frozen reviewer/)
  await assert.rejects(reviewInfrastructureEvidence(f.options, f.actor, { ...failed, sessionID: "ses_other" }), /not its frozen reviewer/)
  await assert.rejects(reviewInfrastructureEvidence(f.options, f.actor, failed), /changed before retirement/)
})

test("a summary can retire a compacted review only through its original admitted compaction chain", async () => {
  const f = fixture()
  const user = { info: { id: f.input.messageID, sessionID: f.actor.sessionID, role: "user" }, parts: [{ type: "text", text: "Review candidate" }] }
  const marker = { info: { id: "msg_compact", sessionID: f.actor.sessionID, role: "user" }, parts: [{ type: "compaction", auto: true }] }
  const summary = { ...f.final, id: "msg_summary", parentID: marker.info.id, agent: "compaction", mode: "compaction", summary: true }
  f.state.messages = [user, { info: f.final, parts: [] }, marker, { info: summary, parts: [{ type: "text", text: "Summary" }] }]
  const evidence = await reviewInfrastructureEvidence(f.options, f.actor, summary)
  assert.deepEqual(evidence, { reason: "compacted", source: "compaction", userID: user.info.id, assistantID: summary.id, errorName: null, status: null })
  marker.parts[0].auto = false
  await assert.rejects(reviewInfrastructureEvidence(f.options, f.actor, summary), /does not belong to the bound input/)
})
