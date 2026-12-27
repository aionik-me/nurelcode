import { test } from "node:test"
import assert from "node:assert/strict"
import { appendFile, mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { appendTiming, formatTiming, pruneTiming, readTiming, timingReport } from "../src/timing-log.js"
import { toolTimingObserver } from "../src/tool-timing.js"
import { removeLast } from "./fixtures/remove-last.js"

test("the timing log keeps the days nurelcode timing can read, and the days before them go", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-timing-"))
  removeLast(t, workspace)
  const now = Date.UTC(2026, 11, 4, 12)
  const day = (back) => `${new Date(now - back * 86400000).toISOString().slice(0, 10)}.jsonl`
  const folder = path.join(workspace, ".nurel", "timing-log")
  const attempts = (back) => day(back).replace(".jsonl", ".attempts.jsonl")
  await mkdir(folder, { recursive: true })
  for (const name of [day(0), day(89), day(90), day(91), day(400), attempts(90), attempts(91), "notes.txt"]) await writeFile(path.join(folder, name), "")
  assert.equal(await pruneTiming(workspace, now), 3)
  assert.deepEqual((await readdir(folder)).sort(), [day(0), day(89), day(90), attempts(90), "notes.txt"].sort())
  assert.equal(await pruneTiming(path.join(workspace, "nowhere"), now), 0, "a workspace without a log has nothing to prune")
})

test("the timing log splits each agent's time into model requests and tool calls by tool", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-timing-"))
  removeLast(t, workspace)
  const at = Date.now()
  await appendTiming(workspace, { kind: "model", at, agent: "coder-a", session: "ses_a", ms: 6000, firstOutputMs: 900 })
  await appendTiming(workspace, { kind: "model", at, agent: "coder-a", session: "ses_a", ms: 4000, attemptOffsetMs: 800, firstOutputMs: 300 })
  for (const ms of [120000, 2000, 1000]) await appendTiming(workspace, { kind: "tool", at, agent: "coder-a", session: "ses_a", tool: "bash", ms, outcome: "completed" })
  await appendTiming(workspace, { kind: "tool", at, agent: "coder-a", session: "ses_a", tool: "read", ms: 50, outcome: "error" })
  await appendTiming(workspace, { kind: "model", at: at - 3 * 86400000, agent: "coder-a", session: "ses_old", ms: 99999 })
  // A line cut short by a crash is skipped.
  await appendFile(path.join(workspace, ".nurel", "timing-log", `${new Date(at).toISOString().slice(0, 10)}.jsonl`), '{"kind":"tool","at":')
  const report = timingReport(await readTiming(workspace, { days: 1, now: at }), { days: 1 })
  const coder = report.agents[0]
  assert.deepEqual([coder.agent, coder.requests, coder.modelMs, coder.toolCalls, coder.toolMs], ["coder-a", 2, 10000, 4, 123050], "older days stay out")
  assert.deepEqual(coder.tools.map((tool) => [tool.tool, tool.calls, tool.ms, tool.medianMs, tool.errors]), [["bash", 3, 123000, 2000, 0], ["read", 1, 50, 50, 1]])
  const text = formatTiming(report)
  assert.match(text, /coder-a: model 10\.0 s \(8%\) in 2 requests, first output after 1\.1 s \(median\) · tools 2\.1 min in 4 calls/)
  assert.match(text, /bash +2\.0 min +3 calls +median 2\.0 s, slowest 5% 2\.0 min/)
  assert.match(formatTiming(timingReport([], { days: 7 })), /No timed requests or tool calls in the last 7 days/)
})

test("each completed tool call reaches the timing log once", async () => {
  const records = []
  const observer = toolTimingObserver({ onRecord: (record) => records.push(record) })
  observer.event({ event: { type: "message.updated", properties: { info: { id: "msg_1", sessionID: "ses_1", role: "assistant", agent: "coder-a", providerID: "lan", modelID: "coder" } } } })
  observer.before({ sessionID: "ses_1", callID: "call_1", tool: "bash" })
  observer.after({ sessionID: "ses_1", callID: "call_1" })
  const part = { id: "prt_1", messageID: "msg_1", sessionID: "ses_1", callID: "call_1", type: "tool", tool: "bash", state: { status: "completed", time: { end: Date.now() } } }
  observer.event({ event: { type: "message.part.updated", properties: { part } } })
  observer.event({ event: { type: "message.part.updated", properties: { part } } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(records.length, 1)
  assert.equal(records[0].calls.at(-1).tool, "bash")
})

test("a coder's tool calls are reported under the coder its session's requests name", () => {
  const at = Date.now()
  const report = timingReport([
    { kind: "model", at, agent: "coder-a", session: "ses_a", ms: 1000 },
    { kind: "model", at, agent: "coder-b", session: "ses_b", ms: 2000 },
    { kind: "tool", at, agent: "nurel-writer", session: "ses_a", tool: "bash", ms: 300, outcome: "completed" },
    { kind: "tool", at, agent: "nurel-writer", session: "ses_b", tool: "read", ms: 40, outcome: "completed" },
    { kind: "tool", at, agent: "nurel", session: "ses_main", tool: "glob", ms: 5, outcome: "completed" },
  ])
  assert.deepEqual(report.agents.map((agent) => [agent.agent, agent.tools.map((tool) => tool.tool)]), [["coder-b", ["read"]], ["coder-a", ["bash"]], ["nurel", ["glob"]]])
})

test("reasoning share uses only paired counts and separates first tool deltas and effort reports", () => {
  const entries = [{ outputTokens: 80, reasoningTokens: 60, thinkTokens: 60, firstToolMs: 850, requestedEffort: "low", forwardedEffort: "high" },
    { outputTokens: 20, reasoningTokens: 0, requestedEffort: "low" }, { outputTokens: 300, thinkTokens: 100 }, { outputTokens: 10, reasoningTokens: 99 }]
  const report = timingReport(entries.map((entry) => ({ kind: "model", agent: "coder", ms: 1000, ...entry })))
  const coder = report.agents[0]
  assert.deepEqual(coder.usage, { reasoning: 60, output: 100, requests: 2 })
  assert.deepEqual(coder.firstTool, { medianMs: 850, p95Ms: 850, requests: 1 })
  assert.deepEqual(coder.efforts, [{ level: "low", requests: 2, forwarded: 1, changed: 1 }])
  assert.match(formatTiming(report), /60\.0%\) across 2\/4 requests/)
})
