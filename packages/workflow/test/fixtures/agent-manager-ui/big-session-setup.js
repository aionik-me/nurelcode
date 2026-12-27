import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { teamStore } from "../../../src/team-store.js"
import { workflowRoster } from "../../../src/status.js"

// UI-only state around the long seeded chat for the large-session check: a few enabled helpers
// that main started in that chat, and a council whose last consultation sat three members. The
// skeptic's seat was a fork of main, removed when the consultation ended (as the council engine
// does); the ghost's seat is a session the runtime no longer has, though its record does not say
// so; the ornith's seat is a real session. No broker, model or endpoint.
const [root, sessionID, ornithSeat, ghostSeat] = process.argv.slice(2)
const directory = path.join(root, "project")
const registryFile = path.join(root, "registry.json")
const registry = JSON.parse(await readFile(registryFile, "utf8"))
// The helpers are registered, as a launch's roster lists them: the UI shows the registry's agents.
for (const id of ["code-review", "project-check", "discover", "code-review-b"])
  registry.specialists[id] = { ...registry.specialists[id], kind: "agent", enabled: true, model: registry.main, description: "Fixture helper" }
registry.council = { members: {
  skeptic: { enabled: true, description: "Skeptical verifier: assume it is broken", model: registry.main, forkContext: true },
  ornith: { enabled: true, description: "Checks the plan against the goal", model: registry.main },
  ghost: { enabled: true, description: "A member whose seat the runtime lost", model: registry.main },
} }
await writeFile(registryFile, JSON.stringify(registry))
const store = await teamStore(directory)
await store.registerCoordinator({ sessionID, directory })
const at = Date.now() - 600000
await store.withStoreLock((transaction) => transaction.writeRecord("council/council-0b1c2d3e/consultation.json", {
  version: 1, id: "council-0b1c2d3e", revision: 9, kind: "council", owner: sessionID, question: "Is the fixture plan sound?", urgency: "normal", origin: "main",
  key: null, phase: "reported", skipped: [], source: null, goal: null, plan: null, settings: {}, context: null, board: null, requests: [], driver: null, wakes: {},
  members: [
    { name: "skeptic", letter: "A", start: "fork", status: "ready", sessionID: "ses_0removedskepticseat0000", sandbox: null, note: null, released: true, removed: true },
    { name: "ornith", letter: "B", start: "cold", status: "ready", sessionID: ornithSeat, sandbox: null, note: null, released: true },
    { name: "ghost", letter: "C", start: "cold", status: "ready", sessionID: ghostSeat, sandbox: null, note: null, released: true },
  ],
  result: { answer: "Sound enough.", members: [], agreement: { support: 2 } }, read: true, createdAt: at, updatedAt: at + 1000, finishedAt: at + 1000,
}, { exclusive: true }))
const uiFile = path.join(root, "tui.json")
const ui = JSON.parse(await readFile(uiFile, "utf8"))
ui.plugin.find(([url]) => url.endsWith("/tui.jsx"))[1].roster.specialists = workflowRoster(registry).specialists
await writeFile(uiFile, JSON.stringify(ui))
