import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { teamStore } from "../../../src/team-store.js"
import { timingStore } from "../../../src/request-timing.js"

// A council consultation in its opening, around the seats run.py wrote into the runtime's
// database: sage starts cold on a llama.cpp slot of a stand-in server on this machine, mid-turn;
// skeptic is a fork of main on another slot, sent a reminder after its turn ended without a post;
// owl has posted and waits. The consultation's driver is another process (never this machine's),
// so the council plugin leaves it alone. No inference, no live server.
const [root, sessionID, port, sageSeat, skepticSeat, owlSeat, sageTurn, skepticTurn, reminderTurn, owlTurn] = process.argv.slice(2)
const directory = path.join(root, "project")
const registryFile = path.join(root, "registry.json")
const registry = JSON.parse(await readFile(registryFile, "utf8"))
const bench = { kind: "openai-compatible", contextSource: "llama.cpp", baseURL: `http://127.0.0.1:${port}/v1`, parallelSlots: 2,
  models: { council: { id: "fixture-council", name: "Bench council", tools: true, context: 262144, contextMode: "manual", slot: 0 },
    fork: { id: "fixture-fork", name: "Bench fork", tools: true, context: 262144, contextMode: "manual", slot: 1 } } }
registry.providers.bench = bench
registry.council = { members: {
  sage: { enabled: true, description: "Checks the plan against the goal", model: "bench/council" },
  skeptic: { enabled: true, description: "Skeptical verifier: assume it is broken", model: "bench/fork", forkContext: true },
  owl: { enabled: true, description: "Looks for what nobody asked", model: "bench/council" },
} }
await writeFile(registryFile, JSON.stringify(registry))
const placed = (alias) => ({ version: 1, role: "council", model: { reference: `bench/${alias}`, providerID: "bench", alias, upstreamID: bench.models[alias].id,
  provider: { ...bench, models: { [alias]: bench.models[alias] } } } })
const store = await teamStore(directory)
await store.registerCoordinator({ sessionID, directory })
const id = "council-0c0ffee5"
const now = Date.now()
const seat = (name, letter, start, sessionOf, alias) => ({ name, letter, description: registry.council.members[name].description, model: `bench/${alias}`, effort: "default",
  start, agent: start === "fork" ? "nurel" : "council", status: "ready", sessionID: sessionOf, sandbox: null, note: null, snapshot: placed(alias) })
await store.withStoreLock(async (transaction) => {
  await transaction.writeRecord(`council/${id}/consultation.json`, {
    version: 1, id, revision: 7, kind: "council", owner: sessionID, question: "Is the fixture plan sound?", urgency: "normal", origin: "main", key: null, phase: "opening",
    members: [seat("sage", "A", "cold", sageSeat, "council"), seat("skeptic", "B", "fork", skepticSeat, "fork"), seat("owl", "C", "cold", owlSeat, "council")],
    skipped: [], source: null, goal: null, plan: null, settings: { postsPerMember: 3, stepsPerTurn: 40, sandboxSetup: false, setup: null }, context: null, board: null,
    requests: [], driver: { pid: 1, host: "fixture-driver.invalid", token: "fixture-driver", at: now }, wakes: {}, result: null, createdAt: now - 120000, updatedAt: now - 60000,
  }, { exclusive: true })
  const turn = (n, member, messageID, status, extra = {}) => ({ version: 1, n, member, kind: "opening", reminder: false, driver: "fixture-driver", messageID, text: "[Council turn] fixture",
    status, postSeq: null, error: null, createdAt: now - 110000, ...extra })
  const turns = [turn(1, "sage", sageTurn, "dispatched", { dispatchedAt: now - 100000 }), turn(2, "skeptic", skepticTurn, "no-post", { dispatchedAt: now - 100000 }),
    turn(3, "owl", owlTurn, "posted", { dispatchedAt: now - 100000, postSeq: 1 }), turn(4, "skeptic", reminderTurn, "dispatched", { reminder: true, dispatchedAt: now - 30000 })]
  await Promise.all(turns.map((item) => transaction.writeRecord(`council/${id}/turns/t${String(item.n).padStart(6, "0")}.json`, item, { exclusive: true })))
})
// The cold member's last request, as the runtime's generation records it: its first byte and rate.
await timingStore(directory)({ sessionID: sageSeat, agent: "council", reference: "bench/council", endedAt: now - 5000, status: 200, outcome: "ended", finish: "tool-calls",
  totalMs: 21234, firstByteMs: 1234, firstOutputMs: 1300, outputMs: 20000, inputTokens: 112000, outputTokens: 800 })
