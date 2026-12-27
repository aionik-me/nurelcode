import { test } from "node:test"
import assert from "node:assert/strict"
import { agentSummary, requestSpeed, teamPanel, taskProblem } from "../src/team-panel.js"
import { missionTools, missionAgents, missionHeader, missionLog, workLine } from "../src/ui/mission-model.js"

const reported = { reported: true, used: 26112, context: 393216, percent: 7, input: 25600, output: 518 }
function status() {
  return {
    main: { id: "nurel", status: "idle", model: "GLM 5.3 on LAN", slot: 0, usage: reported },
    specialists: [
      { id: "coder-a", enabled: true, kind: "agent", role: "coder", status: "enabled", model: "GLM 5.3 on LAN", slot: 1 },
      { id: "coder-b", enabled: true, kind: "agent", role: "coder", status: "enabled", model: "GLM 5.3 on LAN", slot: 2 },
      { id: "thinker", enabled: true, kind: "agent", role: "primary", status: "enabled", model: "GLM 5.3 on LAN", slot: 0 },
      { id: "muse-review", enabled: true, kind: "agent", role: "reviewer", status: "enabled", model: "Muse Glimmer 28B" },
      { id: "image-to-text", enabled: true, kind: "vision", status: "enabled", model: "Qwen3.5 35B" },
      { id: "code-review", enabled: false, kind: "agent", role: "reviewer", status: "disabled", model: "DeepSeek" },
    ],
  }
}
const setupFailed = { id: "task-1", agent: "coder-a", state: "queued", phase: "interrupted", title: "Paper Skies: monorepo scaffold + complete /shared package",
  error: "Task setup command failed (exit 1); inspect its recorded output", slot: 1, model: "lan/code-review-slot-1" }

test("a coder awaiting a coordinator reply has a waiting card and matching label", () => {
  const task = { id: "task-question", agent: "coder-a", state: "running", phase: "executing", title: "API decision", coordination: { pending: true, checking: false } }
  const card = missionAgents({ status: status(), tasks: [task] }).find((agent) => agent.id === "coder-a")
  assert.equal(card.activity, "waiting")
  assert.equal(card.statusText, "awaiting coordinator")
})

test("the sidebar lists every enabled agent by what it does, with each coder's task and why it stopped", () => {
  const groups = teamPanel(status(), [setupFailed, { ...setupFailed, id: "task-2", error: null, title: "Wave 2", state: "queued", phase: "queued" }])
  assert.deepEqual(groups.map((group) => [group.title, group.items.map((item) => item.id)]),
    [[null, ["nurel", "thinker"]], ["Coders", ["coder-a", "coder-b"]], ["Reviewers", ["muse-review"]], ["Helpers", ["image-to-text"]]])
  const [main, chat] = groups[0].items
  assert.deepEqual(main.details, ["Context 25.5K / 384K · 7%", "Last turn 25K in · 518 out"])
  assert.equal(chat.label, "chat agent · ready")
  const [coderA, coderB] = groups[1].items
  assert.equal(coderA.label, "stopped")
  assert.equal(coderA.status, "error")
  assert.deepEqual(coderA.details, [setupFailed.title, setupFailed.error, "1 more task queued"], "the full title, the reason, and what else waits")
  assert.equal(coderA.problem, setupFailed.error)
  assert.equal(coderB.problem, undefined)
  assert.deepEqual([coderB.label, coderB.details], ["idle", []])
  assert.deepEqual(groups[2].items[0].details, [], "no usage yet means no usage lines, not 'no usage reported'")
})

