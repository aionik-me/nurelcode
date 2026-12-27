import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { access, lstat, mkdir, readdir, readFile, readlink, realpath, rm, stat } from "node:fs/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { runGit } from "./team-worktree.js"
import { runBoundedCommand, runSetup } from "./team-command.js"
import { gitBinary } from "./git-binary.js"
import { nurelFolders } from "./folders.js"
import { RUNTIME_STORAGE, runtimeFolders } from "./engine/index.js"

const run = promisify(execFile)

// What main's checkout holds when a consultation opens: the commit and tree members check out,
// and the files that differ from it, which members can read but not test. dirtyDigest binds
// a check to the exact content of those files, or is "unverifiable" (with a reason) when git
// cannot be given one of their paths by name.
export async function sourceIdentity(workspace) {
  const commit = await runGit(workspace, ["rev-parse", "--verify", "HEAD"]).then((out) => out.toString().trim(), () => null)
  if (!commit) return { commit: null, tree: null, dirty: [], dirtyCount: 0, dirtyDigest: null, reason: "not a Git repository with a commit" }
  const tree = (await runGit(workspace, ["rev-parse", "HEAD^{tree}"])).toString().trim()
  const entries = (await runGit(workspace, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).toString().split("\0")
  // A rename lists its old path as the next entry, without a status prefix.
  const dirty = entries.filter((entry) => /^[ MTADRCU?!]{2} /.test(entry)).map((entry) => entry.slice(3)).filter((file) => !file.startsWith(".nurel/"))
  const listed = { commit, tree, dirty: dirty.slice(0, 50), dirtyCount: dirty.length }
  // git hash-object --stdin-paths splits a path at a newline, drops a trailing CR and unquotes a
  // leading quote, so such a path would be misread or refused.
  const misread = dirty.find((file) => /\n|\r$|^"/.test(file))
  if (misread !== undefined) return { ...listed, dirtyDigest: "unverifiable", reason: `git cannot be given the dirty path ${JSON.stringify(misread).slice(0, 200)} by name, so the dirty files' content is not bound` }
  return { ...listed, dirtyDigest: await dirtyDigest(workspace, dirty) }
}

// sha256 over the sorted (path, content) pairs of the dirty files: a file's git blob hash, a
// link's target, or "deleted". Past 500 files the content is not followed ("too-many").
async function dirtyDigest(workspace, dirty) {
  if (dirty.length > 500) return "too-many"
  // Status paths are relative to the repository root, which may sit above the workspace.
  const root = (await runGit(workspace, ["rev-parse", "--show-toplevel"])).toString().trim()
  const kinds = await Promise.all(dirty.map((file) => lstat(path.join(root, file)).then((info) => info.isFile() ? "file" : info.isSymbolicLink() ? "link" : "other",
    (error) => { if (error.code === "ENOENT") return "deleted"; throw error })))
  const files = dirty.filter((_, index) => kinds[index] === "file")
  const hashes = new Map(files.length ? (await hashObjects(root, files)).map((hash, index) => [files[index], hash]) : [])
  const lines = await Promise.all(dirty.map(async (file, index) => `${file}\0${kinds[index] === "file" ? hashes.get(file)
    : kinds[index] === "link" ? `link:${await readlink(path.join(root, file))}` : kinds[index]}`))
  return createHash("sha256").update(lines.sort().join("\n")).digest("hex")
}

// Every file in one git call, paths on stdin.
async function hashObjects(root, files) {
  const pending = run(gitBinary(), ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "hash-object", "--stdin-paths"], { cwd: root, maxBuffer: 8 * 1024 * 1024,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_TERMINAL_PROMPT: "0" } })
  // If git exits early its failure rejects the call; the broken pipe must not crash the process.
  pending.child.stdin.on("error", () => undefined).end(`${files.join("\n")}\n`)
  const hashes = (await pending).stdout.trim().split("\n")
  // sourceIdentity keeps paths git would misread away from here; never pair hashes with the wrong files.
  if (hashes.length !== files.length) throw new Error("git hash-object returned a different number of hashes than files")
  return hashes
}

