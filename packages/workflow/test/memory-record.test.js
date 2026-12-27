import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { MEMORY, memoryRecord, startMemoryRecord, writeMemoryLine } from "../src/memory-record.js"
import { removeLast } from "./fixtures/remove-last.js"

const lines = async (file) => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line))

test("a record holds the process's memory, the caller's counts and the caches, and leaves Bun's fields out under Node", async () => {
  const record = JSON.parse(JSON.stringify(await memoryRecord({ thread: "server", counts: async () => ({ instances: 2, sessions: 5 }) })))
  assert.deepEqual(Object.keys(record).sort(), ["at", "caches", "counts", "memory", "pid", "thread", "uptime"])
  assert.equal(record.thread, "server")
  assert.equal(record.pid, process.pid)
  assert.ok(Number.isInteger(record.uptime) && Math.abs(record.at - Date.now()) < 5000)
  assert.deepEqual(Object.keys(record.memory), ["rss", "heapTotal", "heapUsed", "external", "arrayBuffers"])
  assert.ok(Object.values(record.memory).every(Number.isFinite))
  assert.deepEqual(record.counts, { instances: 2, sessions: 5 })
  assert.equal(typeof record.caches, "object")
})

test("on Bun a record adds the engine's heap, its object types by count and the native allocator's blocks; a failing probe is named, never thrown", async () => {
  // bun:jsc's shape on the pinned runtime (Bun 1.4.4), standing in for it under Node.
  const objectTypeCounts = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`Type${index}`, index]))
  const jsc = {
    heapSize: () => 200,
    memoryUsage: () => ({ current: 1000, peak: 1200, currentCommit: 2000, peakCommit: 2100, pageFaults: 7 }),
    heapStats: () => ({ heapSize: 200, heapCapacity: 300, extraMemorySize: 50, objectCount: 9, protectedObjectCount: 1, globalObjectCount: 2, objectTypeCounts,
      mimalloc: { committed: { current: 4000 }, reserved: { current: 8000 }, malloc_normal: { current: 100 }, malloc_huge: { current: 3000 },
        pages: { current: 12 }, pages_abandoned: { current: 3 }, threads: { current: 7 }, malloc_bins: [{ total: 1 }] } }),
  }
  const record = await memoryRecord({ thread: "ui", jsc, heap: true })
  assert.deepEqual(record.bun, { heapSize: 200, process: { current: 1000, peak: 1200, currentCommit: 2000, peakCommit: 2100, pageFaults: 7 } })
  assert.equal(Object.keys(record.heap.types).length, MEMORY.types)
  assert.deepEqual(Object.keys(record.heap.types).slice(0, 2), ["Type29", "Type28"], "the most numerous types first")
  assert.deepEqual(record.heap.mimalloc, { committed: 4000, reserved: 8000, normal: 100, huge: 3000, pages: 12, abandonedPages: 3, threads: 7 })
  assert.ok(Number.isInteger(record.heap.ms))
  assert.equal((await memoryRecord({ thread: "ui", jsc })).heap, undefined, "heapStats walks the heap: only when asked")

  const failing = await memoryRecord({ thread: "server", heap: true, counts: () => { throw new Error("probe failed") },
    jsc: { ...jsc, heapStats: () => { throw new Error("no heap") } } })
  assert.deepEqual(failing.failed, ["heapStats", "counts"])
  assert.equal(failing.heap, undefined)
  assert.ok(Number.isFinite(failing.memory.rss) && failing.bun.heapSize === 200, "the other probes are still recorded")
})

test("the record moves to memory.1.jsonl once it would pass its bound of lines", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-memory-"))
  removeLast(t, folder)
  const line = (index) => `${JSON.stringify({ at: 1000 + index, n: index })}\n`
  for (const index of [1, 2, 3, 4, 5]) await writeMemoryLine(folder, line(index), { ...MEMORY, lines: 5 })
  assert.deepEqual((await lines(path.join(folder, MEMORY.file))).map((record) => record.n), [1, 2, 3, 4, 5])
  await writeMemoryLine(folder, line(6), { ...MEMORY, lines: 5 })
  assert.deepEqual((await lines(path.join(folder, MEMORY.rotated))).map((record) => record.n), [1, 2, 3, 4, 5])
  assert.deepEqual((await lines(path.join(folder, MEMORY.file))).map((record) => record.n), [6])
})

test("a recorder samples on its schedule and again at once when asked, and stops", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-memory-"))
  removeLast(t, workspace)
  const file = path.join(workspace, ".nurel", MEMORY.file)
  const recorder = startMemoryRecord({ workspace, thread: "server", counts: async () => ({ instances: 1 }), settings: { ...MEMORY, tickMs: 20, everyMs: 60000 } })
  t.after(() => recorder.stop())
  const arrived = async (count, tries = 250) => {
    const found = await lines(file)
    if (found.length >= count || !tries) return found
    await delay(20)
    return arrived(count, tries - 1)
  }
  const first = await arrived(1)
  assert.equal(first.length, 1, "the first tick takes the baseline")
  assert.equal(first[0].counts.instances, 1)
  await delay(100)
  assert.equal((await lines(file)).length, 1, "nothing more until the schedule or a request")
  await writeFile(path.join(workspace, ".nurel", MEMORY.request), `${Date.now()}\n`)
  assert.equal((await arrived(2)).length, 2, "a request is answered at the next tick")
  recorder.stop()
  await writeFile(path.join(workspace, ".nurel", MEMORY.request), `${Date.now()}\n`)
  await delay(100)
  assert.equal((await lines(file)).length, 2, "a stopped recorder writes nothing")
})
