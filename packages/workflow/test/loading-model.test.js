import { test } from "node:test"
import assert from "node:assert/strict"
import { LOOKUP_RETRY_MS, OPENING_MS, loadingView, rosterCards, sessionCover, sessionPreview } from "../src/ui/loading-model.js"
import { connectionRecord, markAgent, markServer, finishConnection } from "../src/connect-status.js"
import { missionAgents } from "../src/ui/mission-model.js"

const agents = [
  { id: "nurel", model: "lan/glm", server: "gpu40:8080" },
  { id: "code-review", model: "ollama/review", server: "127.0.0.1:11434" },
  { id: "coder-a", model: "lan/glm", server: "gpu40:8080" },
  { id: "docs", model: "or/docs", server: "openrouter.ai" },
]
const status = {
  main: { id: "nurel", model: "GLM", destination: "gpu40:8080", status: "idle", enabled: true, kind: "agent" },
  specialists: [
    { id: "code-review", model: "review", destination: "127.0.0.1:11434", status: "enabled", enabled: true, kind: "agent", role: "reviewer" },
    { id: "coder-a", model: "GLM", destination: "gpu40:8080", status: "enabled", enabled: true, kind: "agent", role: "coder" },
    { id: "image-to-text", model: "vision", destination: "127.0.0.1:11434", status: "disabled", enabled: false, kind: "vision" },
  ],
}

test("each agent the launch connects moves and reads as its connection goes, in its card's looks", () => {
  const record = connectionRecord(agents, { now: 1000 })
  markServer(record, "gpu40:8080", "loading", { since: 2000 }, 2000)
  markAgent(record, "code-review", "unreachable", { reason: "Cannot reach http://127.0.0.1:11434" }, 3000)
  const cards = missionAgents({ status, looks: { "coder-a": { icon: "★", color: "accent" } } })
  const view = loadingView({ record, cards, now: 14000 })
  assert.deepEqual(view.agents.map((agent) => [agent.id, agent.title, agent.pack, agent.activity, agent.label, agent.tone]), [
    ["nurel", "Main", "eye", "reading", "loading 12s", "warning"],
    ["code-review", "Code review", "critter", "error", "unreachable", "error"],
    ["coder-a", "coder a", "bot", "reading", "loading 12s", "warning"],
    // An agent without a card (none on screen yet) is drawn in its role's default looks.
    ["docs", "docs", "critter", "thinking", "connecting", "textMuted"],
  ])
  assert.deepEqual([view.agents[2].icon, view.agents[2].color], ["★", "accent"], "the agent's own icon and color")
  assert.equal(view.headline, "connecting to models · 0/4 ready")
  assert.equal(loadingView({ record, cards, now: 14000, answered: false }).headline, "loading agents…", "the runtime is still loading its agents")
  markServer(record, "gpu40:8080", "ready", {}, 20000)
  for (const id of ["nurel", "coder-a", "docs"]) markAgent(record, id, "ready", {}, 20000)
  markAgent(record, "code-review", "changed", { from: "review", to: "review-2" }, 20000)
  const ready = loadingView({ record, cards, now: 21000 })
  assert.deepEqual(ready.agents.map((agent) => [agent.activity, agent.label, agent.tone]), [["idle", "ready", "success"], ["idle", "model changed", "warning"], ["idle", "ready", "success"], ["idle", "ready", "success"]])
  assert.equal(ready.headline, "finishing startup…", "every agent is ready; the launch's last checks are still running")
  finishConnection(record, {}, 22000)
  assert.equal(loadingView({ record, cards, now: 22000 }).headline, "finishing startup…")
})

test("before the launch has a record, the enabled agents are starting, in their cards' order", () => {
  const view = loadingView({ record: undefined, cards: missionAgents({ status }) })
  assert.deepEqual(view.agents.map((agent) => [agent.id, agent.activity, agent.label]), [["nurel", "thinking", "starting"], ["coder-a", "thinking", "starting"], ["code-review", "thinking", "starting"]])
  assert.equal(view.headline, "starting…")
})

test("before Mission control's cards, the launch's roster gives each enabled agent its own looks", () => {
  const roster = { main: { id: "nurel" }, specialists: [{ id: "coder-a", enabled: true, kind: "agent", role: "coder" }, { id: "code-review", enabled: true, kind: "agent", role: "reviewer" },
    { id: "image-to-text", enabled: false, kind: "vision" }, { id: "docs", enabled: true, kind: "image" }] }
  const cards = rosterCards(roster, { "coder-a": { icon: "★", color: "accent", avatar: "orb" } })
  assert.deepEqual(cards.map((card) => [card.id, card.title, card.pack, card.icon, card.color]), [
    ["nurel", "Main", "eye", "●", "primary"], ["coder-a", "coder a", "orb", "★", "accent"], ["code-review", "Code review", "critter", "◎", "info"]])
  assert.deepEqual(loadingView({ record: undefined, cards, answered: false }).agents.map((agent) => [agent.id, agent.label]), [["nurel", "starting"], ["coder-a", "starting"], ["code-review", "starting"]])
})

test("the cover over a session not arrived never stays for good: a failed lookup is asked again, and any answer starts its end", () => {
  assert.deepEqual(sessionCover({ lookup: undefined, answered: true }), { headline: "loading session…", uncoverAfter: undefined, retryAfter: undefined }, "asked, no answer yet")
  assert.deepEqual(sessionCover({ lookup: "failed", answered: true }), { headline: "loading session…", uncoverAfter: OPENING_MS, retryAfter: LOOKUP_RETRY_MS },
    "a lookup that failed is asked again, and the runtime still has its time to hold the session, then the screen is its own")
  assert.deepEqual(sessionCover({ lookup: "found", answered: true }), { headline: "opening the session…", uncoverAfter: OPENING_MS, retryAfter: undefined })
  assert.equal(sessionCover({ lookup: "failed", answered: false }).uncoverAfter, undefined, "not before the runtime has its first answers")
  assert.equal(sessionCover({ lookup: "failed", answered: false }).retryAfter, LOOKUP_RETRY_MS)
  assert.equal(sessionCover({ lookup: "found", answered: true, agents: 2, seconds: 7 }).headline, "opening the session… · host busy: 2 agents at work · 7s")
  assert.equal(sessionCover({ lookup: undefined, answered: true, agents: 1, seconds: 2 }).headline, "loading session… · host busy: 1 agent at work")
})

test("a reload keeps a bounded reply only on the same route, never reasoning, tools or user text", () => {
  const preview = sessionPreview("one", undefined, [
    { info: { sessionID: "one", role: "assistant" }, parts: [{ type: "text", text: "x".repeat(800) }, { type: "reasoning", text: "secret" },
      { type: "text", synthetic: true, text: "hidden" }, { type: "tool", text: "log" }] },
    { info: { sessionID: "one", role: "user" }, parts: [{ type: "text", text: "draft" }] },
  ])
  assert.equal(preview.text, "x".repeat(600))
  assert.equal(sessionPreview("one", preview), preview)
  assert.equal(sessionPreview("two", preview), undefined)
  assert.equal(sessionPreview(undefined, preview), undefined)
})
