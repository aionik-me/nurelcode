import { test } from "node:test"
import assert from "node:assert/strict"
import { agentDetailView, taskDetailView, councilDetailView, findingsPreview, dialogSize, dialogRows, FINDINGS, UNKNOWN } from "../src/ui/detail-model.js"
import { cellWidth } from "../src/ui/cells.js"
import { cancelRecord } from "../src/cancel-record.js"

const NOW = 1_700_000_000_000
const main = { id: "nurel", model: "GLM 5.3", destination: "lan:8080", slot: 0, status: "idle", context: 393216, output: "server-default",
  usage: { reported: true, used: 90000, context: 393216, percent: 23, input: 85000, output: 5000, reasoning: 1200, cacheRead: 80000, cacheWrite: 0, cost: 0.0012, sessionID: "ses_main" } }
const coder = { id: "backend", kind: "agent", role: "coder", enabled: true, model: "Qwen", destination: "fixture.invalid:8090", context: 524288, status: "enabled", steps: 40 }
const reviewer = { id: "code-review", kind: "agent", role: "reviewer", enabled: true, model: "Muse", destination: "ollama:11434", context: 65536, status: "running" }
const running = { id: "task-1", title: "Add the login form", agent: "backend", role: "coder", state: "reviewing", phase: "executing", branch: "nurel/task-1",
  model: "Qwen", destination: "fixture.invalid:8090", slot: 1, context: 524288, candidate: { commit: "1a2b3c4d5e6f7a8b9c0d", tree: "f".repeat(40) },
  counters: { modelRequests: 12, toolCalls: 30 }, bounds: { modelRequests: 40, toolCalls: 200 }, reviewBudget: { used: 2, limit: 3, refunded: 0 },
  deadlineAt: NOW + 10 * 60000, error: null, queue: { position: null, quarantined: false }, integration: null, message: null, coordination: null, issues: [],
  review: { id: "review-9", agent: "code-review", round: 2, model: "Muse", destination: "ollama:11434", slot: null, context: 65536,
    verdict: { approved: false, findings: "The handler does not validate input.", recorded: true }, test: { status: "passed", command: "npm test", detail: null } } }
const merged = { ...running, id: "task-0", title: "Fix the parser", state: "merged", phase: "merged", review: null, deadlineAt: NOW - 60000 }
const section = (view, key) => view.sections.find((item) => item.key === key)
const row = (view, key, label) => section(view, key)?.rows.find((item) => item.label === label)

test("the header names the agent, its role and state in the card's colors, and where it runs", () => {
  const view = agentDetailView({ item: main, card: { icon: "★", color: "info", pack: "orb", activity: "idle", role: "COORDINATOR", statusText: "idle", stateColor: "textMuted", series: [] }, now: NOW })
  assert.equal(view.header.title, "Main")
  assert.equal(view.header.icon, "★")
  assert.equal(view.header.pack, "orb")
  assert.deepEqual(view.header.chips, [{ text: "COORDINATOR", tone: "textMuted" }, { text: "idle", tone: "textMuted", filled: true }])
  assert.deepEqual(view.header.lines, [{ text: "GLM 5.3 · lan:8080 · slot 0", tone: "textMuted" }, { text: "nurel", tone: "textMuted" }], "the registry name where it differs from the title")
  const busy = agentDetailView({ item: main, phase: "generating · 42 tok/s", now: NOW })
  assert.deepEqual(busy.header.lines[1], { text: "generating · 42 tok/s", tone: "warning" }, "what the slot shows now replaces the registry name")
})

test("without a card the header falls back to the agent's look, its status color and plain words", () => {
  const view = agentDetailView({ item: { ...reviewer, model: "unselected", destination: "", status: "error", reason: "timed out", detail: "The review timed out after 600 s" }, look: { icon: "◎", color: "info" }, now: NOW })
  assert.equal(view.header.icon, "◎")
  assert.equal(view.header.pack, "critter")
  assert.deepEqual(view.header.chips[1], { text: "failed: timed out", tone: "error", filled: true })
  assert.equal(view.header.lines[0].text, "no model")
  assert.deepEqual(view.notes, [{ text: "The review timed out after 600 s", tone: "error" }], "a failure's full detail leads the content")
  assert.equal(agentDetailView({ item: { id: "gone", status: "running" }, now: NOW }).header.lines[0].text, UNKNOWN, "nothing known about where it runs")
})

