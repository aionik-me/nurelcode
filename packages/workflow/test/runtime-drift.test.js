import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { summaryDrift } from "../src/compaction-checkpoint.js"
import { generationFetch } from "../src/generation-runtime.js"
import { readRuntimeDrift, recordRuntimeDrift, runtimeDriftFile, runtimeDriftLines } from "../src/runtime-drift.js"
import { RUNTIME, transcript } from "../src/engine/index.js"

// A summary instruction as runtime 1.19.4 writes it, its history serialized in <conversation> tags.
const history = "Here is the conversation so far:\n\n<conversation>\n[User]: Fix the login query in src/auth/login.js\n\n[Assistant]: Fixed.\n</conversation>\n\n"
const instruction = `${history}Create a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.\n\n${transcript.summaryTemplate}`
const request = (content) => ({ messages: [{ role: "system", content: "Summarize" }, { role: "user", content }] })

test("a summary request a changed runtime wrote is told apart from one NurelCode reads", () => {
  assert.equal(summaryDrift(request(instruction)), undefined, "the pinned runtime's own")
  assert.equal(summaryDrift(request([{ type: "text", text: instruction }, { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }])), undefined, "beside the session's images")
  assert.equal(summaryDrift(request(`${history}${transcript.summaryMerge}\n\n${transcript.summaryTemplate}`)), undefined, "with merge rules")
  // A custom compaction prompt carries no template of the runtime's.
  assert.equal(summaryDrift(request("Summarize tersely.\n\nThe following is the conversation history:\n\n[User]: Fix it.\n[Assistant]: Fixed.")), undefined)
  assert.match(summaryDrift(request(instruction.replace("Keep every section, even when empty.", "Keep each section."))), /no longer ends with the section template .* the runtime's own template/)
  assert.match(summaryDrift(request(instruction.replace("<conversation>", "<history>").replace("</conversation>", "</history>"))), /no conversation NurelCode can read/)
  assert.match(summaryDrift(request(instruction.replace("[User]: ", "[user] ").replace("[Assistant]: ", "[assistant] "))), /none of the entry labels/)
  assert.match(summaryDrift({ messages: [{ role: "assistant", content: instruction }] }), /no conversation/)
})

test("a summary on a changed runtime is reported as a guard, and the summary still goes", async () => {
  const guards = []
  const sent = []
  const wrapped = generationFetch(async (url, init) => {
    sent.push(JSON.parse(init.body))
    return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Summary" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }, { "lan/glm": { context: 524288 } }, { onGuard: (entry) => guards.push(entry) })
  const summarize = async (content) => (await wrapped("http://lan/v1/chat/completions", { method: "POST", headers: { "x-nurel-generation": "lan/glm", "x-nurel-agent": "compaction" },
    body: JSON.stringify({ model: "glm", stream: true, messages: [{ role: "system", content: "Summarize" }, { role: "user", content }] }) })).text()
  await summarize(instruction)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(guards.filter((entry) => entry.guard === "runtime-drift"), [], "nothing on the runtime NurelCode reads")
  const changed = instruction.replace("Keep every section, even when empty.", "Keep each section.")
  assert.match(await summarize(changed), /Summary/)
  await new Promise((resolve) => setImmediate(resolve))
  const drift = guards.filter((entry) => entry.guard === "runtime-drift")
  assert.equal(drift.length, 1)
  assert.match(drift[0].reason, /the runtime's own template/)
  assert.equal(drift[0].agent, "compaction")
  assert.equal(sent.at(-1).messages.at(-1).content, changed, "the runtime's request goes as it was")
})

test("runtime changes are recorded per reason and version for doctor, bounded, and an unreadable record reads as none", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-runtime-drift-"))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  assert.deepEqual(await readRuntimeDrift(workspace), [])
  await recordRuntimeDrift(workspace, { reason: "its template changed", runtime: "1.19.5", at: 1000 })
  await recordRuntimeDrift(workspace, { reason: "its labels changed", runtime: "1.19.5", at: 2000 })
  await recordRuntimeDrift(workspace, { reason: "its template changed", runtime: "1.19.5", at: 3000 })
  assert.deepEqual(await readRuntimeDrift(workspace), [
    { reason: "its labels changed", runtime: "1.19.5", first: 2000, last: 2000, count: 1 },
    { reason: "its template changed", runtime: "1.19.5", first: 1000, last: 3000, count: 2 }])
  assert.deepEqual(runtimeDriftLines(await readRuntimeDrift(workspace)), [
    `Runtime 1.19.5 changed what NurelCode reads: its template changed (2 times, last 1970-01-01T00:00:03.000Z). Check it with nurelcode runtime verify, or re-run ./setup.sh to use the pinned runtime ${RUNTIME.version}.`,
    `Runtime 1.19.5 changed what NurelCode reads: its labels changed (1 time, last 1970-01-01T00:00:02.000Z). Check it with nurelcode runtime verify, or re-run ./setup.sh to use the pinned runtime ${RUNTIME.version}.`])
  for (const index of Array.from({ length: 20 }, (_, n) => n)) await recordRuntimeDrift(workspace, { reason: `change ${index}`, runtime: "1.20.0", at: 4000 + index })
  const kept = await readRuntimeDrift(workspace)
  assert.equal(kept.length, 16)
  assert.equal(kept.at(-1).reason, "change 19")
  assert.equal(await readFile(path.join(workspace, ".nurel", ".gitignore"), "utf8"), "*\n")
  await writeFile(runtimeDriftFile(workspace), "{ broken")
  assert.deepEqual(await readRuntimeDrift(workspace), [])
})
