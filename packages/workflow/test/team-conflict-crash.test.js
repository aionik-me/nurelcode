import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { teamStore } from "../src/team-store.js"
import { createTeamBroker } from "../src/team-broker.js"
import { createTaskRebases } from "../src/team-rebase.js"
import { runGit } from "../src/team-worktree.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)
const worker = fileURLToPath(new URL("./fixtures/conflict-crash-worker.js", import.meta.url))

// Each worker builds a reviewed, conflicted task with many git processes; give it room on a busy machine.
for (const boundary of ["repair-verified", "continuing", "git-verified"]) test(`actual exited conflict worker at ${boundary} never replays its native repair`, { timeout: 200000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-conflict-crash-"))
  removeLast(t, directory)
  const evidence = path.join(directory, "owned-worker.json")
  const ended = await execute(process.execPath, [worker, boundary, evidence], { timeout: 170000 })
    .then(() => ({ code: 0 }), (error) => ({ code: error.code, signal: error.signal, stderr: error.stderr }))
  const info = JSON.parse(await readFile(evidence, "utf8"))
  assert.ok(path.basename(info.workspace).startsWith("nurel-review-runner-"))
  removeLast(t, info.workspace)
  assert.equal(ended.code, 73, ended.stderr)
  assert.equal(ended.signal, null)
  const store = await teamStore(info.workspace)
  const task = await store.task(info.taskID)
  const admissions = await store.records(`admissions/${task.id}`).list()
  const writer = (await runGit(task.worktree, ["rev-parse", "HEAD"])).toString()
  const calls = []
  const broker = await createTeamBroker({ workspace: info.workspace, readRegistry: async () => teamRegistry(), client: { session: {
    status: async () => { calls.push("status"); throw new Error("Replacement SDK cannot prove the original native engine") },
    messages: async () => { calls.push("messages"); throw new Error("Replacement SDK cannot prove the original native engine") },
    prompt: async () => { calls.push("prompt"); throw new Error("Native repair must never replay") },
  } } })
  const publisher = createTaskRebases({ store, broker })
  assert.equal((await publisher.inspect(info.operationID)).phase, boundary)
  if (boundary === "repair-verified") {
    await assert.rejects(publisher.run(info.coordinator, info.operationID), /Conflict repair final differs from its immutable admitted input/)
    assert.equal((await publisher.inspect(info.operationID)).phase, "repair-verified")
    assert.equal((await store.task(task.id)).state, "fixing")
    assert.equal((await runGit(task.worktree, ["rev-parse", "HEAD"])).toString(), writer)
  }
  if (boundary === "continuing") {
    const unknown = await publisher.run(info.coordinator, info.operationID)
    assert.equal(unknown.phase, "unknown")
    assert.match(unknown.detail, /do not replay/)
    assert.equal((await store.records("rebases").list()).length, 0)
  }
  if (boundary === "git-verified") {
    const done = await publisher.run(info.coordinator, info.operationID)
    assert.equal(done.phase, "done")
    assert.equal((await store.task(task.id)).state, "waiting-review")
    assert.equal((await store.records("rebases").list()).length, 1)
    assert.equal((await runGit(task.worktree, ["rev-parse", "HEAD"])).toString(), writer)
  }
  assert.deepEqual(calls, [], "a replacement SDK is not evidence and no prompt/abort/lookup is sent")
  assert.deepEqual(await store.records(`admissions/${task.id}`).list(), admissions)
})
