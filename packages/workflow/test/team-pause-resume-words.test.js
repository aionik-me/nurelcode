import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { HOST } from "../src/lock.js"
import { readInbox } from "../src/team-mail.js"
import { createPauseController, pauseTeam, readTeamPause, resumeTeam } from "../src/team-pause.js"
import { team } from "./fixtures/team-mail.js"

const run = (cwd, ...args) => {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" })
  if (result.status) throw new Error(result.stderr)
}

// The fixture's coder worktree as a real checkout with one commit.
async function checkout(task) {
  run(task.worktree, "init", "-q")
  await writeFile(path.join(task.worktree, "api.js"), "export const api = 1\n")
  run(task.worktree, "add", "api.js")
  run(task.worktree, "commit", "-q", "-m", "base")
}

// A coder turn this process runs, as the broker's runner record has it.
const running = (store, task, status = "active") => store.records("runners").write(`${task.id}.json`, { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest,
  status, token: randomUUID(), pid: process.pid, host: HOST, claimedAt: Date.now(), setupDeadlineAt: Date.now() + 60000, nextSequence: 2, activeAdmissionID: null, sessionIntent: null })

test("a coder stopped at the wrap-up limit hears at the resume that its last step may be incomplete, and which files it left uncommitted", async (t) => {
  const setup = await team(t)
  await checkout(setup.task)
  await running(setup.store, setup.task)
  const clock = { now: Date.now() }
  const broker = { wait: async () => {}, resume: async () => ({ started: true }), wake: async () => ({ delivered: true }) }
  const client = { session: { abort: async () => {
    await running(setup.store, setup.task, "interrupted")
    const task = await setup.store.task(setup.task.id)
    await setup.store.transition(task.id, { revision: task.revision, state: task.state, phase: "interrupted", lastError: "Aborted" })
  } }, tui: { showToast: async () => {} } }
  const controller = createPauseController({ store: setup.store, directory: setup.workspace, client, broker, now: () => clock.now })
  await pauseTeam(setup.store, { reason: "GPU maintenance", wrapUpMs: 60000 })
  await controller.step()
  await writeFile(path.join(setup.task.worktree, "api.js"), "export const api = 'half done'\n")
  await writeFile(path.join(setup.task.worktree, "routes.js"), "export const routes = []\n")
  clock.now += 61000
  await controller.step()
  assert.equal((await readTeamPause(setup.store)).tasks[setup.task.id].stopped, true)
  clock.now += 60000
  await resumeTeam(setup.store)
  await controller.step()
  const body = (await readInbox(setup.store, setup.coder)).messages[0].body
  assert.match(body, /Your turn was stopped when the pause's wrap-up time ran out, so your last step may be incomplete\. Changed and not committed: api\.js, routes\.js\. Check them before you go on\.$/)
})

test("a coder paused while idle with uncommitted changes hears which files at the resume, without being woken for it", async (t) => {
  const setup = await team(t)
  await checkout(setup.task)
  await writeFile(path.join(setup.task.worktree, "api.js"), "export const api = 2\n")
  const wakes = []
  const broker = { wait: async () => {}, resume: async () => ({ started: true }), wake: async (id) => { wakes.push(id); return { delivered: true } } }
  const controller = createPauseController({ store: setup.store, directory: setup.workspace, client: { tui: { showToast: async () => {} } }, broker })
  await pauseTeam(setup.store, { reason: "GPU maintenance" })
  await controller.step()
  assert.equal((await readTeamPause(setup.store)).tasks[setup.task.id].dirty, true)
  await resumeTeam(setup.store)
  await controller.step()
  const mail = (await readInbox(setup.store, setup.coder)).messages
  assert.equal(mail.length, 1)
  assert.equal(mail[0].body, "The team resumed after the pause (GPU maintenance). Your worktree still has changes you had not committed when it paused: api.js. Check them before you go on, then commit what is right with workflow_task_commit.")
  assert.deepEqual(wakes, [], "it hears when it next runs")
})
