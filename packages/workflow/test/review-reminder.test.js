import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { agentResult, backgroundTools } from "../src/background.js"
import { admissionFixture } from "./fixtures/admission.js"
import { removeLast } from "./fixtures/remove-last.js"

const start = (id, agent = "code-review", metadata = true) => ({ type: "tool", tool: "workflow_agent_start", state: { status: "completed", input: { agent, prompt: "Review" }, output: JSON.stringify({ task_id: id, agent, status: "running" }), ...(metadata ? { metadata: { sessionId: id, agent, background: true } } : {}) } })
const result = (id, status, tool = "workflow_agent_result", extra = {}) => ({ type: "tool", tool, state: { status: "completed", input: { task_id: id }, output: JSON.stringify({ task_id: id, status, ...(status === "done" ? { findings: "Evidence" } : {}) }), ...extra } })
const message = (parts, id = "msg_old") => ({ info: { id, sessionID: "ses_parent", role: "assistant" }, parts })
const admission = (id = "msg_new", agent = "nurel") => [{ sessionID: "ses_parent", agent, messageID: id }, { message: { id, role: "user", agent }, parts: [{ id: "prt_000000000000user", type: "text", text: "Continue" }] }]

async function fixture(t, pages, extra = {}) {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-reminder-"))
  removeLast(t, workspace)
  await mkdir(path.join(workspace, ".nurel", "background"), { recursive: true })
  const requests = []
  const client = { session: {
    async messages(input) {
      requests.push(input)
      const index = input.query.before ? Number(input.query.before) : 0
      return { data: pages[index], response: { headers: new Headers(index + 1 < pages.length ? { "x-next-cursor": String(index + 1) } : {}) } }
    },
    async get(input) { return { data: { id: input.path.id, parentID: input.path.id === "ses_foreign" ? "ses_other" : "ses_parent" } } },
    ...extra,
  } }
  const options = { workspace, agents: { "code-review": { model: "lan/review", destination: "http://fixture.invalid/v1", slot: 1, timeoutMs: 1000 } }, reminderTimeoutMs: 30 }
  return { workspace, requests, client, options, background: admissionFixture(backgroundTools({ client, directory: workspace }, options)),
    claim: (id, record) => writeFile(path.join(workspace, ".nurel", "background", `${id}.json`), typeof record === "string" ? record : JSON.stringify(record)) }
}

test("uncollected interrupted reviews get a frozen coordinator user part after restart, never on tool or specialist turns", async (t) => {
  const task = "ses_review1"
  const history = [message([start(task), result(task, undefined, "workflow_agent_result", { status: "error", output: undefined, error: `Background task ${task} failed: Aborted` })])]
  const item = await fixture(t, [history])
  await item.claim(task, { pid: 99999999 })
  const args = admission()
  await item.background.admit(...args)
  assert.equal(args[1].parts.length, 2)
  const note = args[1].parts[1]
  assert.deepEqual([note.type, note.synthetic, note.sessionID, note.messageID], ["text", true, "ses_parent", "msg_new"])
  assert.match(note.id, /^prt_[0-9a-f]{12}[0-9A-Za-z]{14}$/)
  assert.ok(note.id > args[1].parts[0].id)
  assert.match(note.text, /code-review ses_review1 \(interrupted\)/)
  assert.match(note.text, /workflow_agent_result/)
  assert.match(note.text, /do not start duplicate/i)
  const frozen = JSON.stringify(args[1].parts)
  await item.claim(task, { pid: 99999999, ended: "cancelled" })
  await item.background.admit(...args)
  assert.equal(JSON.stringify(args[1].parts), frozen, "same admitted message never refreshes its snapshot")
  const specialist = admission("msg_child", "code-review")
  await item.background.admit(...specialist)
  assert.equal(specialist[1].parts.length, 1)
  const assistant = admission("msg_assistant")
  assistant[1].message.role = "assistant"
  await item.background.admit(...assistant)
  assert.equal(assistant[1].parts.length, 1)
  const fresh = admissionFixture(backgroundTools({ client: item.client, directory: item.workspace }, item.options))
  const next = admission("msg_next")
  await fresh.admit(...next)
  assert.equal(next[1].parts.length, 1, "deliberate cancellation disappears on a new admission after restart")
  assert.ok(item.requests.every((request) => request.path.id === "ses_parent" && request.query.limit === 50))
})