test("a coder's current task shows its state, branch, short candidate, budgets and deadline", () => {
  const view = agentDetailView({ item: coder, tasks: [merged, running], now: NOW })
  const task = section(view, "task")
  assert.equal(task.title, "CURRENT TASK")
  assert.deepEqual(task.rows[0], { kind: "title", text: "Add the login form", task: "task-1" })
  assert.deepEqual(task.rows[1].chips, [{ text: "reviewing", tone: "accent", filled: true }, { text: "executing", tone: "textMuted" }])
  assert.equal(task.rows[1].note, "task-1")
  assert.equal(row(view, "task", "branch").value, "nurel/task-1")
  assert.equal(row(view, "task", "candidate").value, "1a2b3c4d5e6f", "the candidate's short hash")
  assert.deepEqual(row(view, "task", "requests"), { kind: "gauge", label: "requests", fraction: 0.3, text: "12/40", tone: "primary" })
  assert.deepEqual(row(view, "task", "tools"), { kind: "gauge", label: "tools", fraction: 0.15, text: "30/200", tone: "primary" })
  assert.equal(row(view, "task", "deadline").value, "in 10 min")
  assert.equal(row(view, "task", "coder"), undefined, "the coder's own dialog does not repeat its name")
})

test("budgets near or at their bound warn, and a passed deadline says so", () => {
  const view = agentDetailView({ item: coder, tasks: [{ ...running, counters: { modelRequests: 40, toolCalls: 170 }, deadlineAt: NOW - 3 * 60000 }], now: NOW })
  assert.equal(row(view, "task", "requests").tone, "error")
  assert.equal(row(view, "task", "tools").tone, "warning")
  assert.equal(row(view, "task", "deadline").value, "passed 3 min ago")
})

test("a held task without its record reads — instead of invented values", () => {
  const held = { id: "task-2", title: "Elsewhere", agent: "backend", state: "running", phase: "executing", heldBy: "ses_other" }
  const view = agentDetailView({ item: coder, tasks: [held], now: NOW })
  assert.equal(row(view, "task", "branch").value, UNKNOWN)
  assert.equal(row(view, "task", "candidate").value, UNKNOWN, "unknown, not 'not submitted'")
  assert.deepEqual(row(view, "task", "requests"), { kind: "gauge", label: "requests", fraction: undefined, text: `${UNKNOWN}/${UNKNOWN}`, tone: "textMuted" })
  assert.equal(row(view, "task", "deadline").value, UNKNOWN)
  assert.ok(section(view, "task").rows.some((item) => item.kind === "text" && /earlier main session holds/.test(item.text)))
  assert.equal(section(view, "review"), undefined)
  const bare = taskDetailView({ task: { id: "task-3" }, now: NOW })
  assert.equal(bare.header.title, "task-3")
  assert.equal(bare.header.lines[0].text, `task-3 · ${UNKNOWN}`)
  assert.equal(bare.header.lines[1].text, UNKNOWN)
  assert.deepEqual(bare.header.chips, [{ text: "TASK", tone: "textMuted" }, { text: UNKNOWN, tone: "textMuted", filled: true }], "no state recorded, none shown")
  assert.equal(section(bare, "screens"), undefined, "no screenshots, no section")
  assert.deepEqual(section(taskDetailView({ task: { id: "task-3" }, now: NOW, screens: 3 }), "screens").rows, [{ kind: "pair", label: "screenshots", value: "3 · i opens them", tone: "accent" }])
})

