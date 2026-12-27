import { spawn } from "node:child_process"
import { gitBinary } from "./git-binary.js"

// Read-only questions about immutable Git objects (a commit's tree and parents, an object's type),
// answered by one long-lived `git cat-file --batch-command` per repository instead of a git start
// each: macOS assesses every process start, one at a time, and under load even Apple's git queues.
// Answers are cached in a bounded LRU keyed by repository and object; refs are never asked here.
// Every function resolves to undefined when it cannot answer, and the caller then runs plain git.
// Callers make sure the repository has no replace refs, grafts or shallow history, which would
// make an object's tree or parents differ from what its bytes say.

const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const answers = boundedCache(8192)
const readers = new Map()

// The object `oid^{tree}` names (a commit's tree, a tag's peeled tree, a tree itself).
export async function objectTree(gitDir, oid) {
  if (!OID.test(oid)) return undefined
  const key = `${gitDir}\0tree\0${oid}`
  const known = answers.get(key)
  if (known) return known
  const info = await objectReader(gitDir).request("info", `${oid}^{tree}`)
  if (info?.type !== "tree") return undefined
  answers.set(key, info.oid)
  return info.oid
}

export async function objectType(gitDir, oid) {
  if (!OID.test(oid)) return undefined
  const key = `${gitDir}\0type\0${oid}`
  const known = answers.get(key)
  if (known) return known
  const info = await objectReader(gitDir).request("info", oid)
  if (!info || info === "missing") return undefined
  answers.set(key, info.type)
  return info.type
}

// { tree, parents } from a commit's header; undefined for anything but a well-formed commit.
export async function commitHeader(gitDir, oid) {
  if (!OID.test(oid)) return undefined
  const key = `${gitDir}\0commit\0${oid}`
  const known = answers.get(key)
  if (known) return known
  const object = await objectReader(gitDir).request("contents", oid)
  if (object?.type !== "commit" || object.oid !== oid) return undefined
  const header = parseCommit(object.content, oid.length)
  if (!header) return undefined
  answers.set(key, header)
  answers.set(`${gitDir}\0type\0${oid}`, "commit")
  answers.set(`${gitDir}\0tree\0${oid}`, header.tree)
  return header
}

// True when `ancestor` is reachable from `commit` through parents, found within `limit` commits.
// Undefined otherwise: "not an ancestor" needs the whole history, which git answers better.
export async function reachable(gitDir, ancestor, commit, limit = 1000) {
  if (await objectType(gitDir, ancestor) !== "commit") return undefined
  const queue = [commit]
  const seen = new Set(queue)
  while (queue.length && seen.size <= limit) {
    const next = queue.shift()
    if (next === ancestor) return true
    const header = await commitHeader(gitDir, next)
    if (!header) return undefined
    header.parents.filter((parent) => !seen.has(parent)).forEach((parent) => { seen.add(parent); queue.push(parent) })
  }
  return undefined
}

// Git's own commit parser: the tree line first, then consecutive parent lines.
function parseCommit(content, length) {
  const lines = content.toString("latin1").split("\n")
  const field = (line, name) => line?.startsWith(`${name} `) && line.length === name.length + 1 + length && OID.test(line.slice(name.length + 1))
    ? line.slice(name.length + 1) : undefined
  const tree = field(lines[0], "tree")
  if (!tree) return undefined
  const parents = []
  for (const line of lines.slice(1)) {
    if (!line.startsWith("parent ")) break
    const parent = field(line, "parent")
    if (!parent) return undefined
    parents.push(parent)
  }
  // A header naming one parent twice is left to git.
  if (new Set(parents).size !== parents.length) return undefined
  return { tree, parents }
}

function objectReader(gitDir) {
  const known = readers.get(gitDir)
  if (known) {
    readers.delete(gitDir)
    readers.set(gitDir, known)
    return known
  }
  const reader = createObjectReader(gitDir)
  readers.set(gitDir, reader)
  if (readers.size > 64) {
    const oldest = readers.keys().next().value
    readers.get(oldest).close()
    readers.delete(oldest)
  }
  return reader
}

// Ends every resident reader: their processes are killed and waiting requests resolve undefined.
export function closeObjectReaders() {
  for (const reader of readers.values()) reader.close()
  readers.clear()
}

