import { execFile } from "node:child_process"
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import { localAccess } from "./files.js"
import { gitBinary, gitEnvironment } from "./git-binary.js"
import { projectGit, runtimeOwned } from "./engine/index.js"

// The Changes view's data, and the Files panel's git marks: the project's git status and one file's
// diff at a time. Local git reads them when this machine holds the runtime's project folder (the
// Files view's check); otherwise the runtime's API does, which knows less: no staging, no upstream,
// and every diff at once as whole-file patches.
export const DIFF_LINES = 4000
const DIFF_BYTES = 2 * 1024 * 1024
const LISTED = 2000
// Untracked files have no numstat; the first few small ones get their lines counted.
const COUNTED = 200
const COUNT_BYTES = 512 * 1024
export const REMOTE_NOTE = "Read through the runtime, which runs elsewhere: no staging, upstream or ahead/behind"

// { repo, local, branch, detached, initial, upstream, ahead, behind, files, omitted }. Each
// file is { path, status, staged, added, removed, from }: a file with staged and unstaged
// edits is listed twice, once per side, so the view can group them. Counts are undefined for
// binary files and untracked files not counted. The runtime's own folder is left out (runtimeOwned).
// git's output past `limit` bytes is cut: what was read is listed, with incomplete and a note saying so.
export async function readChanges({ root, client, directory, limit = 16 * 1024 * 1024 }) {
  if (!await isLocal(root, client, directory)) return remoteChanges(client, directory)
  // All at once; outside a repository each fails with git's fatal exit code 128.
  const [top, status, staged, unstaged] = await Promise.all([
    git(root, ["rev-parse", "--show-prefix"]),
    git(root, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--", "."], { limit }),
    git(root, ["diff", "--cached", "--numstat", "-z", "-M", "--relative"], { limit }),
    git(root, ["diff", "--numstat", "-z", "--relative"], { limit }),
  ].map((run) => run.catch((error) => ({ error }))))
  if (top.error?.code === 128) return { repo: false, local: true, reason: top.error.message, files: [] }
  const failed = [top, status, staged, unstaged].find((result) => result.error)
  if (failed) throw failed.error
  const prefix = top.out.toString("utf8").trim()
  // Output past the bound ends mid-record: only whole records (each ends with NUL) are read.
  const whole = (result) => (result.cut ? result.out.subarray(0, result.out.lastIndexOf(0) + 1) : result.out).toString("utf8")
  const parsed = parseStatus(whole(status))
  const counts = { staged: parseNumstat(whole(staged)), unstaged: parseNumstat(whole(unstaged)) }
  const incomplete = [status, staged, unstaged].some((result) => result.cut)
  const inside = (file) => file === undefined ? undefined : path.posix.relative(prefix, file)
  const files = parsed.files.map((file) => ({ ...file, path: inside(file.path), from: inside(file.from) })).filter((file) => !runtimeOwned(file.path))
  const untracked = await countLines(root, files.filter((file) => file.status === "untracked").slice(0, COUNTED).map((file) => file.path))
  return {
    repo: true, local: true, branch: parsed.branch, detached: parsed.detached, initial: parsed.initial,
    upstream: parsed.upstream, ahead: parsed.ahead, behind: parsed.behind, omitted: Math.max(0, files.length - LISTED),
    files: files.slice(0, LISTED).map((file) => ({ ...file, ...(file.status === "untracked" ? untracked.get(file.path) : (file.staged ? counts.staged : counts.unstaged).get(file.path)) })),
    ...incomplete ? { incomplete, note: `git's list of changes passed ${Math.round(limit / 1048576) || limit} ${limit >= 1048576 ? "MB" : "bytes"}, so it is incomplete: changed files and their counts may be missing` } : {},
  }
}

// { path, hunks: [{ header, oldStart, newStart, lines: [{ kind, old, new, text, cr, noNewline }] }],
// binary, truncated, mixedEndings, unavailable }. `staged`, `status` and `from` (a rename's
// old path) pick which diff: staged (index against HEAD), unstaged (worktree against the
// index), or both against HEAD when a file has both; without them the file's status is read.
export async function readDiff({ root, client, directory, path: file, staged, status, from }) {
  if (!await isLocal(root, client, directory)) return remoteDiff(client, directory, file, status)
  const entry = status ? { status, staged, from } : await statusOf(root, file)
  if (!entry) return { path: file, hunks: [], binary: false, truncated: false, unavailable: `${file} has no changes` }
  const result = await git(root, diffArgs(entry, file), { limit: DIFF_BYTES, codes: [0, 1] })
  const parsed = parseDiff(result.out.toString("utf8"), { maxLines: DIFF_LINES })
  return { path: file, ...parsed, truncated: parsed.truncated || result.cut }
}

// The file as the last commit holds it, as checkout would write it here (smudge filters and
// line endings applied), for reverting an edit. Undefined when the runtime runs elsewhere, the
// file is not in HEAD (new, or no commit yet), or it is binary, not UTF-8 or over 8 MiB: a cut
// or re-encoded copy must never be written back.
export async function readCommitted({ root, client, directory, path: file }) {
  if (!await isLocal(root, client, directory)) return undefined
  const result = await git(root, ["cat-file", "--filters", `HEAD:./${file}`], { limit: 8 * 1024 * 1024 }).catch((error) => {
    if (error.code === 128) return undefined
    throw error
  })
  if (!result || result.cut || result.out.includes(0)) return undefined
  const text = result.out.toString("utf8")
  return Buffer.from(text, "utf8").equals(result.out) ? text : undefined
}

function diffArgs(entry, file) {
  const base = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--relative"]
  const paths = ["--", file, ...entry.from ? [entry.from] : []]
  // Untracked files are compared with an empty file (exit 1 means they differ); a conflicted
  // file shows its conflict markers against HEAD rather than git's combined diff.
  if (entry.status === "untracked") return ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", "--no-index", "--", "/dev/null", file]
  if (entry.status === "conflicted" || entry.both) return [...base, "-M", "HEAD", ...paths]
  if (entry.staged) return [...base, "--cached", "-M", ...paths]
  return [...base, ...paths]
}

async function statusOf(root, file) {
  // The whole folder's status: limited to the file, git would not see a rename from elsewhere.
  const [prefix, result] = await Promise.all([git(root, ["rev-parse", "--show-prefix"]), git(root, ["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--", "."])])
  const parsed = parseStatus(result.out.toString("utf8"))
  const inside = (item) => item && path.posix.relative(prefix.out.toString("utf8").trim(), item)
  const entries = parsed.files.map((item) => ({ ...item, path: inside(item.path), from: inside(item.from) })).filter((item) => item.path === file)
  if (entries.length < 2) return entries[0]
  // Edits on both sides: against HEAD, unless there is no commit yet.
  return parsed.initial ? entries.find((item) => !item.staged) : { ...entries[0], both: true }
}

// The Changes list's groups in the order they need attention, empty ones left out. A runtime
// elsewhere does not say what is staged, so its edits are just "Changed".
export function groupChanges(files, local = true) {
  return [
    { key: "conflicts", label: "Conflicts", files: files.filter((file) => file.status === "conflicted") },
    { key: "staged", label: "Staged", files: files.filter((file) => file.staged) },
    { key: "unstaged", label: local ? "Unstaged" : "Changed", files: files.filter((file) => !file.staged && !["conflicted", "untracked"].includes(file.status)) },
    { key: "untracked", label: "Untracked", files: files.filter((file) => file.status === "untracked") },
  ].filter((group) => group.files.length)
}

// A row's identity in the Changes list: its side and path, the untracked group apart. A runtime
// elsewhere says nothing of staging, and a path removed from the index but still on disk is listed
// both deleted and untracked.
export const changeKey = (file) => `${file.status === "untracked" ? "untracked" : file.staged ? "staged" : "work"}:${file.path}`

const SIDES = { M: "modified", T: "modified", A: "added", D: "deleted", R: "renamed", C: "added" }

// `git status --porcelain=v2 -z --branch`: the branch headers, then one record per path. A
// rename's old path follows it as its own field. Ignored files ("!") are left out.
export function parseStatus(text) {
  const fields = text.split("\0")
  const head = { oid: undefined, head: undefined, upstream: undefined, ahead: undefined, behind: undefined }
  const files = []
  // A plain loop: a rename record consumes the field after it.
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]
    if (field.startsWith("# branch.oid ")) head.oid = field.slice(13)
    if (field.startsWith("# branch.head ")) head.head = field.slice(14)
    if (field.startsWith("# branch.upstream ")) head.upstream = field.slice(18)
    const ab = /^# branch\.ab \+(\d+) -(\d+)$/.exec(field)
    if (ab) Object.assign(head, { ahead: Number(ab[1]), behind: Number(ab[2]) })
    if (field.startsWith("? ")) files.push({ path: field.slice(2), status: "untracked", staged: false })
    const unmerged = /^u (..) (?:\S+ ){8}(.*)$/s.exec(field)
    if (unmerged) files.push({ path: unmerged[2], status: "conflicted", staged: false })
    const changed = /^1 (..) (?:\S+ ){6}(.*)$/s.exec(field) ?? /^2 (..) (?:\S+ ){7}(.*)$/s.exec(field)
    if (!changed) continue
    const from = field.startsWith("2 ") ? fields[++index] : undefined
    const side = (letter, staged) => letter === "." ? [] : [{ path: changed[2], status: SIDES[letter] ?? "modified", staged, ...from && "RC".includes(letter) ? { from } : {} }]
    files.push(...side(changed[1][0], true), ...side(changed[1][1], false))
  }
  return {
    branch: head.head === "(detached)" ? undefined : head.head, detached: head.head === "(detached)" ? head.oid?.slice(0, 7) : undefined,
    initial: head.oid === "(initial)", upstream: head.upstream, ahead: head.ahead, behind: head.behind, files,
  }
}