test("a coder without work says so, and its earlier tasks are listed to open", () => {
  const idle = agentDetailView({ item: coder, now: NOW })
  assert.deepEqual(section(idle, "task").rows, [{ kind: "text", text: "No active task for this coder.", tone: "textMuted" }])
  assert.equal(section(idle, "recent"), undefined)
  const done = agentDetailView({ item: coder, tasks: [merged, { ...merged, id: "task-5", title: "", state: "failed" }], now: NOW })
  assert.deepEqual(section(done, "recent").rows, [
    { kind: "task", id: "task-0", index: 1, title: "Fix the parser", state: "merged", tone: "success" },
    { kind: "task", id: "task-5", index: 2, title: "task-5", state: "failed", tone: "error" },
  ])
  assert.equal(section(agentDetailView({ item: coder, tasks: [running, merged], now: NOW }), "recent").rows.length, 1, "the current task is not repeated")
  const many = Array.from({ length: 12 }, (_, index) => ({ ...merged, id: `task-m${index}` }))
  const capped = section(agentDetailView({ item: coder, tasks: many, now: NOW }), "recent").rows
  assert.equal(capped.filter((item) => item.kind === "task").length, 9, "at most nine, one per digit key")
  assert.deepEqual(capped.at(-1), { kind: "text", text: "3 more; /workflow lists them", tone: "textMuted" })
  assert.equal(row(done, "task", "deadline"), undefined)
})

test("a cancelled task says who ended it, in a muted tone, with main's reason on a line of its own", () => {
  const cancelled = (id, error) => ({ ...merged, id, title: `Task ${id}`, state: "cancelled", phase: "ended", error })
  const tasks = [cancelled("task-c1", cancelRecord()), cancelled("task-c2", cancelRecord({ reason: "The plan changed: build it in src/api" })),
    cancelled("task-c3", cancelRecord({ released: true })), cancelled("task-c4", "Rebase rebase-1 superseded: the rebased writer has no changes from target abc"),
    cancelled("task-c5", "Setup failed: npm ci needs a lockfile")]
  assert.deepEqual(section(agentDetailView({ item: coder, tasks, now: NOW }), "recent").rows, [
    { kind: "task", id: "task-c1", index: 1, title: "Task task-c1", state: "cancelled by main", tone: "textMuted" },
    { kind: "task", id: "task-c2", index: 2, title: "Task task-c2", state: "cancelled by main", tone: "textMuted" },
    { kind: "pair", label: "reason", value: "The plan changed: build it in src/api", tone: "textMuted" },
    { kind: "task", id: "task-c3", index: 3, title: "Task task-c3", state: "released · earlier session", tone: "textMuted" },
    { kind: "task", id: "task-c4", index: 4, title: "Task task-c4", state: "superseded · no changes", tone: "textMuted" },
    { kind: "task", id: "task-c5", index: 5, title: "Task task-c5", state: "cancelled", tone: "textMuted" },
  ], "an unknown record reads cancelled, as before")
  // Opened, the task notes who ended it where an error would show; any other record is still an error.
  const notes = (task) => section(taskDetailView({ task, now: NOW }), "task").rows.filter((item) => item.kind === "text").map((item) => [item.tone, item.text])
  assert.deepEqual(notes(tasks[1]), [["textMuted", "cancelled by main · The plan changed: build it in src/api"]])
  assert.deepEqual(notes(tasks[2]), [["textMuted", "released · earlier session"]])
  assert.deepEqual(notes(tasks[4]), [["error", "Error: Setup failed: npm ci needs a lockfile"]])
})

