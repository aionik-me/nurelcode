import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { liveProviders, liveRoster, pendingNote } from "../src/ui/live-roster.js"
import { sessionUsage } from "../src/usage.js"
import { gatewayUpdates } from "../src/nurel-connect.js"
import { applyModelChanges } from "../src/model-sync.js"
import { changed, gatewayRegistry } from "./fixtures/nurel-gateway.js"
import { workflowRoster, workflowStatus } from "../src/status.js"
import { missionAgents, missionCounts, agentActions } from "../src/ui/mission-model.js"
import { homeTeam } from "../src/ui/home-model.js"
import { agentSummary } from "../src/team-panel.js"
import { withEnabled, withNewAgent, withRole } from "../src/agent-admin.js"
import { removeAgent, selectAgent, selectModel, updateAgent } from "../src/agents.js"
import { validateRegistry } from "../src/registry.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

// Main and an enabled reviewer on one server, a second model there to move to.
function registry() {
  const data = structuredClone(example)
  Object.assign(data.providers.lan.models.glm, { id: "/weights/glm.gguf", context: 524288, contextMode: "manual" })
  data.providers.lan.models.alternate = { ...data.providers.lan.models.glm, id: "/weights/alternate.gguf", name: "Alternate" }
  data.specialists["code-review"] = { ...data.specialists["code-review"], enabled: true, model: "lan/glm" }
  return validateRegistry(data)
}

// What the views show while the runtime runs what it launched with on `before` and the registry
// now holds `after`: the merged roster, its status and Mission control's cards by id.
function shown(before, after, state = {}, switchable = []) {
  const roster = liveRoster(workflowRoster(before), workflowRoster(after), switchable)
  const status = workflowStatus(roster, state)
  return { roster, status, cards: Object.fromEntries(missionAgents({ status }).map((card) => [card.id, card])) }
}

test("an agent added since the runtime started shows at once as not started until it reloads, and the counts include it", async () => {
  const before = registry()
  const view = shown(before, await withNewAgent(before, { name: "live-review", model: "lan/glm", description: "Added while running", role: "reviewer" }))
  assert.deepEqual(view.roster.changes, [{ id: "live-review", change: "added", live: false }])
  const added = view.status.specialists.find((item) => item.id === "live-review")
  assert.equal(added.status, "starts when the team is idle")
  assert.equal(added.pending, "start")
  assert.equal(view.cards["live-review"].enabled, true)
  assert.equal(view.cards["live-review"].pending, "start")
  assert.equal(view.cards["live-review"].statusText, "not started")
  assert.equal(view.cards["live-review"].notice, "starts when the team is idle")
  assert.equal(view.cards["live-review"].stateLabel, "not started", "the comms graph's node says so too")
  assert.equal(view.cards["live-review"].role, "REVIEWER")
  assert.equal(agentSummary(view.status.specialists), "2 agents · 2 reviewers")
  assert.equal(view.cards["code-review"].notice, "", "an agent the runtime runs as saved has nothing waiting")
})

test("an agent turned on since the runtime started starts at its reload; one turned off shows off at once", () => {
  const off = withEnabled(registry(), "code-review", false)
  const on = shown(off, registry())
  assert.deepEqual(on.roster.changes, [{ id: "code-review", change: "enabled", live: false }])
  assert.equal(on.cards["code-review"].notice, "starts when the team is idle")
  const turnedOff = shown(registry(), off)
  assert.deepEqual(turnedOff.roster.changes, [{ id: "code-review", change: "disabled", live: false }])
  assert.equal(turnedOff.status.specialists.find((item) => item.id === "code-review").status, "disabled")
  assert.equal(turnedOff.cards["code-review"].activity, "off")
  assert.equal(turnedOff.cards["code-review"].enabled, false)
  assert.equal(agentSummary(turnedOff.status.specialists), "0 agents")
})

test("a removed agent leaves every view at once and a reload drops it from the runtime", () => {
  const view = shown(registry(), removeAgent(registry(), "code-review"))
  assert.deepEqual(view.roster.changes, [{ id: "code-review", change: "removed", live: false }])
  assert.equal(view.status.specialists.some((item) => item.id === "code-review"), false)
  assert.equal(view.cards["code-review"], undefined)
  // One off at launch and removed changes nothing the runtime runs.
  const off = withEnabled(registry(), "code-review", false)
  assert.deepEqual(liveRoster(workflowRoster(off), workflowRoster(removeAgent(off, "code-review"))).changes, [])
})