// One `git cat-file --batch-command` for the repository at gitDir, started on the first request
// and ended after idleMs without one. Requests are written in order and git answers them in
// order, so concurrent callers share the process safely. If the process dies, the requests it
// had not answered go to one fresh process; after a second death the reader retires and every
// request resolves undefined. request() resolves { oid, type, size, content? }, "missing" when
// git has no such object, or undefined when the reader cannot answer.
export function createObjectReader(gitDir, { idleMs = 4000, timeoutMs = 30000, maxObjectBytes = 8 * 1024 * 1024 } = {}) {
  const state = { session: undefined, deaths: 0, starts: 0, retired: false, idle: undefined }

  const start = () => {
    state.starts++
    const child = spawn(gitBinary(), ["--no-replace-objects", "cat-file", "--batch-command"], {
      cwd: gitDir, stdio: ["pipe", "pipe", "pipe"],
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_DIR: gitDir, GIT_TERMINAL_PROMPT: "0" },
    })
    const session = { child, pending: [], buffer: Buffer.alloc(0), ended: false, watchdog: undefined }
    child.stdout.on("data", (chunk) => {
      session.buffer = session.buffer.length ? Buffer.concat([session.buffer, chunk]) : chunk
      answer(session)
    })
    child.stderr.resume()
    child.stdin.on("error", () => {})
    child.on("error", () => lost(session))
    child.on("close", () => lost(session))
    exitHook()
    return session
  }

  const send = (request) => {
    // A retry queued by a dying child must not resurrect a reader closed before it runs.
    if (state.retired) return request.resolve(undefined)
    clearTimeout(state.idle)
    state.session ??= start()
    const session = state.session
    if (!session.pending.length) hold(session.child, true)
    session.pending.push(request)
    session.child.stdin.write(`${request.command} ${request.object}\n`)
    watch(session)
  }

  // The answer to the oldest request, once all of it has arrived; a reply that is not git's
  // batch format ends the process like a death.
  const answer = (session) => {
    while (session.pending.length) {
      const newline = session.buffer.indexOf(10)
      if (newline < 0) return session.buffer.length > 4096 ? session.child.kill("SIGKILL") : undefined
      const header = session.buffer.subarray(0, newline).toString("latin1")
      const request = session.pending[0]
      if (header === `${request.object} missing` || header === `${request.object} ambiguous`) {
        finish(session, newline + 1, "missing")
        continue
      }
      const match = /^([a-f0-9]{40}|[a-f0-9]{64}) (commit|tree|blob|tag) (\d+)$/.exec(header)
      if (!match) return session.child.kill("SIGKILL")
      const info = { oid: match[1], type: match[2], size: Number(match[3]) }
      if (request.command === "info") {
        finish(session, newline + 1, info)
        continue
      }
      // Only small commit headers are needed here. Leave oversized objects to the original
      // git command, whose output already has its own bound; never buffer a blob by mistake.
      if (!Number.isSafeInteger(info.size) || info.size > maxObjectBytes) return session.child.kill("SIGKILL")
      const end = newline + 1 + info.size
      if (session.buffer.length < end + 1) return
      if (session.buffer[end] !== 10) return session.child.kill("SIGKILL")
      finish(session, end + 1, { ...info, content: Buffer.from(session.buffer.subarray(newline + 1, end)) })
    }
  }

  const finish = (session, used, result) => {
    session.buffer = session.buffer.subarray(used)
    session.pending.shift().resolve(result)
    watch(session)
    if (session.pending.length) return
    hold(session.child, false)
    clearTimeout(state.idle)
    state.idle = setTimeout(() => {
      if (state.session !== session || session.pending.length) return
      state.session = undefined
      session.ended = true
      session.child.stdin.end()
    }, idleMs)
    state.idle.unref?.()
  }

  const watch = (session) => {
    clearTimeout(session.watchdog)
    if (!session.pending.length) return
    session.watchdog = setTimeout(() => session.child.kill("SIGKILL"), Math.max(1, session.pending[0].deadlineAt - Date.now()))
    session.watchdog.unref?.()
  }

  // A process that ends with requests unanswered died: retry them once on a fresh process.
  const lost = (session) => {
    clearTimeout(session.watchdog)
    if (state.session === session) state.session = undefined
    const requests = session.pending.splice(0)
    if (session.ended && !requests.length) return
    session.ended = true
    if (!requests.length) return
    state.deaths++
    if (state.deaths >= 2) state.retired = true
    if (state.retired) return requests.forEach((request) => request.resolve(undefined))
    // spawn can throw for a few system errors; outside a caller's promise that must not escape. The
    // retry has a deadline of its own: one the dead process used up would kill the fresh one at once.
    requests.forEach((request) => Promise.resolve({ ...request, deadlineAt: Date.now() + timeoutMs }).then(send).catch(() => request.resolve(undefined)))
  }

  return {
    request(command, object) {
      if (state.retired || !["info", "contents"].includes(command)
        || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})(?:\^\{(?:tree|commit)\})?$/.test(object)) return Promise.resolve(undefined)
      return new Promise((resolve) => send({ command, object, resolve, deadlineAt: Date.now() + timeoutMs }))
    },
    close() {
      state.retired = true
      clearTimeout(state.idle)
      const session = state.session
      state.session = undefined
      if (!session) return
      clearTimeout(session.watchdog)
      const requests = session.pending.splice(0)
      session.ended = true
      session.child.kill("SIGKILL")
      requests.forEach((request) => request.resolve(undefined))
    },
    get pid() { return state.session?.child.pid },
    get starts() { return state.starts },
    get retired() { return state.retired },
  }
}

// An idle reader must not keep its Node.js or Bun process alive; a busy one must, until answered.
function hold(child, busy) {
  for (const handle of [child, child.stdin, child.stdout, child.stderr]) busy ? handle?.ref?.() : handle?.unref?.()
}

// Readers end with NurelCode: git sees its input close, and an exiting process kills the rest.
function exitHook() {
  if (exitHook.added) return
  exitHook.added = true
  process.once("exit", () => {
    for (const reader of readers.values()) reader.close()
  })
}

// A Map that forgets its least recently used entry beyond `limit`.
export function boundedCache(limit) {
  const entries = new Map()
  return {
    get(key) {
      if (!entries.has(key)) return undefined
      const value = entries.get(key)
      entries.delete(key)
      entries.set(key, value)
      return value
    },
    set(key, value) {
      entries.delete(key)
      entries.set(key, value)
      if (entries.size > limit) entries.delete(entries.keys().next().value)
    },
    get size() { return entries.size },
  }
}
