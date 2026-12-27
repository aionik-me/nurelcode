import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { formatMemory, memorySummary, readMemory } from "../src/memory-report.js"
import { MEMORY } from "../src/memory-record.js"
import { removeLast } from "./fixtures/remove-last.js"

const MB = 1024 ** 2
const HOUR = 3600000
const START = Date.UTC(2026, 9, 25, 9)

// Seven hours of a process: RSS grows 100 MB an hour and the native allocator's large blocks 300 MB
// an hour, the JS heap holds, and the captured histories go from 4 to 32; heapStats every other sample.
function records(pid = 4242) {
  return Array.from({ length: 15 }, (_, index) => {
    const at = START + index * HOUR / 2
    const hours = index / 2
    const server = { at, thread: "server", pid, uptime: index * 1800,
      memory: { rss: 1000 * MB + hours * 100 * MB, heapTotal: 300 * MB, heapUsed: 212 * MB, external: 40 * MB, arrayBuffers: 0 },
      bun: { heapSize: 212 * MB, process: { current: 1000 * MB + hours * 100 * MB, peak: 5000 * MB, currentCommit: 1200 * MB + hours * 300 * MB, peakCommit: 0, pageFaults: index } },
      ...(index % 2 ? {} : { heap: { ms: 90, heapSize: 212 * MB, objectCount: 6e6, types: { Object: 1e6, Array: 2e5 + index * 1000 }, mimalloc: { committed: 1200 * MB + hours * 300 * MB, huge: 100 * MB + hours * 300 * MB, normal: 50 * MB } } }),
      counts: { instances: 6, sessions: 10 + index, runningTurns: index % 3 },
      caches: { "summary-frames": { instances: 2, histories: 4 + index * 2, historyBytes: 2 * MB } } }
    const ui = { at: at + 1000, thread: "ui", pid, uptime: index * 1800,
      memory: { rss: server.memory.rss, heapTotal: 80 * MB, heapUsed: 60 * MB + hours * 10 * MB, external: 5 * MB, arrayBuffers: 0 },
      caches: { "image-view": { instances: 1, decoded: Math.min(8, index), drawn: 0, decodedBytes: Math.min(8, index) * 30 * MB } } }
    return [server, ui]
  }).flat()
}

test("the summary gives each metric's first and last value and its trend per hour, the largest growers first", () => {
  const summary = memorySummary([...records(1111).slice(0, 4), ...records()])
  assert.equal(summary.pid, 4242)
  assert.deepEqual(summary.earlier, [1111])
  assert.deepEqual(summary.threads.map((thread) => [thread.thread, thread.samples]), [["server", 15], ["ui", 15]])
  const server = summary.threads[0]
  const metric = (thread, name) => thread.metrics.find((item) => item.name === name)
  const rss = metric(server, "memory.rss")
  assert.deepEqual([rss.first, rss.last, rss.growth, rss.bytes], [1000 * MB, 1700 * MB, 700 * MB, true])
  assert.ok(Math.abs(rss.perHour - 100 * MB) < 1, "100 MB an hour")
  assert.ok(Math.abs(metric(server, "heap.mimalloc.huge").perHour - 300 * MB) < 1, "the heap fields come from the samples that took heapStats")
  assert.equal(metric(server, "memory.heapUsed").growth, 0)
  assert.equal(metric(server, "bun.process.peak"), undefined, "peaks and cumulative counters are not sizes")
  assert.equal(metric(server, "heap.ms"), undefined)
  const histories = metric(server, "caches.summary-frames.histories")
  assert.deepEqual([histories.first, histories.last, histories.bytes], [4, 32, false])
  assert.ok(Math.abs(histories.perHour - 4) < 1e-9)
  // Bytes first: resident memory, the rest, then address space, each by growth; then counts, by
  // growth against where they started.
  const bytes = server.metrics.filter((item) => item.bytes).map((item) => item.name)
  assert.deepEqual(bytes.slice(0, 2), ["memory.rss", "bun.process.current"])
  assert.deepEqual(bytes.slice(-3), ["bun.process.currentCommit", "heap.mimalloc.committed", "heap.mimalloc.huge"])
  assert.equal(server.reservations, 0, "no step of committed memory is a WebAssembly reservation's size")
  assert.equal(server.metrics.findIndex((item) => !item.bytes), bytes.length)
  assert.equal(server.metrics.find((item) => !item.bytes).name, "caches.summary-frames.histories")
  const ui = summary.threads[1]
  assert.equal(metric(ui, "memory.rss"), undefined, "the process's totals are shown once, with the server thread")
  assert.equal(ui.metrics[0].name, "caches.image-view.decodedBytes")
})

