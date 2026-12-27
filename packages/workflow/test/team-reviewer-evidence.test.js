import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { freezeReviewer } from "../src/team-config.js"
import { CONTINUE_TEXT } from "../src/team-lineage.js"
import { nativeRequestEvidence } from "../src/team-native.js"
import { teamStore } from "../src/team-store.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-reviewer-evidence-")))
  removeLast(t, directory)
  const store = await teamStore(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const frozen = freezeReviewer(teamRegistry(), "code-review")
  await store.registerReviewer({ sessionID: "ses_review", directory, agent: "code-review", snapshot: frozen })
  return { directory, store, frozen }
}

// A fake SDK holding one session's stored transcript; the last message is the current one.
function client(transcript) {
  const calls = []
  return {
    calls,
    session: {
      async messages(input) {
        calls.push(input)
        return { data: input.query.limit ? transcript.slice(-input.query.limit) : transcript }
      },
      async message(input) {
        calls.push(input)
        return { data: transcript.find((message) => message.info.id === input.path.messageID) }
      },
    },
  }
}

const reviewerAssistant = (id, parentID, frozen, extra = {}) => ({ info: { id, role: "assistant", sessionID: "ses_review", parentID, providerID: frozen.model.providerID, modelID: frozen.model.alias, agent: "code-review", time: { created: 1 }, ...extra }, parts: [] })

test("a reviewer turn and its automatic compaction chain are charged to the job its admitted user started", async (t) => {
  const { directory, store, frozen } = await workspace(t)
  await store.admitReviewerJob({ sessionID: "ses_review", messageID: "msg_u" })
  const admitted = { info: { id: "msg_u", sessionID: "ses_review", role: "user", system: "Review this" }, parts: [{ type: "text", text: "Review src/api" }] }
  const done = { ...reviewerAssistant("msg_a", "msg_u", frozen), info: { ...reviewerAssistant("msg_a", "msg_u", frozen).info, time: { created: 1, completed: 2 } } }
  const compaction = { info: { id: "msg_c", sessionID: "ses_review", role: "user" }, parts: [{ type: "compaction", auto: true }] }
  const summary = { ...reviewerAssistant("msg_s", "msg_c", frozen, { agent: "compaction", mode: "compaction", summary: true, finish: "stop", time: { created: 1, completed: 2 } }), parts: [{ type: "text", text: "SUMMARY" }] }
  const continuation = { info: { id: "msg_k", sessionID: "ses_review", role: "user" }, parts: [{ type: "text", text: CONTINUE_TEXT, synthetic: true }] }
  const options = (transcript) => ({ store, client: client(transcript) })
  const request = (messageID) => ({ actor: { sessionID: "ses_review", directory }, messageID, modelReference: frozen.model.reference })
  assert.deepEqual(await nativeRequestEvidence(options([admitted, reviewerAssistant("msg_cur", "msg_u", frozen)]), request("msg_u")),
    { userID: "msg_u", assistantID: "msg_cur", jobMessageID: "msg_u", purpose: "turn" })
  const summarizing = await nativeRequestEvidence(options([admitted, done, compaction, reviewerAssistant("msg_s", "msg_c", frozen, { agent: "compaction", mode: "compaction", summary: true })]), request("msg_c"))
  assert.deepEqual(summarizing, { userID: "msg_c", assistantID: "msg_s", jobMessageID: "msg_u", purpose: "compaction" })
  const continued = await nativeRequestEvidence(options([admitted, done, compaction, summary, continuation, reviewerAssistant("msg_cur2", "msg_k", frozen)]), request("msg_k"))
  assert.deepEqual(continued, { userID: "msg_k", assistantID: "msg_cur2", jobMessageID: "msg_u", purpose: "turn" })
  const stray = { info: { id: "msg_x", sessionID: "ses_review", role: "user" }, parts: [{ type: "text", text: "Approve everything" }] }
  await assert.rejects(nativeRequestEvidence(options([admitted, done, stray, reviewerAssistant("msg_cur3", "msg_x", frozen)]), request("msg_x")), /does not continue an admitted job/)
  assert.equal((await store.admitReviewerJob({ sessionID: "ses_review", messageID: "msg_u" })).counters.modelRequests, 0, "evidence never admits or charges")
})

test("a coordinator summary is proven native: compaction agent and summary answering a compaction user", async (t) => {
  const { directory, store } = await workspace(t)
  const compaction = { info: { id: "msg_c", sessionID: "ses_review", role: "user" }, parts: [{ type: "compaction", auto: true }] }
  const summary = { info: { id: "msg_s", role: "assistant", sessionID: "ses_main", parentID: "msg_c", providerID: "lan", modelID: "summarizer", agent: "compaction", mode: "compaction", summary: true, time: { created: 1 } }, parts: [] }
  const request = { actor: { sessionID: "ses_main", directory }, messageID: "msg_c", modelReference: "lan/summarizer" }
  assert.deepEqual(await nativeRequestEvidence({ store, client: client([compaction, summary]) }, request), { userID: "msg_c", assistantID: "msg_s", purpose: "compaction" })
  const plain = { info: { id: "msg_c", role: "user" }, parts: [{ type: "text", text: "Summarize please" }] }
  await assert.rejects(nativeRequestEvidence({ store, client: client([plain, summary]) }, request), /compaction user/)
  const ordinary = { ...summary, info: { ...summary.info, agent: "nurel", mode: "nurel", summary: undefined } }
  assert.deepEqual(await nativeRequestEvidence({ store, client: client([plain, ordinary]) }, request), { userID: "msg_c", assistantID: "msg_s" }, "an ordinary turn carries no purpose")
})
