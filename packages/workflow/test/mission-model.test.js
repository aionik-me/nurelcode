import { test } from "node:test"
import assert from "node:assert/strict"
import { missionAgents, missionTasks, missionLog, missionHeader, missionWaiting, missionCounts, agentActions, laneLabel, shortTask, cardMetrics, workLine, modelLabel, providerLine, addableHelper, MISSION_KEYS, PIPELINE, PROVIDER_KEY } from "../src/ui/mission-model.js"
import { councilCards, councilMissionCards } from "../src/ui/council-model.js"

const status = {
  main: { id: "nurel", model: "GLM-5.3", destination: "lan", slot: 0, status: "running", enabled: true, kind: "agent", context: 393216,
    usage: { reported: true, used: 90000, context: 393216, percent: 23 } },
  specialists: [
    { id: "coder-a", model: "GLM-5.3", destination: "lan", slot: 1, status: "enabled", enabled: true, kind: "agent", role: "coder" },
    { id: "muse-review", model: "muse-glimmer", destination: "ollama", status: "enabled", enabled: true, kind: "agent", role: "reviewer" },
    { id: "image-to-text", model: "qwen3.5", destination: "ollama", status: "enabled", enabled: true, kind: "vision" },
    { id: "scout", model: "claude", destination: "openrouter", status: "disabled", enabled: false, kind: "agent", role: "primary" },
  ],
}
const tasks = [{ id: "T12", agent: "coder-a", title: "fix login", state: "running", review: { agent: "muse-review", round: 1 } }]

test("cards cover every agent with role, column, activity and measured numbers only", () => {
  const cards = missionAgents({ status, tasks, slots: { "coder-a": { phase: "prompt", read: 34000, reused: 0, rate: 1200 } }, parts: { nurel: { type: "reasoning" } },
    series: { nurel: [30, 40] }, looks: { "coder-a": { icon: "★", color: "accent", avatar: "critter" } } })
  const byId = Object.fromEntries(cards.map((card) => [card.id, card]))
  assert.deepEqual(cards.map((card) => card.id), ["nurel", "coder-a", "muse-review", "image-to-text", "scout"], "working first, then idle, then off")
  assert.equal(byId.nurel.role, "COORDINATOR")
  assert.equal(byId.nurel.group, "lead")
  assert.equal(byId.nurel.activity, "thinking")
  assert.equal(byId.nurel.pack, "eye")
  assert.deepEqual(byId.nurel.ctx, { fraction: 90000 / 393216, level: "primary", text: "23% 87.9K/384K" })
  assert.deepEqual(byId.nurel.series, [30, 40])
  assert.equal(byId["coder-a"].role, "CODER")
  assert.equal(byId["coder-a"].group, "middle")
  assert.equal(byId["coder-a"].activity, "reading")
  assert.deepEqual(byId["coder-a"].reading, { read: "33.2K", rate: 1200 })
  assert.equal(byId["coder-a"].task, "fix login")
  assert.equal(byId["coder-a"].icon, "★")
  assert.equal(byId["coder-a"].pack, "critter", "a chosen avatar wins over the role default")
  assert.equal(byId["muse-review"].role, "REVIEWER")
  assert.equal(byId["muse-review"].group, "side")
  assert.equal(byId["image-to-text"].role, "VISION")
  assert.equal(byId["image-to-text"].pack, "glyph")
  assert.equal(byId.scout.enabled, false)
  assert.equal(byId.scout.activity, "off")
  assert.equal(byId.scout.ctx, undefined, "no reported usage shows as —, not zero")
  assert.equal(byId.scout.tps, undefined)
})

test("a card does not repeat its context as the note, and an agent without a model says so", () => {
  const cards = missionAgents({ status: { main: status.main,
    specialists: [{ ...status.specialists[0], model: "unselected", destination: "" }] } })
  assert.match(cards[0].note, /^Last turn/, "the sidebar detail after Context")
  assert.equal(cards[1].model, "no model")
  assert.equal(cards[1].where, "slot 1")
})

test("main's card offers to resume a turn a quit or a restart cut short, and says when it stopped", () => {
  const [main] = missionAgents({ status: { main: { ...status.main, status: "interrupted", reason: "at 14:05" }, specialists: [] } })
  assert.equal(main.resumable, true)
  assert.equal(main.restartable, false, "nothing runs to restart")
  assert.match(main.statusText, /interrupted/)
  const [running] = missionAgents({ status: { main: status.main, specialists: [] } })
  assert.equal(running.resumable, false)
})

