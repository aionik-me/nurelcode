import { lstat, readFile, readdir, realpath } from "node:fs/promises"
import path from "node:path"
import { readTeamView } from "./team-view.js"
import { validateTestGateRecord } from "./team-test-gates.js"
import { EVENTS, watchSessions } from "./engine/index.js"

const TASK = /^task-[a-f0-9]{32}$/
// How long changes keep coming before the view is read only every BUSY_MS, and how long a quiet spell lasts.
const BUSY_MS = 2000

// Recover only IDs from recent already-loaded tool parts, never transcripts.
export function teamTaskIDs(parts) {
  const ids = []
  for (const part of parts.slice(-80).reverse()) {
    if (part.type !== "tool" || !part.tool?.startsWith("workflow_task_")) continue
    if (TASK.test(part.state?.input?.task_id)) ids.push(part.state.input.task_id)
    const output = part.state?.status === "completed" && part.state.output
    if (typeof output !== "string" || output.length > 262144) continue
    try {
      const value = JSON.parse(output)
      for (const task of Array.isArray(value) ? value : [value]) {
        const id = task?.id ?? task?.taskID
        if (TASK.test(id)) ids.push(id)
      }
    } catch { /* A non-JSON tool result is not a task snapshot. */ }
  }
  return [...new Set(ids)].slice(0, 40)
}

// The TUI must not create/rebuild a team in an unrelated or damaged workspace.
export function teamViewReader(workspace) {
  let store
  return async (options) => {
    if (!store) {
      const root = await realpath(workspace)
      for (const folder of [path.join(root, ".nurel"), path.join(root, ".nurel/team")]) {
        const info = await lstat(folder).catch((error) => { if (error.code === "ENOENT") return; throw error })
        if (!info) return { version: 1, sessionID: options.sessionID, observedAt: Date.now(), tasks: [], omitted: 0 }
        if (!info.isDirectory()) throw new Error("Team state is not a canonical directory")
      }
      const manifest = await lstat(path.join(root, ".nurel/team/manifest.json")).catch(async (error) => {
        // Roster notices also use .nurel/team on reviewer-only installations.
        // They are not a coding store; partial/missing coding metadata still fails.
        if (error.code === "ENOENT" && (await readdir(path.join(root, ".nurel/team"))).every((name) => name === "roster")) return
        throw error
      })
      if (!manifest) return { version: 1, sessionID: options.sessionID, observedAt: Date.now(), tasks: [], omitted: 0 }
      if (!manifest.isFile() || manifest.size > 4096) throw new Error("Team manifest is not a bounded regular file")
      const { teamStore } = await import("./team-store.js")
      store = await teamStore(root, { initialize: false })
    }
    try { return await readTeamView(store, options) } catch (error) {
      if (error.code !== "ENOENT") throw error
      const exists = await lstat(path.join(store.workspace, ".nurel/team")).catch((error) => {
        if (error.code === "ENOENT") return null
        throw error
      })
      if (exists) throw error // A partial store remains damaged; never rebuild it.
      store = undefined
      return { version: 1, sessionID: options.sessionID, observedAt: Date.now(), tasks: [], omitted: 0 }
    }
  }
}