// `git diff --numstat -z`: "added\tremoved\tpath", or for a rename "added\tremoved\t" then the
// old and new paths as fields of their own. Binary files count "-".
export function parseNumstat(text) {
  const fields = text.split("\0")
  const counts = new Map()
  for (let index = 0; index < fields.length; index++) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(fields[index])
    if (!match) continue
    const file = match[3] || fields[index + 2]
    if (!match[3]) index += 2
    counts.set(file, match[1] === "-" ? { added: undefined, removed: undefined, binary: true } : { added: Number(match[1]), removed: Number(match[2]) })
  }
  return counts
}

// A unified diff (git's, or the runtime's whole-file patches) as hunks of numbered lines.
// Headers before a hunk are read only for binary files; "\ No newline at end of file" marks
// the line before it, and a line's trailing CR is dropped and marked. `context` keeps only
// that many unchanged lines around changes, splitting hunks; `maxLines` cuts the result.
export function parseDiff(text, options = {}) {
  const hunks = []
  const state = { old: 0, new: 0, oldLeft: 0, newLeft: 0, binary: false }
  for (const raw of text.split("\n")) {
    const cr = raw.endsWith("\r")
    const line = cr ? raw.slice(0, -1) : raw
    const last = hunks.at(-1)?.lines.at(-1)
    if (line.startsWith("\\") && last) {
      last.noNewline = true
      continue
    }
    if (state.oldLeft > 0 || state.newLeft > 0) {
      const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : line.startsWith(" ") || line === "" ? "context" : undefined
      if (kind) {
        hunks.at(-1).lines.push({ kind, old: kind === "add" ? undefined : state.old++, new: kind === "del" ? undefined : state.new++, text: line.slice(1), cr })
        if (kind !== "add") state.oldLeft--
        if (kind !== "del") state.newLeft--
        continue
      }
    }
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (header) {
      Object.assign(state, { old: Number(header[1]), new: Number(header[3]), oldLeft: Number(header[2] ?? 1), newLeft: Number(header[4] ?? 1) })
      hunks.push({ header: line, oldStart: state.old, newStart: state.new, lines: [] })
    }
    if (/^Binary files .* differ$/.test(line) || line === "GIT binary patch") state.binary = true
  }
  const shaped = options.context === undefined ? hunks : hunks.flatMap((hunk) => narrow(hunk, options.context))
  const lines = shaped.flatMap((hunk) => hunk.lines)
  const limit = options.maxLines ?? DIFF_LINES
  return {
    hunks: cut(shaped, limit), binary: state.binary, truncated: lines.length > limit,
    mixedEndings: lines.some((line) => line.cr) && lines.some((line) => !line.cr),
  }
}

