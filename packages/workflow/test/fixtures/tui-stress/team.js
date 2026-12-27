import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { teamStore } from "../../../src/team-store.js"
import { workflowRoster } from "../../../src/status.js"
import { snapshot } from "../team-snapshot.js"

const root = process.argv[2]
const directory = path.join(root, "project")
const store = await teamStore(directory)
const coordinator = { sessionID: process.argv[3], directory }
await store.registerCoordinator(coordinator)
const task = await store.createTask({ snapshot: snapshot("backend"), coordinator, title: "TEAM-TASK", prompt: "UI fixture",
  baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
await mkdir(task.worktree, { recursive: true })
await writeFile(path.join(root, "team.json"), JSON.stringify({ directory, worktree: task.worktree, taskID: task.id, sessionID: coordinator.sessionID }))
// The coder is registered, as a launch's roster lists it: the UI shows the registry's agents.
const registryFile = path.join(root, "registry.json")
const registry = JSON.parse(await readFile(registryFile, "utf8"))
registry.specialists.backend = { kind: "agent", role: "coder", enabled: true, model: registry.main, description: "Fixture coder", profile: "UI fixture" }
await writeFile(registryFile, JSON.stringify(registry))
const uiFile = path.join(root, "tui.json")
const ui = JSON.parse(await readFile(uiFile, "utf8"))
ui.plugin.find(([url]) => url.endsWith("/tui.jsx"))[1].roster.specialists = workflowRoster(registry).specialists
ui.plugin.find(([url]) => url.endsWith("/input.js"))[1].teamState = path.join(root, "team.json")
await writeFile(uiFile, JSON.stringify(ui))