test("an agent moved to another model or role keeps the runtime's own until it reloads, and says so while idle", async () => {
  const before = registry()
  const moved = shown(before, await updateAgent(before, "code-review", { model: "lan/alternate" }))
  assert.deepEqual(moved.roster.changes, [{ id: "code-review", change: "model", live: false }])
  const entry = moved.roster.specialists.find((item) => item.id === "code-review")
  assert.equal(entry.reference, "lan/glm", "the runtime still runs it on its launch model")
  assert.equal(pendingNote(entry), "on Alternate when the team is idle")
  assert.equal(moved.cards["code-review"].notice, "on Alternate when the team is idle")
  // At work it shows its work: the note waits until it is idle.
  const working = shown(before, await updateAgent(before, "code-review", { model: "lan/alternate" }), { sessionStatus: "busy",
    parts: [{ type: "tool", tool: "task", state: { status: "running", input: { subagent_type: "code-review" } } }] })
  assert.equal(working.cards["code-review"].activity, "reviewing")
  assert.equal(working.cards["code-review"].notice, "")
  const coder = shown(before, await withRole(before, "code-review", "coder"))
  assert.equal(coder.roster.changes[0].change, "role")
  assert.equal(coder.cards["code-review"].notice, "coder when the team is idle")
  assert.equal(coder.cards["code-review"].role, "REVIEWER", "the card keeps the role the runtime runs")
})

test("Mission control and the home screen count the agents as saved now; an agent waiting for a reload offers no app restart", async () => {
  const before = registry()
  const counts = (view) => [missionCounts({ agents: Object.values(view.cards) }), homeTeam(Object.values(view.cards), 71).summary]
  // The image helpers are off without a model: not on the team, so not counted off either.
  assert.deepEqual(counts(shown(before, before)), ["2 agents · 0 working", "2 agents · 0 working"])
  const added = shown(before, await withNewAgent(before, { name: "live-review", model: "lan/glm", description: "Added while running", role: "reviewer" }))
  assert.deepEqual(counts(added), ["3 agents · 0 working", "3 agents · 0 working"], "an added agent counts at once")
  assert.deepEqual(agentActions(added.cards["live-review"]), [["e", "edit"], ["d", "disable"]], "nothing runs yet to watch or restart; its card says when it starts")
  assert.deepEqual(agentActions(added.cards["code-review"]), [["v", "watch"], ["e", "edit"], ["d", "disable"]], "idle, it has no turn to restart")
  const moved = shown(before, await updateAgent(before, "code-review", { model: "lan/alternate" }))
  assert.deepEqual(agentActions(moved.cards["code-review"]), [["v", "watch"], ["e", "edit"], ["d", "disable"]], "it still runs on its old model, idle")
  const off = shown(before, withEnabled(before, "code-review", false))
  assert.deepEqual(counts(off), ["1 agent · 1 off · 0 working", "1 agent · 1 off · 0 working"], "a disabled agent moves to off at once")
  assert.deepEqual(agentActions(off.cards["code-review"]), [["e", "edit"], ["d", "enable"]])
  // Disabled before it ever started: off again, with nothing waiting.
  const undone = shown(before, withEnabled(await withNewAgent(before, { name: "live-review", model: "lan/glm", description: "Added while running", role: "reviewer" }), "live-review", false))
  assert.deepEqual(undone.roster.changes, [])
  assert.deepEqual(agentActions(undone.cards["live-review"]), [["e", "edit"], ["d", "enable"]])
})