test("a user avatar file is used by name; a built-in pack name keeps the pack", () => {
  const blob = { name: "blob", width: 3, height: 3, states: { idle: { every: 1, frames: [["(.)", "(_)", "   "]] } } }
  const cards = missionAgents({ status, avatars: new Map([["blob", blob]]), looks: { nurel: { avatar: "blob" }, "coder-a": { avatar: "bot" } } })
  const byId = Object.fromEntries(cards.map((card) => [card.id, card]))
  assert.equal(byId.nurel.custom, blob)
  assert.equal(byId.nurel.pack, "eye", "the role pack stays as the fallback")
  assert.equal(byId["coder-a"].custom, undefined)
})

test("a slot rate belongs to the agent generating on it, not one waiting on a tool", () => {
  const generating = { phase: "generating", rate: 40 }
  const child = { ...status.specialists[1], status: "running" }
  const cards = missionAgents({ status: { ...status, specialists: [child] }, slots: { nurel: generating, "muse-review": generating },
    parts: { nurel: { type: "tool", state: { status: "running" } }, "muse-review": { type: "text" } } })
  const byId = Object.fromEntries(cards.map((card) => [card.id, card]))
  assert.equal(byId.nurel.activity, "tool")
  assert.equal(byId.nurel.tps, undefined, "the coordinator waiting for its child does not double the rate")
  assert.equal(byId["muse-review"].tps, 40)
  assert.equal(missionHeader({ title: "x", agents: cards }).rate, 40)
})

test("a notice such as a loading server leads the note without being a problem", () => {
  const card = missionAgents({ status, notices: { nurel: "server is loading its model; requests resume when it is ready" } }).find((item) => item.id === "nurel")
  assert.equal(card.notice, "server is loading its model; requests resume when it is ready")
  assert.equal(card.problem, "")
  assert.equal(card.note, card.notice)
})

test("a stopped coder card leads with why it stopped", () => {
  const coder = { ...status.specialists[0], role: "coder" }
  const failed = [{ id: "T3", agent: "coder-a", title: "fix login", state: "tests-failed" }]
  const card = missionAgents({ status: { ...status, specialists: [coder] }, tasks: failed }).find((item) => item.id === "coder-a")
  assert.equal(card.problem, "Tests failed on the candidate")
  assert.equal(card.note, "Tests failed on the candidate")
})

test("the pipeline, event log, header and waiting banner come from what was recorded", () => {
  const pipeline = missionTasks([...tasks, { id: "T9", agent: "coder-a", state: "merged" }, { id: "T7", agent: "x", state: "cancelled" }], {})
  assert.deepEqual(pipeline.map((task) => [task.id, task.column]), [["T12", "CODING"], ["T9", "MERGE"]])
  assert.deepEqual(PIPELINE.map(([name]) => name), ["QUEUED", "CODING", "REVIEW", "FIXES", "MERGE"])
  const log = missionLog({ events: [{ at: "2026-10-14T14:00:00Z", from: "nurel", to: "coder-a", kind: "task", label: "task T12" },
    { at: "2026-10-14T14:05:00Z", from: "muse-review", to: "coder-a", kind: "findings", label: "2 findings" }], looks: {} })
  assert.equal(log[0].text, "muse review → coder a · 2 findings", "newest first")
  assert.equal(log.length, 2)
  assert.deepEqual(missionHeader({ title: "fix login", goal: { met: 6, total: 10, failing: 1 }, agents: [{ tps: 40 }, { tps: undefined }, { tps: 10 }] }),
    { session: "fix login", goal: { met: 6, total: 10, failing: 1 }, rate: 50 })
  assert.equal(missionHeader({ title: "x", agents: [{ tps: undefined }] }).rate, undefined)
  // The goal's finish level (src/finish.js) rides with the goal the header shows.
  assert.equal(missionHeader({ title: "x", goal: { id: "G1", met: 2, total: 2, done: true, finish: "Finish: Solid · C4 Polish" }, agents: [] }).goal.finish, "Finish: Solid · C4 Polish")
  // So does the progress breaker's label while it holds (src/goal-focus.js directionLabel).
  assert.equal(missionHeader({ title: "x", goal: { id: "G1", met: 1, total: 2, direction: "Paused for direction: no progress in 3 tasks" }, agents: [] }).goal.direction, "Paused for direction: no progress in 3 tasks")
  assert.equal(missionWaiting(status), undefined)
  assert.deepEqual(missionWaiting({ ...status, specialists: [{ ...status.specialists[0], status: "waiting for you" }] }), { agent: "coder a", what: "a permission or question" })
})