test("the printed summary is short and leads with what grew most", () => {
  const text = formatMemory(memorySummary(records()))
  const lines = text.trim().split("\n")
  assert.match(lines[0], /^NurelCode process 4242: 7\.0 h from \d\d:\d\d to \d\d:\d\d$/)
  assert.ok(lines.length < 30, text)
  const server = lines.indexOf("Server thread, 15 samples")
  assert.match(lines[server + 1], /Grew most/)
  assert.match(lines[server + 2], /^ {4}memory\.rss +1000 MB → 1\.7 GB +\+700 MB +\+100 MB\/h$/)
  const address = lines.indexOf("  Address space and allocator counters (not resident-memory measurements)")
  assert.ok(address > server + 2, text)
  assert.match(lines[address + 1], /^ {4}bun\.process\.currentCommit +1\.2 GB → 3\.2 GB +\+2\.1 GB +\+300 MB\/h$/)
  assert.ok(lines.some((line) => /caches\.summary-frames\.histories +4 → 32 +\+28 +\+4\.0\/h/.test(line)), text)
  assert.ok(lines.includes("Terminal UI thread, 15 samples"))
  assert.equal(formatMemory(memorySummary([])), "No memory recorded in this window. NurelCode records its memory every 5 minutes while it runs (.nurel/memory.jsonl).\n")
})

// A sample team session record: resident memory near 0.5 to 0.8 GB
// while committed memory rose by three WebAssembly reservations of 4.31 GB each, two of them in a
// first window that also grew by about 1 GB more (so no cause is named for it), and one later.
function reservedRecords() {
  const GB = 1e9
  const samples = [[31, 0.97, 0.48, 0.01], [331, 10.62, 0.70], [631, 10.64, 0.70], [931, 10.81, 0.72], [1231, 15.20, 0.74], [1531, 15.32, 0.76], [1831, 15.32, 0.76, 12.96]]
  return samples.flatMap(([uptime, commit, rss, huge]) => {
    const at = START + uptime * 1000
    const memory = { rss: rss * GB, heapTotal: 500 * MB, heapUsed: 420 * MB, external: 150 * MB, arrayBuffers: 40 * MB }
    const bun = { heapSize: 420 * MB, process: { current: rss * GB, peak: 1.1 * GB, currentCommit: commit * GB, peakCommit: commit * GB, pageFaults: uptime } }
    const heap = huge === undefined ? {} : { heap: { ms: 120, heapSize: 420 * MB, mimalloc: { committed: commit * GB, reserved: (commit + 0.8) * GB, normal: 1.4 * GB, huge: huge * GB, threads: 27 } } }
    return [{ at, thread: "server", pid: 5416, uptime, memory, bun, ...heap, counts: { instances: 5, sessions: 8 } },
      { at: at + 1000, thread: "ui", pid: 5416, uptime, memory, bun, caches: {} }]
  })
}