test("the review shows the native attempt, verdict, tests and content rejection allowance", () => {
  const view = agentDetailView({ item: coder, tasks: [running], now: NOW })
  const review = section(view, "review")
  assert.deepEqual(review.rows[0].chips, [{ text: "attempt 2", tone: "text" }, { text: "rejected", tone: "error", filled: true }])
  assert.equal(review.rows[0].note, "review-9")
  assert.equal(row(view, "review", "reviewer").value, "Code review")
  assert.equal(row(view, "review", "model").value, "Muse · ollama:11434")
  assert.equal(row(view, "review", "context").value, "65,536 tokens")
  assert.deepEqual(row(view, "review", "rejections"), { kind: "gauge", label: "rejections", fraction: 2 / 3, text: "2/3", tone: "primary" })
  assert.deepEqual(row(view, "review", "tests"), { kind: "pair", label: "tests", value: "passed · npm test", tone: "success" })
  assert.deepEqual(review.rows.find((item) => item.kind === "findings"), { kind: "findings", preview: "The handler does not validate input.", full: "The handler does not validate input.", more: false })
  const approved = agentDetailView({ item: coder, tasks: [{ ...running, review: { ...running.review, verdict: { approved: true, findings: "", recorded: true }, test: null } }], now: NOW })
  assert.deepEqual(section(approved, "review").rows[0].chips[1], { text: "approved", tone: "success", filled: true })
  assert.equal(section(approved, "review").rows.some((item) => item.kind === "findings"), false, "no findings, no findings row")
  assert.deepEqual(row(approved, "review", "tests"), { kind: "pair", label: "tests", value: "not recorded", tone: "textMuted" })
  const pending = agentDetailView({ item: coder, tasks: [{ ...running, review: { ...running.review, verdict: null } }], now: NOW })
  assert.deepEqual(section(pending, "review").rows[0].chips[1], { text: "no verdict yet", tone: "textMuted" })
})

test("a reviewer's dialog shows the task it reviews, whose it is, and leaves out its own name and model", () => {
  const gate = { ...running, id: "newer", agent: "other", state: "testing" }
  const view = agentDetailView({ item: reviewer, tasks: [gate, running], now: NOW })
  assert.equal(section(view, "task").title, "REVIEWING")
  assert.equal(row(view, "task", "coder").value, "backend")
  assert.equal(row(view, "review", "reviewer"), undefined)
  assert.equal(row(view, "review", "model"), undefined)
  assert.equal(section(agentDetailView({ item: reviewer, tasks: [{ ...running, state: "fixing" }], now: NOW }), "task").title, "REVIEWED TASK", "its review ended; the coder fixes")
})

test("a flaky check and waiting workspace capacity remain visible in review details", () => {
  const flaky = taskDetailView({ task: { ...running, review: { ...running.review, test: { status: "passed", command: "npm test", flaky: true, attempts: 2 } } }, now: NOW })
  assert.equal(row(flaky, "review", "tests").value, "passed (flaky; passed on retry) · npm test")
  assert.equal(row(flaky, "review", "test runs").value, "2")
  const waiting = taskDetailView({ task: { ...running, review: { ...running.review, test: { status: "waiting" } } }, now: NOW })
  assert.equal(row(waiting, "review", "tests").tone, "warning")
})

test("context is measured against the context window frozen with the task's model", () => {
  const view = agentDetailView({ item: { ...coder, context: 32768 }, tasks: [running], timing: { request: { server: { cache_n: 100000, prompt_n: 1000 } } }, now: NOW })
  assert.equal(row(view, "context", "tokens").value, "101,000 / 524,288")
  const review = agentDetailView({ item: { ...reviewer, context: 8192 }, tasks: [running], now: NOW })
  assert.equal(row(review, "context", "tokens").value, `${UNKNOWN} / 65,536`, "a reviewer's from its review")
})

test("long findings show a preview cut at a word, with the full text kept for more", () => {
  const long = `${"The parser drops the trailing token when the input ends without a newline. ".repeat(6)}Add a test.`
  const result = findingsPreview(long)
  assert.equal(result.more, true)
  assert.equal(result.full, long.trim())
  assert.ok(cellWidth(result.preview) <= FINDINGS, result.preview)
  assert.ok(result.preview.endsWith("…"))
  assert.ok(long.startsWith(result.preview.slice(0, -1)), "the preview is the start of the findings")
  assert.ok(/\S…$/.test(result.preview) && long[result.preview.length - 1] === " ", "cut at the end of a word")
  const word = findingsPreview("x".repeat(400), 20)
  assert.equal(word.preview, `${"x".repeat(19)}…`, "a single long word is cut inside it")
  assert.deepEqual(findingsPreview("line one\nline\ttwo"), { preview: "line one line two", full: "line one line two", more: false })
  assert.deepEqual(findingsPreview(undefined), { preview: "", full: "", more: false })
})