test("a card names the task its agent is on once, with the budget as the note", () => {
  const coder = { ...status.specialists[0], role: "coder" }
  const reviewer = { ...status.specialists[1], status: "enabled" }
  const running = { id: "T12", agent: "coder-a", title: "fix login", state: "running", counters: { modelRequests: 12, toolCalls: 30 }, bounds: { modelRequests: 480, toolCalls: 1920 } }
  const reviewing = { id: "T13", agent: "coder-b", title: "Server core", state: "waiting-review", review: { agent: "muse-review", round: 2 } }
  const cards = missionAgents({ status: { ...status, specialists: [coder, reviewer] }, tasks: [running, reviewing] })
  const byId = Object.fromEntries(cards.map((card) => [card.id, card]))
  assert.equal(byId["coder-a"].task, "fix login")
  assert.equal(byId["coder-a"].taskID, "T12")
  assert.equal(byId["coder-a"].note, "12/480 requests · 30/1920 tools", "the title is on the work line, not repeated as the note")
  assert.equal(byId["coder-a"].label, "fix login", "the card's short label is cut from the task title")
  assert.equal(byId["muse-review"].task, "coder b: Server core · attempt 2")
  assert.equal(byId["muse-review"].label, "coder b", "a reviewer's label names whose work it reviews")
  assert.equal(byId["muse-review"].taskID, "T13", "a reviewer's work opens the task it reviews")
  assert.equal(byId.nurel.label, "")
  assert.equal(byId["muse-review"].note, "")
  assert.equal(byId.nurel.task, "", "the coordinator is on no task")
})

test("a coder's context is what the server held for its latest request, coloured near the limit", () => {
  const coder = { ...status.specialists[0], role: "coder", context: 262144 }
  const running = [{ id: "T12", agent: "coder-a", title: "fix login", state: "running" }]
  const fill = (server) => missionAgents({ status: { ...status, specialists: [coder] }, tasks: running, timings: { "coder-a": { server } } }).find((card) => card.id === "coder-a").ctx
  assert.deepEqual(fill({ cache_n: 100000, prompt_n: 20000, predicted_n: 8000 }), { fraction: 128000 / 262144, level: "primary", text: "49% 125K/256K" },
    "reused, newly read and generated tokens are all in the slot")
  assert.equal(fill({ cache_n: 200000, prompt_n: 2000 }).level, "warning", "a cut request without a generated count still counts what was read")
  assert.equal(fill({ cache_n: 240000, prompt_n: 2000, predicted_n: 500 }).level, "error")
  assert.equal(fill({ prompt_n: 2000 }), undefined, "no cache count means no measured fill")
  assert.equal(missionAgents({ status: { ...status, specialists: [{ ...coder, context: undefined }] }, tasks: running, timings: { "coder-a": { server: { cache_n: 1, prompt_n: 1 } } } })
    .find((card) => card.id === "coder-a").ctx, undefined, "without a known context size there is no fraction")
})

test("the event log leads with unreachable servers, a slow merge gate and stopped tasks, with the reason", () => {
  const log = missionLog({ events: [{ at: "2026-10-14T14:00:00Z", from: "nurel", to: "coder-a", kind: "task", label: "fix login" }], looks: {},
    providers: [{ label: "gpu45-coder-a", health: "down", error: "connect ECONNREFUSED" }, { label: "lan", health: "up" }],
    tasks: [{ id: "T3", title: "fix login", state: "tests-failed" }, { id: "T4", title: "old", state: "cancelled", error: "gone" }, { id: "T5", title: "fine", state: "running" }],
    gate: { summary: "Merge gate slow: coder-a's gate test has run 2 h 5 min (usual 4 min); 5 tasks waiting" } })
  assert.deepEqual(log.map((line) => [line.warning ?? false, line.color, line.text]), [
    [true, "error", "gpu45-coder-a unreachable: connect ECONNREFUSED"],
    [true, "warning", "Merge gate slow: coder-a's gate test has run 2 h 5 min (usual 4 min); 5 tasks waiting"],
    [true, "warning", "fix login: Tests failed on the candidate"],
    [false, log[3].color, "Main → coder a · fix login"],
  ], "an ended task's old error is not a current warning")
})