test("a reviewer shows which coder's task it is reviewing, and tasks of a removed coder keep an owner", () => {
  const reviewing = { id: "task-3", agent: "coder-b", state: "waiting-review", phase: "reviewing", title: "Server core", error: null,
    review: { agent: "muse-review", round: 2 } }
  const groups = teamPanel(status(), [reviewing, { ...reviewing, id: "task-4", agent: "old-coder", state: "tests-failed", review: null, title: "Old" }])
  const reviewer = groups.find((group) => group.title === "Reviewers").items[0]
  assert.deepEqual([reviewer.status, reviewer.label, reviewer.details], ["waiting", "waiting to review", ["coder-b: Server core · attempt 2"]], "its review has not started")
  const other = groups.find((group) => group.title === "Other tasks").items[0]
  assert.deepEqual([other.id, other.label, other.details, other.problem], ["old-coder", "stopped", ["Old", "Tests failed on the candidate"], "Tests failed on the candidate"])
  const coder = groups.find((group) => group.title === "Coders").items.find((item) => item.id === "coder-b")
  assert.deepEqual([coder.status, coder.label, coder.stage], ["waiting", "waiting for review", "submitted"])
  const started = teamPanel(status(), [{ ...reviewing, state: "reviewing" }]).find((group) => group.title === "Reviewers").items[0]
  assert.deepEqual([started.status, started.label, started.task.id], ["running", "reviewing", "task-3"])
  const parked = teamPanel(status(), [{ ...reviewing, state: "reviewing", review: { ...reviewing.review, queue: { position: 1, capacity: "reserve" } } }])
    .find((group) => group.title === "Reviewers").items[0]
  assert.deepEqual([parked.status, parked.label], ["waiting", "waiting for capacity · reserve"])
})

test("after its verdict a reviewer is idle and its coder too: an approved task waits at the merge gate", () => {
  // The screenshot: coder 1 read ready with 128 tok/s and its reviewer reviewing it with 160 tok/s,
  // from the review record its approved task keeps and the last request's speed.
  const timings = { "coder-b": { server: { predicted_n: 1280, predicted_ms: 10000 } }, "muse-review": { server: { predicted_n: 1600, predicted_ms: 10000 } } }
  for (const state of ["approved", "testing", "ready", "integrating"]) {
    const task = { id: "task-3", agent: "coder-b", state, phase: "integrating", title: "Scaffold fixes", error: null, review: { id: "R1", agent: "muse-review", round: 1 } }
    const groups = teamPanel(status(), [task], timings)
    const reviewer = groups.find((group) => group.title === "Reviewers").items[0]
    assert.deepEqual([reviewer.status, reviewer.task], ["enabled", undefined], `${state}: its reviewer reviews nothing`)
    const coder = groups.find((group) => group.title === "Coders").items.find((item) => item.id === "coder-b")
    assert.deepEqual([coder.status, coder.label], ["idle", "idle"], `${state}: its coder runs no turn`)
    const cards = Object.fromEntries(missionAgents({ status: status(), tasks: [task], timings }).map((card) => [card.id, card]))
    assert.deepEqual([cards["coder-b"].activity, cards["coder-b"].statusText, cards["coder-b"].tps, cards["coder-b"].restartable], ["idle", "idle", undefined, false])
    assert.deepEqual([cards["muse-review"].activity, cards["muse-review"].tps, cards["muse-review"].restartable], ["idle", undefined, false])
  }
  const ready = missionAgents({ status: status(), tasks: [{ id: "task-3", agent: "coder-b", state: "ready", title: "Scaffold fixes", review: { id: "R1", agent: "muse-review", round: 1 } }] })
    .find((card) => card.id === "coder-b")
  assert.deepEqual([ready.label, ready.stage, workLine(ready)], ["Scaffold fixes", "ready to merge", { text: "ready to merge", tone: "textMuted" }], "the stage beside its task")
})

