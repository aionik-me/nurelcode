import { test } from "node:test"
import assert from "node:assert/strict"
import { setImmediate as tick } from "node:timers/promises"
import { existsSync } from "node:fs"
import { mkdtemp, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import v8 from "node:v8"
import vm from "node:vm"
import { generationFetch } from "../src/generation-runtime.js"
import { CAPABILITIES } from "../src/engine/index.js"
import { buildConfig } from "../src/config.js"
import { attachSession } from "../src/team-attach.js"
import { anomaliesOf, forgetCoder, noteCall, noteResult } from "../src/team-watch.js"
import { teamStore } from "../src/team-store.js"
import { runGit } from "../src/team-worktree.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { removeLast } from "./fixtures/remove-last.js"

// Each test drives many sessions (or tasks, coders, calls) through the real long-lived function and
// counts what a full collection leaves alive, by a weak reference to what it held for each or by the
// heap: a memory that is never evicted keeps every one, a bounded one its bound.
v8.setFlagsFromString("--expose-gc")
const gc = vm.runInNewContext("gc")

async function collect() {
  // A WeakRef keeps its target until the job that created it ends, so collect after a turn.
  for (let round = 0; round < 3; round++) {
    await tick()
    gc()
  }
}

async function alive(references) {
  await collect()
  return references.filter((reference) => reference.deref() !== undefined).length
}

// The heap a full collection leaves, in MB.
async function retainedMB() {
  await collect()
  return process.memoryUsage().heapUsed / 1024 / 1024
}

const answered = () => new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }], usage: { prompt_tokens: 40, completion_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
  { headers: { "content-type": "text/event-stream" } })

test("a provider fetch keeps the request prefix of its 64 most recent sessions, not of every session it served", async () => {
  const saved = []
  const fetcher = generationFetch(async () => answered(), { "lan/fixture": { repetitionGuard: false } }, {
    onTiming: () => {},
    prefixStore: { load: async () => undefined, save: async (_key, entry) => { saved.push(new WeakRef(entry)) } },
  })
  for (let index = 0; index < 200; index++) {
    const response = await fetcher("http://fixture.invalid/v1/chat/completions", { method: "POST",
      headers: { "content-type": "application/json", "x-nurel-generation": "lan/fixture", "x-nurel-agent": "nurel", [CAPABILITIES.sessionHeader]: `ses_${index}` },
      body: JSON.stringify({ model: "fixture", stream: true, messages: [{ role: "system", content: `You coordinate session ${index}.` }, { role: "user", content: "Go on." }] }) })
    await response.text()
  }
  assert.equal(saved.length, 400, "each session saves its first request's prefix and its completed one")
  const held = await alive(saved)
  assert.ok(held <= 66, `${held} sessions' prefixes stay in memory; only the 64 most recent may`)
})

test("a coder's watch keeps each call and result by its digest, not its whole input", async () => {
  const before = await retainedMB()
  // 40 running tasks of 25 distinct failing writes of a 32 KB file each: 32 MB of call inputs.
  const tasks = Array.from({ length: 40 }, (_, task) => `task-${String(task).padStart(32, "0")}`)
  for (const [task, taskID] of tasks.entries()) {
    for (let call = 0; call < 25; call++) {
      const signature = JSON.stringify(["write", { filePath: `src/${call}.js`, content: `${task}:${call}:`.padEnd(32 * 1024, "x") }])
      noteCall(taskID, { signature, label: `write src/${call}.js` }, call)
      noteResult(taskID, { key: signature, label: `write src/${call}.js`, failed: true }, call)
    }
  }
  const grown = await retainedMB() - before
  tasks.forEach(forgetCoder)
  assert.ok(grown < 8, `the watch kept ${grown.toFixed(1)} MB of call inputs`)
})

test("the team store keeps the reused reads of the coders named most recently, not of every coder it served", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-store-reuse-")))
  removeLast(t, workspace)
  const store = await teamStore(workspace)
  const before = await retainedMB()
  // 160 coder sessions' ownership reads (each named by its session), each holding a 256 KB admission: 40 MB.
  for (let index = 0; index < 160; index++) {
    const value = await store.withStoreLock(async () => ({ admission: `${index}:`.padEnd(256 * 1024, "x") }),
      { readOnly: true, reuse: { key: `owned:ses_${index}:${workspace}`, still: async () => true } })
    assert.equal(value.admission.length, 256 * 1024)
  }
  const grown = await retainedMB() - before
  assert.ok(grown < 16, `the store kept ${grown.toFixed(1)} MB of reused reads`)
})

test("after a merge the root disposes the Instances of the checkouts it retired, and forgets the ended task's watch", { timeout: 120000 }, async (t) => {
  const setup = await rebaseTask(t)
  const options = buildConfig(setup.registry, "/tmp/unused-retire-registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  // The coder's frozen provider reads its key when its Instance starts.
  const own = process.env.FIXTURE_KEY === undefined
  if (own) process.env.FIXTURE_KEY = "fixture"
  t.after(() => { if (own) delete process.env.FIXTURE_KEY })
  // The coder's and reviewer's Instances, as the runtime starts one for each checkout a session works in.
  for (const directory of [setup.task.worktree, setup.review.directory]) {
    const instance = await teamEventPlugin({ directory, client: {} }, options)
    t.after(() => instance.dispose())
  }
  // What the coder's watch saw: one call 40 requests ago, which reads as no progress while it runs.
  noteCall(setup.task.id, { signature: JSON.stringify(["read", { filePath: "src/api/app.js" }]), label: "read src/api/app.js" }, 0)
  const stale = (task) => anomaliesOf({ ...task, counters: { ...task.counters, modelRequests: 40 } }, { modelRequests: 1000 })
  assert.deepEqual(stale(setup.task).map((anomaly) => anomaly.kind), ["no-progress"])
  const disposed = []
  const running = { now: 0, most: 0 }
  // What each disposal finds of its checkout (a failure inside dispose never reaches the caller).
  const client = { session: { status: async () => ({ data: {} }) }, instance: { dispose: async (request) => {
    running.most = Math.max(running.most, ++running.now)
    const directory = request.query.directory
    disposed.push({ directory, present: existsSync(directory),
      registered: (await runGit(setup.workspace, ["worktree", "list", "--porcelain"])).toString().split("\n").includes(`worktree ${directory}`) })
    await new Promise((resolve) => setTimeout(resolve, 50))
    running.now--
  } } }
  await attachSession(setup.store, setup.coordinator.sessionID)
  const root = await teamEventPlugin({ directory: setup.workspace, client }, options)
  t.after(() => root.dispose())
  // The idle coordinator's pass merges the ready task and retires its checkouts; the next pass finds it ended.
  const idle = () => root.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  await idle()
  const merged = await setup.store.task(setup.task.id)
  assert.equal(merged.state, "merged")
  assert.equal((await setup.store.records("cleanup").read(`${setup.task.id}.json`))?.status, "done")
  await tick()
  assert.deepEqual(disposed.map((item) => item.directory).toSorted(), [setup.review.directory, setup.task.worktree].toSorted(), "each retired checkout's Instance is disposed once")
  // Its file search stops before the checkout changes: each Instance goes while its checkout is in place.
  assert.deepEqual(disposed.filter((item) => !item.present || !item.registered), [], "disposed before it is parked or removed")
  assert.equal(running.most, 1, "one disposal at a time")
  assert.ok(!existsSync(setup.task.worktree) && !existsSync(setup.review.directory), "and each checkout went after its Instance")
  await idle()
  assert.deepEqual(stale(merged), [], "the ended task's watch evidence is gone")
})