test("an agent generating on a server without slots shows the rate of the request streaming now, never its last request's", () => {
  const status = { main: { id: "nurel", main: true, status: "running", enabled: true }, specialists: [{ id: "code-review", kind: "agent", role: "reviewer", status: "running", enabled: true }] }
  const card = (timing, specialist = status.specialists[0]) => missionAgents({ status: { ...status, specialists: [specialist] }, timings: { "code-review": timing },
    parts: { "code-review": { type: "text", time: { start: 1 } } } }).find((agent) => agent.id === "code-review")
  const streaming = card({ outputTokens: 300, outputMs: 1000, live: { at: Date.now(), outputTokens: 600, outputMs: 10000 } })
  assert.deepEqual([streaming.activity, streaming.statusText, Math.round(streaming.tps)], ["writing", "writing", 60], "no slot data: the streaming request's 600 tokens over 10 s")
  assert.equal(card({ outputTokens: 600, outputMs: 10000 }).tps, undefined, "between requests the last one's speed is history, not a rate now")
  assert.equal(card({ outputTokens: 600, outputMs: 10000, live: { at: Date.now() - 6000, outputTokens: 600, outputMs: 10000 } }).tps, undefined, "a stream silent for 5 s has stopped")
  assert.deepEqual(workLine(card({ outputTokens: 600, outputMs: 10000 })), { text: "— tok/s", tone: "text", meter: undefined })
  const idle = card({ inputTokens: 2000, outputTokens: 600, outputMs: 10000, live: { at: Date.now(), outputTokens: 600, outputMs: 10000 } }, { ...status.specialists[0], status: "idle" })
  assert.equal(idle.tps, undefined, "an idle agent shows no speed")
  assert.match(idle.lastTurn, /^Last request .*600 out$/, "its last request stays in its details")
})

test("a card says what its agent does now, with its task's stage beside, and restart only with a turn running", () => {
  const coder = { id: "coder-1", kind: "agent", role: "coder", enabled: true, status: "enabled", slot: 1 }
  const reviewer = { id: "rivewdude", kind: "agent", role: "reviewer", enabled: true, status: "enabled", slot: 1 }
  const generating = { phase: "generating", rate: 160 }
  const view = (state, extra = {}) => Object.fromEntries(missionAgents({ status: { main: { id: "nurel", main: true, enabled: true, status: "idle" }, specialists: [coder, reviewer] },
    tasks: [{ id: "T1", title: "Scaffold fixes", agent: "coder-1", state, phase: "executing", review: { id: "R1", agent: "rivewdude", round: 1 }, ...extra }],
    // One slot of one model shared by a coder and its reviewer: the reviewer's generation is its own.
    slots: { "coder-1": generating, rivewdude: generating } }).map((card) => [card.id, card]))
  const row = (card) => [card.statusText, card.activity, card.stage, card.tps, card.restartable]
  assert.deepEqual(row(view("running")["coder-1"]), ["thinking", "thinking", "coding", 160, true])
  assert.deepEqual(row(view("fixing")["coder-1"]), ["thinking", "thinking", "fixing findings", 160, true])
  assert.deepEqual(row(view("queued")["coder-1"]), ["waiting to start", "waiting", "queued", undefined, false])
  assert.deepEqual(row(view("waiting-review")["coder-1"]), ["waiting for review", "waiting", "submitted", undefined, false])
  assert.deepEqual(row(view("reviewing")["coder-1"]), ["waiting for review", "waiting", "in review", undefined, false], "the reviewer's generation on the shared slot is not the coder's")
  assert.deepEqual(row(view("reviewing").rivewdude), ["reviewing", "reviewing", "", 160, true])
  for (const [state, stage] of [["approved", "approved"], ["testing", "testing"], ["ready", "ready to merge"], ["integrating", "merging"]]) {
    assert.deepEqual(row(view(state)["coder-1"]), ["idle", "idle", stage, undefined, false], `${state}: the coder is idle`)
    assert.deepEqual(row(view(state).rivewdude), ["ready", "idle", "", undefined, false], `${state}: the review is over`)
  }
  assert.deepEqual(workLine({ ...view("ready")["coder-1"], series: [128, 128, 128] }), { text: "ready to merge", tone: "textMuted" }, "no speed or bar on an idle agent, whatever it generated before")
  const stopped = view("running", { phase: "interrupted" })["coder-1"]
  assert.deepEqual([stopped.statusText, stopped.activity, stopped.tps], ["stopped", "idle", undefined])
})

test("a short task label keeps the first whole words that fit, without trailing punctuation", () => {
  assert.equal(shortTask("fix login"), "fix login")
  assert.equal(shortTask("Server core: parse the command line flags"), "Server core", "16 cells by default; the colon goes")
  assert.equal(shortTask("Add unit tests for the parser", 10), "Add unit")
  assert.equal(shortTask("  Refactor\n the   writer  ", 16), "Refactor the", "whitespace and line breaks collapse")
  assert.equal(shortTask("Internationalisation of messages", 10), "Internati…", "a first word too long is cut")
  assert.equal(shortTask("Internationalisation", 10, "..."), "Interna...", "with the design's ellipsis")
  assert.equal(shortTask("修复登录 页面", 10), "修复登录", "cells, not characters")
  assert.equal(shortTask(""), "")
  assert.equal(shortTask(undefined), "")
})