test("a review stopped by a changed checkout says what to do", () => {
  const error = "Review checkout changed or contains hidden files (untracked bun.lock: commit it in the candidate, or allow setup output with team.worktreeArtifacts); discard approval and repeat review/tests"
  assert.equal(taskProblem({ state: "reviewing", phase: "interrupted", error }),
    "Review stopped: untracked bun.lock in its checkout · ask main to have the coder commit it, or allow it in team.worktreeArtifacts for new tasks")
  assert.equal(taskProblem({ state: "approved", phase: "interrupted", error: "Review checkout content changed; discard approval and repeat review/tests" }),
    "Review stopped: its checkout changed · ask main for a fresh review")
  assert.equal(taskProblem({ state: "running", phase: "interrupted", error: "x".repeat(200) }).length, 160, "any other error is cut as before")
})

test("ended tasks leave the panel, and a healthy task has no problem text", () => {
  const groups = teamPanel(status(), [{ ...setupFailed, state: "merged", error: null }])
  assert.equal(groups.find((group) => group.title === "Coders").items[0].label, "idle")
  assert.equal(taskProblem({ state: "working", phase: "working" }), undefined)
  // An error from before the task moved on is history: a coder in review or fixing is not stopped.
  assert.equal(taskProblem({ state: "reviewing", phase: "reviewing", error: "The nurelcode process running this coder ended" }), undefined)
  assert.equal(taskProblem({ state: "fixing", phase: "fixing", error: "Findings: the renderer leaks" }), undefined)
  assert.match(taskProblem({ state: "running", phase: "interrupted", error: "The nurelcode process running this coder ended" }), /process running this coder ended/)
  assert.match(taskProblem({ state: "timed-out", phase: "ended", error: "Model request limit or execution deadline exceeded" }), /request limit/)
  assert.match(taskProblem({ state: "ready", integration: { status: "unknown" } }), /Integration outcome unknown/)
})

test("cards show generation speed and first byte from the last request, and coder budgets", async () => {
  const { speedLabel } = await import("../src/team-panel.js")
  const record = { server: { predicted_n: 512, predicted_ms: 12800 }, firstByteMs: 1240 }
  assert.equal(speedLabel(record), "40 tok/s · first byte 1.2 s")
  assert.equal(speedLabel({ firstByteMs: 350 }), "first byte 350 ms", "Ollama reports no server timings")
  assert.equal(speedLabel({ outputTokens: 600, outputMs: 10000, firstByteMs: 300 }), "60 tok/s · first byte 300 ms", "SGLang and Radiance: reported output tokens over the output time")
  const { requestLabel } = await import("../src/team-panel.js")
  assert.equal(requestLabel({ inputTokens: 51200, cachedTokens: 49152, outputTokens: 800 }), "Last request 50K in (48K cached) · 800 out")
  assert.equal(speedLabel(undefined), undefined)
  // Radiance's timings: its own time to first token (queue and prefill) and decode speed, its prefill speed and kept drafts.
  const radiance = { firstByteMs: 2100, server: { ttft_ms: 2042, prompt_n: 5386, cache_n: 55296, prompt_ms: 1915, prompt_per_second: 2812, predicted_n: 595, predicted_ms: 3750, predicted_per_second: 158.7, draft_n: 420, draft_n_accepted: 298 } }
  assert.equal(speedLabel(radiance), "159 tok/s · TTFT 2.0 s")
  assert.equal(requestLabel(radiance), "Last request 5.3K new · 54K cached · 595 out · prefill 2,812 tok/s · drafts 71% kept")
  assert.equal(requestLabel({ server: { prompt_n: 1000, cache_n: 0, prompt_ms: 500 } }), "Last request 1,000 new · 0 cached · prefill 2,000 tok/s", "llama.cpp: its tokens over its prefill time")
  const groups = teamPanel(status(), [{ ...setupFailed, error: null, state: "running", phase: "executing", counters: { modelRequests: 12, toolCalls: 30 }, bounds: { modelRequests: 96, toolCalls: 200 } }], { nurel: record })
  assert.deepEqual(groups[0].items[0].details, ["Context 25.5K / 384K · 7%", "Last turn 25K in · 518 out", "40 tok/s · first byte 1.2 s"])
  assert.deepEqual(groups[1].items[0].details, [setupFailed.title, "12/96 requests · 30/200 tools"])
  const coder = { server: { prompt_n: 1839, cache_n: 53814, predicted_n: 11662, predicted_ms: 256766 }, firstByteMs: 4300 }
  const busy = teamPanel(status(), [{ ...setupFailed, error: null, state: "running", phase: "executing", counters: { modelRequests: 12, toolCalls: 30 }, bounds: { modelRequests: 96, toolCalls: 200 } }], { "coder-a": coder })
  assert.deepEqual(busy[1].items[0].details, [setupFailed.title, "12/96 requests · 30/200 tools", "Last request 1.8K new · 52.6K cached · 11.4K out", "45 tok/s · first byte 4.3 s"])
})

