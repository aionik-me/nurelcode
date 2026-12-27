import { mkdir, mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { teamStore } from "../../src/team-store.js"
import { freezeTask } from "../../src/team-config.js"
import { teamRegistry } from "./team-registry.js"
import { removeLast } from "./remove-last.js"

// A workspace with a registered coordinator and one bound, running coder task, frozen from registry
// (its team settings, such as merge, included).
export async function team(t, registry = teamRegistry()) {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-mail-"))
  // A root plugin under test may still be appending to its team log while the folder goes: it is
  // removed behind every other hook, and once more as the test process exits.
  removeLast(t, workspace)
  spawnSync("git", ["init", "-q"], { cwd: workspace })
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_coord", directory: workspace }
  await store.registerCoordinator(coordinator)
  const commit = "a".repeat(40)
  const created = await store.createTask({ snapshot: freezeTask(registry, "glm-coder"), coordinator, title: "API", prompt: "Build it", baseCommit: commit, baseTree: commit })
  await mkdir(created.worktree, { recursive: true })
  const bound = await store.bindSession(created.id, { revision: created.revision, sessionID: "ses_coder" })
  await store.transition(bound.id, { revision: bound.revision, state: "running", phase: "executing" })
  return { store, workspace, coordinator: await store.actor(coordinator), coder: await store.actor({ sessionID: "ses_coder", directory: created.worktree }), task: created }
}

// Another running coder (coder-b or coder-c), under the first coder's coordinator unless one is given.
export async function peer(store, agent, { title, paths, coordinator = { sessionID: "ses_coord", directory: store.workspace } } = {}) {
  const registry = teamRegistry()
  registry.specialists[agent] = { ...registry.specialists["glm-coder"] }
  const commit = "a".repeat(40)
  if (coordinator.sessionID !== "ses_coord") await store.registerCoordinator(coordinator)
  const created = await store.createTask({ snapshot: freezeTask(registry, agent, { paths }), coordinator, title: title ?? agent, prompt: "Build it", baseCommit: commit, baseTree: commit })
  await mkdir(created.worktree, { recursive: true })
  const bound = await store.bindSession(created.id, { revision: created.revision, sessionID: `ses_${agent}` })
  await store.transition(bound.id, { revision: bound.revision, state: "running", phase: "executing" })
  return { task: created, actor: await store.actor({ sessionID: `ses_${agent}`, directory: created.worktree }) }
}
