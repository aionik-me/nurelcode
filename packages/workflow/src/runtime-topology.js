import { writeFile } from "node:fs/promises"
import path from "node:path"
import { processSnapshot, processStartTicks, workingIn } from "./processes.js"

// Only the verifier opts into this observer. It never signals a process. The
// fixture's direct child handles establish roots; metadata preserves descendant
// identities after reparenting. The private workspace catches children that
// outlive a very short parent before the first ancestry observation.
export function createProcessAudit(directory, { table = processSnapshot, working = workingIn, ticks = processStartTicks, interval = 500 } = {}) {
  const roots = []
  const observed = new Map()
  const observedTicks = new Map()
  const errors = new Set()
  const terminals = []
  const attested = []
  const state = { pending: undefined, finished: undefined, latest: [] }
  const fail = (error) => { if (errors.size < 8) errors.add(String(error?.message ?? error).slice(0, 300)) }
  const captureTicks = async (pid) => {
    const value = await Promise.resolve(ticks(pid)).catch(() => undefined)
    return Number.isSafeInteger(value) ? value : undefined
  }
  const keyOf = (row) => Number.isSafeInteger(row.ticks) ? `${row.pid}:t:${row.ticks}` : `${row.pid}:${row.start}`
  const sameRow = (savedKey, savedRow, currentRow) => {
    if (!currentRow) return false
    const savedTicks = observedTicks.get(savedKey)
    if (Number.isSafeInteger(savedTicks) && Number.isSafeInteger(currentRow.ticks)) return savedTicks === currentRow.ticks
    return currentRow.start === savedRow.start
  }
  const publicRow = (row, source) => ({ pid: row.pid, parentPID: row.parentPID, group: row.group, state: row.state, start: row.start, source })
  const sample = (workspace = false) => {
    if (state.pending) return state.pending
    state.pending = Promise.resolve().then(async () => {
      const missingRoots = workspace ? roots.filter((root) => !root.exited && root.ticks === undefined) : []
      if (missingRoots.length) await Promise.all(missingRoots.map(async (root) => { root.ticks = await captureTicks(root.pid) }))
      const linked = workspace && roots.length ? [
        ...roots.filter((root) => Number.isSafeInteger(root.ticks)).map((root) => ({ pid: root.pid, ticks: root.ticks })),
        ...[...observed.entries()].flatMap(([key, row]) => Number.isSafeInteger(observedTicks.get(key)) ? [{ pid: row.pid, ticks: observedTicks.get(key) }] : []),
      ] : []
      const privateEntries = workspace && roots.length ? ((await working([directory], { linked })).get(directory) ?? []) : []
      const rows = await table()
      const current = new Map(rows.map((row) => [row.pid, row]))
      const add = (row, source) => {
        if (!row || row.pid === process.pid) return
        const key = keyOf(row)
        if (observed.size >= 1024 && !observed.has(key)) throw new Error("Process audit exceeded its identity bound")
        if (!observed.has(key)) {
          observed.set(key, publicRow(row, source))
          if (Number.isSafeInteger(row.ticks)) observedTicks.set(key, row.ticks)
        }
      }
      roots.filter((root) => !root.exited).forEach((root) => {
        const row = current.get(root.pid)
        if (row && root.ticks === undefined && Number.isSafeInteger(row.ticks)) root.ticks = row.ticks
        add(row, "child")
      })
      // CWD is evidence of a leak, never authority to send a signal. Older
      // processes cannot have been created by these fixture children. ps -o lstart=
      // truncates to whole seconds and Linux boot-time drift can exceed 1 s.
      const earliest = Math.min(...roots.map((root) => root.started)) - 3000
      privateEntries.forEach((entry) => {
        const row = current.get(entry.pid)
        if (!row || !(row.start >= earliest)) return
        const rowHasTicks = Number.isSafeInteger(row.ticks)
        const entryHasTicks = Number.isSafeInteger(entry.ticks)
        // Non-Linux observations carry no ticks on either side. On Linux, both scans must
        // provide matching kernel start ticks; if one side lacks ticks, preserve uncertainty
        // rather than seeding a bare-PID historical link.
        if (rowHasTicks !== entryHasTicks) {
          fail(new Error(`could not confirm identity of workspace process ${entry.pid}`))
          return
        }
        if (!rowHasTicks || entry.ticks === row.ticks) add(row, "workspace")
      })
      // Only an already bound, still-current parent can introduce a descendant.
      for (let previous = -1; previous !== observed.size;) {
        previous = observed.size
        const parents = new Set([...observed.entries()].filter(([key, row]) => sameRow(key, row, current.get(row.pid))).map(([, row]) => row.pid))
        rows.filter((row) => parents.has(row.parentPID)).forEach((row) => add(row, "descendant"))
      }
      state.latest = rows
      return [...observed.values()]
    }).catch(fail).finally(() => { state.pending = undefined })
    return state.pending
  }
  const timer = setInterval(() => { void sample() }, interval)
  timer.unref()
  return {
    track(child, record) {
      const root = { pid: child.pid, name: record.name, started: Date.now(), exited: false, record, ticks: undefined }
      roots.push(root)
      void captureTicks(child.pid).then((value) => { if (value !== undefined && root.ticks === undefined) root.ticks = value }).catch(() => undefined)
      child.once("exit", () => { root.exited = true; if (!state.finished) void sample() })
      child.once("error", () => { root.exited = true; fail(new Error(`${root.name} did not start`)) })
      void sample()
    },
    terminal(name, stderr) {
      try {
        const status = JSON.parse(stderr.trim().split("\n").at(-1))
        terminals.push({ name, pid: status.pid, forced: status.forced, topology: status.topology })
      } catch { fail(new Error(`${name} has no terminal exit record`)) }
    },
    attest(role, pid) { attested.push({ role, pid }) },
    sample,
    finish() {
      if (state.finished) return state.finished
      clearInterval(timer)
      state.finished = Promise.resolve().then(async () => {
        await state.pending
        await sample(true)
        const current = new Map(state.latest.map((row) => [row.pid, row]))
        const leftovers = [...observed.entries()].filter(([key, row]) => sameRow(key, row, current.get(row.pid)) && !current.get(row.pid).state.startsWith("Z"))
          .map(([, row]) => ({ ...row, ...publicRow(current.get(row.pid), row.source) }))
        // A server's stop is its expected end: one that left at SIGTERM exited on its own.
        const children = roots.map((root) => ({ pid: root.pid, name: root.name, exited: root.exited, terminal: root.record.terminal, forced: Boolean(root.record.forced || root.record.timedOut) }))
        children.filter((root) => root.terminal && !terminals.some((entry) => entry.name === root.name)).forEach((root) => fail(new Error(`${root.name} has no pre-cleanup terminal record`)))
        const owned = new Set([...children, ...observed.values(), ...terminals].map((entry) => entry.pid))
        attested.filter((entry) => !Number.isSafeInteger(entry.pid) || entry.pid <= 0 || !owned.has(entry.pid))
          .forEach((entry) => fail(new Error(`${entry.role} reported no bound owned process identity`)))
        const report = { roots: children, observed: [...observed.values()], leftovers, terminals, attested, errors: [...errors] }
        await writeFile(path.join(directory, "process-topology.json"), `${JSON.stringify(report, null, 2)}\n`).catch((error) => { report.errors.push(error.message) })
        return { ...report, ...topologyContract(report) }
      })
      return state.finished
    },
  }
}

// Grade observations made before any helper cleanup. A forced stop and an
// unreadable snapshot cannot become a pass because the fixture eventually reaped.
export function topologyContract(report) {
  const problems = [
    ...!report.roots?.length ? ["no owned process roots observed"] : [],
    ...(report.roots ?? []).filter((root) => !root.exited || root.forced).map((root) => `${root.name} did not exit without fixture intervention`),
    ...(report.errors ?? []),
    ...(report.leftovers ?? []).map((row) => `pid ${row.pid} remains (${row.state}, parent ${row.parentPID}, ${row.source})`),
    ...(report.terminals ?? []).flatMap((entry) => !Number.isSafeInteger(entry.pid) || entry.pid <= 0 || entry.forced !== false
      || entry.topology?.group !== entry.pid || !Array.isArray(entry.topology?.beforeCleanup) || entry.topology?.error !== null
      ? [`${entry.name} has no clean pre-cleanup topology observation`]
      : entry.topology.beforeCleanup.map((row) => `${entry.name} left pid ${row.pid} before helper cleanup`)),
  ]
  return problems.length ? { ok: false, detail: problems.join("; ") } : { ok: true, detail: `${report.roots.length} owned runs exited; ${report.observed.length} process identities checked; no descendants remain before cleanup` }
}