test("every screen counts the enabled agents the same way, by role", () => {
  const roster = [
    ...["coder-a", "coder-b", "coder-c"].map((id) => ({ id, enabled: true, kind: "agent", role: "coder" })),
    { id: "code-review", enabled: true, kind: "agent", role: "reviewer" }, { id: "project-check", enabled: true, kind: "agent" },
    { id: "thinker", enabled: true, kind: "agent", role: "primary" }, { id: "image-to-text", enabled: true, kind: "vision" },
    { id: "old-coder", enabled: false, kind: "agent", role: "coder" },
  ]
  assert.equal(agentSummary(roster), "7 agents · 3 coders, 2 reviewers, 1 chat agent, 1 helper")
  assert.equal(agentSummary([{ id: "solo", enabled: true, kind: "agent", role: "coder" }]), "1 agent · 1 coder")
  assert.equal(agentSummary([]), "0 agents")
})

test("speed follows the request streaming now, and falls back to the last finished request once it goes quiet", () => {
  const record = { outputTokens: 600, outputMs: 10000, live: { at: 100000, outputTokens: 90, outputMs: 1000 } }
  assert.equal(requestSpeed(record, 102000), 90, "live: tokens so far over the time since the first output")
  assert.equal(requestSpeed(record, 106000), 60, "a live record older than 5 s no longer speaks for the agent")
  assert.equal(requestSpeed({ server: { predicted_n: 400, predicted_ms: 10000 }, outputTokens: 600, outputMs: 10000 }), 40, "llama.cpp's own count wins")
})

test("a request whose output came in a burst shows the last streamed rate, or none, but llama.cpp's own timing still counts", () => {
  assert.equal(requestSpeed({ outputTokens: 481, outputMs: 20, burst: true }), undefined)
  assert.equal(requestSpeed({ outputTokens: 481, outputMs: 20, burst: true, steady: { outputTokens: 400, outputMs: 2000 } }), 200)
  assert.equal(requestSpeed({ outputTokens: 481, outputMs: 20, burst: true, server: { predicted_n: 480, predicted_ms: 2400 } }), 200)
})