test("main moved to a model the runtime has runs on it from its next message; to one it lacks, once the runtime reloads", () => {
  const before = registry()
  const moved = shown(before, selectModel(before, "lan/alternate"))
  assert.deepEqual(moved.roster.changes, [{ id: "nurel", change: "model", live: false }])
  assert.equal(moved.roster.main.reference, "lan/glm", "the runtime runs main on its own model until it reloads")
  assert.equal(moved.roster.coordinator.next.reference, "lan/alternate")
  assert.equal(pendingNote(moved.roster.coordinator), "on Alternate when the team is idle")
  assert.equal(moved.cards.nurel.notice, "on Alternate when the team is idle")
  assert.equal(moved.cards.nurel.statusText, "idle")
  assert.deepEqual(agentActions(moved.cards.nurel), [["v", "watch"], ["e", "edit"]], "the same keys as before: main is never turned off, and idle it has no turn to restart")
  // The runtime has the model: main's next turn moves to it (src/live-config-plugin.js), and every view says so now.
  const live = shown(before, selectModel(before, "lan/alternate"), {}, ["lan/glm", "lan/alternate"])
  assert.deepEqual(live.roster.changes, [{ id: "nurel", change: "model", live: true }], "a reload still makes it the runtime's own main")
  assert.deepEqual([live.roster.main.id, live.roster.main.reference, live.roster.main.model, live.roster.main.context], ["nurel", "lan/alternate", "Alternate", 524288])
  assert.equal(pendingNote(live.roster.coordinator), undefined)
  assert.equal(live.cards.nurel.notice, "")
  assert.equal(live.cards.nurel.model, "Alternate")
  // /models switched the session to the saved model already: nothing waits on the card.
  const switched = shown(before, selectModel(before, "lan/alternate"), { main: { id: "nurel", reference: "lan/alternate", model: "Alternate" } })
  assert.equal(switched.cards.nurel.notice, "")
  // A launch whose main is an agent it selected keeps that agent's card; the coordinator still waits.
  const thinker = (data) => validateRegistry({ ...data, specialists: { ...data.specialists, thinker: { kind: "agent", role: "primary", enabled: true, model: "lan/glm", description: "Chat", steps: 32 } } })
  const selected = liveRoster(workflowRoster(selectAgent(thinker(before), "thinker")), workflowRoster(selectAgent(thinker(selectModel(before, "lan/alternate")), "thinker")))
  assert.deepEqual([selected.main.id, selected.main.pending, selected.coordinator.pending, selected.changes], ["thinker", undefined, "change", [{ id: "nurel", change: "model", live: false }]])
})

test("in a coding team a coder's or reviewer's change applies from its next task or review; one added takes part at once", async () => {
  const team = async () => {
    const data = await withNewAgent(registry(), { name: "builder", model: "lan/glm", description: "Writes code", role: "coder" })
    return validateRegistry({ ...data, providers: { ...data.providers, lan: { ...data.providers.lan, models: { ...data.providers.lan.models, worker: { ...data.providers.lan.models.glm, id: "/weights/worker.gguf", name: "Worker" } } } } })
  }
  const before = await team()
  const moved = shown(before, await updateAgent(before, "builder", { model: "lan/worker" }))
  assert.deepEqual(moved.roster.changes, [{ id: "builder", change: "model", live: true }])
  assert.deepEqual([moved.cards.builder.model, moved.cards.builder.notice], ["Worker", "on Worker from its next task"], "the card shows the model its next task runs on")
  const reviewing = shown(before, await updateAgent(before, "code-review", { model: "lan/worker" }))
  assert.deepEqual([reviewing.roster.changes, reviewing.cards["code-review"].notice], [[{ id: "code-review", change: "model", live: true }], "on Worker from its next review"])
  const added = shown(before, await withNewAgent(before, { name: "second", model: "lan/worker", description: "Writes more code", role: "coder" }))
  assert.deepEqual([added.roster.changes, added.cards.second.notice, added.cards.second.statusText], [[{ id: "second", change: "added", live: true }], "", "idle"])
  const swapped = shown(before, await withRole(before, "code-review", "coder"))
  assert.deepEqual([swapped.roster.changes, swapped.cards["code-review"].notice], [[{ id: "code-review", change: "role", live: true }], "coder from its next task"])
  // A chat agent is the runtime's own agent: it waits for the reload.
  const chat = shown(before, await withRole(before, "code-review", "primary"))
  assert.deepEqual([chat.roster.changes, chat.cards["code-review"].notice], [[{ id: "code-review", change: "role", live: false }], "chat agent when the team is idle"])
  // Without a coder at launch the runtime has no team to start a task in until it reloads.
  const solo = shown(registry(), await withNewAgent(registry(), { name: "builder", model: "lan/glm", description: "Writes code", role: "coder" }))
  assert.deepEqual([solo.roster.changes, solo.cards.builder.notice], [[{ id: "builder", change: "added", live: false }], "starts when the team is idle"])
})