test("context shows reported usage, else what the server held, else that nothing was reported", () => {
  const reported = agentDetailView({ item: main, now: NOW })
  assert.deepEqual(row(reported, "context", "used"), { kind: "gauge", label: "used", fraction: 90000 / 393216, tone: "primary", text: "23% · 87.9K / 384K" })
  assert.equal(row(reported, "context", "tokens").value, "90,000 / 393,216")
  assert.equal(row(reported, "context", "last turn").value, "85,000 in · 5,000 out")
  assert.equal(row(reported, "context", "cache").value, "80,000 read · 0 write")
  assert.equal(row(reported, "context", "cost").value, "$0.0012 reported")
  assert.equal(row(reported, "context", "session").value, "ses_main")
  const held = agentDetailView({ item: coder, timing: { request: { server: { cache_n: 400000, prompt_n: 50000, predicted_n: 20000 } } }, now: NOW })
  assert.equal(row(held, "context", "used").fraction, 470000 / 524288)
  assert.equal(row(held, "context", "used").tone, "warning")
  assert.equal(row(held, "context", "used").text, "90% · 459K / 512K")
  assert.equal(row(held, "context", "source").value, "held by the server for the last request")
  const none = agentDetailView({ item: coder, now: NOW })
  assert.deepEqual(row(none, "context", "used"), { kind: "gauge", label: "used", fraction: undefined, tone: "textMuted", text: `${UNKNOWN} · ${UNKNOWN} / 512K` })
  assert.equal(row(none, "context", "tokens").value, `${UNKNOWN} / 524,288`)
  assert.ok(section(none, "context").rows.some((item) => item.text === "No token usage reported yet."))
})

test("speed shows the measured rate, first byte and timings, with the card's sparkline", () => {
  const request = { outcome: "ended", finish: "stop", firstByteMs: 320, firstOutputMs: 410, totalMs: 12300, server: { prompt_n: 1200, cache_n: 5000, prompt_ms: 1200, predicted_n: 456, predicted_ms: 10900 } }
  const view = agentDetailView({ item: main, card: { series: [30, 41, 42] }, timing: { request: { ...request, outputMs: 10500 }, summary: { totalMs: 8000, outcome: "ended", server: { prompt_n: 2000, cache_n: 90000, predicted_n: 800 } } }, now: NOW })
  assert.deepEqual(row(view, "speed", "rate"), { kind: "spark", label: "rate", values: [30, 41, 42], text: "42 tok/s" })
  assert.equal(row(view, "speed", "first byte").value, "320 ms")
  assert.equal(row(view, "speed", "first output").value, "410 ms")
  assert.equal(row(view, "speed", "output span").value, "10.5 s")
  assert.equal(row(view, "speed", "total").value, "12.3 s")
  assert.equal(row(view, "speed", "prompt").value, "1,200 new · 5,000 cached (81%) · read 1.2 s · 1,000 tok/s")
  assert.equal(row(view, "speed", "generated").value, "456 tokens · 10.9 s · 42 tok/s")
  assert.equal(row(view, "speed", "TTFT"), undefined, "llama.cpp sends no ttft_ms: no row")
  assert.equal(row(view, "speed", "drafts"), undefined)
  assert.equal(row(view, "speed", "outcome").value, "ended · stop")
  assert.equal(row(view, "speed", "last summary").value, "8 s · 2,000 new · 90,000 cached · 800 generated")
  const cloud = agentDetailView({ item: main, timing: { request: { outcome: "aborted", inputTokens: 900, outputTokens: 50, outputMs: 1000, firstByteMs: 2500 } }, now: NOW })
  assert.deepEqual(row(cloud, "speed", "rate"), { kind: "pair", label: "rate", value: "50 tok/s", tone: "text" })
  assert.equal(row(cloud, "speed", "first byte").value, "2.5 s")
  assert.equal(row(cloud, "speed", "total").value, UNKNOWN)
  assert.equal(row(cloud, "speed", "prompt").value, "900 in")
  assert.equal(row(cloud, "speed", "outcome").tone, "warning")
})