// One hunk as the hunks of its changes with `context` unchanged lines around each.
function narrow(hunk, context) {
  const keep = new Array(hunk.lines.length).fill(false)
  hunk.lines.forEach((line, index) => { if (line.kind !== "context") keep.fill(true, Math.max(0, index - context), index + context + 1) })
  // Where each line sits in the old and new file, counting the lines before it.
  const at = { old: hunk.oldStart, new: hunk.newStart }
  const positions = hunk.lines.map((line) => {
    const position = { old: at.old, new: at.new }
    if (line.kind !== "add") at.old++
    if (line.kind !== "del") at.new++
    return position
  })
  const runs = []
  keep.forEach((kept, index) => {
    if (!kept) return
    if (keep[index - 1]) return runs.at(-1).push(index)
    runs.push([index])
  })
  return runs.map((run) => {
    const lines = run.map((index) => hunk.lines[index])
    const oldCount = lines.filter((line) => line.kind !== "add").length
    const newCount = lines.filter((line) => line.kind !== "del").length
    // An empty side names the line before the change, as git does.
    const oldStart = Math.max(0, positions[run[0]].old - (oldCount ? 0 : 1))
    const newStart = Math.max(0, positions[run[0]].new - (newCount ? 0 : 1))
    return { header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, oldStart, newStart, lines }
  })
}