// A member's own copy of main's committed source, with a temp folder beside it for the member's
// commands. setup is given only when the user turned council sandboxSetup on: it runs as it applies
// in the copy (src/team-command.js runSetup), and bounded runs it (the machine pool's runInSlot takes
// a heavy-command slot for an install). A setup that fails leaves the member its commands, with a
// note: one project's setup once made every member's bash unavailable for a whole consultation.
export async function createSandbox(workspace, { consultation, member, commit, setup, timeoutMs = 600000, signal, bounded = runBoundedCommand }) {
  const directory = path.join(workspace, ".nurel", "council", consultation, member)
  await mkdir(path.dirname(directory), { recursive: true, mode: 0o700 })
  await runGit(workspace, ["worktree", "add", "--detach", directory, commit])
  const canonical = await realpath(directory)
  await mkdir(temporaryOf(canonical), { recursive: true, mode: 0o700 })
  // The write boundary matches real paths, so the git admin folder is resolved too.
  const created = { path: canonical, gitAdmin: await realpath((await runGit(canonical, ["rev-parse", "--absolute-git-dir"])).toString().trim()), temporary: temporaryOf(canonical) }
  if (!setup) return { ...created, ready: true }
  // runBoundedCommand runs the setup as its own process group and signals that whole group before
  // it returns, so nothing the setup left running stays behind unless it began a session of its own.
  const result = await runSetup(bounded, { directory: canonical, command: setup, deadline: Date.now() + timeoutMs, signal })
  if (result.passed) return { ...created, ready: true, ...result.note ? { note: result.note } : {} }
  const output = tail(result.stderr || result.stdout)
  return { ...created, ready: true, note: `the sandbox setup failed (${result.timedOut ? "timed out" : result.background ? "left processes running, which were stopped" : `exit ${result.code}`})${output ? `: ${output}` : ""}; install what a check needs in the sandbox, or mark that point unverified` }
}

// The member's shell command under an OS boundary, or null when none exists here. Only the
// sandbox, its git admin folder and the member's temp folder are writable, the folders and files
// that hold keys are unreadable, and only the loopback is reachable; temp and cache
// variables point into that temp folder. Before the boundary starts, the command appends its
// process group and the group leader's start time to a record beside the sandbox, where the member
// cannot write, so settleSandbox can stop what it leaves running anywhere and never mistakes a
// later group that reuses the id for it. A command that cannot record does not run.
// A model sees the wrapped command it ran and may send it again: a command that is exactly this
// member's earlier wrapping is unwrapped first, so it is wrapped once (macOS refuses a sandbox
// inside a sandbox). Any other sandbox-exec or bwrap command is wrapped like any command.
export function sandboxCommand(options) {
  const marker = "\u0000nurel-council-command\u0000"
  const template = wrapCommand({ ...options, command: marker })
  if (!template) return null
  const [before, after] = template.split(marker)
  const command = options.command
  const inner = command.length > before.length + after.length && command.startsWith(before) && command.endsWith(after)
    ? command.slice(before.length, command.length - after.length).replaceAll("'\\''", "'") : command
  return wrapCommand({ ...options, command: inner })
}

