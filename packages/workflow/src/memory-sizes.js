// What NurelCode's own caches hold right now, for the memory record (src/memory-record.js). A cache
// module tracks its collections once, where it creates them: trackSizes(name, { requests }, measure).
// Each collection is held weakly, so tracking never keeps a disposed Instance's caches alive, and an
// entry goes once its collections were collected. measure reads only the collections it is given
// (never its caller's closure, which would keep them alive) and returns further counts, such as the
// bytes the entries hold. This module imports nothing, so any module can use it without a cycle.
const tracked = new Set()

/**
 * Tracks a cache's collections (Map, Set or Array, by name) under `name`; measure(collections)
 * may add counts. Every live instance of the same name adds into one report entry.
 */
export function trackSizes(name, collections, measure) {
  // A factory called often (a team store per poll) leaves entries whose collections are gone; the
  // record drops them as it reads, and so does a long run of them between two records.
  if (tracked.size >= 1024) tracked.forEach((entry) => { if (entry.refs.some(([, ref]) => ref.deref() === undefined)) tracked.delete(entry) })
  tracked.add({ name, refs: Object.entries(collections).map(([key, value]) => [key, new WeakRef(value)]), measure })
}

/**
 * The tracked caches' sizes by name: { instances, <collection>: entries, ...measured }, each summed
 * over the live instances. A measure that throws is left out and named in `failed`; this never throws.
 */
export function sizeReport() {
  return [...tracked].reduce((report, entry) => {
    const live = entry.refs.map(([key, ref]) => [key, ref.deref()])
    if (live.some(([, value]) => value === undefined)) {
      tracked.delete(entry)
      return report
    }
    const sizes = { instances: 1, ...Object.fromEntries(live.map(([key, value]) => [key, value.size ?? value.length ?? 0])), ...measured(entry, Object.fromEntries(live), report) }
    report[entry.name] = Object.fromEntries(Object.entries(sizes).map(([key, value]) => [key, (report[entry.name]?.[key] ?? 0) + value]))
    return report
  }, {})
}

function measured(entry, collections, report) {
  if (!entry.measure) return {}
  try {
    return Object.fromEntries(Object.entries(entry.measure(collections)).filter(([, value]) => Number.isFinite(value)))
  } catch {
    // The report goes on without this measure; a probe of the diagnostics never breaks it.
    report.failed = [...new Set([...report.failed ?? [], entry.name])]
    return {}
  }
}
