import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { snapshot } from "./team-snapshot.js"

export async function gateViewProbe(t, { workflow = fileURLToPath(new URL("../../", import.meta.url)), directory, intervalMs = 60000 } = {}) {
  const owned = !directory
  const root = directory ?? await mkdtemp(path.join(tmpdir(), "nurel-gate-view-probe-"))
  await mkdir(root, { recursive: true })
  const workspace = await realpath(root)
  const state = { observer: null }
  t.after(async () => { await state.observer?.dispose(); if (owned) await rm(workspace, { recursive: true, force: true }) })
  const { teamStore } = await import(pathToFileURL(path.join(workflow, "src/team-store.js")).href)
  const { teamViewReader, observeTeamView } = await import(pathToFileURL(path.join(workflow, "src/team-view-runtime.js")).href)
  const { reserveTestGate } = await import(pathToFileURL(path.join(workflow, "src/team-test-gates.js")).href)
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_gate_view_probe", directory: workspace }
  await store.registerCoordinator(coordinator)
  const task = await store.createTask({ snapshot: snapshot(), coordinator, title: "Private gate view probe", prompt: "No inference",
    baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  await mkdir(task.worktree, { recursive: true })
  const claim = { id: randomUUID().replaceAll("-", ""), reviewID: `review-${randomUUID().replaceAll("-", "")}`,
    taskID: task.id, identityHash: "3".repeat(64), limit: 1, ownerPID: process.pid,
    requestedAt: Date.now(), deadlineAt: Date.now() + 120000 }
  const reserve = (value = claim, options = { ready: false }) => store.withStoreLock(() => reserveTestGate(store, value, options))
  await reserve()
  const read = teamViewReader(workspace)
  const readTimes = []
  const published = []
  state.observer = observeTeamView({ workspace, intervalMs, read: options => { readTimes.push(Date.now()); return read(options) },
    onChange(view) {
      if (view.loading) return
      published.push({ at: Date.now(), taskState: view.tasks[0]?.state,
        digest: createHash("sha256").update(JSON.stringify({ ...view, observedAt: 0 })).digest("hex") })
    } })
  await state.observer.select(coordinator.sessionID)
  return { workspace, store, coordinator, task, claim, reserve, observer: state.observer, readTimes, published }
}