// Where keys and credentials live under a home folder: a member's commands never read them. On macOS
// the Keychain's files too, without which the security command finds none of its items.
const SECRET_FOLDERS = [".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".config/gcloud", ".config/gh", ".password-store", "Library/Keychains"]
const SECRET_FILES = [".netrc", ".npmrc", ".pypirc", ".git-credentials", ".config/git/credentials"]

function wrapCommand({ platform = process.platform, command, sandbox, gitAdmin, bwrap = null, env = process.env, home = env.HOME || homedir(), exists = existsSync }) {
  const temporary = temporaryOf(sandbox)
  const folders = { tmp: quote(path.join(temporary, "tmp")), npm: quote(path.join(temporary, "npm")), cache: quote(path.join(temporary, "cache")) }
  const inner = quote([`mkdir -p ${folders.tmp} ${folders.npm} ${folders.cache} || exit 1`,
    `export TMPDIR=${folders.tmp} TEMP=${folders.tmp} TMP=${folders.tmp} npm_config_cache=${folders.npm} XDG_CACHE_HOME=${folders.cache}`, command].join("\n"))
  // /proc/PID/stat fields follow the command name's last ") ": the group is field 5 and the start
  // time field 22. ps prints start times in the locale and zone settlement reads them in.
  const group = platform === "linux"
    ? "nurel_pgid=$(sed 's/.*) //' /proc/$$/stat | cut -d' ' -f3) && nurel_start=$(sed 's/.*) //' /proc/$nurel_pgid/stat | cut -d' ' -f20)"
    : "nurel_pgid=$(ps -o pgid= -p $$) && nurel_start=$(LC_ALL=C TZ=UTC0 ps -o lstart= -p $nurel_pgid)"
  const record = `${group} && [ -n "$nurel_start" ] && printf '{"pgid":%d,"start":"%s"}\\n' $nurel_pgid "$nurel_start" >> ${quote(processRecord(sandbox))} &&`
  const writable = [sandbox, gitAdmin, temporary].filter(Boolean)
  // NurelCode's keys file and the runtime's logins are where this process's folders put them: the
  // runtime's logins in its own data folder and in the shared one a stock runtime uses.
  const runtime = runtimeFolders({ ...env, HOME: home }).data
  const secrets = { folders: SECRET_FOLDERS.map((name) => path.join(home, name)),
    files: [...SECRET_FILES.map((name) => path.join(home, name)), path.join(nurelFolders({ ...env, HOME: home }).config, "keys.json"),
      ...[runtime.shared, runtime.own].flatMap((folder) => RUNTIME_STORAGE.copyData.map((name) => path.join(folder, name)))] }
  // Nothing beyond this machine is reachable: a member's model is asked outside the sandbox, and the
  // checks it runs need at most the loopback (a test's own server) and sockets in its own folders.
  if (platform === "darwin") {
    // Seatbelt strings cannot hold these characters.
    if ([...writable, home, ...secrets.files].some((item) => /["\\]/.test(item))) return null
    const sockets = writable.map((item) => `(subpath "${item}")`).join(" ")
    const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* ${writable.map((item) => `(subpath "${item}")`).join(" ")} (literal "/dev/null") (literal "/dev/zero") (regex #"^/dev/(fd/|tty)"))`
      + `(deny file-read* ${[...secrets.folders, ...secrets.files].map((item) => `(subpath "${item}")`).join(" ")})`
      + `(deny network*)(allow network-outbound (remote ip "localhost:*"))(allow network-bind network-inbound (local ip "localhost:*"))`
      + `(allow network* (local unix-socket ${sockets}) (remote unix-socket ${sockets}))`
    return `${record} sandbox-exec -p ${quote(profile)} /bin/sh -c ${inner}`
  }
  if (platform === "linux" && bwrap) {
    const binds = writable.flatMap((item) => ["--bind", quote(item), quote(item)])
    // A mount needs its target to exist under the read-only root: only those that do are hidden.
    const hidden = [...secrets.folders.filter((item) => exists(item)).flatMap((item) => ["--tmpfs", quote(item)]),
      ...secrets.files.filter((item) => exists(item)).flatMap((item) => ["--ro-bind", "/dev/null", quote(item)])]
    return `${record} ${quote(bwrap)} --unshare-net --ro-bind / / --dev /dev --proc /proc ${[...binds, ...hidden].join(" ")} --chdir ${quote(sandbox)} /bin/sh -c ${inner}`
  }
  return null
}

// Every process in a process group the member's commands recorded, and every process whose
// working folder is inside the sandbox or its temp folder: commands and app servers a member
// started. They are stopped before the sandbox goes; if any survive, or the processes cannot be
// observed, or a recorded group cannot be told apart from a later one, it stays in place. exec
// runs ps and lsof (macOS) and proc reads /proc (Linux).
export function settleSandbox(sandbox, { platform = process.platform, kill = process.kill.bind(process), graceMs = 1000, exec = run, proc = { readdir, readFile, readlink, stat } } = {}) {
  // A process may exit between listing and signalling; that is the outcome we want.
  const signal = (found, name) => Promise.all([...found.groups.map((pgid) => -pgid), ...found.pids].map((target) =>
    Promise.resolve().then(() => kill(target, name)).catch(() => undefined)))
  // A recorded group is the command's while a process known to be the command's is in it: its
  // leader with the recorded start time, or any process seen in the group once that held. A group
  // id is not reused while a process is in the group. Processes are known by pid and start time.
  const known = new Set()
  const key = (item) => `${item.pid} ${item.start}`
  const observe = async () => {
    const records = readRecord(await readFile(processRecord(sandbox), "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error }))
    const table = await listProcesses(platform, exec, proc)
    // A command the runtime did not start as its own group recorded the runtime's group.
    const own = table.find((item) => item.pid === process.pid)?.pgid ?? process.pid
    const recorded = records.filter((record) => record.pgid > 1 && record.pgid !== own)
    // That command's processes cannot be told apart from the runtime's, so they are never
    // signalled, and the sandbox stays: its effects are not known to have ended.
    const shared = records.some((record) => record.pgid === own) ? [`a command ran in the runtime's own process group ${own}, so its processes cannot be told apart from the runtime's`] : []
    recorded.forEach((record) => known.add(key({ pid: record.pgid, start: record.start })))
    const members = (pgid) => table.filter((item) => item.pgid === pgid && item.pid !== process.pid)
    const groups = new Set(recorded.map((record) => record.pgid).filter((pgid) => members(pgid).some((item) => item.start && known.has(key(item)))))
    groups.forEach((pgid) => members(pgid).forEach((item) => known.add(key(item))))
    const found = table.filter((item) => item.pid !== process.pid
      && (groups.has(item.pgid) || [sandbox, temporaryOf(sandbox)].some((root) => item.cwd === root || item.cwd?.startsWith(root + path.sep))))
    // A process of ours whose working folder cannot be read (sshd-session makes itself undumpable) is
    // the member's only if it started once the member's first command had: one older is not, and one
    // newer cannot be told, which that process alone says (Linux start times count clock ticks).
    const first = Math.min(...records.map((record) => Number(record.start)))
    const hidden = table.filter((item) => item.hidden && !groups.has(item.pgid) && records.length && !(Number(item.start) < first))
      .map((item) => `cannot tell whether process ${item.pid} works in the sandbox: its working folder cannot be read`)
    const unknown = [...new Set([...shared, ...hidden, ...recorded.filter((record) => !groups.has(record.pgid)).flatMap((record) => doubt(record, members(record.pgid), table))])]
    return { pids: found.map((item) => item.pid), groups: [...groups], unknown }
  }
  const settle = async () => {
    const first = await observe()
    if (first.pids.length) {
      await signal(first, "SIGTERM")
      await setTimeout(graceMs)
      const second = await observe()
      if (second.pids.length) {
        await signal(second, "SIGKILL")
        await setTimeout(graceMs)
      }
    }
    const last = first.pids.length ? await observe() : first
    if (last.unknown.length) return { settled: false, unknown: true, reason: last.unknown.join("; ") }
    return { settled: last.pids.length === 0, survivors: last.pids }
  }
  return settle().catch((error) => ({ settled: false, unknown: true, reason: `cannot observe the sandbox's processes: ${error.message}` }))
}

export async function removeSandbox(workspace, sandbox) {
  if (path.resolve(sandbox) !== sandbox || !sandbox.startsWith(path.join(await realpath(workspace), ".nurel", "council") + path.sep)) throw new Error(`Refusing to remove ${sandbox}: not a council sandbox`)
  // A council copy holds build output by design; it is ours to discard.
  await runGit(workspace, ["worktree", "remove", "--force", sandbox]).catch(() => rm(sandbox, { recursive: true, force: true }))
  await runGit(workspace, ["worktree", "prune"]).catch(() => undefined)
  await rm(temporaryOf(sandbox), { recursive: true, force: true })
  await rm(processRecord(sandbox), { force: true })
}

export async function findBwrap(env = process.env) {
  const found = await Promise.all((env.PATH ?? "").split(path.delimiter).filter(Boolean).map((folder) =>
    access(path.join(folder, "bwrap")).then(() => path.join(folder, "bwrap"), () => null)))
  return found.find(Boolean) ?? null
}

// Why a recorded group not known to be the command's might still be: its leader exited while
// others remain, who may be the command's or a later group's whose leader also exited; or its
// leader's start time cannot be read. A leader with another start time means the id was reused.
function doubt(record, members, table) {
  const leader = table.find((item) => item.pid === record.pgid)
  if (leader && !leader.start) return [`cannot tell whether process group ${record.pgid} is the member's: its leader's start time cannot be read`]
  if (!leader && members.length) return [`cannot tell whether process group ${record.pgid} is the member's: its leader exited and processes ${members.map((item) => item.pid).join(", ")} remain`]
  return []
}

// One JSON line per wrapped command. A line in any other shape means the record cannot be trusted.
function readRecord(text) {
  return text.split("\n").filter((line) => line.trim()).map((line) => {
    const record = /^\{"pgid":\d+,"start":"[^"\\]*"\}$/.test(line) ? JSON.parse(line) : null
    const start = record?.start.trim().split(/\s+/).join(" ")
    if (!start) throw new Error(`the process record holds a line that cannot be read: ${line.slice(0, 120)}`)
    return { pgid: record.pgid, start }
  })
}

const temporaryOf = (sandbox) => `${sandbox}.tmp`
const processRecord = (sandbox) => `${sandbox}.pids`
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`

// Live processes with their process group, start time and working folder. The table is complete
// or this throws, so settlement is never assumed. Other users' processes are left out on both
// systems: lsof does not list them and their /proc folders cannot be read, and a member's commands
// run as us.
async function listProcesses(platform, exec, proc) {
  if (platform === "linux") {
    const pids = (await proc.readdir("/proc")).filter((name) => /^\d+$/.test(name)).map(Number)
    return (await Promise.all(pids.map((pid) => procEntry(proc, pid)))).filter(Boolean)
  }
  const rows = (await observed(exec, "ps", ["-A", "-o", "pid=,pgid=,stat=,lstart="], { ...process.env, LC_ALL: "C", TZ: "UTC0" })).split("\n").filter((line) => line.trim()).map((line) => line.trim().split(/\s+/))
  const folders = (await observed(exec, "lsof", ["-d", "cwd", "-Fpn"])).split("\n").filter(Boolean)
  const unreadable = rows.find((row) => row.length !== 8 || !/^\d+$/.test(row[0]) || !/^\d+$/.test(row[1]))
  if (unreadable) throw new Error(`ps printed a line it cannot read: ${unreadable.join(" ").slice(0, 120)}`)
  const table = new Map(rows.filter((row) => !row[2].startsWith("Z")).map((row) => [Number(row[0]), { pid: Number(row[0]), pgid: Number(row[1]), start: row.slice(3).join(" "), cwd: null }]))
  folders.reduce((pid, line) => {
    if (/^p\d+$/.test(line)) return Number(line.slice(1))
    if (pid && line.startsWith("n")) table.set(pid, { pid, pgid: null, start: null, ...table.get(pid), cwd: line.slice(1) })
    if (pid && /^[fn]/.test(line)) return pid
    throw new Error(`lsof printed a line it cannot read: ${line.slice(0, 120)}`)
  }, 0)
  return [...table.values()]
}

// One process from /proc, or null when it is gone. A process may exit between the listing and
// these reads; any other failure leaves the table incomplete.
async function procEntry(proc, pid) {
  const text = await proc.readFile(`/proc/${pid}/stat`, "utf8").catch(gone)
  if (text === null) return null
  // The command name may hold spaces and parentheses; the fields start after its last ")".
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
  if (!text.includes(")") || !/^\d+$/.test(fields[2] ?? "") || !/^\d+$/.test(fields[19] ?? "")) throw new Error(`/proc/${pid}/stat holds a line that cannot be read`)
  if (fields[0] === "Z") return null
  const entry = { pid, pgid: Number(fields[2]), start: fields[19], cwd: null }
  return proc.readlink(`/proc/${pid}/cwd`).then((cwd) => ({ ...entry, cwd }), async (error) => {
    if (error.code !== "EACCES") return gone(error)
    const owner = await proc.stat(`/proc/${pid}`).then((info) => info.uid, gone)
    if (owner === process.geteuid()) return { ...entry, hidden: true }
    return owner === null ? null : entry
  })
}

function gone(error) {
  if (error.code === "ENOENT" || error.code === "ESRCH") return null
  throw error
}

// A command's output counts only when it exits 0. lsof exits 1 when nothing matches; with nothing
// printed and nothing on stderr that is an empty table. Anything else is an unknown table. lsof
// keeps the caller's locale: in C it escapes non-ASCII folder names.
async function observed(exec, file, args, env = process.env) {
  const result = await exec(file, args, { env, maxBuffer: 64 * 1024 * 1024, timeout: 30000, killSignal: "SIGKILL" }).then((output) => ({ ...output, code: 0 }), (error) => error)
  if (result.code === 0) return result.stdout
  if (file === "lsof" && result.code === 1 && !result.stdout && !result.stderr) return ""
  if (typeof result.code === "number") throw new Error(`${file} exited ${result.code}`)
  if (result.killed) throw new Error(`${file} timed out`)
  if (result.signal) throw new Error(`${file} was stopped by ${result.signal}`)
  throw new Error(`${file} failed: ${result.message}`)
}

function tail(text) {
  const value = String(text ?? "").trim()
  return value.length <= 300 ? value : `…${value.slice(-299)}`
}