// The team on the user's screen: a coordinator, a coder and a reviewer on, image to text off without
// a model, text to image off with one, and four council members. review is the reviewer's status.
function userTeam(review = "enabled") {
  const team = missionAgents({ status: { main: { id: "nurel", model: "pennyroyal", status: "idle", enabled: true, kind: "agent" },
    specialists: [{ id: "beautifulux", model: "qwen36", status: "enabled", enabled: true, kind: "agent", role: "coder" },
      { id: "code-review", model: "qwen36", status: review, enabled: true, kind: "agent", role: "reviewer" },
      { id: "image-to-text", model: "unselected", status: "disabled", enabled: false, kind: "vision" },
      { id: "text-to-image", model: "painter", reference: "image-local/painter", status: "disabled", enabled: false, kind: "image" }] }, parts: { "code-review": { type: "text" } } })
  return [...team, ...councilMissionCards(councilCards({ rows: ["sir", "adverserial", "creative", "beauty"].map((name) => ({ name, enabled: true, model: "lan/glm", modelName: "GLM", destination: "lan" })) }))]
}

test("the heading counts agents on, agents off and council members apart", () => {
  const providers = ["server", "server-1", "server-2", "server-3", "server-4"].map((label) => ({ label, host: "192.168.231.21:8001" }))
  assert.equal(missionCounts({ agents: userTeam(), providers }), "3 agents · 1 off · 4 council · 0 working · 5 providers",
    "council members are not agents, a helper turned off is not on, and one off without a model is not on the team")
  assert.ok(!userTeam().some((agent) => agent.id === "image-to-text"), "a helper off without a model has no card")
  assert.equal(missionCounts({ agents: userTeam("running"), providers }), "3 agents · 1 off · 4 council · 1 working · 5 providers")
  assert.equal(missionCounts({ agents: userTeam("waiting for you"), providers }), "3 agents · 1 off · 4 council · 0 working · 5 providers", "waiting on the user is not work")
  assert.equal(missionCounts({ agents: userTeam().slice(0, 1) }), "1 agent · 0 working", "what there is none of is left out")
})

test("an agent offers the same actions wherever it is listed, and its restart only while it has a turn", () => {
  const byId = Object.fromEntries(userTeam().map((agent) => [agent.id, agent]))
  assert.deepEqual(agentActions(byId.nurel), [["v", "watch"], ["e", "edit"]], "the coordinator always runs; idle, it has no turn to restart")
  assert.deepEqual(agentActions({ ...byId.nurel, resumable: true }), [["i", "resume"], ["v", "watch"], ["e", "edit"]], "its turn a quit or a restart cut short is resumed")
  assert.deepEqual(agentActions(byId.beautifulux), [["v", "watch"], ["e", "edit"], ["d", "disable"]], "a coder without a task has nothing to restart")
  assert.deepEqual(agentActions(byId["text-to-image"]), [["e", "edit"], ["d", "enable"]], "an agent turned off is neither watched nor restarted")
  assert.deepEqual(agentActions(byId["council:sir"]), [["v", "watch"], ["e", "edit"], ["d", "disable"]], "a council member between turns takes the same keys")
  assert.deepEqual(agentActions({ ...byId.beautifulux, pending: "start" }), [["e", "edit"], ["d", "disable"]], "one added since launch runs nothing yet, and no agent key restarts the app")
  assert.deepEqual(agentActions({ ...byId.beautifulux, pending: "change" }), [["v", "watch"], ["e", "edit"], ["d", "disable"]], "one changed since launch still runs as launched")
  assert.deepEqual(agentActions({ ...byId.beautifulux, restartable: true }), [["v", "watch"], ["r", "restart"], ["e", "edit"], ["d", "disable"]], "with a turn, the same keys and its restart")
})

test("a helper off without a model is one to add, not an agent off, whether read from the roster or Manage agents", () => {
  assert.equal(addableHelper({ id: "image-to-text", kind: "vision", enabled: false, model: "unselected" }), true, "a roster entry without a model")
  assert.equal(addableHelper({ name: "image-to-text", kind: "vision", enabled: false, model: null }), true, "a Manage agents row without a model")
  assert.equal(addableHelper({ name: "text-to-image", kind: "image", enabled: false, model: "image-local/painter" }), false, "with a model chosen it is off, on the team")
  assert.equal(addableHelper({ name: "image-to-text", kind: "vision", enabled: true, model: null }), false, "on, whatever it lacks, it shows")
  assert.equal(addableHelper({ name: "code-review", kind: "agent", enabled: false, model: null }), false, "an agent off without a model is still an agent off")
})