test("a persisted native abort names an interrupted review even after graceful exit removed its runner claim", async (t) => {
  const task = "ses_aborted"
  const item = await fixture(t, [[message([start(task)])]])
  const messages = item.client.session.messages
  item.client.session.messages = async (input) => input.path.id === task
    ? { data: [{ info: { role: "assistant", error: { name: "MessageAbortedError", data: { message: "Aborted" } } }, parts: [] }] }
    : messages(input)
  const args = admission()
  await item.background.admit(...args)
  assert.match(args[1].parts[1].text, /ses_aborted \(interrupted\)/)
  assert.match(args[1].parts[1].text, /do not start duplicate reviews/)
})

test("ready findings remain collectable; successful collections and intentional stops never nag", async (t) => {
  const history = [message([
    start("ses_ready"), start("ses_cancelled"), start("ses_timeout"), start("ses_noanswer"), start("ses_collected"), result("ses_collected", "done"),
    result("ses_collected", undefined, "workflow_agent_result", { status: "error", output: undefined, error: "Later retry failed" }),
    start("ses_stopped"), result("ses_stopped", "cancelled", "workflow_agent_cancel"),
    start("ses_refused"), result("ses_refused", undefined, "workflow_agent_cancel", { status: "error", output: undefined, error: "Cannot cancel" }),
    start("ses_cancel_done"), result("ses_cancel_done", "done", "workflow_agent_cancel"),
    start("ses_truncated_output"), result("ses_truncated_output", undefined, "workflow_agent_result", { output: "Result stored in a file", metadata: { status: "done", sessionId: "ses_truncated_output" } }),
  ])]
  const item = await fixture(t, [history])
  for (const [id, ended] of [["ses_ready", "done"], ["ses_cancelled", "cancelled"], ["ses_timeout", "timed out"], ["ses_noanswer", "no final answer"], ["ses_cancel_done", "done"]]) await item.claim(id, { pid: 99999999, ended })
  const args = admission()
  await item.background.admit(...args)
  const text = args[1].parts[1].text
  assert.match(text, /ses_ready \(ready\)/)
  assert.match(text, /ses_refused/)
  assert.match(text, /ses_cancel_done \(ready\)/, "cancelling an already-complete review does not collect its findings")
  assert.match(text, /ses_timeout \(timed out\)/, "a review that timed out uncollected is told")
  assert.match(text, /ses_noanswer \(no final answer\)/)
  assert.match(text, /listed this once: it returned no findings/)
  assert.doesNotMatch(text, /ses_cancelled|ses_collected|ses_stopped|ses_truncated_output/)
  // The next user message: the reminder above is in the history, and those two are not told again.
  const told = { info: { id: "msg_new", sessionID: "ses_parent", role: "user" }, parts: args[1].parts }
  const again = await fixture(t, [[...history, told]])
  for (const [id, ended] of [["ses_ready", "done"], ["ses_cancelled", "cancelled"], ["ses_timeout", "timed out"], ["ses_noanswer", "no final answer"], ["ses_cancel_done", "done"]]) await again.claim(id, { pid: 99999999, ended })
  const next = admission("msg_next")
  // A busy machine can take longer than the fixture's short deadline to read the claims.
  again.options.reminderTimeoutMs = 5000
  await again.background.admit(...next)
  assert.match(next[1].parts[1].text, /ses_ready \(ready\)/)
  assert.doesNotMatch(next[1].parts[1].text, /ses_timeout|ses_noanswer|listed this once/, "told once")
})