test("a coder an earlier main session holds says so instead of looking idle, and reads as thinking only while a turn of it runs", () => {
  const status = { main: { id: "nurel", main: true, status: "running", enabled: true }, specialists: [{ id: "coder-a", kind: "agent", role: "coder", status: "running", enabled: true }] }
  const held = { id: "task-1", agent: "coder-a", state: "running", phase: "interrupted", title: "Lifecycle", heldBy: "ses_old", running: false, attached: false }
  const coderOf = (task) => teamPanel(status, [task]).find((group) => group.title === "Coders").items[0]
  const cardOf = (task) => missionAgents({ status, tasks: [task] }).find((card) => card.id === "coder-a")
  const paused = coderOf(held)
  assert.deepEqual([paused.status, paused.label, paused.details[0], paused.heldBy], ["paused", "paused · earlier session", "Lifecycle", "ses_old"])
  assert.match(paused.details[1], /nothing runs it until you open that session or take the task over/)
  const card = cardOf(held)
  assert.deepEqual([card.activity, card.stateLabel, card.statusText, card.heldBy], ["idle", "paused", "paused · earlier session", "ses_old"],
    "an unattached holder's task is paused on the card and in the graph, not thinking")
  assert.equal(card.notice, "previous session holds it · choose", "the card offers the choice")
  assert.deepEqual([coderOf({ ...held, attached: true }).label, cardOf({ ...held, attached: true }).activity], ["held by an earlier session", "idle"],
    "a holder open elsewhere still runs no turn of it")
  const running = coderOf({ ...held, phase: "executing", running: true })
  assert.deepEqual([running.status, running.label], ["running", "running · earlier session"])
  assert.match(running.details[1], /take the task over to manage it here/, "a holder nothing shows is no session to switch to for it")
  assert.match(coderOf({ ...held, phase: "executing", running: true, attached: true }).details[1], /switch to that session to manage it/)
  assert.equal(cardOf({ ...held, phase: "executing", running: true }).activity, "thinking", "a turn really running still shows")
  assert.equal(cardOf({ ...held, phase: "executing", running: true }).stateLabel, undefined)
})

test("a working coder keeps its live state: an earlier unconfirmed request is a warning only while it holds the task up, and only real failures read stopped in red", () => {
  const working = { id: "task-live", agent: "coder-a", state: "running", phase: "executing", title: "Gateway work", error: null,
    counters: { modelRequests: 12, toolCalls: 40 }, bounds: { modelRequests: 96, toolCalls: 200 }, queue: { position: null, quarantined: false } }
  const coderOf = (task) => teamPanel(status(), [task]).find((group) => group.title === "Coders").items.find((item) => item.id === "coder-a")
  const cardOf = (task) => missionAgents({ status: status(), tasks: [task] }).find((card) => card.id === "coder-a")
  const fine = coderOf(working)
  assert.deepEqual([fine.status, fine.label, fine.problem, fine.warning], ["running", "running", undefined, undefined])
  assert.deepEqual(fine.details, ["Gateway work", "12/96 requests · 40/200 tools"])
  // Held up by an unconfirmed earlier request (its own, or one it waits behind): a warning line
  // with the reconcile hint, beside the state it is in.
  const held = { ...working, state: "fixing", queue: { position: 1, quarantined: true } }
  const blocked = coderOf(held)
  assert.deepEqual([blocked.status, blocked.label, blocked.problem], ["running", "fixing", undefined])
  assert.equal(blocked.warning, "Blocked by an unconfirmed earlier request: nurelcode team reconcile --lanes")
  assert.equal(blocked.details[1], blocked.warning)
  assert.equal(taskProblem(held), undefined)
  const card = cardOf(held)
  assert.deepEqual([card.statusText, card.stage, card.problem, card.notice], ["thinking", "fixing findings", "", blocked.warning], "what it does now; its task's stage beside")
  assert.notEqual(card.stateColor, "error")
  assert.match(missionLog({ events: [], looks: {}, tasks: [held] })[0].text, /Gateway work: Blocked by an unconfirmed earlier request/)
  const testing = coderOf({ ...working, state: "testing", review: { agent: "muse-review", round: 1, test: { gate: { state: "waiting" } } } })
  assert.deepEqual([testing.status, testing.label, testing.stage, testing.problem, testing.warning], ["idle", "idle", "testing", undefined, "Waiting for workspace test capacity"])
  // Interrupted with nothing running it and no failure: stopped, neutral.
  const interrupted = { ...working, phase: "interrupted" }
  assert.deepEqual([coderOf(interrupted).status, coderOf(interrupted).label, coderOf(interrupted).problem], ["stopped", "stopped", undefined])
  assert.deepEqual(coderOf(interrupted).details.slice(0, 2), ["Gateway work", "Interrupted; resume or cancel the task"])
  assert.deepEqual([cardOf(interrupted).statusText, cardOf(interrupted).stateColor, cardOf(interrupted).problem], ["stopped", "textMuted", ""])
  // A real failure: stopped, in red, with the reason.
  const failed = { ...working, state: "tests-failed" }
  assert.deepEqual([coderOf(failed).status, coderOf(failed).label, coderOf(failed).problem], ["error", "stopped", "Tests failed on the candidate"])
  assert.deepEqual([cardOf(failed).stateColor, cardOf(failed).problem], ["error", "Tests failed on the candidate"])
})