test("an agent's restart is offered only while it has a turn to restart", () => {
  const task = (state, extra = {}) => ({ id: "T1", title: "Fix login", state, agent: "coder-a", ...extra })
  const cards = (main, specialists, tasks = []) => Object.fromEntries(missionAgents({ status: { main: { id: "nurel", main: true, enabled: true, model: "GLM", ...main }, specialists }, tasks })
    .map((card) => [card.id, card.restartable]))
  for (const status of ["running", "retrying", "waiting for you"]) assert.equal(cards({ status }, []).nurel, true, `main ${status} in the open chat`)
  for (const status of ["idle", "cut off"]) assert.equal(cards({ status }, []).nurel, false, `main ${status}: no turn`)
  const chat = (status) => cards({ status: "idle" }, [{ id: "thinker", kind: "agent", role: "primary", enabled: true, status }]).thinker
  assert.deepEqual([chat("running"), chat("idle")], [true, false], "a chat agent's turn in the chat")
  const coder = (state, extra) => cards({ status: "idle" }, [{ id: "coder-a", kind: "agent", role: "coder", enabled: true, status: "enabled" }], [task(state, extra)])["coder-a"]
  assert.deepEqual(["queued", "running", "fixing", "waiting-review", "merged"].map((state) => coder(state)), [false, true, true, false, false], "a coder's task turn, running or fixing")
  const reviewer = (state) => cards({ status: "idle" }, [{ id: "code-review", kind: "agent", role: "reviewer", enabled: true, status: "enabled" }],
    [task(state, { review: { id: "R1", agent: "code-review", round: 1 } })])["code-review"]
  assert.deepEqual([reviewer("reviewing"), reviewer("waiting-review")], [true, false], "a team review running")
  const helper = (status) => cards({ status: "idle" }, [{ id: "eyes", kind: "agent", role: "reviewer", enabled: true, status }]).eyes
  assert.deepEqual([helper("running"), helper("enabled"), helper("done")], [true, false, false], "a helper main started, at work")
  assert.equal(cards({ status: "idle" }, [{ id: "pixels", kind: "vision", enabled: true, status: "running" }]).pixels, false, "a tool helper has no session to stop")
  assert.equal(cards({ status: "idle" }, [{ id: "eyes", kind: "agent", role: "reviewer", enabled: false, status: "running" }]).eyes, false, "off")
})

test("a server set up under a generic name is named by its address", () => {
  const server = { label: "server-2", host: "192.0.2.26:8082", health: "down", error: "connect ECONNREFUSED" }
  assert.equal(laneLabel(server), "192.0.2.26:8082")
  assert.equal(laneLabel(server, { short: true }), "2.26:8082", "the sidebar drops the parts a network's servers share")
  assert.equal(laneLabel({ label: "server", host: "192.0.2.21:8001" }), "192.0.2.21:8001")
  assert.equal(laneLabel({ label: "local", host: "localhost:8080" }, { short: true }), "localhost:8080", "a host name stays whole")
  assert.equal(laneLabel({ label: "gpu45-coder-a", host: "192.0.2.26:8081" }), "gpu45-coder-a", "a name the user chose stays")
  assert.equal(laneLabel({ label: "servers", host: "192.0.2.26:8081" }), "servers")
  assert.equal(missionLog({ events: [], looks: {}, providers: [server] })[0].text, "192.0.2.26:8082 unreachable: connect ECONNREFUSED")
})