// Native 1.4.3's host bus is directory-scoped. Watch only the shallow metadata
// directories used by the current bounded view, never worktrees or transcripts.
// Missing/replaced paths recover on periodic reconciliation.
// Every folder is watched by a stat poll alone: a store folder each second, the workspace or .nurel
// (watched only until the store exists) every 250 ms. Never fs.watch: on macOS each fs.watch() and
// close() of a folder rebuilds the process's one FSEvents stream and waits for fseventsd, so a stalled
// fseventsd would hold this terminal UI's thread, its input and image paste with it (src/lock.js).
export function watchTeamMetadata(workspace, invalidate) {
  const state = { disposed: false, paused: false, generation: 0, operation: null, pending: null, watchers: new Map(), reads: new Set() }
  // One non-overlapping batch per view. A mailbox entering or leaving the
  // bounded window only changes the map, never a filesystem subscription.
  const schedule = () => {
    if (state.timer || state.polling || state.paused || state.disposed || !state.watchers.size) return
    const delay = state.waitingForStore ? 250 : 1000
    state.timer = setTimeout(() => {
      state.timer = undefined
      state.polling = Promise.all([...state.watchers].map(async ([folder, entry]) => {
        const info = await lstat(folder).catch(() => null)
        if (state.watchers.get(folder) !== entry) return
        const identity = info?.isDirectory() ? folderIdentity(info) : null
        if (entry.identity === identity) return
        entry.identity = identity
        entry.changed()
      })).catch(() => {}).finally(() => { state.polling = undefined; schedule() })
    }, delay)
    state.timer.unref?.()
  }
  const root = realpath(workspace)
  const update = (view) => {
    if (state.disposed) return Promise.resolve()
    state.paused = false
    state.pending = view
    if (state.operation) return state.operation
    state.operation = Promise.resolve().then(async () => {
      const directory = await root
      while (state.pending && !state.disposed && !state.paused) {
        const generation = state.generation
        const current = state.pending
        state.pending = null
        const checked = new Map()
        const infoFor = (folder) => {
          if (!checked.has(folder)) checked.set(folder, lstat(folder).catch(() => null))
          return checked.get(folder)
        }
        // takeovers and attached decide which session manages a task (src/team-attach.js taskManagers);
        // requests and request-charges hold per-request cap and reservation state (src/team-request-cap.js).
        const folders = ["tasks", "archive", "actors", "lanes", "reviews", "approval-carries", "integration-queue", "mail", "review-checks", "test-gates", "gate-watch", "pause", "takeovers", "attached", "requests", "request-charges", "goal-keeper"]
        const desired = new Set([path.join(directory, ".nurel/team"),
          ...folders.map((folder) => path.join(directory, ".nurel/team", folder))])
        if (!(await infoFor(path.join(directory, ".nurel")))?.isDirectory()) desired.add(directory)
        else if (!(await infoFor(path.join(directory, ".nurel/team")))?.isDirectory()) desired.add(path.join(directory, ".nurel"))
        for (const task of current.tasks.slice(0, 20)) {
          for (const id of [task.id, task.review?.id].filter((id) => /^(task|review)-[a-f0-9]{32}$/.test(id ?? "")))
            desired.add(path.join(directory, ".nurel/team/mail", id))
          const checkID = task.review?.checkID ?? task.review?.id
          if (/^(review|approval)-[a-f0-9]{32}$/.test(checkID ?? ""))
            desired.add(path.join(directory, ".nurel/team/review-checks", checkID))
        }
        for (const folder of state.watchers.keys()) if (!desired.has(folder)) state.watchers.delete(folder)
        // The same folders, attached and checked moments ago: each read of a busy team asked for them
        // again and every ancestor was looked at anew. Their polls see a replaced folder meanwhile;
        // only a folder still missing then is looked for, to attach once it exists.
        const key = [...desired].sort().join("\0")
        const missing = [...desired].filter((folder) => !state.watchers.has(folder))
        if (key === state.attached?.key && Date.now() - state.attached.at < 10000
          && (await Promise.all(missing.map(infoFor))).every((info) => !info)) continue
        for (const folder of desired) {
          if (state.disposed || state.paused || generation !== state.generation) break
          // Check every ancestor before attaching, including directories that were
          // replaced since the preceding snapshot. Never follow a state symlink.
          const ancestors = [directory, ...path.relative(directory, folder).split(path.sep).filter(Boolean)
            .map((_, index, parts) => path.join(directory, ...parts.slice(0, index + 1)))]
          const valid = await Promise.all(ancestors.map(async (ancestor) => {
            const info = await infoFor(ancestor)
            return info?.isDirectory() ? info : null
          }))
          if (state.disposed || state.paused || generation !== state.generation) break
          const info = valid.at(-1)
          const prior = state.watchers.get(folder)
          if (valid.some((info) => !info) || prior && (prior.dev !== info.dev || prior.ino !== info.ino)) {
            state.watchers.delete(folder)
          }
          if (valid.some((info) => !info) || state.watchers.has(folder)) continue
          // Store JSON publication uses atomic rename, which changes the folder's mtime for its stat
          // poll. Waiter heartbeats replace active.json without changing what the view displays. Keep
          // the gate's durable liveness protocol intact; only this observer ignores a validated
          // seenAt-only publication.
          const gate = folder === path.join(directory, ".nurel/team/test-gates")
            ? { signature: await testGateViewState(folder).catch(() => null), dirty: false, operation: null } : null
          const live = () => !state.disposed && !state.paused && generation === state.generation
          if (!live()) break
          const changed = () => {
            if (!live()) return
            if (!gate) return invalidate()
            gate.dirty = true
            if (gate.operation) return
            const operation = Promise.resolve().then(async () => {
              while (gate.dirty && live()) {
                gate.dirty = false
                const signature = await testGateViewState(folder).catch(() => null)
                if (!live()) return
                const changed = signature === null || signature !== gate.signature
                gate.signature = signature
                if (changed) invalidate()
              }
            }).finally(() => { gate.operation = null; state.reads.delete(operation) })
            gate.operation = operation
            state.reads.add(operation)
          }
          state.watchers.set(folder, { changed, dev: info.dev, ino: info.ino, identity: folderIdentity(info) })
        }
        if (!state.disposed && !state.paused && generation === state.generation) {
          state.attached = { key, at: Date.now() }
          state.waitingForStore = !state.watchers.has(path.join(directory, ".nurel/team"))
          schedule()
        }
      }
    }).catch(() => {}).finally(() => { state.operation = null })
    return state.operation
  }
  const pause = () => {
    state.paused = true
    state.generation++
    state.pending = null
    state.attached = undefined
    clearTimeout(state.timer)
    state.timer = undefined
    state.watchers.clear()
    return Promise.allSettled([state.operation, state.polling, ...state.reads]).then(() => undefined)
  }
  return {
    update, pause,
    dispose() { state.disposed = true; return pause() },
  }
}

