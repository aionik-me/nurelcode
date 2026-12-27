import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { teamStore } from "../../../src/team-store.js"
import { workflowRoster } from "../../../src/status.js"
import { snapshot } from "../team-snapshot.js"

// UI-only team state for the live view check: main's seeded chat is the coordinator, and the
// backend coder's running task is bound to a second seeded session. No broker, model or endpoint.
const root = process.argv[2]
const directory = path.join(root, "project")
const store = await teamStore(directory)
const coordinator = { sessionID: process.argv[3], directory }
await store.registerCoordinator(coordinator)
const created = await store.createTask({ snapshot: snapshot("backend"), coordinator, title: "WATCH-TASK", prompt: "UI fixture", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
await mkdir(created.worktree, { recursive: true })
const bound = await store.bindSession(created.id, { revision: created.revision, sessionID: process.argv[4] })
await store.transition(bound.id, { revision: bound.revision, state: "running", phase: "executing" })
await writeFile(path.join(root, "watch.json"), JSON.stringify({ taskID: created.id, directory: store.directory }))
// Three idle coders beside backend give Mission control's comms graph a column that overflows
// when the terminal is short, for its scroll check. They are registered, as a launch's roster lists
// them: the UI shows the registry's agents, where one only the roster named would have been removed.
const registryFile = path.join(root, "registry.json")
const registry = JSON.parse(await readFile(registryFile, "utf8"))
for (const id of ["backend", "frontend", "docs-coder", "tests-coder"])
  registry.specialists[id] = { kind: "agent", role: "coder", enabled: true, model: registry.main, description: "Fixture coder", profile: "UI fixture" }
await writeFile(registryFile, JSON.stringify(registry))
const uiFile = path.join(root, "tui.json")
const ui = JSON.parse(await readFile(uiFile, "utf8"))
ui.plugin.find(([url]) => url.endsWith("/tui.jsx"))[1].roster.specialists = workflowRoster(registry).specialists
await writeFile(uiFile, JSON.stringify(ui))