test("Radiance's timings show its time to first token, both speeds as it measured them, its drafts and its own total", () => {
  const request = { outcome: "ended", finish: "stop", firstByteMs: 2100, totalMs: 6000, server: { ttft_ms: 2042, prompt_n: 5386, cache_n: 55296, prompt_ms: 1915,
    prompt_per_second: 2812.4, predicted_n: 595, predicted_ms: 3750, predicted_per_second: 158.7, draft_n: 420, draft_n_accepted: 298, total_ms: 5810 } }
  const view = agentDetailView({ item: main, timing: { request }, now: NOW })
  assert.equal(row(view, "speed", "TTFT").value, "2 s · server, queue and prefill")
  assert.equal(row(view, "speed", "prompt").value, "5,386 new · 55,296 cached (91%) · read 1.9 s · 2,812 tok/s")
  assert.equal(row(view, "speed", "generated").value, "595 tokens · 3.8 s · 159 tok/s")
  assert.equal(row(view, "speed", "drafts").value, "298 of 420 accepted · 71%")
  assert.equal(row(view, "speed", "server total").value, "5.8 s")
  assert.equal(row(view, "speed", "rate").value, "159 tok/s", "the server's own decode speed")
})

test("speed says whether timing is still being read or was never measured", () => {
  assert.deepEqual(section(agentDetailView({ item: main, loading: true, now: NOW }), "speed").rows, [{ kind: "text", text: "Reading saved timing…", tone: "textMuted" }])
  assert.deepEqual(section(agentDetailView({ item: main, now: NOW }), "speed").rows, [{ kind: "text", text: "No request measured yet.", tone: "textMuted" }])
  assert.deepEqual(section(agentDetailView({ item: main, card: { series: [12] }, now: NOW }), "speed").rows[0], { kind: "spark", label: "rate", values: [12], text: `${UNKNOWN} tok/s` })
})

test("tools list running calls, then the newest finished ones, and are left out when there are none", () => {
  const view = agentDetailView({ item: main, timing: { tools: { calls: [{ tool: "read", elapsedMs: 100, outcome: "completed" }, { tool: "bash", elapsedMs: 2300, outcome: "error" }] } },
    running: [{ tool: "grep", observedMs: 3000 }], now: NOW })
  assert.deepEqual(section(view, "tools").rows.slice(0, 3), [
    { kind: "pair", label: "≥3.0 s", value: "grep · running", tone: "warning" },
    { kind: "pair", label: "2.3 s", value: "bash · error", tone: "warning" },
    { kind: "pair", label: "0.1 s", value: "read", tone: "text" },
  ])
  assert.equal(section(agentDetailView({ item: main, now: NOW }), "tools"), undefined)
})

test("settings show the output policy, thinking, turn budget, reasoning replay, the guard and sampling", () => {
  const plain = agentDetailView({ item: { id: "scout", status: "idle" }, now: NOW })
  assert.deepEqual(section(plain, "settings").rows.map((item) => [item.label, item.value]),
    [["output", "provider default"], ["thinking", UNKNOWN], ["replay", "all"], ["repeat guard", "on"]])
  const tuned = agentDetailView({ item: { ...coder, output: "server-default", background: true, generation: { reasoningRetention: "last", repetitionGuard: false, sampling: { temperature: 0.6, top_p: 0.9 } } },
    thinking: "high", now: NOW })
  assert.deepEqual(section(tuned, "settings").rows.map((item) => [item.label, item.value]), [["output", "server-default"], ["thinking", "high"], ["turn budget", "40 model turns"],
    ["replay", "last"], ["repeat guard", "off"], ["sampling", "temperature=0.6, top_p=0.9"], ["background", "available"]])
})

