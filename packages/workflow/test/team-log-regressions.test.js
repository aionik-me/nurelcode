import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { mkdir, mkdtemp, appendFile, writeFile, rm, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { team } from './fixtures/team-mail.js'
import { reviewTask } from './fixtures/review-task.js'
import { createReviewExecution } from '../src/team-review-execution.js'
import { sendMail, readInbox } from '../src/team-mail.js'
import { createTeamLogReader, readTeamLog } from '../src/team-log.js'
import { removeLast } from "./fixtures/remove-last.js"

async function until(check, detail) {
  const deadline = Date.now() + 5000
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(detail)
    await setTimeout(20)
  }
}

test('actual CLI follow emits appended same-time and delayed-time entries exactly once', { timeout: 12000 }, async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'nurel-log-follow-'))
  removeLast(t, workspace)
  const folder = path.join(workspace, '.nurel/team/log')
  await mkdir(folder, { recursive: true })
  const filename = path.join(folder, '2026-10-10.jsonl')
  const entry = (id, at) => JSON.stringify({ id, at, type: 'task', agent: 'fixture', from: 'running', to: 'ready' }) + '\n'
  await writeFile(filename, entry('first', '2026-10-10T10:00:00.001Z'))
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
  const child = spawn(process.execPath, [cli, 'team', 'log', '--follow', '--json', '--workspace', workspace, '--registry', path.join(workspace, '.nurel', 'workflow.json')], { stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  let output = '', error = ''
  child.stdout.on('data', chunk => output += chunk.toString())
  child.stderr.on('data', chunk => error += chunk.toString())
  const entries = () => output.split('\n').filter(Boolean).map(line => JSON.parse(line))
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed })
  await until(() => output.includes('"first"'), `CLI initial read failed: ${error}`)
  await appendFile(filename, entry('same-time', '2026-10-10T10:00:00.001Z'))
  await appendFile(filename, entry('delayed-time', '2026-10-10T10:00:00.000Z'))
  await appendFile(filename, entry('newer-control', '2026-10-10T10:00:00.002Z'))
  await until(() => output.includes('"newer-control"'), `CLI follow control failed: ${error}`)
  assert.deepEqual(entries().map(item => item.id), ['first', 'same-time', 'delayed-time', 'newer-control'], 'every appended complete record is new, independently of its timestamp')
})

test('task log includes messages sent by its coder to another task', async (t) => {
  const setup = await team(t)
  const commit = 'a'.repeat(40)
  const snapshot = { ...setup.task.snapshot, agent: 'other-coder' }
  const other = await setup.store.createTask({ coordinator: setup.coordinator, snapshot, title: 'Second task', prompt: 'Another task', baseCommit: commit, baseTree: commit })
  const message = await sendMail(setup.store, setup.coder, { to: other.id, body: 'Please update the shared interface', intent: 'request' })
  const all = (await readTeamLog(setup.store.directory)).filter(entry => entry.type === 'message')
  assert.equal(all.length, 1)
  assert.equal(all[0].id, `${other.id}/${message.id}`)
  const source = (await readTeamLog(setup.store.directory, { task: setup.task.id })).filter(entry => entry.type === 'message')
  const target = (await readTeamLog(setup.store.directory, { task: other.id })).filter(entry => entry.type === 'message')
  assert.equal(target.length, 1, 'recipient control proves the record exists')
  assert.equal(source.length, 1, 'sender task should include its outgoing message')
})

