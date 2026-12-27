import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { readCacheLog } from "../src/prefix-trace.js"
import { CAPABILITIES, RUNTIME, transcript, useRuntime } from "../src/engine/index.js"
import { conversation, environmentBlock, model, requestBody, requestPath, requestSystem, requestTools, summaryBody } from "./fixtures/request-path.js"
import { removeLast } from "./fixtures/remove-last.js"

const GOLDEN = new URL("./fixtures/request-path-parity.json", import.meta.url)
const UPDATE = process.env.UPDATE_GOLDENS === "1"

test("the request path sends and keeps exactly the recorded bytes on fresh, continued and image sessions", { timeout: 60000 }, async (t) => {
  const recorded = { fresh: await fresh(t), continued: await continued(t), images: await continued(t, { images: true }) }
  if (UPDATE) await writeFile(GOLDEN, `${JSON.stringify(recorded, null, 1)}\n`)
  const golden = JSON.parse(await readFile(GOLDEN, "utf8"))
  for (const scenario of Object.keys(golden)) {
    assert.equal(recorded[scenario].length, golden[scenario].length, `${scenario}: request count`)
    recorded[scenario].forEach((request, index) => assert.deepEqual(request, golden[scenario][index], `${scenario} request ${index} differs from the recorded bytes`))
  }
})

test("a restart before every request sends and keeps what one process does", { timeout: 60000 }, async (t) => {
  // Every request of the second run reads the session's frozen prompt, prefix and trace from disk, as
  // fresh objects: nothing kept in memory from an earlier request can stand in for what it computes.
  const kept = await continued(t)
  const restarted = await continued(t, { restart: true })
  const comparable = (requests) => requests.map((request) => ({ ...request, trace: undefined, log: undefined }))
  assert.deepEqual(comparable(restarted), comparable(kept))
})

// Six new sessions, one request each, as the fresh-session profile sends them.
async function fresh(t) {
  const directory = await workspace(t)
  const pipeline = await requestPath(directory)
  t.after(() => pipeline.dispose())
  const records = []
  for (const index of [0, 1, 2, 3, 4, 5]) {
    const session = `ses_fresh${index}`
    const block = environmentBlock()
    await pipeline.layouts.admit(session, block, Date.now())
    const history = conversation(session, 0)
    await pipeline.send({ session, history, body: requestBody(history, { block }) })
    records.push(await artifacts(pipeline, directory, session))
  }
  return records
}

// One session over fourteen requests (eight with images). Its tools are reworded, changed, added,
// removed and reordered and its instructions revised along the way, each request's history is
// rewritten by a later hook after the frames' first capture, and a summary of its first turns, on
// the proof of the last completed request, closes it.
async function continued(t, { images = false, restart = false } = {}) {
  const directory = await workspace(t)
  const session = images ? "ses_images" : "ses_continued"
  const block = environmentBlock()
  const opened = { pipeline: await requestPath(directory, { vision: images }) }
  t.after(() => opened.pipeline.dispose())
  await opened.pipeline.layouts.admit(session, block, Date.now())
  const records = []
  for (const turn of Array.from({ length: images ? 8 : 14 }, (_, index) => index)) {
    if (restart && turn > 0) {
      opened.pipeline.dispose()
      opened.pipeline = await requestPath(directory, { vision: images })
    }
    const history = conversation(session, turn, { images })
    const sent = history.map((message, index) => index === 0 ? { ...message, parts: message.parts.map((part) => part.type === "text" ? { ...part, text: queued(part.text) } : part) } : message)
    await opened.pipeline.send({ session, history: sent, body: requestBody(history, { block, tools: tools(turn), system: requestSystem(turn >= 10 ? { instructions: "Keep changes small, run the focused tests and say what you ran." } : {}) }),
      // A later plugin's messages hook (src/cache-layout-plugin.js) replaces the queued message with its original text.
      rewrite: (messages) => { messages[0] = history[0] } })
    records.push(await artifacts(opened.pipeline, directory, session))
  }
  const head = conversation(session, images ? 6 : 10, { images }).slice(0, -1)
  opened.pipeline.summary.marker = { info: { id: "msg_marker", sessionID: session, role: "user" }, parts: [{ type: "compaction", auto: false }] }
  opened.pipeline.summary.info = { id: "msg_summary", role: "assistant", agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true, sessionID: session,
    parentID: "msg_marker", providerID: model.providerID, modelID: model.id, path: { cwd: "/fixture" }, time: { created: 9_000_000 } }
  await opened.pipeline.send({ session, history: head, agent: transcript.summaryAgent, messageID: "msg_marker", body: summaryBody(head, { block }) })
  records.push(await artifacts(opened.pipeline, directory, session))
  return records
}

// The tools of turn `turn`: one description reworded at turn 3, one tool's parameters changed at 5, a
// tool added at 6, one removed at 8, and the order reversed from 9 on.
function tools(turn) {
  const offered = requestTools()
  if (turn >= 3) offered[12].function.description = `${offered[12].function.description} Only for the coordinator.`
  if (turn >= 5) offered[20].function.parameters.properties.extra = { type: "boolean", description: "Whether to include archived items." }
  const added = turn >= 6 ? [...offered.slice(0, 15), { type: "function", function: { name: "workflow_bridge_status", description: "What the bridge relays now.",
    parameters: { type: "object", properties: {}, additionalProperties: false } } }, ...offered.slice(15)] : offered
  const removed = turn >= 8 ? added.filter((tool) => tool.function.name !== "webfetch") : added
  return turn >= 9 ? removed.toReversed() : removed
}

const queued = (text) => `<system-reminder>\nThe user sent the following message:\n${text}\n\nPlease address this message and continue with your tasks.\n</system-reminder>`

async function artifacts(pipeline, directory, session) {
  const digest = (value) => value === undefined ? null : createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex")
  const trace = await pipeline.prefixes.loadTrace(session)
  const log = (await readCacheLog(directory, { days: 1 })).at(-1)
  return { wire: digest(pipeline.wires.at(-1)), prefix: digest(await pipeline.store.load(pipeline.key(session))), stability: digest(await pipeline.prefixes.loadStability(session)),
    trace: digest(trace && { ...trace, at: undefined }), log: digest(log && { ...log, at: undefined, gapMs: undefined, firstByteMs: undefined }) }
}

async function workspace(t) {
  const previous = CAPABILITIES.version
  useRuntime(RUNTIME.version)
  t.after(() => useRuntime(previous))
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-request-path-"))
  removeLast(t, directory)
  return directory
}