test("sections come in reading order and an agent without tasks has no task or review section", () => {
  assert.deepEqual(agentDetailView({ item: main, now: NOW }).sections.map((item) => item.key), ["context", "speed", "settings"])
  assert.deepEqual(agentDetailView({ item: coder, tasks: [running, merged], timing: { tools: { calls: [{ tool: "read", elapsedMs: 1, outcome: "completed" }] } }, now: NOW }).sections.map((item) => item.key),
    ["task", "review", "context", "speed", "tools", "settings", "recent"])
})

test("a task by itself has a header for the task and its coder, the task's sections and its notes", () => {
  const task = { ...running, state: "waiting-review", reviewFailure: { id: "review-8", round: 1, reason: "reviewer crashed" },
    integration: { status: "blocked", target: "main", detail: "needs rebase", currentOperation: null, currentCandidate: false },
    message: { from: "coordinator", intent: "request", preview: "Please add a test" }, error: "Lane stopped", issues: ["queue: damaged lane"] }
  const view = taskDetailView({ task, look: { icon: "⚒", color: "warning" }, card: { taskID: "task-1", activity: "writing", pack: "bot" }, now: NOW })
  assert.equal(view.header.title, "Add the login form")
  assert.deepEqual(view.header.chips, [{ text: "TASK", tone: "textMuted" }, { text: "blocked", tone: "warning", filled: true },
    { text: "waiting-review", tone: "textMuted" }, { text: "executing", tone: "textMuted" }], "the recorded state beside the label it shows as")
  assert.equal(row(view, "task", "candidate").value, "1a2b3c4d5e6f7a8b9c0d", "the whole candidate where the task is the subject")
  assert.deepEqual(view.header.lines, [{ text: "task-1 · backend", tone: "textMuted" }, { text: "Qwen · fixture.invalid:8090 · slot 1", tone: "textMuted" }])
  assert.equal(view.header.activity, "writing", "the coder's activity while this is its task")
  assert.deepEqual(view.sections.map((item) => [item.key, item.title]), [["task", "TASK"], ["review", "REVIEW"]])
  assert.equal(row(view, "task", "context").value, "524,288 tokens")
  assert.equal(section(view, "task").rows.some((item) => ["title", "chips"].includes(item.kind)), false, "the header already names the task and its state")
  const notes = section(view, "task").rows.filter((item) => item.kind === "text").map((item) => [item.tone, item.text])
  assert.deepEqual(notes, [
    ["error", "Review failed: attempt 1 · review-8 · reviewer crashed. The candidate is unapproved; request a fresh review explicitly or cancel."],
    ["warning", "Integration: blocked (earlier candidate) · main"], ["textMuted", "Integration detail: needs rebase"],
    ["textMuted", "Last message: coordinator · request · Please add a test"], ["error", "Error: Lane stopped"], ["warning", "Unconfirmed: queue: damaged lane"],
  ])
  assert.equal(taskDetailView({ task: merged, now: NOW }).header.activity, "off")
  assert.equal(taskDetailView({ task: running, card: { taskID: "task-other", activity: "writing" }, now: NOW }).header.activity, "idle", "the coder is on another task")
})

test("the dialog leaves at least 4 columns on each side and 2 rows below where the runtime's sizes allow", () => {
  assert.equal(dialogSize(80), "medium")
  assert.equal(dialogSize(95), "medium")
  assert.equal(dialogSize(96), "large")
  assert.equal(dialogSize(123), "large")
  assert.equal(dialogSize(124), "xlarge")
  assert.equal(dialogSize(200), "xlarge")
  assert.equal(dialogRows(24), 8)
  assert.equal(dialogRows(45), 23)
  assert.equal(dialogRows(80), 30, "capped on tall terminals")
  assert.equal(dialogRows(10), 3, "never fewer than three rows")
  // The bottom of the dialog: a quarter down, the runtime's padding row, then 7 rows of our own around the sections.
  assert.ok([24, 30, 45, 60].every((height) => Math.ceil(height / 4) + 1 + 7 + dialogRows(height) <= height - 2))
})