function folderIdentity(info) {
  return `${info.dev}:${info.ino}:${info.mtimeMs}`
}

async function testGateViewState(folder) {
  const resolved = await realpath(folder).catch((error) => { if (error.code === "ENOENT") return; throw error })
  if (!resolved) return "missing"
  if (resolved !== folder) throw new Error("Test gate metadata directory escaped its workspace")
  const file = path.join(folder, "active.json")
  const info = await lstat(file).catch((error) => { if (error.code === "ENOENT") return; throw error })
  if (!info) return "missing"
  if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error("Invalid test gate metadata file")
  const record = validateTestGateRecord(JSON.parse(await readFile(file, "utf8")))
  return JSON.stringify({ ...record, claims: record.claims.map((claim) =>
    Object.fromEntries(Object.entries(claim).filter(([name]) => name !== "seenAt"))) })
}

// Consume the host's existing event bus. Only relevant completed tools and
// session lifecycle/status events invalidate the view; token deltas do no work.
// Periodic durable reads cover missed events and host-version/reconnect differences.
// With the terminal UI's bus (subscribe) no global stream is opened: coder and review sessions
// in their worktree Instances change the view through the store, which the metadata watchers see.
// The view is read again only on a change. The first read after a quiet spell comes 250 ms after
// the previous one; once changes have kept coming for two seconds (a working team changes its
// records several times a second) reads come every two seconds until it is quiet again.
export function observeTeamView({ read, subscribe, client, onChange, workspace, intervalMs = 30000 }) {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1000 || intervalMs > 60000) throw new Error("Team reconcile interval must be 1–60 seconds")
  const state = { sessionID: null, retained: [], sessions: new Set(), generation: 0, disposed: false, dirty: false, operation: null, timer: null, lastRead: 0, busySince: null, changed: false }
  const publish = (view) => {
    state.retained = [...new Set([...view.tasks.map((task) => task.id), ...state.retained])].slice(0, 40)
    state.sessions = new Set([state.sessionID, view.audit?.sessionID, ...view.tasks.flatMap((task) => [task.sessionID, task.review?.sessionID])].filter(Boolean))
    onChange(view)
    return metadata?.update(view)
  }
  const refresh = () => {
    if (state.disposed || !state.sessionID) return Promise.resolve()
    state.dirty = true
    if (state.operation) return state.operation
    state.operation = Promise.resolve().then(async () => {
      while (state.dirty && !state.disposed && state.sessionID) {
        state.dirty = false
        const generation = state.generation
        const sessionID = state.sessionID
        state.lastRead = Date.now()
        const result = await read({ sessionID, taskIDs: state.retained, limit: 20 }).then((view) => view,
          (error) => ({ version: 1, sessionID, observedAt: Date.now(), tasks: [], omitted: 0,
            error: String(error.message ?? error).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 500) }))
        if (!state.disposed && generation === state.generation) await publish(result)
      }
    }).finally(() => {
      state.operation = null
      if (!state.changed) return
      state.changed = false
      schedule()
    })
    return state.operation
  }
  // A change during a read is read after it at the usual spacing, not at once: under load a read
  // takes long enough that some record always changed meanwhile, and back-to-back reads never ended.
  const schedule = () => {
    if (state.disposed || !state.sessionID) return
    if (state.operation) { state.changed = true; return }
    if (state.timer) return
    const since = Date.now() - state.lastRead
    state.busySince = since > BUSY_MS || state.busySince === null ? Date.now() : state.busySince
    const spacing = Date.now() - state.busySince >= BUSY_MS ? BUSY_MS : 250
    state.timer = setTimeout(() => { state.timer = null; void refresh() }, Math.max(0, spacing - since))
    state.timer.unref?.()
  }
  const event = (value) => {
    if (state.disposed || !state.sessionID) return
    if (value.kind === EVENTS.connected) return schedule()
    if (!state.sessions.has(value.sessionID) && value.parentID !== state.sessionID) return
    if (value.kind === EVENTS.partUpdated && !(value.part?.type === "tool" && ["completed", "error"].includes(value.part.state?.status))) return
    if (value.kind === EVENTS.messageUpdated && value.info?.role === "assistant" && !value.info.time?.completed) return
    schedule()
  }
  const watcher = watchSessions(client, () => state.sessions, event, undefined, { subscribe })
  const metadata = workspace ? watchTeamMetadata(workspace, schedule) : null
  const timer = setInterval(schedule, intervalMs)
  timer.unref?.()
  return {
    select(sessionID, taskIDs = []) {
      const selected = /^[\w-]{1,200}$/.test(sessionID ?? "") ? sessionID : null
      const retained = [...new Set([...taskIDs.filter((id) => TASK.test(id)), ...(selected === state.sessionID ? state.retained : [])])].slice(0, 40)
      if (selected === state.sessionID && retained.length === state.retained.length && retained.every((id) => state.retained.includes(id))) return state.operation ?? Promise.resolve()
      if (selected !== state.sessionID) {
        state.generation++
        state.sessionID = selected
        state.sessions = new Set([selected].filter(Boolean))
        onChange({ version: 1, sessionID: selected, tasks: [], omitted: 0, loading: Boolean(selected) })
      }
      state.retained = retained
      if (!selected) {
        state.dirty = false
        clearTimeout(state.timer)
        state.timer = null
        return metadata?.pause() ?? Promise.resolve()
      }
      return refresh()
    },
    refresh,
    async dispose() {
      state.disposed = true
      clearInterval(timer)
      clearTimeout(state.timer)
      await watcher.dispose()
      await metadata?.dispose()
      // An uncancellable metadata lock/read may finish later. Generation and
      // disposed guards prevent it from publishing or attaching subscriptions.
    },
  }
}