test("pagination finds old reviews beyond the latest page, with parent ownership and output-only start links", async (t) => {
  const item = await fixture(t, [[message([{ type: "text", text: "Recent work only" }])], [message([start("ses_old", "code-review", false), start("ses_foreign")])]])
  const args = admission()
  await item.background.admit(...args)
  assert.match(args[1].parts[1].text, /ses_old/)
  assert.doesNotMatch(args[1].parts[1].text, /ses_foreign/)
  assert.deepEqual(item.requests.filter((request) => request.path.id === "ses_parent").map((request) => request.query.before), [undefined, "1"])
})

test("an aborted collection wait does not mark a live review as interrupted", async (t) => {
  const item = await fixture(t, [[message([start("ses_live"), result("ses_live", undefined, "workflow_agent_result", { status: "error", output: undefined, error: "Aborted" })])]])
  await item.claim("ses_live", { pid: process.pid })
  const args = admission()
  await item.background.admit(...args)
  assert.match(args[1].parts[1].text, /ses_live \(running\)/)
  assert.doesNotMatch(args[1].parts[1].text, /ses_live \(interrupted\)/)
})

test("a recovered collector persists completion metadata even when native result text is truncated", async (t) => {
  const history = []
  const findings = "auth.js:1 SQL injection.\n".repeat(2000)
  const child = { info: { role: "assistant", agent: "code-review", finish: "stop" }, parts: [{ type: "text", text: findings }] }
  const item = await fixture(t, [history], { messages: async (request) => ({ data: request.path.id === "ses_parent" ? history : [child] }) })
  const raw = await item.background.tools.workflow_agent_result.execute({ task_id: "ses_large" }, { sessionID: "ses_parent", abort: new AbortController().signal, metadata() {} })
  assert.equal(agentResult(raw).findings, findings.trim())
  // Main reads it as text: a short header, then the findings with their line breaks as written.
  assert.ok(raw.startsWith("[Background task ses_large by code-review: done, recovered from its stored session]\n\nauth.js:1 SQL injection.\nauth.js:1"))
  const collected = result("ses_large", "done")
  // tool.execute.after restores status after native 1.4.3 replaces the context metadata.
  collected.state.metadata = { truncated: true, ...item.background.metadata("ses_large", "ses_parent") }
  assert.equal(item.background.metadata("ses_large", "ses_other"), undefined)
  collected.state.output = "Result truncated by native runtime; full output saved to a file."
  history.push(message([start("ses_large"), collected]))
  const args = admission()
  await item.background.admit(...args)
  assert.equal(args[1].parts.length, 1, "large recovered findings were already collected")
})

test("newest eight outstanding reviews are bounded, and malformed runner state is not a deliberate stop", async (t) => {
  const item = await fixture(t, [[message(Array.from({ length: 12 }, (_, index) => start(`ses_review${index}`))) ]])
  await item.claim("ses_review11", '{"pid":0,"ended":"cancelled"}')
  await item.claim("ses_review10", '{broken')
  const args = admission()
  await item.background.admit(...args)
  const text = args[1].parts[1].text
  assert.equal((text.match(/code-review ses_review\d+/g) ?? []).length, 8)
  assert.match(text, /ses_review11.*runner state unknown/)
  assert.match(text, /ses_review10.*runner state unknown/)
  assert.doesNotMatch(text, /ses_review[0-3]\b/)
  assert.ok(text.length < 2500)
})

test("unavailable or cyclic history and ignored read cancellation yield a frozen limitation, not a false all-clear", async (t) => {
  for (const extra of [
    { messages: async () => ({ error: { name: "ReadFailed" } }) },
    { messages: async () => ({ data: [], response: { headers: new Headers({ "x-next-cursor": "same" }) } }) },
    { messages: async () => new Promise(() => {}) },
  ]) {
    const item = await fixture(t, [[]], extra)
    const args = admission()
    const started = performance.now()
    await item.background.admit(...args)
    assert.ok(performance.now() - started < 1000)
    assert.match(args[1].parts[1].text, /could not verify all background reviews/i)
    assert.match(args[1].parts[1].text, /do not assume/i)
    assert.equal(args[1].parts[1].synthetic, true)
  }
})