test("a council member's details say what it does, what its seat holds and how fast it answered", () => {
  const member = { name: "skeptic", enabled: true, description: "Skeptical verifier", model: "bench/council", modelName: "Bench council", destination: "bench.invalid:8031",
    effort: "high", start: "cold", forkContext: false, spendCap: null, note: "", status: "thinking", label: "B", consultation: "council-0a1b2c3d", offAfter: false }
  const card = { icon: "❖", color: "secondary", pack: "glyph", activity: "writing", statusText: "B · discussion 2/3 · 1m", stateColor: "primary", series: [30, 38],
    progress: { text: "discussion 2/3 · 1m", detail: "discussion 2 of 3 turn, running 1m", problem: "", notice: "last call: bash: refused" } }
  const usage = { reported: true, used: 112800, context: 262144, percent: 43, input: 112000, output: 800, reasoning: 0, cacheRead: 12000, cacheWrite: 0, cost: 0, sessionID: "ses_seat" }
  const view = councilDetailView({ row: member, card, usage, context: 262144, timing: { firstByteMs: 1234, outcome: "ended", outputTokens: 800, outputMs: 20000 }, hint: "Forks share main's cached context.", now: NOW })
  assert.deepEqual(view.header.chips, [{ text: "COUNCIL", tone: "textMuted" }, { text: "B · discussion 2/3 · 1m", tone: "primary", filled: true }])
  assert.deepEqual(view.header.lines, [{ text: "Bench council · bench.invalid:8031", tone: "textMuted" }, { text: "discussion 2 of 3 turn, running 1m", tone: "text" }])
  assert.deepEqual(view.notes, [{ text: "last call: bash: refused", tone: "warning" }])
  assert.deepEqual(view.sections.map((item) => item.key), ["member", "context", "speed"])
  assert.equal(row(view, "member", "seat").value, "B in council-0a1b2c3d")
  assert.equal(row(view, "member", "start").value, "cold, with a brief built from the records")
  assert.equal(section(view, "context").rows[0].text, "43% · 110.2K / 256K")
  assert.equal(row(view, "context", "last turn").value, "112,000 in · 800 out")
  assert.deepEqual(section(view, "speed").rows[0], { kind: "spark", label: "rate", values: [30, 38], text: "40 tok/s" })
  assert.equal(row(view, "speed", "first byte").value, "1.2 s")

  const idle = councilDetailView({ row: { ...member, status: "failed", note: "could not start: refused", consultation: null, label: "" }, card: { ...card, progress: undefined, series: [] }, now: NOW })
  assert.deepEqual(idle.notes, [{ text: "could not start: refused", tone: "error" }], "out of a running consultation, why its seat failed")
  assert.equal(row(idle, "member", "seat").value, "not seated yet")
  assert.equal(section(idle, "context").rows.at(-1).text, "No token usage reported yet.")
  assert.equal(section(idle, "speed").rows.at(-1).text, "No request measured yet.")
})

test("an agent whose model cannot serve says why in its details, as its card does", () => {
  const card = { icon: "★", color: "info", pack: "orb", activity: "idle", role: "COORDINATOR", statusText: "unreachable", stateColor: "error", series: [],
    problem: "http://192.168.231.21:8001/v1/models: HTTP 502" }
  const view = agentDetailView({ item: main, card, now: NOW })
  assert.deepEqual(view.header.chips[1], { text: "unreachable", tone: "error", filled: true })
  assert.deepEqual(view.notes, [{ text: "http://192.168.231.21:8001/v1/models: HTTP 502", tone: "error" }])
  const stopped = agentDetailView({ item: { ...coder, status: "error", problem: "the task's tests failed" }, card: { ...card, problem: "the task's tests failed" }, now: NOW })
  assert.equal(stopped.notes.length, 0, "a stopped task's problem shows in its task section, not twice")
})
