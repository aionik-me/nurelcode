import { appendFile, mkdir, open, rename, stat } from "node:fs/promises"
import path from "node:path"
import { sizeReport } from "./memory-sizes.js"

// A long live session's memory, recorded so its growth can be attributed afterwards without touching
// the process: every 5 minutes, and when `nurelcode memory --now` asks (MEMORY.request), each thread
// of the runtime that runs NurelCode (its server plugins, src/memory-plugin.js, and its terminal UI,
// src/tui-app.jsx) appends one JSON line to .nurel/memory.jsonl: the process's memory, on Bun the
// JavaScript engine's heap and the native allocator's own numbers, and the sizes of NurelCode's own
// caches (src/memory-sizes.js). The file keeps MEMORY.lines lines, then moves to
// memory.1.jsonl. `nurelcode memory` reads it (src/memory-report.js).
//
// Sampling is cheap: process.memoryUsage, bun:jsc's heapSize and memoryUsage and the cache sizes take
// well under a millisecond. bun:jsc's heapStats walks the whole heap (about 85 ms at 6 million objects,
// a 200 MB heap, and 530 ms at 1.2 GB on an M-series Mac), so it is taken every 30 minutes and on
// request only.
export const MEMORY = { file: "memory.jsonl", rotated: "memory.1.jsonl", request: "memory.request",
  tickMs: 30000, everyMs: 5 * 60000, heapEveryMs: 30 * 60000, lines: 2000, types: 25 }

/**
 * Starts recording this thread's memory into the workspace's .nurel folder: one timer per call, never
 * holding the process open. counts() adds the caller's own counts. Returns { stop() }.
 */
export function startMemoryRecord({ workspace, thread, counts, settings = MEMORY }) {
  const folder = path.join(workspace, ".nurel")
  // A request older than this thread is an earlier process's, already answered. The first sample,
  // 30 seconds in, takes heapStats too, while the heap is still small: the baseline of its types.
  const state = { sampled: 0, heap: 0, request: Date.now(), pending: undefined, jsc: undefined }
  const sample = (heap) => state.pending ??= (async () => {
    state.jsc ??= await engine()
    const record = await memoryRecord({ thread, jsc: state.jsc || undefined, heap, counts, types: settings.types })
    await writeMemoryLine(folder, `${JSON.stringify(record)}\n`, settings)
  })().catch(() => {}).finally(() => { state.pending = undefined })
  const tick = async () => {
    const requested = await stat(path.join(folder, settings.request)).then((info) => info.mtimeMs, () => 0)
    const now = Date.now()
    if (requested <= state.request && now - state.sampled < settings.everyMs) return
    const heap = requested > state.request || now - state.heap >= settings.heapEveryMs
    state.request = Math.max(state.request, requested)
    state.sampled = now
    if (heap) state.heap = now
    await sample(heap)
  }
  const timer = setInterval(() => void tick().catch(() => {}), settings.tickMs)
  timer.unref?.()
  return { stop: () => clearInterval(timer) }
}

/**
 * One memory record of this thread. jsc is bun:jsc where the runtime is Bun; heap adds its heapStats.
 * Each probe is guarded: one that throws is named in `failed` and the rest are still recorded.
 */
export async function memoryRecord({ thread, jsc, heap = false, counts, types = MEMORY.types }) {
  const failed = []
  const probe = async (name, read) => {
    try {
      return await read()
    } catch {
      failed.push(name)
      return undefined
    }
  }
  const memory = await probe("memory", () => {
    const usage = process.memoryUsage()
    return { rss: usage.rss, heapTotal: usage.heapTotal, heapUsed: usage.heapUsed, external: usage.external, arrayBuffers: usage.arrayBuffers }
  })
  return {
    at: Date.now(), thread, pid: process.pid, uptime: Math.round(process.uptime()), memory,
    // Process-wide on Bun: its resident and committed memory as the native allocator sees the system.
    bun: jsc && await probe("bun", () => ({ heapSize: jsc.heapSize?.(), process: jsc.memoryUsage?.() })),
    heap: jsc && heap ? await probe("heapStats", () => heapRecord(jsc, types)) : undefined,
    counts: counts ? await probe("counts", counts) : undefined,
    caches: await probe("caches", sizeReport),
    ...(failed.length ? { failed } : {}),
  }
}

/**
 * Appends one line to the record, moving the file to settings.rotated first once it holds
 * settings.lines lines. Both threads append to the same file; a line appended while the other moves
 * it lands in the moved file, so nothing is lost.
 */
export async function writeMemoryLine(folder, line, settings = MEMORY) {
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const file = path.join(folder, settings.file)
  if (await lineCount(file) >= settings.lines) await rename(file, path.join(folder, settings.rotated)).catch(() => {})
  await appendFile(file, line, { mode: 0o600 })
}

// The file's lines, read through one small buffer: the record runs for hours beside a process whose
// native memory it watches, so it reads its couple of megabytes without allocating them. 0 while
// there is no file.
async function lineCount(file) {
  const handle = await open(file, "r").catch(() => undefined)
  if (!handle) return 0
  const buffer = Buffer.allocUnsafe(64 * 1024)
  const newlines = (chunk) => {
    let count = 0
    for (let at = chunk.indexOf(10); at >= 0; at = chunk.indexOf(10, at + 1)) count += 1
    return count
  }
  const counted = async (position, count) => {
    const read = await handle.read(buffer, 0, buffer.length, position)
    return read.bytesRead ? counted(position + read.bytesRead, count + newlines(buffer.subarray(0, read.bytesRead))) : count
  }
  return counted(0, 0).finally(() => handle.close())
}

// bun:jsc where the runtime is Bun, false elsewhere (Node, where tests run).
async function engine() {
  if (!process.versions.bun) return false
  return await import("bun:jsc").catch(() => false)
}

function heapRecord(jsc, types) {
  const started = performance.now()
  const stats = jsc.heapStats()
  const ms = Math.round(performance.now() - started)
  const allocator = stats.mimalloc
  return {
    ms, heapSize: stats.heapSize, heapCapacity: stats.heapCapacity, extraMemorySize: stats.extraMemorySize,
    objectCount: stats.objectCount, protectedObjectCount: stats.protectedObjectCount, globalObjectCount: stats.globalObjectCount,
    types: Object.fromEntries(Object.entries(stats.objectTypeCounts ?? {}).sort((a, b) => b[1] - a[1]).slice(0, types)),
    // The native allocator's live bytes: huge holds the large blocks (big Buffers, typed arrays and
    // strings), normal the small ones; committed is what it holds from the system.
    mimalloc: allocator && { committed: allocator.committed?.current, reserved: allocator.reserved?.current,
      normal: allocator.malloc_normal?.current, huge: allocator.malloc_huge?.current,
      pages: allocator.pages?.current, abandonedPages: allocator.pages_abandoned?.current, threads: allocator.threads?.current },
  }
}