test("page bounds are explicit and an SDK read settling after the deadline cannot rewrite the frozen note", async (t) => {
  const pages = Array.from({ length: 101 }, () => [])
  const bounded = await fixture(t, pages)
  bounded.options.reminderTimeoutMs = 1000
  const limited = admission()
  await bounded.background.admit(...limited)
  assert.equal(bounded.requests.length, 100)
  assert.match(limited[1].parts[1].text, /could not verify all/i)
  const pending = Promise.withResolvers()
  const late = await fixture(t, [[]], { messages: () => pending.promise })
  const args = admission()
  delete args[0].messageID
  await late.background.admit(...args)
  assert.equal(args[1].parts[1].messageID, "msg_new", "generated native message ID is used when the caller omitted one")
  const frozen = JSON.stringify(args[1].parts)
  pending.resolve({ data: [message([start("ses_too_late")])] })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(JSON.stringify(args[1].parts), frozen)
})

test("definitive failed collections stop reminding, while uncertainty and transient ownership errors remain collectable", async (t) => {
  for (const [error, outstanding] of [
    ["Background task ses_failed failed: Server error. Its transcript is in that child session; do not automatically repeat the task.", false],
    ["NurelCode repetition guard stopped this generation. No automatic retry", false],
    ["code-review stopped twice without a final answer (output limit or early stop)", false],
    ["Background task ses_failed failed: Aborted", true],
    ["Background task ses_failed has not finished as far as its stored session shows", true],
    ["Background task ses_failed is being run by another nurelcode process (pid 123)", true],
    ["Collection was interrupted; the background agent is still running", true],
    ["Could not read background task ses_failed's stored session", true],
    ["Background task ses_failed has an unreadable runner record", true],
    ["Unknown background task for this session", true],
    ["Timed out waiting for ses_failed.lock", true],
    ["socket hang up", true],
  ]) {
    const item = await fixture(t, [[message([start("ses_failed"), result("ses_failed", undefined, "workflow_agent_result", { status: "error", output: undefined, error })])]])
    const args = admission()
    await item.background.admit(...args)
    assert.equal(args[1].parts.length, outstanding ? 2 : 1, error)
  }
})

test("deleted children are skipped; transport errors remain explicit without an empty row", async (t) => {
  for (const [response, missing] of [
    [{ error: { name: "NotFoundError" } }, true],
    [{ error: {}, response: { status: 404 } }, true],
    [{ error: { code: "ECONNRESET" } }, false],
    [{ error: { name: "UnknownError" }, response: { status: 500 } }, false],
  ]) {
    const item = await fixture(t, [[message([start("ses_deleted")])]], { get: async () => response })
    const args = admission()
    await item.background.admit(...args)
    if (missing) assert.equal(args[1].parts.length, 1)
    if (!missing) {
      assert.match(args[1].parts[1].text, /could not verify all/i)
      assert.doesNotMatch(args[1].parts[1].text, /\n\n/)
    }
  }
})

test("an unclassified result error is terminal only when the stored child proves a non-resumable failure", async (t) => {
  for (const [error, outstanding] of [[{ name: "APIError", data: { message: "Server error" } }, false], [{ name: "MessageAbortedError" }, true], [undefined, true]]) {
    const history = [message([start("ses_failed"), result("ses_failed", undefined, "workflow_agent_result", { status: "error", output: undefined, error: "Server error" })])]
    const requests = []
    const item = await fixture(t, [history], { messages: async (request) => {
      requests.push(request)
      return { data: request.path.id === "ses_parent" ? history : [{ info: { role: "assistant", ...(error ? { error } : {}) }, parts: [] }] }
    } })
    const args = admission()
    await item.background.admit(...args)
    assert.equal(args[1].parts.length, outstanding ? 2 : 1)
    assert.equal(requests.find((request) => request.path.id === "ses_failed").query.limit, 1)
  }
})

