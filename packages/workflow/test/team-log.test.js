import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { readInbox, sendMail } from "../src/team-mail.js"
import { formatTeamLog, logTeam, pruneTeamLog, readTeamLog } from "../src/team-log.js"
import { team } from "./fixtures/team-mail.js"

const execute = promisify(execFile)
const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))

test("every team message is logged with its sender, recipient, intent and thread, and reaches the inbox the same way", async (t) => {
  const { store, coordinator, coder, task } = await team(t)
  const question = await sendMail(store, coder, { to: "coordinator", body: "Should email be unique?", intent: "question" })
  const inbox = await readInbox(store, coordinator)
  assert.deepEqual([inbox.messages[0].intent, inbox.messages[0].re], ["question", undefined])
  await sendMail(store, coordinator, { to: "glm-coder", body: "Yes,\ncase-insensitive.", intent: "reply", re: inbox.messages[0].id })
  const reply = (await readInbox(store, coder)).messages[0]
  assert.deepEqual([reply.intent, reply.re], ["reply", `coordinator-ses_coord/${question.id}`], "a reply points at the exact message it answers")
  await sendMail(store, coder, { to: "coordinator", body: "Plain note" })
  const entries = (await readTeamLog(store.directory)).filter((entry) => entry.type === "message")
  assert.deepEqual(entries.map((entry) => [entry.type, entry.from, entry.to, entry.intent, entry.task]), [
    ["message", "glm-coder", "coordinator", "question", task.id],
    ["message", "coordinator", "glm-coder", "reply", task.id],
    ["message", "glm-coder", "coordinator", "note", task.id],
  ])
  assert.equal(entries[1].re, `coordinator-ses_coord/${question.id}`)
  assert.equal(entries[1].body, "Yes,\ncase-insensitive.")
  await assert.rejects(sendMail(store, coder, { to: "coordinator", body: "x", intent: "order" }), /intent is one of request, question, reply, update, finding, handoff, note/)
  await assert.rejects(sendMail(store, coder, { to: "coordinator", body: "x", re: "../etc" }), /re is the id of the message/)
})

test("task state changes are logged with what changed: the candidate, the review or the error", async (t) => {
  const { store, task } = await team(t)
  let current = await store.task(task.id)
  current = await store.transition(task.id, { revision: current.revision, state: "waiting-review", candidate: { commit: "c".repeat(40), tree: "d".repeat(40), files: ["src/a.js"] } })
  current = await store.transition(task.id, { revision: current.revision, state: "fixing", lastError: "Review rejected: missing test" })
  await store.transition(task.id, { revision: current.revision, state: "fixing", phase: "fixing" })
  const changes = (await readTeamLog(store.directory)).filter((entry) => entry.type === "task")
  assert.deepEqual(changes.map((entry) => [entry.from, entry.to, entry.detail]), [
    [null, "queued", "API"],
    ["queued", "running", undefined],
    ["running", "waiting-review", "candidate cccccccccc (1 files)"],
    ["waiting-review", "fixing", "Review rejected: missing test"],
  ], "only real state changes are logged, starting with the task's creation")
})

test("the log reads by time and task, skips a damaged line, formats one line per entry and prunes whole days", async (t) => {
  const { store, task } = await team(t)
  const folder = path.join(store.directory, "log")
  await mkdir(folder, { recursive: true })
  await writeFile(path.join(folder, "2026-01-02.jsonl"), `${JSON.stringify({ at: "2026-01-02T10:00:00.000Z", type: "task", task: "task-old", agent: "a", from: null, to: "queued" })}\n`)
  await writeFile(path.join(folder, "notes.txt"), "not a day")
  await logTeam(store.directory, { type: "verdict", task: task.id, review: "review-1", reviewer: "code-review", approved: false, findings: "Missing   test\nfor empty input" })
  const today = (await readdir(folder)).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort().at(-1)
  await appendFile(path.join(folder, today), "{broken\n")
  // The old day, the fixture task's creation and start, and the verdict; the broken line is skipped.
  assert.equal((await readTeamLog(store.directory)).length, 4)
  assert.deepEqual((await readTeamLog(store.directory, { task: task.id })).map((entry) => entry.type), ["task", "task", "verdict"])
  assert.deepEqual((await readTeamLog(store.directory, { since: new Date(Date.now() - 60000) })).map((entry) => entry.type), ["task", "task", "verdict"])
  const text = formatTeamLog(await readTeamLog(store.directory))
  assert.match(text, /^2026-01-02 \d\d:\d\d:\d\d old\s+a {2}new → queued$/m)
  assert.match(text, /code-review rejected: Missing test for empty input/)
  assert.deepEqual(await pruneTeamLog(store.directory, { before: "2026-06-01" }), { removed: ["2026-01-02"], kept: 1 })
  assert.deepEqual((await pruneTeamLog(store.directory, { keepDays: 0 })).kept, 0)
  assert.deepEqual(await readFile(path.join(folder, "notes.txt"), "utf8"), "not a day", "only day files are ever removed")
})

test("nurelcode team log prints the timeline, filters a task, prunes, and refuses misplaced options", async (t) => {
  const { store, coder, task } = await team(t)
  await sendMail(store, coder, { to: "coordinator", body: "Done with the API; ready for review.", intent: "update" })
  const run = (...args) => execute(process.execPath, [cli, ...args, "--workspace", store.workspace, "--registry", path.join(store.workspace, ".nurel", "workflow.json")]).then(({ stdout }) => stdout)
  const timeline = await run("team", "log")
  assert.match(timeline, /glm-coder {2}new → queued {2}\(API\)/)
  assert.match(timeline, /glm-coder → coordinator {2}\[update\] Done with the API; ready for review\./)
  assert.equal((await run("team", "log", "--task", "task-none")).trim(), "No team messages or task changes logged yet.")
  assert.equal((await run("team", "log", "--json")).trim().split("\n").length, 3)
  assert.match(await run("team", "log", "--full", "--since", "1h"), /Done with the API/)
  assert.match(await run("team", "log", "prune", "--keep-days", "0"), /Removed 1 day of team log/)
  await assert.rejects(run("team", "show", "--task", task.id), /--task applies to team prune, team log, production grant, not team show/)
  await assert.rejects(run("team", "log", "prune"), /--keep-days N or --before/)
})