test("a chat agent moved to a model the runtime has talks on it from its next message", async () => {
  const data = await withNewAgent(registry(), { name: "thinker", model: "lan/glm", description: "Chat", role: "primary" })
  const view = shown(data, await updateAgent(data, "thinker", { model: "lan/alternate" }), {}, ["lan/glm", "lan/alternate"])
  assert.deepEqual(view.roster.changes, [{ id: "thinker", change: "model", live: true }])
  assert.deepEqual([view.cards.thinker.model, view.cards.thinker.notice], ["Alternate", ""])
  const waits = shown(data, await updateAgent(data, "thinker", { model: "lan/alternate" }))
  assert.equal(waits.cards.thinker.notice, "on Alternate when the team is idle")
})

test("a change waiting for the reload says what it waits for", async () => {
  const before = registry()
  const waiting = liveRoster(workflowRoster(before), workflowRoster(await withNewAgent(selectModel(before, "lan/alternate"), { name: "live-review", model: "lan/glm", description: "Added", role: "reviewer" })),
    [], "when Main's turn ends")
  assert.equal(pendingNote(waiting.coordinator), "on Alternate when Main's turn ends")
  assert.equal(pendingNote(waiting.specialists.find((item) => item.id === "live-review")), "starts when Main's turn ends")
  assert.equal(workflowStatus(waiting, {}).specialists.find((item) => item.id === "live-review").status, "starts when Main's turn ends")
})

test("nothing saved since launch, or nothing read yet, shows the launch's own roster", () => {
  const launched = workflowRoster(registry())
  assert.deepEqual(liveRoster(launched, workflowRoster(registry())), { ...launched, changes: [] })
  assert.deepEqual(liveRoster(launched, undefined), { ...launched, changes: [] })
})

test("the agent a launch selected with --agent stays on though the registry has it off", async () => {
  const saved = await withNewAgent(registry(), { name: "thinker", model: "lan/glm", description: "Chat", role: "primary" })
  const off = withEnabled(saved, "thinker", false)
  const view = liveRoster(workflowRoster(selectAgent(off, "thinker")), workflowRoster(off))
  assert.deepEqual(view.changes, [])
  assert.equal(view.specialists.find((item) => item.id === "thinker").enabled, true)
})

test("when the gateway gives a role another model, every view names that model with its window at once, without a reload", async () => {
  // Launched with @main on pennyroyal (512K); the gateway then takes pennyroyal down and @main is
  // served by qwen36 (256K), which model sync saves. The runtime runs what it launched with.
  const before = await gatewayRegistry()
  const doc = { ...changed({ pennyroyal: { state: "offline" } }), rev: 37 }
  const after = validateRegistry(applyModelChanges(before, gatewayUpdates(before, "nurel", doc)))
  assert.equal(after.providers.nurel.models.main.name, "@main · qwen36")
  const view = shown(before, after)
  assert.deepEqual(view.roster.changes, [], "the same agents on the same models: nothing waits for a reload")
  for (const entry of [view.roster.main, view.roster.coordinator]) assert.deepEqual([entry.model, entry.context, entry.reference], ["@main · qwen36", 262144, "nurel/main"])
  assert.deepEqual([view.cards.nurel.model, view.cards.nurel.ctx.text], ["@main · qwen36", "0% 0/256K"], "Mission control's card and its window agree")
  assert.deepEqual([view.cards["coder-1"].model, view.cards["code-review"].model], ["@coder · qwen36", "@reviewer · ornith"])
  // The session's reply names the runtime's model, which keeps its launch name and window until the
  // runtime reloads: the views read it as the registry has it now.
  const runtime = [{ id: "nurel", models: { main: { id: "@main", name: "@main · pennyroyal", limit: { context: 524288, output: 524288 } } } }, { id: "lan", models: { glm: { name: "GLM", limit: { context: 1000 } } } }]
  const providers = liveProviders(runtime, after)
  assert.deepEqual([providers[0].models.main.name, providers[0].models.main.limit], ["@main · qwen36", { context: 262144, output: 524288 }])
  assert.equal(providers[1], runtime[1], "a server's model is the runtime's")
  const reply = { id: "msg_a", role: "assistant", providerID: "nurel", modelID: "main", tokens: { input: 195686, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }
  assert.deepEqual([sessionUsage([reply], providers, "nurel/main").context, sessionUsage([reply], providers, "nurel/main").percent], [262144, 75])
})