test("Stage 5: teamPanel and requestCapBanner surface persistent used count, active tasks, and exact exhaustion action for explicit and human-message refill", async () => {
  const { requestCapBanner } = await import("../src/team-request-cap.js")
  const idleCap = {
    requestID: "req-" + "a".repeat(32), batchID: "batch-" + "b".repeat(32), mode: "investigation", refill: "explicit",
    used: 0, limit: 4, remaining: 4, active: 0, exhausted: false, message: null,
  }
  assert.equal(teamPanel(status(), [], {}, [], idleCap).find((group) => group.title === "Request"), undefined, "0/4 idle request stays hidden in sidebar panel")
  assert.equal(missionHeader({ title: "Auth check", agents: [], requestCap: idleCap }).requestCap, undefined, "0/4 idle request stays hidden in Mission header")

  const openCap = { ...idleCap, used: 1, remaining: 3, active: 1 }
  assert.equal(requestCapBanner(openCap), undefined)
  const openGroup = teamPanel(status(), [], {}, [], openCap).find((group) => group.title === "Request")
  assert.ok(openGroup, "Request group shown when requestCap is present")
  assert.equal(openGroup.items[0].label, "1/4 tasks · 3 left")
  assert.match(openGroup.items[0].details[0], /1\/4 tasks started \(3 remaining, 1 in progress\)/)

  const exhaustedExplicit = {
    ...openCap, used: 4, remaining: 0, active: 2, exhausted: true,
    message: "Request task limit reached (4/4). 2 tasks still in progress. Type /team more to continue.",
  }
  assert.equal(requestCapBanner(exhaustedExplicit), exhaustedExplicit.message)
  const expGroup = teamPanel(status(), [], {}, [], exhaustedExplicit).find((group) => group.title === "Request")
  assert.equal(expGroup.items[0].status, "waiting")
  assert.equal(expGroup.items[0].label, "4/4 · limit reached")
  assert.deepEqual(expGroup.items[0].details, [exhaustedExplicit.message])

  const exhaustedHuman = {
    ...exhaustedExplicit, refill: "human-message", active: 1,
    message: "Request task limit reached (4/4). 1 tasks still in progress. Reply to open the next batch.",
  }
  assert.equal(requestCapBanner(exhaustedHuman), exhaustedHuman.message)
  const hmGroup = teamPanel(status(), [], {}, [], exhaustedHuman).find((group) => group.title === "Request")
  assert.deepEqual(hmGroup.items[0].details, [exhaustedHuman.message])

  // S45: exercise the production Mission header model for both non-exhausted and exhausted states.
  const openHeader = missionHeader({ title: "Auth check", agents: [], requestCap: openCap })
  assert.deepEqual([openHeader.requestCap.used, openHeader.requestCap.limit, openHeader.requestCap.remaining, openHeader.requestCap.exhausted], [1, 4, 3, false])
  assert.equal(openHeader.requestCap.label, "1/4 tasks · 3 left · 1 active")
  const exhaustedHeader = missionHeader({ title: "Auth check", agents: [], requestCap: exhaustedExplicit })
  assert.equal(exhaustedHeader.requestCap.exhausted, true)
  assert.equal(exhaustedHeader.requestCap.label, exhaustedExplicit.message)
})