test("a card's work line and numbers read the same for an agent and a council member", () => {
  const usage = { reported: true, used: 112800, context: 262144, percent: 43, input: 112000, output: 800, reasoning: 0, cacheRead: 12000, cacheWrite: 0, cost: 0 }
  const reading = cardMetrics({ activity: "reading", usage, context: 262144, slot: { phase: "prompt", read: 12288, rate: 900 }, timing: { firstByteMs: 850 } })
  assert.deepEqual(reading, { ctx: { fraction: 112800 / 262144, level: "primary", text: "43% 110.2K/256K" }, tps: undefined, held: undefined, reading: { read: "12K", rate: 900 },
    lastTurn: "Last turn 109.4K in · 800 out · first byte 850 ms" })
  const held = cardMetrics({ activity: "thinking", context: 65536, timing: { server: { cache_n: 30000, prompt_n: 2000, predicted_n: 400, predicted_ms: 10000 } } })
  assert.deepEqual([held.ctx.text, held.tps, held.lastTurn], ["49% 31.6K/64K", undefined, "Last request 2K new · 29.3K cached · 400 out"], "without session usage, what the server held and its last request, whose speed is no rate now")
  assert.deepEqual(cardMetrics({ activity: "idle" }), { ctx: undefined, tps: undefined, held: undefined, reading: undefined, lastTurn: "" })
  assert.deepEqual(cardMetrics({ activity: "idle", usage: { reported: false, context: 262144 }, context: 131072 }).ctx, { fraction: 0, level: "primary", text: "0% 0/256K" },
    "an agent that has not run yet holds none of its model's window")
  assert.equal(cardMetrics({ activity: "off", context: 65536 }).ctx.text, "0% 0/64K")
  assert.equal(cardMetrics({ activity: "thinking", context: 65536 }).ctx, undefined, "at work, nothing measured is not an empty window")

  assert.deepEqual(workLine({ activity: "reading", reading: { read: "12K", rate: 900 }, series: [] }), { text: "reading 12K · 900 t/s", tone: "info", meter: "sweep" })
  assert.deepEqual(workLine({ activity: "writing", tps: 38.4, series: [30, 38] }), { text: "38 tok/s", tone: "text", meter: "spark" })
  assert.deepEqual(workLine({ activity: "thinking", series: [] }), { text: "— tok/s", tone: "text", meter: undefined }, "at work with nothing measured yet")
  assert.deepEqual(workLine({ activity: "idle", series: [], group: "council", note: "runs on lan:8001 again" }), { text: "runs on lan:8001 again", tone: "textMuted" })
  assert.deepEqual(workLine({ activity: "idle", series: [40, 38], stage: "ready to merge" }), { text: "ready to merge", tone: "textMuted" }, "idle: its task's stage, no sparkline")
  assert.deepEqual(workLine({ activity: "tool", series: [40] }), { text: "", tone: "textMuted" }, "running a tool generates nothing")
  assert.deepEqual(workLine({ activity: "writing", tps: 38, series: [], problem: "", notice: "last call: bash: refused" }), { text: "last call: bash: refused", tone: "warning" }, "a notice comes first")
  assert.deepEqual(workLine({ group: "council", activity: "writing", tps: 38, series: [38], notice: "Waiting for B's discussion post" }),
    { text: "38 tok/s · Waiting for B's discussion post", tone: "text", meter: "spark" }, "a council reason never replaces its measured rate")
  assert.deepEqual(workLine({ group: "council", activity: "reading", reading: { read: "12K" }, notice: "Waiting for A's opening post" }),
    { text: "reading 12K · Waiting for A's opening post", tone: "info", meter: "sweep" })
})

test("a card always names its model as far as its room allows: whole, the gateway role alone, or cut short", () => {
  assert.equal(modelLabel("@reviewer · ornith", 30), "@reviewer · ornith")
  assert.equal(modelLabel("@reviewer · ornith", 16), "@reviewer", "where @coder · qwen36 fits, a longer role shows at least its role")
  assert.equal(modelLabel("@reviewer · not serving", 12), "@reviewer")
  assert.equal(modelLabel("qwen3.6:35b-a3b-instruct", 10), "qwen3.6:3…")
  assert.equal(modelLabel("@reviewer · ornith", 3), "", "no room at all")
  assert.equal(modelLabel("", 30), "")
})

test("PROVIDERS says each server's state with a reason, a gateway's models by state, and keys its marks", () => {
  assert.deepEqual(providerLine({ state: "unreachable", error: "http://192.168.231.21:8001/v1/models: HTTP 502" }), { word: "unreachable", tone: "error", detail: "http://192.168.231.21:8001/v1/models: HTTP 502" })
  assert.deepEqual(providerLine({ state: "loading", since: 1000 }, 13000), { word: "loading 12s", tone: "warning", detail: "loading its model; requests wait for it" })
  assert.deepEqual(providerLine({ state: "ready", kind: "nurel", counts: { ready: 6, standby: 6, unavailable: 2 } }), { word: "ready", tone: "success", detail: "models 6 ready · 6 standby · 2 offline" })
  assert.deepEqual(providerLine({ state: "ready", kind: "nurel", counts: {} }), { word: "ready", tone: "success", detail: "models 0 ready" })
  assert.deepEqual(providerLine({ state: "ready" }), { word: "ready", tone: "success" }, "a ready server takes one line, as before")
  assert.deepEqual(providerLine({ state: "connecting" }), { word: "checking…", tone: "warning" })
  assert.deepEqual(providerLine({ state: "unchecked", kind: "openrouter" }), { word: "not checked · cloud", tone: "textMuted" })
  assert.deepEqual(PROVIDER_KEY.map(([state]) => state), ["ready", "connecting", "unreachable", "unchecked"], "every mark the list uses is keyed")
})