test('task log includes coordinator messages to its detached reviewer', async (t) => {
  const setup = await reviewTask(t)
  await setup.state('reviewing')
  const execution = createReviewExecution(setup.store)
  const held = await execution.acquire(setup.review.id)
  t.after(() => execution.release(held.ticket, { interrupted: true }).catch(() => {}))
  await execution.confirmSession(held.ticket, { id: 'ses_log_review', directory: setup.review.directory, parentID: setup.coordinator.sessionID, title: `Nurel review ${setup.review.id}` })
  await setup.store.registerReviewer({ sessionID: 'ses_log_review', directory: setup.review.directory, agent: setup.review.reviewer.agent, parentSessionID: setup.coordinator.sessionID })
  const wakes = []
  await sendMail(setup.store, await setup.store.actor(setup.coordinator), { to: setup.review.id, body: 'Check the negative path too', intent: 'request', urgent: true }, { wake: async (...args) => { wakes.push(args); return { delivered: true } } })
  const reviewer = await setup.store.actor({ sessionID: 'ses_log_review', directory: setup.review.directory })
  assert.equal((await readInbox(setup.store, reviewer)).messages.length, 1, 'native mailbox delivery succeeds')
  assert.equal((await readTeamLog(setup.store.directory)).filter(entry => entry.type === 'message').length, 1)
  assert.equal((await readTeamLog(setup.store.directory, { task: setup.task.id })).filter(entry => entry.type === 'message').length, 1, 'task timeline includes mail to its review')
  assert.deepEqual(wakes, [], 'review task association never turns reviewer mail into a coder wake')
})

test("incremental log reader waits for a complete line and preserves split UTF-8 bytes", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-log-reader-"))
  removeLast(t, directory)
  await mkdir(path.join(directory, "log"))
  const filename = path.join(directory, "log", "2026-10-10.jsonl")
  const entry = { at: "2026-10-10T10:00:00.000Z", type: "message", body: `${"x".repeat(70000)}Please check 🦄 and 中文`, task: "task-a" }
  const bytes = Buffer.from(`${JSON.stringify(entry)}\n`)
  const cut = bytes.indexOf(Buffer.from("🦄")) + 2
  await writeFile(filename, bytes.subarray(0, cut))
  const reader = createTeamLogReader(directory)
  assert.deepEqual(await reader.read(), [])
  await appendFile(filename, bytes.subarray(cut))
  const [{ source, ...actual }] = await reader.read()
  assert.match(source, /^log:2026-10-10\.jsonl:[\d:]+:0$/)
  assert.deepEqual(actual, entry)
  assert.deepEqual(await reader.read(), [], "a consumed record is never replayed")
})

test("incremental log reader handles replacement, smaller truncation and pruning without replay", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-log-reader-"))
  removeLast(t, directory)
  await mkdir(path.join(directory, "log"))
  const filename = path.join(directory, "log", "2026-10-10.jsonl")
  const line = (id, body = "") => `${JSON.stringify({ at: "2026-10-10T10:00:00.000Z", id, body })}\n`
  await writeFile(filename, line("first"))
  const reader = createTeamLogReader(directory)
  assert.deepEqual((await reader.read()).map(entry => entry.id), ["first"])
  await rename(filename, path.join(directory, "log", "archived.txt"))
  await writeFile(filename, line("replacement", "x".repeat(1000)))
  assert.deepEqual((await reader.read()).map(entry => entry.id), ["replacement"])
  await writeFile(filename, line("truncated"))
  assert.deepEqual((await reader.read()).map(entry => entry.id), ["truncated"])
  await rm(filename)
  assert.deepEqual(await reader.read(), [])
  await writeFile(filename, line("after-prune"))
  assert.deepEqual((await reader.read()).map(entry => entry.id), ["after-prune"])
})

test("filtered reader consumes unrelated entries while accepting either task participant and legacy records", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-log-reader-"))
  removeLast(t, directory)
  await mkdir(path.join(directory, "log"))
  const filename = path.join(directory, "log", "2026-10-10.jsonl")
  const line = entry => `${JSON.stringify({ at: "2026-10-10T10:00:00.000Z", ...entry })}\n`
  await writeFile(filename, line({ id: "unrelated", task: "task-c" }) + line({ id: "both", task: "task-b", tasks: ["task-a", "task-b"] }) + line({ id: "legacy", task: "task-a" }))
  const reader = createTeamLogReader(directory, { task: "task-a" })
  assert.deepEqual((await reader.read()).map(entry => entry.id), ["both", "legacy"])
  assert.deepEqual(await reader.read(), [])
  await appendFile(filename, "{broken\nnull\n" + line({ id: "next", task: "task-a" }))
  assert.deepEqual((await reader.read()).map(entry => entry.id), ["next"])
})