test("adaptive build status shows restored slots without a premature exhaustion warning", () => {
  const requestCap = { mode: "build", used: 10, initial: 4, restored: 6, limit: 10, remaining: 0, active: 2, adaptive: true,
    waiting: true, exhausted: false, message: "Build slots occupied." }
  const row = teamPanel(status(), [], {}, [], requestCap).find((group) => group.title === "Request").items[0]
  assert.equal(row.label, "Adaptive build · 0 free · 2 active")
  assert.match(row.details.join(" "), /4 initial slots · 6 restored by merges/)
  assert.equal(missionHeader({ title: "Game", agents: [], requestCap }).requestCap.label, row.label)
  const repair = { ...requestCap, waiting: false, repairs: [{ serves: "C2" }, { serves: "C4" }] }
  const label = teamPanel(status(), [], {}, [], repair).find((group) => group.title === "Request").items[0].label
  assert.equal(label, "Repair available · C2, C4")
  assert.equal(missionHeader({ title: "Build", agents: [], requestCap: repair }).requestCap.label, label)
})

test("each coder shows its own review delay when one reviewer handles several tasks", () => {
  const tasks = ["coder-a", "coder-b"].map((agent, index) => ({
    id: "task-" + index, agent, state: "reviewing", title: agent, review: {
      agent: "muse-review", sessionID: "s" + index, round: 1, createdAt: Date.now() - 120000,
      queue: index ? { capacity: "cold_prefill", source: "gateway", seconds: 72, starts: 0 } : null,
    },
  }))
  const groups = teamPanel(status(), tasks)
  const coders = groups.find((group) => group.title === "Coders").items
  assert.match(coders[0].label, /in review · 2m total/)
  assert.match(coders[1].label, /gateway wait 72s.*large prompt · 2m total/)
  assert.match(groups.find((group) => group.title === "Reviewers").items[0].details[1], /large prompt/)
})

test("mission shows simultaneous live media tools on the owner and clears them on idle", () => {
  const current = status()
  current.main.status = "running"
  const tools = { nurel: ["workflow_video", "workflow_image", "workflow_image"], "coder-a": ["workflow_blender"] }
  const cards = () => missionAgents({ status: current, tools, tasks: [{ id: "a", title: "hero", agent: "coder-a", state: "running" }] })
  assert.equal(cards().find((a) => a.main).statusText, "Video + Image ×2")
  assert.equal(cards().find((a) => a.id === "coder-a").statusText, "Blender")
  current.main.status = "idle"
  assert.equal(cards().find((a) => a.main).activity, "idle")
})

test("mission binds unseen worker events and live parts to the active assignment only", () => {
  const tasks = [
    { state: "fixing", agent: "coder-a", sessionID: "worker", title: "City" },
    { state: "reviewing", agent: "coder-b", title: "Pilot", review: { agent: "muse-review", sessionID: "review" } },
  ]
  const active = new Map(["worker", "review", "unrelated"].map((id, i) => [id, {
    id, type: "tool", tool: ["workflow_godot", "workflow_image_check", "workflow_video"][i], sessionID: id, state: { status: "running" },
  }]))
  const options = { main: "nurel", sessionID: "main", children: {}, team: { sessionID: "main", tasks }, active,
    state: () => "unknown", messages: (id) => id === "worker" ? [{ id: "reply", role: "assistant" }] : [], parts: () => [active.get("worker")] }
  const work = missionTools(options)
  assert.equal(work.calls.length, 2)
  const cards = missionAgents({ status: status(), tasks, tools: work.tools })
  assert.equal(cards.find((a) => a.id === "coder-a").statusText, "Godot")
  assert.equal(cards.find((a) => a.id === "muse-review").statusText, "Vision")
  assert.equal(missionTools({ ...options, sessionID: "different" }).calls.length, 0)
  assert.equal(missionTools({ ...options, state: () => "idle" }).calls.length, 0)
  const finished = { ...active.get("worker"), state: { status: "completed" } }
  assert.deepEqual(missionTools({ ...options, parts: () => [finished] }).calls, [active.get("review")])
})