test("committed memory that rose in steps of WebAssembly reservations is shown apart, never as the top grower, and resident memory leads", () => {
  const summary = memorySummary(reservedRecords())
  const server = summary.threads[0]
  assert.equal(server.reservations, 1, "only the later step is a whole reservation; the first window's 9.65 GB is not near two")
  assert.equal(summary.threads[1].reservations, 0, "the process's totals are judged once, with the server thread")
  assert.equal(server.metrics[0].name, "memory.rss")
  const names = server.metrics.filter((item) => item.bytes).map((item) => item.name)
  assert.ok(names.indexOf("bun.process.currentCommit") > names.indexOf("memory.external"), "address space comes after every resident and heap metric")
  assert.equal(server.metrics.find((item) => item.name === "bun.process.currentCommit").address, true)
  const lines = formatMemory(summary).split("\n")
  const grew = lines.indexOf("  Grew most (first → last, change, trend)")
  const address = lines.indexOf("  Address space and allocator counters (not resident-memory measurements)")
  assert.match(lines[grew + 1], /^ {4}memory\.rss +/)
  assert.ok(lines.slice(grew, address).every((line) => !/currentCommit/.test(line)), "committed memory is not among what grew most")
  assert.ok(lines.slice(address + 1, address + 5).some((line) => /^ {4}bun\.process\.currentCommit +925 MB → 14 GB +\+13 GB /.test(line)), lines.join("\n"))
  assert.ok(lines.includes("  Committed memory rose in 1 step of about 4.3 GB with no matching rise in resident memory, the size of the runtime's WebAssembly memory reservations (likely address space, not RAM)."))
})

test("a committed step is named as likely WebAssembly reservations only when it is a whole number of them and resident memory held", () => {
  // Two server samples five minutes apart, growing by the given bytes.
  const step = (rss, commit) => [0, 1].map((index) => ({ at: START + index * 300000, thread: "server", pid: 100, uptime: 1 + index * 300,
    memory: { rss: 1e9 + index * rss }, bun: { process: { current: 1e9 + index * rss, currentCommit: 2e9 + index * commit } } }))
  const named = (records) => formatMemory(memorySummary(records)).split("\n").filter((line) => line.includes("WebAssembly"))
  assert.equal(memorySummary(step(5e9, 5e9)).threads[0].reservations, 0, "resident memory rose with it")
  assert.deepEqual(named(step(5e9, 5e9)), [])
  assert.equal(memorySummary(step(0, 4.31e9)).threads[0].reservations, 1)
  assert.deepEqual(named(step(0, 4.31e9)), ["  Committed memory rose in 1 step of about 4.3 GB with no matching rise in resident memory, the size of the runtime's WebAssembly memory reservations (likely address space, not RAM)."])
  assert.equal(memorySummary(step(10e6, 8.62e9)).threads[0].reservations, 2, "two at once, resident memory nearly flat")
  for (const [rss, commit, why] of [[0, 5e9, "not a whole number of reservations"], [4.31e9, 4.31e9, "resident memory rose as much"], [0, 3.9e9, "short of one"]]) {
    assert.equal(memorySummary(step(rss, commit)).threads[0].reservations, 0, why)
    assert.deepEqual(named(step(rss, commit)), [], why)
  }
})

test("the record is read across its moved file, skipping a cut-off line, from --since on", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-memory-report-"))
  removeLast(t, workspace)
  await mkdir(path.join(workspace, ".nurel"))
  const all = records()
  await writeFile(path.join(workspace, ".nurel", MEMORY.rotated), all.slice(0, 10).map((record) => JSON.stringify(record)).join("\n") + "\n")
  await writeFile(path.join(workspace, ".nurel", MEMORY.file), `${all.slice(10).map((record) => JSON.stringify(record)).join("\n")}\n{"at": 17`)
  assert.equal((await readMemory(workspace)).length, all.length)
  assert.deepEqual((await readMemory(workspace, { since: new Date(START + 6 * HOUR) })).map((record) => record.at), all.slice(-6).map((record) => record.at))
  assert.deepEqual(await readMemory(path.join(workspace, "missing")), [])
})