test("a card offers restart only for a turn that looks stuck; the details offer it for any running turn", () => {
  const running = { enabled: true, restartable: true, stuck: false }
  assert.deepEqual(agentActions(running, { compact: true }).map(([key]) => key), ["v", "e", "d"], "a healthy working agent's card shows no restart")
  assert.deepEqual(agentActions(running).map(([key]) => key), ["v", "r", "e", "d"], "its details and the manager still offer it")
  assert.deepEqual(agentActions({ ...running, stuck: true }, { compact: true }).map(([key]) => key), ["v", "r", "e", "d"], "retrying or failing: the card offers it")
})

test("Mission control's help lists every key it acts on", async () => {
  const { readFile } = await import("node:fs/promises")
  // The letter keys its key handler acts on (its `const actions = { … }`), as its source has them.
  const source = await readFile(new URL("../src/ui/mission.jsx", import.meta.url), "utf8")
  const block = source.slice(source.indexOf("const actions = {"), source.indexOf("\n    }\n", source.indexOf("const actions = {")))
  const letters = [...new Set([...block.matchAll(/(?:^|[\s{,])"?([a-z?])"?: \(\) =>/g)].map((match) => match[1]))]
  assert.ok(letters.includes("p") && letters.includes("?"), `the actions read: ${letters}`)
  const listed = new Set(MISSION_KEYS.flatMap((line) => line.split(/ {2,}/)[0].split(/[ ,]+/)))
  assert.deepEqual(letters.filter((key) => !listed.has(key)), [])
})

test("a bound team turn can be watched while this terminal still awaits a roster reload", () => {
  const current = { ...status, specialists: status.specialists.map((item) => ({ ...item, pending: "start" })) }
  const review = { ...tasks[0].review, id: "review-1", sessionID: "ses_review" }
  const task = { ...tasks[0], state: "reviewing", review, sessionID: "ses_coder" }
  const cards = missionAgents({ status: current, tasks: [task] })
  for (const id of ["muse-review", "coder-a"]) {
    const card = cards.find((entry) => entry.id === id)
    assert.notEqual(card.statusText, "not started")
    assert.ok(agentActions(card).some(([key]) => key === "v"))
  }
  const unbound = missionAgents({ status: current, tasks: [{ ...task, review: { ...review, sessionID: null } }] })
  assert.ok(!agentActions(unbound.find((entry) => entry.id === "muse-review")).some(([key]) => key === "v"))
})

test("a creative route gives even a renamed coder its own card label", () => {
  const coder = { ...status.specialists[0], upstream: "@creative" }
  const cards = missionAgents({ status: { ...status, specialists: [coder] } })
  assert.equal(cards.find((card) => card.id === coder.id).role, "CREATIVE")
})

test("capacity waits name the source and show elapsed time and remaining starts on the right card", () => {
  const queue = { position: 1, capacity: "cold_prefill", source: "gateway", starts: 0, seconds: 69 }
  const coder = missionAgents({ status, tasks: [{ ...tasks[0], queue }] }).find((item) => item.id === "coder-a")
  assert.equal(coder.statusText, "gateway wait 69s · 0 starts left · large prompt")
  assert.equal(coder.notice, coder.statusText)
  const review = { ...tasks[0].review, queue: { ...queue, source: "local", starts: 1 } }
  const reviewer = missionAgents({ status, tasks: [{ ...tasks[0], state: "reviewing", review }] }).find((item) => item.id === "muse-review")
  assert.equal(reviewer.statusText, "local wait 69s · 1 start left · large prompt")
  assert.equal(reviewer.notice, reviewer.statusText)
})

for (const kind of ["ollama", "nurel"]) test(`${kind} needs fresh output in this session and yields to running tools`, () => {
  const reference = "custom/local"
  const main = { ...status.main, reference, slot: undefined }
  const view = { status: { main, specialists: [] }, providers: { custom: { kind } },
    owners: new Map([[main.id, "current"]]), parts: { nurel: { type: "reasoning" } } }
  const card = (phase, age = 0, sessionID = "current", tools = {}) => missionAgents({ ...view, tools,
    timings: { nurel: { sessionID, reference, live: { phase, at: Date.now() - age, outputTokens: 10, outputMs: 1000 } } } })[0]
  assert.equal(missionAgents(view)[0].statusText, "awaiting output")
  assert.equal(card("thinking").activity, "thinking")
  assert.equal(card("writing").statusText, "writing")
  assert.equal(card("calling").statusText, "preparing tool")
  assert.equal(card("thinking", 5000).activity, "waiting")
  assert.equal(card("writing", 0, "previous").awaitingOutput, true)
  assert.equal(card("thinking", 0, "current", { nurel: ["bash"] }).statusText, "Shell")
  assert.equal(missionAgents({ ...view, status: { ...view.status, main: { ...main, status: "idle" } } })[0].activity, "idle")
})
