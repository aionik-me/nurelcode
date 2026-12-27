import { mkdir } from "node:fs/promises"
import { freezeTask } from "../../src/team-config.js"
import { repository } from "./team-repo.js"
import { teamRegistry } from "./team-registry.js"

// timeoutMs: a time limit the user set (team maxTaskMinutes), counted from the task's start.
export async function readyTask(t, content = "export const app = 3\n", { timeoutMs } = {}) {
  const repo = await repository(t)
  const coordinator = { sessionID: "ses_coord", directory: repo.directory }
  await repo.store.registerCoordinator(coordinator)
  const base = repo.head()
  const frozen = freezeTask(teamRegistry(), "glm-coder")
  const snapshot = timeoutMs ? { ...frozen, bounds: { ...frozen.bounds, timeoutMs, timeLimited: true } } : frozen
  let task = await repo.store.createTask({ coordinator, snapshot, title: "App", prompt: "Raise the app", baseCommit: base.commit, baseTree: base.tree })
  const candidate = repo.commit(base.commit, { "src/app.js": content })
  await mkdir(task.worktree, { recursive: true })
  task = await repo.store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  for (const change of [{ state: "running" }, { state: "waiting-review", candidate }, { state: "reviewing", reviewID: `review-${"b".repeat(32)}` }, { state: "approved" }, { state: "testing" }, { state: "ready" }])
    task = await repo.store.transition(task.id, { revision: task.revision, ...change })
  return { repo, coordinator, task, base, candidate }
}