function cut(hunks, limit) {
  const room = { left: limit }
  return hunks.flatMap((hunk) => {
    if (room.left <= 0) return []
    const lines = hunk.lines.slice(0, room.left)
    room.left -= lines.length
    return [{ ...hunk, lines }]
  })
}

async function remoteChanges(client, directory) {
  const view = await projectGit(client).changes({ directory })
  if (!view.repo) return { repo: false, local: false, reason: `${view.directory} on the runtime's machine`, files: [] }
  const files = view.files.filter((file) => !runtimeOwned(file.path))
  return {
    repo: true, local: false, branch: view.branch, upstream: view.upstream, ahead: view.ahead, behind: view.behind, omitted: Math.max(0, files.length - LISTED), note: REMOTE_NOTE,
    files: files.slice(0, LISTED),
  }
}

async function remoteDiff(client, directory, file, status) {
  const unavailable = (reason) => ({ path: file, hunks: [], binary: false, truncated: false, unavailable: reason })
  const found = await projectGit(client).diff(file, { directory }).catch((error) => {
    if (error.code === "unsupported_operation") return null
    throw error
  })
  if (found === null) return unavailable("This runtime serves no diffs, and it runs elsewhere, so local git cannot read them either")
  if (!found) return unavailable(`The runtime's diff does not include ${file}`)
  // Its diff lists a path once: one removed from the index and still on disk only as deleted.
  if (status === "untracked" && found.status === "deleted") return unavailable("The runtime's diff holds only this path's removal from the index, not the new file's lines; o opens it")
  const parsed = parseDiff(found.patch, { context: 3, maxLines: DIFF_LINES })
  if (parsed.binary || parsed.hunks.length) return { path: file, ...parsed }
  // A patch with no lines: the runtime reads a new file from the project folder by its repository
  // name, which a project inside the repository does not find, and past its size limit it sends none.
  if (found.status === "untracked") return unavailable("The runtime's diff holds no lines for this new file: it is empty, or the runtime could not read it from the project folder; o opens it")
  if (found.added || found.removed) return unavailable("The runtime's diff holds none of this file's changed lines: it leaves out diffs past its size limit")
  return { path: file, ...parsed }
}

// Whether this machine holds the runtime's project folder, asked once per client and folder;
// a failed answer is asked again next time. Without a client the folder is read locally.
const shared = new WeakMap()
function isLocal(root, client, directory) {
  if (!client) return Promise.resolve(true)
  const known = shared.get(client) ?? new Map()
  shared.set(client, known)
  const key = `${root}\0${directory ?? ""}`
  if (!known.has(key)) known.set(key, projectGit(client).entries({ directory })
    .then((names) => localAccess(root, names))
    .then((access) => access.local === true, (error) => {
      known.delete(key)
      throw error
    }))
  return known.get(key)
}

// Counts are kept per file while its size and modification time stay, so a refresh every few
// seconds reads only the untracked files that changed.
const counted = new Map()
async function countLines(root, files) {
  if (counted.size > 5000) counted.clear()
  return new Map(await Promise.all(files.map(async (file) => {
    const full = path.join(root, file)
    const info = await stat(full).catch(() => undefined)
    if (!info?.isFile() || info.size > COUNT_BYTES) return [file, {}]
    const known = counted.get(full)
    if (known?.size === info.size && known.mtime === info.mtimeMs) return [file, known.counts]
    const bytes = await readFile(full).catch(() => Buffer.alloc(0))
    const breaks = bytes.reduce((sum, byte) => sum + (byte === 10 ? 1 : 0), 0)
    const counts = bytes.includes(0) ? { binary: true } : { added: breaks + (bytes.length && bytes.at(-1) !== 10 ? 1 : 0), removed: 0 }
    counted.set(full, { size: info.size, mtime: info.mtimeMs, counts })
    return [file, counts]
  })))
}

// Local git: argv only, no fsmonitor or external diff and textconv commands, ambient GIT_*
// routing ignored, and no optional locks, so a refresh never holds the index lock a coder's
// commit needs. Output past `limit` bytes is cut and marked; exit codes in `codes` succeed.
function git(root, args, options = {}) {
  return new Promise((resolve, reject) => execFile(gitBinary(), ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.quotepath=false", ...args],
    { cwd: root, encoding: "buffer", maxBuffer: options.limit ?? 16 * 1024 * 1024, timeout: 15000, env: gitEnvironment() }, (error, stdout, stderr) => {
      if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ out: stdout, cut: true })
      if (error && !(options.codes ?? [0]).includes(error.code)) return reject(Object.assign(new Error(stderr.toString("utf8").trim().split("\n")[0] || error.message), { code: error.code }))
      resolve({ out: stdout, cut: false })
    }))
}
