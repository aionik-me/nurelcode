import { appendFileSync } from "node:fs"
import { EVENTS, event, hooks } from "../../src/engine/index.js"

const live = new Set()
const probe = { timer: undefined }

export default async function memoryProbe(input, options) {
  live.add(input.directory)
  const jsc = process.versions.bun ? await import("bun:jsc") : undefined
  const sample = (reason, sessionID) => {
    jsc?.fullGC()
    const memory = process.memoryUsage()
    const stats = jsc?.heapStats()
    appendFileSync(options.trace, `${JSON.stringify({ at: Date.now(), reason, directory: input.directory, ...(sessionID ? { sessionID } : {}),
      heapMB: Math.round(memory.heapUsed / 104857.6) / 10, rssMB: Math.round(memory.rss / 104857.6) / 10,
      ...stats ? { objects: stats.objectCount, abortSignals: stats.objectTypeCounts.AbortSignal ?? 0 } : {},
      instances: live.size, directories: [...live] })}\n`)
  }
  if (options.everyMs && !probe.timer) {
    probe.timer = setInterval(() => sample("timer"), options.everyMs)
    probe.timer.unref?.()
  }
  return hooks({
    directory: input.directory,
    onDispose: () => {
      live.delete(input.directory)
      sample("disposed")
    },
    onEvent: (raw) => {
      const current = event(raw)
      if (current?.kind === EVENTS.idle || current?.kind === EVENTS.status && current.status?.type === "idle") sample("idle", current.sessionID)
    },
  })
}
