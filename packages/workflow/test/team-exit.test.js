import { test } from "node:test"
import assert from "node:assert/strict"
import { Worker } from "node:worker_threads"
import { once } from "node:events"
import { setTimeout } from "node:timers/promises"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { announceTeamRoot, installTeamExit, prepareTeamExit, PRESENCE_VARIABLE, stopLocalTeam } from "../src/team-exit.js"
import { removeLast } from "./fixtures/remove-last.js"

test("TUI cleanup awaits its workspace's drain across a worker boundary", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-")))
  removeLast(t, workspace)
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    parentPort.on('message', () => {});
    import(workerData.module).then(({ listenForTeamExit }) => {
      listenForTeamExit(workerData.workspace, async () => {
        parentPort.postMessage('draining');
        await new Promise(resolve => parentPort.once('message', resolve));
      });
      parentPort.postMessage('ready');
    });
  `, { eval: true, workerData: { workspace, module: new URL("../src/team-exit.js", import.meta.url).href } })
  t.after(() => worker.terminate())
  assert.deepEqual(await once(worker, "message"), ["ready"])
  const settings = { "nurel-workflow": false }
  const cleanup = []
  installTeamExit({ lifecycle: { onDispose(fn) { cleanup.push(fn) } }, kv: { get() { return settings } } }, workspace)
  assert.equal(await cleanup[0](), undefined, "manually disabling the TUI plugin does not stop the team")
  settings["nurel-workflow"] = true
  const draining = once(worker, "message")
  const result = { done: false }
  const stopped = cleanup[0]().then((value) => { result.done = true; return value })
  assert.deepEqual(await draining, ["draining"])
  // An acknowledged drain is awaited until its stop callback finishes.
  await setTimeout(800)
  assert.equal(result.done, false, "the exit handshake cannot acknowledge an unfinished drain")
  worker.postMessage("finish")
  assert.equal(await stopped, true)
  const elsewhere = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-other-")))
  removeLast(t, elsewhere)
  assert.equal(await stopLocalTeam(elsewhere, { timeoutMs: 25 }), false, "a different workspace has no authority over this drain")
})

test("an unanswered team shutdown waits to its bound without claiming the root is absent", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-alone-")))
  removeLast(t, workspace)
  const started = performance.now()
  assert.equal(await stopLocalTeam(workspace, { timeoutMs: 700 }), false)
  const waited = performance.now() - started
  assert.ok(waited >= 650 && waited < 2000, `Unconfirmed shutdown waited ${Math.round(waited)} ms`)
})

test("a ready but busy root acknowledges shutdown after the old answer window", { timeout: 5000 }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-busy-")))
  removeLast(t, workspace)
  const presence = (await prepareTeamExit(workspace))[PRESENCE_VARIABLE]
  const worker = await exitWorker(t, workspace, { presence })
  const blocked = once(worker, "message")
  worker.postMessage("block")
  assert.deepEqual(await blocked, ["blocked"])
  const draining = once(worker, "message")
  assert.equal(await stopLocalTeam(workspace, { timeoutMs: 2000, presence }), true)
  assert.deepEqual(await draining, [{ draining: 1 }])
})

test("a shutdown request sent before the root listens is retried within the same bound", { timeout: 5000 }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-late-")))
  removeLast(t, workspace)
  const worker = await exitWorker(t, workspace, { listening: false })
  const draining = once(worker, "message")
  const stopped = stopLocalTeam(workspace, { timeoutMs: 2000 })
  await setTimeout(100)
  worker.postMessage("listen")
  assert.equal(await stopped, true)
  assert.deepEqual(await draining, [{ draining: 1 }])
})

test("two pending exit requests await the same drain rather than running it twice", { timeout: 5000 }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-twice-")))
  removeLast(t, workspace)
  const worker = await exitWorker(t, workspace, { hold: true })
  const draining = once(worker, "message")
  const stopped = [stopLocalTeam(workspace), stopLocalTeam(workspace)]
  assert.deepEqual(await draining, [{ draining: 1 }])
  await setTimeout(300)
  worker.postMessage("finish")
  assert.deepEqual(await Promise.all(stopped), [true, true])
})

test("a launcher-bound attached TUI has no local team shutdown to await or announce", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-attached-")))
  removeLast(t, workspace)
  const cleanup = []
  const notices = []
  installTeamExit({ lifecycle: { onDispose(fn) { cleanup.push(fn) } }, kv: { get() { return {} } }, ui: { toast(note) { notices.push(note) } } },
    workspace, { ownership: "attached", parentPID: String(process.ppid) })
  const started = performance.now()
  await Promise.all(cleanup.map((stop) => stop()))
  assert.deepEqual(notices, [], "an attached UI never claims to stop its remote team")
  assert.ok(performance.now() - started < 2000, "an attached UI does not wait out a local drain bound")
})

test("an attached hint inherited from another launcher cannot skip this process's team drain", { timeout: 5000 }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-inherited-")))
  removeLast(t, workspace)
  const presence = (await prepareTeamExit(workspace))[PRESENCE_VARIABLE]
  const worker = await exitWorker(t, workspace)
  const cleanup = []
  installTeamExit({ lifecycle: { onDispose(fn) { cleanup.push(fn) } }, kv: { get() { return {} } } },
    workspace, { ownership: "attached", parentPID: String(process.ppid + 1), presence })
  assert.equal(cleanup.length, 1)
  const draining = once(worker, "message")
  assert.equal(await cleanup[0](), true)
  assert.deepEqual(await draining, [{ draining: 1 }])
})

test("a trusted launch with no announced root exits promptly and excludes a later root", { timeout: 5000 }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-unstarted-")))
  removeLast(t, workspace)
  const presence = (await prepareTeamExit(workspace))[PRESENCE_VARIABLE]
  const cleanup = []
  const notices = []
  installTeamExit({ lifecycle: { onDispose(fn) { cleanup.push(fn) } }, kv: { get() { return {} } }, ui: { toast(note) { notices.push(note) } } },
    workspace, { ownership: "unknown", parentPID: String(process.ppid), presence })
  // With no root to answer, only the launch's proof that none started gives true; waiting for an answer
  // would take the whole 4 s drain bound and give false.
  const started = performance.now()
  assert.equal(await cleanup[0](), true)
  assert.ok(performance.now() - started < 2000, `no root adds no shutdown answer or drain wait: ${Math.round(performance.now() - started)} ms`)
  assert.deepEqual(notices, [])
  const worker = await exitWorker(t, workspace, { listening: false, presence })
  const refused = once(worker, "message")
  worker.postMessage("listen")
  assert.deepEqual(await refused, ["closed"], "the real worker cannot announce after the fast exit")
})

test("missing or malformed launch presence stays unknown and waits to the drain bound", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-unreadable-")))
  removeLast(t, workspace)
  const presence = (await prepareTeamExit(workspace))[PRESENCE_VARIABLE]
  for (const malformed of [false, true]) {
    if (malformed) await writeFile(path.join(presence, "version"), "other protocol")
    if (!malformed) await rm(path.join(presence, "version"))
    const started = performance.now()
    assert.equal(await stopLocalTeam(workspace, { presence, timeoutMs: 80 }), false)
    assert.ok(performance.now() - started >= 70, "an unreadable registration never becomes proof of absence")
  }
})

test("presence and closing flags are isolated by workspace", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-isolated-")))
  const other = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-isolated-other-")))
  t.after(() => Promise.all([workspace, other].map((directory) => rm(directory, { recursive: true, force: true }))))
  const presence = (await prepareTeamExit(workspace))[PRESENCE_VARIABLE]
  assert.equal(await announceTeamRoot(workspace, presence), true)
  assert.equal(await stopLocalTeam(other, { presence }), true)
  assert.equal(await announceTeamRoot(other, presence), false)
  assert.equal(await announceTeamRoot(workspace, presence), true, "another workspace's exit cannot prevent this root")
})

test("concurrent startup and exit cannot both admit a root and claim fast absence", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-race-")))
  removeLast(t, workspace)
  for (const index of [0, 1, 2, 3]) {
    const folder = path.join(workspace, String(index))
    await mkdir(folder)
    const presence = (await prepareTeamExit(folder))[PRESENCE_VARIABLE]
    const outcomes = await Promise.all([announceTeamRoot(workspace, presence), stopLocalTeam(workspace, { presence, timeoutMs: 25 })])
    assert.ok(!outcomes.every(Boolean), "an admitted root without a listener must take the bound; fast absence excludes startup")
  }
})

// The root's drain joins a merge already running (src/team-plugin.js stop, dispose): once it answered
// "stopping", exit waits for "stopped" past the answer window, and says it waits. Timers are mocked in
// this thread only; the root's worker and the channel are real.
test("once the root acknowledged the stop, exit waits for its drain past the answer window, and says it waits", { timeout: 10000 }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-exit-merging-")))
  removeLast(t, workspace)
  const worker = await exitWorker(t, workspace, { hold: true })
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] })
  const waits = { told: 0 }
  const draining = once(worker, "message")
  const stopped = stopLocalTeam(workspace, { timeoutMs: 4000, onStopping: () => waits.told++ })
  assert.deepEqual(await draining, [{ draining: 1 }])
  for (let turn = 0; turn < 1000 && !waits.told; turn++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(waits.told, 1, "exit heard the root is stopping")
  t.mock.timers.tick(60000)
  worker.postMessage("finish")
  assert.equal(await stopped, true)
})

async function exitWorker(t, workspace, { listening = true, hold = false, presence } = {}) {
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.module).then(async ({ announceTeamRoot, listenForTeamExit }) => {
      const drain = Promise.withResolvers();
      const state = { count: 0, close: undefined };
      const listen = async () => {
        if (!await announceTeamRoot(workerData.workspace, workerData.presence)) { parentPort.postMessage('closed'); return; }
        state.close = listenForTeamExit(workerData.workspace, async () => {
        parentPort.postMessage({ draining: ++state.count });
        if (workerData.hold) await drain.promise;
      }); };
      parentPort.on('message', value => {
        if (value === 'block') {
          parentPort.postMessage('blocked');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
        }
        if (value === 'listen') listen();
        if (value === 'finish') drain.resolve();
      });
      if (workerData.listening) await listen();
      parentPort.postMessage('ready');
    });
  `, { eval: true, workerData: { workspace, listening, hold, presence, module: new URL("../src/team-exit.js", import.meta.url).href } })
  t.after(() => worker.terminate())
  assert.deepEqual(await once(worker, "message"), ["ready"])
  return worker
}
