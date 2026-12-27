import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { SERVICE_VARIABLE, serviceMarker } from "../src/services.js"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { readTeamLog } from "../src/team-log.js"
import { readyTask } from "./fixtures/ready-task.js"

const execute = promisify(execFile)
// The coder has finished and released its last turn (production asks the broker).
const settled = async () => {}
const SERVERS = { skip: !["darwin", "linux"].includes(process.platform) }
const HIDDEN = { skip: process.platform !== "darwin" && "only macOS hides its own programs' environment from ps, as it hides Google Chrome's" }

// a sample project: a coder's headless browser and dev server kept running in its worktree while its task
// was integrated, and the browser's profile, written into the checkout during the private rebase,
// held the integration. What the coder left there stops when its task goes into integration.
test("a task that goes into integration stops what its coder left running in its worktree; main's there, and its reviewer's in the review checkout, keep running", SERVERS, async (t) => {
  const { repo, coordinator, task } = await readyTask(t)
  const marked = (session) => serviceMarker({ project: repo.directory, kind: "agent", session, call: "call_1" })
  const review = path.join(repo.directory, ".nurel", "reviews", task.reviewID)
  await mkdir(review, { recursive: true })
  const coder = await background(t, task.worktree, marked("ses_coder"))
  const elsewhere = await background(t, tmpdir(), marked("ses_coder"))
  const main = await background(t, task.worktree, marked("ses_coord"))
  const reviewer = await background(t, review, marked("ses_reviewer"))
  await enqueueIntegration(repo.store, coordinator, task.id)
  const [result] = await createIntegrationWorker(repo.store, { settled }).drain()
  assert.equal(result.status, "merged", result.detail)
  assert.deepEqual([running(coder.pid), running(elsewhere.pid), running(main.pid), running(reviewer.pid)], [false, true, true, true],
    "only what works in its worktree, as the look at open files proves it")
  const notes = (await readTeamLog(repo.store.directory)).map((row) => row.detail ?? "").filter((detail) => detail.startsWith("Stopped"))
  assert.deepEqual(notes.map((detail) => detail.replace(/\(.+\)/, "(…)")), [`Stopped glm-coder's server on :${coder.port} (…) in its worktree when its task went into integration`])
})

test("a program whose environment macOS hides stops with its task's integration when it works in the writer's worktree, never in the review checkout", HIDDEN, async (t) => {
  const { repo, coordinator, task } = await readyTask(t)
  const review = path.join(repo.directory, ".nurel", "reviews", task.reviewID)
  await mkdir(review, { recursive: true })
  const [writer] = await detached(t, task.worktree, ["/bin/sleep 120"])
  const [reviewer] = await detached(t, review, ["/bin/sleep 120"])
  await enqueueIntegration(repo.store, coordinator, task.id)
  const [result] = await createIntegrationWorker(repo.store, { settled }).drain()
  assert.equal(result.status, "merged", result.detail)
  assert.deepEqual([running(writer), running(reviewer)], [false, true])
  assert.ok((await readTeamLog(repo.store.directory)).some((row) => row.detail === `Stopped glm-coder's process ${writer} (/bin/sleep 120) in its worktree when its task went into integration`))
})

// A server sent to the background by a shell, as an agent's Bash call sends one, with the agent's marker.
async function background(t, cwd, marker) {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-left-"))
  const file = path.join(folder, "server")
  const script = "require('http').createServer((q, s) => s.end('ok')).listen(0, '127.0.0.1', function () { console.log(process.pid, this.address().port) })"
  await execute("/bin/sh", ["-c", "\"$0\" -e \"$1\" > \"$2\" 2>&1 < /dev/null &", process.execPath, script, file], { cwd, env: { ...process.env, [SERVICE_VARIABLE]: marker } })
  const started = await until(async () => /^(\d+) (\d+)\n/.exec(await readFile(file, "utf8").catch(() => "")))
  t.after(async () => {
    if (running(Number(started[1]))) process.kill(Number(started[1]), "SIGKILL")
    await rm(folder, { recursive: true, force: true })
  })
  return { pid: Number(started[1]), port: Number(started[2]) }
}

// Programs sent to the background by a shell that leads a process group of its own and ends at once.
async function detached(t, cwd, commands) {
  const shell = spawn("/bin/sh", ["-c", commands.map((command) => `${command} < /dev/null > /dev/null 2>&1 & echo $!`).join("; ")], { cwd, detached: true, stdio: ["ignore", "pipe", "ignore"] })
  const chunks = []
  shell.stdout.on("data", (chunk) => chunks.push(chunk))
  await once(shell, "close")
  const pids = Buffer.concat(chunks).toString().trim().split("\n").map(Number)
  t.after(() => pids.filter(running).forEach((pid) => process.kill(pid, "SIGKILL")))
  return pids
}

async function until(read) {
  for (let tries = 0; tries < 100; tries++) {
    const value = await read()
    if (value) return value
    await setTimeout(50)
  }
  throw new Error("Timed out waiting")
}

function running(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}