test("a failed local review collected as error does not nag again here, even after job pruning; restart can recover an abort", async (t) => {
  for (const name of ["APIError", "MessageAbortedError"]) {
    const history = []
    let children = 0
    const error = { name, data: { message: name === "APIError" ? "Server error" : "Aborted" } }
    const item = await fixture(t, [history], {
      create: async () => ({ data: { id: `ses_local${++children}` } }),
      prompt: async () => ({ data: { info: { error }, parts: [] } }),
      messages: async (request) => ({ data: request.path.id === "ses_parent" ? history : [{ info: { role: "assistant", error }, parts: [] }] }),
    })
    const context = { sessionID: "ses_parent", agent: "nurel", abort: new AbortController().signal, metadata() {} }
    await item.background.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review" }, context)
    await assert.rejects(item.background.tools.workflow_agent_result.execute({ task_id: "ses_local1" }, context), /Server error|Aborted/)
    history.push(message([start("ses_local1"), result("ses_local1", undefined, "workflow_agent_result", { status: "error", output: undefined, error: error.data.message })]))
    const first = admission()
    await item.background.admit(...first)
    assert.equal(first[1].parts.length, 1)
    await item.background.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Next review" }, context)
    await assert.rejects(item.background.tools.workflow_agent_result.execute({ task_id: "ses_local2" }, context))
    const pruned = admission("msg_after_prune")
    await item.background.admit(...pruned)
    assert.equal(pruned[1].parts.length, 1, "pruning jobs does not forget an already-reported local error")
    const fresh = admissionFixture(backgroundTools({ client: item.client, directory: item.workspace }, item.options))
    const restarted = admission("msg_restart")
    await fresh.admit(...restarted)
    assert.equal(restarted[1].parts.length, name === "MessageAbortedError" ? 2 : 1, "a new process can resume an outside abort, but not a stored provider failure")
  }
})

test("an empty history adds nothing and an exact admission retry reuses its stored snapshot", async (t) => {
  const empty = await fixture(t, [[]])
  const args = admission()
  await empty.background.admit(...args)
  assert.equal(args[1].parts.length, 1)
  const frozen = { id: "prt_000000000001frozen", sessionID: "ses_parent", messageID: "msg_new", type: "text", synthetic: true,
    text: "[Background reviews not collected (up to 8 shown): code-review ses_original (ready).]" }
  const retry = await fixture(t, [[{ info: { id: "msg_new", sessionID: "ses_parent", role: "user" }, parts: [frozen] }]])
  const repeated = admission()
  await retry.background.admit(...repeated)
  assert.deepEqual(repeated[1].parts[1], frozen)
  const blank = await fixture(t, [[{ info: { id: "msg_new", role: "user" }, parts: [{ type: "text", text: "Continue" }] }, message([start("ses_later")], "msg_later")]])
  const blankRetry = admission()
  await blank.background.admit(...blankRetry)
  assert.equal(blankRetry[1].parts.length, 1, "an exact retry also preserves an originally empty reminder snapshot")
})

test("a 2,000-message parent is fully scanned, including an old review across summary boundaries", async (t) => {
  const history = Array.from({ length: 2000 }, (_, index) => message(index === 0 ? [start("ses_oldest")] : [{ type: "text", text: "Project progress" }], `msg_${index}`))
  history[1000].info.summary = true
  history[1001].parts = [{ type: "compaction", auto: true }]
  const pages = Array.from({ length: 40 }, (_, index) => history.slice(1950 - index * 50, 2000 - index * 50))
  const item = await fixture(t, pages)
  item.options.reminderTimeoutMs = 1000
  const args = admission()
  const started = performance.now()
  await item.background.admit(...args)
  const elapsed = performance.now() - started
  assert.match(args[1].parts[1].text, /ses_oldest/)
  assert.doesNotMatch(args[1].parts[1].text, /could not verify/i)
  assert.equal(item.requests.filter((request) => request.path.id === "ses_parent").length, 40)
  assert.deepEqual(item.requests.filter((request) => request.path.id !== "ses_parent").map((request) => request.query.limit), [1], "one bounded child observation follows the complete parent scan")
  assert.ok(elapsed < 1000)
  t.diagnostic(`2,000 stored-message fixture: ${elapsed.toFixed(2)} ms, 40 pages; injected SDK, not a runtime/database throughput measurement`)
})
