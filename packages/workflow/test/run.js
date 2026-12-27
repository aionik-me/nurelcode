import { spawn, spawnSync } from "node:child_process"
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir, uptime } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { RUNTIME } from "../src/engine/index.js"
import { xdgFolders } from "../src/folders.js"
import { readRuntimeVersion } from "../src/runtime.js"
import { affectedTests } from "./affected.js"
import { testRuntime } from "./test-runtime.js"

// The variables that point git at a repository other than the one its working folder is in.
const REPOSITORY_GIT = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"]
// Leftover folders and processes a failed run names before "and N more".
const LISTED = 20
// A test file still running past its ceiling is stopped, and the run fails: one that hung on a Linux
// run waited at 0.1% CPU for over two hours and held up every file after it. Most files end within a
// few minutes; alone on a Mac at a load average of 200 on 12 cores, remote-host.test.js took 11 min and
// agent-changes.test.js 9 min. The default is about three times those, so that only a file that will
// never end reaches it. NUREL_TEST_FILE_CEILING_MS sets it (the runner's own test sets a short one).
const CEILING_MS = Number(process.env.NUREL_TEST_FILE_CEILING_MS) || 30 * 60000
// Files whose legitimate run needs longer than the default, with why.
const CEILINGS = {
  // 180 tests of the whole broker, each with its own team store and git repository: 38 min alone on that Mac.
  [path.join("test", "team-broker.test.js")]: 90 * 60000,
}
// A run in which no test has begun or ended for this long says which files still run, so a stall is
// seen as it happens. NUREL_TEST_QUIET_MS sets it.
const QUIET_MS = Number(process.env.NUREL_TEST_QUIET_MS) || 3 * 60000
// How often the running files are looked at.
const WATCH_MS = 5000

// npm test runs every test file; npm run test:affected -- <ref> runs only the test files that
// reach a file changed since <ref>. Other arguments (`--test-name-pattern=…`, test files) pass
// through to node --test, and --test-concurrency=N replaces the default of a third of the cores.
const packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const argv = process.argv.slice(2)
const base = argv[0] === "--affected" ? argv[1] ?? fail("Usage: npm run test:affected -- <git ref>") : undefined
const rest = base === undefined ? argv : argv.slice(2)
// A flag naming a module (--test-reporter=./reporter.js) is a flag, not a test file.
const named = rest.filter((arg) => !arg.startsWith("-") && arg.endsWith(".js"))
const flags = rest.filter((arg) => !named.includes(arg))
const all = readdirSync(path.join(packageDir, "test")).filter((name) => name.endsWith(".test.js")).sort().map((name) => path.join("test", name))
const files = base === undefined ? (named.length ? named : all) : affected(base, all)
if (!files.length) {
  console.log(`No test file reaches a change since ${base}.`)
  process.exit(0)
}
const concurrency = flags.some((flag) => flag.startsWith("--test-concurrency")) ? [] : [`--test-concurrency=${Math.max(2, Math.floor(availableParallelism() / 3))}`]
warnSlowStarts()
// Runtime-backed tests skip without NURELCODE_TEST_OPENCODE; the run says whether they run, and
// NURELCODE_REQUIRE_RUNTIME=1 (npm run release-check) refuses a run that cannot prove them.
const required = process.env.NURELCODE_REQUIRE_RUNTIME === "1"
const runtime = testRuntime()
const unusable = await checkRuntime(runtime, required)
if (unusable) {
  console.error(`NURELCODE_REQUIRE_RUNTIME=1: ${unusable}.`)
  process.exit(1)
}
// Every run has a folder of its own, removed when it ends: the temporary folder its tests use, so
// that what they leave there is theirs (other runs share the system's), and the XDG folders. Tests
// never write into the user's own: launch timelines evicted the user's (only 20 are kept), and the
// runtime database holds every real session. On macOS it is under /tmp: the system's temporary
// folder is a long path, and a Unix socket's path may be 104 bytes at most. Its real path
// (/private/tmp there), so that a test comparing a folder to the temporary folder's real path, and
// code that resolves one and not the other, see one name.
const run = realpathSync(mkdtempSync(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "nurel-run-")))
process.on("exit", () => rmSync(run, { recursive: true, force: true }))
// No test, and no node process a test starts, reaches a server on the LAN (test/fixtures/lan-guard.js),
// starts a process on the user's runtime database, or starts one unrecorded (test/fixtures/run-guard.js).
const guards = ["lan-guard.js", "run-guard.js"].map((name) => `--import=${pathToFileURL(path.join(packageDir, "test", "fixtures", name)).href}`)
// Each file's tests are counted (test/executed-reporter.js): node --test passes a run that ran none.
const counts = path.join(run, "counts.json")
const spawns = path.join(run, "spawns")
// Which test of each file is running, as it begins and ends (NUREL_TEST_PROGRESS, test/executed-reporter.js).
const progress = path.join(run, "progress.jsonl")
const child = spawn(process.execPath, ["--test", ...concurrency, ...flags, ...reporters(flags, counts), ...files], { cwd: packageDir, stdio: "inherit",
  env: { ...testEnvironment(runtime), ...isolatedFolders(run), NUREL_TEST_SPAWNS: spawns, NUREL_TEST_PROGRESS: progress,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, ...guards.filter((guard) => !process.env.NODE_OPTIONS?.includes(guard))].filter(Boolean).join(" ") } })
// The checkout's git config is shared by every worktree of it, the live checkout included. A
// test that ran git here instead of in its own repository once left core.bare=true there, which
// broke every working-tree command. Any change a run makes to it is reported and undone. Branch
// sections are left out: other worktrees and editors add them for new branches while a run goes on.
const sharedConfig = configFile()
const configBefore = sharedConfig && readFileSync(sharedConfig, "utf8")
const watch = watchFiles(child, files, progress)
child.on("exit", async (code) => {
  clearInterval(watch.timer)
  const counted = code === 0 ? ranTests(counts, base === undefined ? named : [], flags.some((flag) => /^--test-(?:name-pattern|skip-pattern|only)(?:=|$)/.test(flag)), required) : code ?? 1
  const left = await leftBehind(run, spawns)
  if (watch.stopped.length) console.error(`Stopped at their time ceiling: ${watch.stopped.join(", ")}`)
  const status = counted || left || (watch.stopped.length ? 1 : 0)
  const after = sharedConfig && readFileSync(sharedConfig, "utf8")
  if (withoutBranches(after) === withoutBranches(configBefore)) return process.exit(status)
  console.error(`The test run changed the checkout's shared git config (${sharedConfig}); it was restored. A test runs git outside its own repository.`)
  writeFileSync(sharedConfig, configBefore)
  process.exit(status || 1)
})
;["SIGINT", "SIGTERM"].forEach((signal) => process.on(signal, () => child.kill(signal)))

// node --test replaces its default reporter with any it is given. The default (spec in a terminal,
// TAP otherwise) stays unless the command line names one, a reporter named without a destination
// writes to stdout, and the counting reporter writes to `file`.
function reporters(flags, file) {
  const given = (name) => flags.filter((flag) => flag === name || flag.startsWith(`${name}=`)).length
  return [...given("--test-reporter") ? [] : [`--test-reporter=${process.stdout.isTTY ? "spec" : "tap"}`],
    ...Array.from({ length: Math.max(0, Math.max(1, given("--test-reporter")) - given("--test-reporter-destination")) }, () => "--test-reporter-destination=stdout"),
    `--test-reporter=${pathToFileURL(path.join(packageDir, "test", "executed-reporter.js")).href}`, `--test-reporter-destination=${file}`]
}

// The test files `runner` (node --test) runs, looked at every WATCH_MS. Each runs in a process of its
// own, the runner's child whose command line ends with the file. One running past its ceiling is named
// with the test it is in and what its processes are doing, then stopped with every process it started:
// node --test reports it failed and goes on with the rest. When no test has begun or ended for QUIET_MS,
// the files still running are named, once each quiet spell. Returns { timer, stopped: the files stopped }.
function watchFiles(runner, files, progress) {
  const watch = { timer: undefined, stopped: [], offset: 0, running: new Map(), ended: new Map(), movedAt: Date.now(), toldAt: 0 }
  watch.timer = setInterval(() => {
    readProgress(progress, watch)
    const table = processTable()
    const now = Date.now()
    const live = table.filter((each) => each.ppid === runner.pid).flatMap((process) => files.filter((file) => process.command.endsWith(` ${file}`)).map((file) => ({ file, process, ms: now - process.start })))
    live.filter((each) => each.ms > ceilingOf(each.file) && !watch.stopped.includes(each.file)).forEach((each) => stopFile(each, table, watch))
    const going = live.filter((each) => !watch.stopped.includes(each.file))
    if (!going.length || now - Math.max(watch.movedAt, watch.toldAt) < QUIET_MS) return
    watch.toldAt = now
    console.error(`No test has begun or ended for ${spoken(now - watch.movedAt)}; still running: ${going.map((each) => `${each.file} (for ${spoken(each.ms)}${inTest(watch, each.file)})`).join(", ")}`)
  }, WATCH_MS)
  return watch
}

// Reads what test/executed-reporter.js added since the last look: which tests of each file run now.
function readProgress(file, watch) {
  const size = existsSync(file) ? statSync(file).size : 0
  if (size <= watch.offset) return
  const descriptor = openSync(file, "r")
  const chunk = Buffer.alloc(size - watch.offset)
  readSync(descriptor, chunk, 0, chunk.length, watch.offset)
  closeSync(descriptor)
  // Whole lines only: one still being written is read at the next look.
  const end = chunk.lastIndexOf(10) + 1
  if (!end) return
  watch.offset += end
  watch.movedAt = Date.now()
  chunk.subarray(0, end).toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).forEach((event) => {
    const running = watch.running.get(event.file) ?? []
    const at = running.findLastIndex((each) => each.name === event.name && each.nesting === event.nesting)
    watch.running.set(event.file, event.type === "test:dequeue" ? [...running, event] : at === -1 ? running : running.toSpliced(at, 1))
    if (event.type === "test:complete" && event.nesting === 0) watch.ended.set(event.file, event)
  })
}

// ", in <test> > <subtest>" for the tests of `file` running now (the file's own entry left out); with
// none running, ", after its last test <name> (<how it ended>)", which is what keeps a file alive past
// its tests (a test that timed out leaves its work running), or ", before its first test".
function inTest(watch, file) {
  const absolute = path.resolve(packageDir, file)
  // Node names a file by its real path (macOS's /tmp is /private/tmp), and its own entry as it was given.
  const real = existsSync(absolute) ? realpathSync(absolute) : absolute
  const own = (each) => each.nesting === 0 && path.resolve(packageDir, each.name) === absolute
  const names = (watch.running.get(real) ?? []).filter((each) => !own(each)).map((each) => each.name)
  const last = watch.ended.get(real)
  if (names.length) return `, in "${names.join(" > ")}"`
  if (!last || own(last)) return ", before its first test"
  return `, after its last test "${last.name}" (${last.passed ? "passed" : `failed${last.failure ? `: ${last.failure}` : ""}`})`
}

// Names a file past its ceiling, the test it is in and what its processes are doing (the file's process
// and every process under it, whether git or the runtime is among them, and the lock anchors they hold
// open: a lock's holder keeps its anchor open, src/lock.js), and stops them all.
function stopFile(found, table, watch) {
  watch.stopped.push(found.file)
  const tree = table.filter((each) => processTree(table, new Set([found.process.pid])).has(each.pid))
  const listed = spawnSync("lsof", ["-n", "-Fpn", "-p", tree.map((each) => each.pid).join(",")], { encoding: "utf8", timeout: 30000, maxBuffer: 16 * 1024 * 1024 })
  // lsof's fields: a "p<pid>" line, then an "n<name>" line for each file that process has open.
  const anchors = listed.error ? [`unknown (lsof: ${listed.error.message})`] : listed.stdout.split("\n")
    .reduce((open, line) => line.startsWith("p") ? [...open, { pid: line.slice(1), names: [] }] : line.startsWith("n") && open.length ? [...open.slice(0, -1), { ...open.at(-1), names: [...open.at(-1).names, line.slice(1)] }] : open, [])
    .flatMap((each) => each.names.filter((name) => name.endsWith(".held")).map((name) => `${each.pid} ${name}`))
  const running = (pattern) => tree.some((each) => pattern.test(each.command)) ? "yes" : "no"
  console.error([`${found.file} ran past its ${spoken(ceilingOf(found.file))} ceiling${inTest(watch, found.file)}; it and every process it started are stopped. Its processes (pid, parent, %CPU, elapsed, command):`,
    // A test file's node has a long line of options before its file: its start and its end are kept.
    ...tree.map((each) => `  ${each.pid} ${each.ppid} ${each.cpu} ${each.elapsed} ${each.command.length > 300 ? `${each.command.slice(0, 60)} … ${each.command.slice(-200)}` : each.command}`),
    `  git running: ${running(/(?:^|\/)git(?:\s|$)/)}; the runtime running: ${running(/opencode/)}; lock anchors held open: ${anchors.length ? anchors.join(", ") : "none"}`].join("\n"))
  spawnSync("kill", ["-KILL", ...tree.map((each) => String(each.pid))])
}

function ceilingOf(file) {
  return CEILINGS[path.relative(packageDir, path.resolve(packageDir, file))] ?? CEILING_MS
}

function spoken(ms) {
  return ms < 60000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60000)} min`
}

// node --test passes a run that ran nothing: a file with no test, or none a name pattern matched,
// reports itself as one passing test, and skipped tests pass.
function ranTests(file, named, patterned, required) {
  const counts = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined
  const problems = counts ? unproven(counts, named, patterned, required) : ["The test run reported no counts (test/executed-reporter.js)"]
  if (problems.length) console.error([...problems, "A run that ran no test is not a pass."].join("\n"))
  return problems.length ? 1 : 0
}

// What a run's counts leave unproven: no test ran at all, a file named on the command line ran none
// (it is gone, skipped or matched nothing), without a name pattern a file has no test, and when the
// runtime is required, a test skipped for want of it (its reason names the runtime: `skip: !executable`
// cannot skip once NURELCODE_TEST_OPENCODE names one).
function unproven(counts, named, patterned, required) {
  const root = realpathSync(packageDir)
  const label = (name) => name.startsWith(root + path.sep) ? path.relative(root, name) : name
  // Node names a file as it was given; a path through a symlink (macOS's /var) is compared as its real path.
  const real = (name) => existsSync(name) ? realpathSync(name) : name
  const files = new Map(Object.entries(counts).map(([name, entry]) => [real(name), entry]))
  const selected = named.map((name) => real(path.resolve(packageDir, name)))
  const reasons = (list) => [...new Set(list.map((reason) => typeof reason === "string" ? reason : "no reason given"))].slice(0, 3).join("; ")
  const left = (entry) => [...entry?.skipped ?? [], ...entry?.todo ?? []]
  const reason = (name, entry) => !existsSync(name) ? "no such file" : left(entry).length ? `${left(entry).length} skipped (${reasons(left(entry))})` : patterned ? "none matched" : "it has no test"
  const lacking = (entry) => entry.skipped.filter((reason) => typeof reason === "string" && /NURELCODE_TEST_OPENCODE|runtime/i.test(reason))
  return [
    ...[...files.values()].some((entry) => entry.ran) ? [] : ["No test ran"],
    ...selected.filter((name) => !files.get(name)?.ran).map((name) => `${label(name)} ran no test: ${reason(name, files.get(name))}`),
    ...patterned ? [] : [...files].filter(([name, entry]) => entry.empty && !selected.includes(name)).map(([name]) => `${label(name)} has no test`),
    ...required ? [...files].filter(([, entry]) => lacking(entry).length).map(([name, entry]) => `${label(name)} skipped ${lacking(entry).length} for want of the runtime (${reasons(lacking(entry))})`) : [],
  ]
}

// Says in one line whether runtime-backed tests run. When the runtime is required, why it cannot
// prove them: there is none, it does not run, or it is not the pinned version.
async function checkRuntime(runtime, required) {
  if (!runtime?.binary) {
    console.error(`Runtime-backed tests are skipped: ${runtime ? "NURELCODE_TEST_OPENCODE is empty" : "this checkout has no private runtime (./setup.sh installs it) and NURELCODE_TEST_OPENCODE is unset"}.${required ? "" : " NURELCODE_REQUIRE_RUNTIME=1 makes that a failure."}`)
    return required ? "runtime-backed tests cannot run without the runtime" : undefined
  }
  const version = required ? await readRuntimeVersion(runtime.binary).catch((error) => error) : undefined
  console.error(`Runtime-backed tests run with ${runtime.binary}${typeof version === "string" ? ` (${version})` : ""}.`)
  if (version instanceof Error) return `the runtime at ${runtime.binary} cannot tell its version: ${version.message}`
  if (version !== undefined && version !== RUNTIME.version) return `the runtime at ${runtime.binary} is ${version}, not the pinned ${RUNTIME.version}`
}

// macOS assesses each start of a binary Apple did not sign (syspolicyd, one request at a time):
// a Homebrew git start costs 0.2-2 s there, and the suite starts tens of thousands of them.
// Apple's git starts in milliseconds, so macOS runs use it. NUREL_TEST_GIT=git keeps the git on
// PATH; any other value names the git binary to test with.
function testEnvironment(runtime) {
  // A run over SSH or inside tmux would make launches add their own notices (keep the session
  // alive, terminal hints), as would an exported NURELCODE_ALLOW_ALL: tests set these themselves
  // when they mean to.
  // Screens are drawn in full glyphs whatever font the terminal running the tests has
  // (src/font-tier.js); tests of the tier choice pass their own.
  // Git's repository variables go too: git bisect run, a hook or an alias exports GIT_DIR (and may export
  // GIT_WORK_TREE or GIT_INDEX_FILE), and every git a test ran in its own temporary repository then
  // acted on that checkout instead: on 2026-11-07 a bisect's fixtures committed thousands of times to
  // it and set core.bare=true in the shared config.
  const base = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "TMUX", "TMUX_PANE", "STY", "NURELCODE_ALLOW_ALL", ...REPOSITORY_GIT].includes(key))),
    NURELCODE_GLYPHS: process.env.NURELCODE_GLYPHS ?? "full",
    ...runtime?.binary ? { NURELCODE_TEST_OPENCODE: runtime.binary } : {},
    ...runtime?.modules && !process.env.NURELCODE_TEST_PLUGIN_MODULES ? { NURELCODE_TEST_PLUGIN_MODULES: runtime.modules } : {} }
  const git = process.env.NUREL_TEST_GIT ?? (process.platform === "darwin" ? appleGit() : undefined)
  // NurelCode's own git calls follow NUREL_GIT (src/git-binary.js), so they test the same git.
  if (!git || git === "git") return { ...base, ...(git === "git" ? { NUREL_GIT: "git" } : {}) }
  const bin = path.join(run, "git")
  mkdirSync(bin)
  symlinkSync(git, path.join(bin, "git"))
  console.error(`Tests use ${git} (${spawnSync(git, ["--version"], { encoding: "utf8" }).stdout.trim()}); NUREL_TEST_GIT=git tests the git on PATH.`)
  return { ...base, NUREL_GIT: git, PATH: `${bin}${path.delimiter}${process.env.PATH}` }
}

// The run's own temporary and XDG folders (src/folders.js). NurelCode's installed tools
// (src/plugins/homes.js), the browsers tests drive, git's own configuration and the packages
// NurelCode's runtime installed for its plugins (where a worktree without a runtime of its own finds
// the plugin API, src/plugin-api.js) are linked in from the user's: tests use them as they are, and
// installing them again would take minutes.
function isolatedFolders(run) {
  const folders = { TMPDIR: path.join(run, "tmp"), XDG_STATE_HOME: path.join(run, "state"), XDG_CONFIG_HOME: path.join(run, "config"),
    XDG_DATA_HOME: path.join(run, "data"), XDG_CACHE_HOME: path.join(run, "cache") }
  Object.values(folders).forEach((folder) => mkdirSync(folder))
  const user = xdgFolders(process.env)
  const links = [...["blender", "ffmpeg", "godot", "browsers"].map((name) => ["data", path.join("nurelcode", name)]), ["cache", "ms-playwright"], ["config", "git"],
    ["config", path.join("nurelcode", "runtime", "opencode", "node_modules")]]
  links.filter(([kind, name]) => existsSync(path.join(user[kind], name))).forEach(([kind, name]) => {
    mkdirSync(path.dirname(path.join(run, kind, name)), { recursive: true })
    symlinkSync(path.join(user[kind], name), path.join(run, kind, name))
  })
  return folders
}

// What a run left behind, named and then removed: NurelCode's temporary folders in the run's own
// temporary folder (a test removes its own, test/fixtures/remove-last.js), and the processes it
// started that still run, with what they started, which are stopped. Either fails the run.
async function leftBehind(run, spawns) {
  const folders = readdirSync(path.join(run, "tmp")).filter((name) => name.startsWith("nurel")).sort()
  const processes = await stillRunning(spawns, 0)
  const more = (list) => list.length > LISTED ? [`  and ${list.length - LISTED} more`] : []
  if (folders.length) console.error([`The run left ${folders.length} temporary folder${folders.length === 1 ? "" : "s"} behind (now removed):`,
    ...folders.slice(0, LISTED).map((name) => `  ${name}`), ...more(folders)].join("\n"))
  if (!processes.length) return folders.length ? 1 : 0
  console.error([`The run left ${processes.length} process${processes.length === 1 ? "" : "es"} running (now stopped):`,
    ...processes.slice(0, LISTED).map((each) => `  ${each.pid} ${each.command.slice(0, 200)}`), ...more(processes)].join("\n"))
  spawnSync("kill", ["-KILL", ...processes.map((each) => String(each.pid))])
  return 1
}

// The processes test/fixtures/run-guard.js recorded starting that still run, with every process they
// started, given three seconds to finish stopping. A process that started seconds away from the start
// recorded for its pid is another one that got the pid later.
async function stillRunning(spawns, waited) {
  const started = new Map((existsSync(spawns) ? readFileSync(spawns, "utf8") : "").split("\n").filter(Boolean).map((line) => line.split(" ").map(Number)))
  const table = processTable()
  const own = new Set(table.filter((each) => started.has(each.pid) && Math.abs(each.start - started.get(each.pid)) < 3000).map((each) => each.pid))
  const pids = processTree(table, own)
  const found = table.filter((each) => pids.has(each.pid))
  if (!found.length || waited >= 3000) return found
  await new Promise((resolve) => setTimeout(resolve, 500))
  return stillRunning(spawns, waited + 500)
}

// This machine's processes: [{ pid, ppid, cpu (%), elapsed (as ps prints it), start (ms), command }].
function processTable() {
  const now = Date.now()
  // ps's elapsed time is [[days-]hours:]minutes:seconds. For a process started after ps read the clock,
  // Linux's ps prints a negative time as an unsigned one (441077234-00:18:40, seen on a busy 48-core
  // machine, where three files were stopped "past their ceiling" 150 ms after they started). No
  // process is older than the machine has been up: such a time is a process that has just started.
  const up = uptime()
  return spawnSync("ps", ["-axww", "-o", "pid=,ppid=,pcpu=,etime=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout.split("\n").map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/)).filter(Boolean)
    .map((match) => {
      const seconds = match[4].split(/[-:]/).map(Number).reverse().reduce((total, part, index) => total + part * [1, 60, 3600, 86400][index], 0)
      return { pid: Number(match[1]), ppid: Number(match[2]), cpu: match[3], elapsed: match[4], command: match[5], start: now - (seconds > up ? 0 : seconds) * 1000 }
    })
}

// `pids` and every process under them in `table`.
function processTree(table, pids) {
  const children = table.filter((each) => pids.has(each.ppid) && !pids.has(each.pid)).map((each) => each.pid)
  return children.length ? processTree(table, new Set([...pids, ...children])) : pids
}

// Without the developer tools, /usr/bin/git only offers to install them; after an Xcode update
// whose license nobody accepted yet, it refuses every command.
function appleGit() {
  const tools = spawnSync("xcode-select", ["-p"], { encoding: "utf8" })
  if (tools.status !== 0 || !existsSync(path.join(tools.stdout.trim(), "usr/bin/git"))) return undefined
  const version = spawnSync("/usr/bin/git", ["--version"], { encoding: "utf8" })
  if (version.status !== 0 || !version.stdout.startsWith("git version")) {
    console.error(`/usr/bin/git does not run (${(version.stderr || version.stdout).trim().slice(0, 160)}); tests use the git on PATH.`)
    return undefined
  }
  return "/usr/bin/git"
}

// A process tree that began with an executed script (such as the npm shim) has every start
// assessed, even Apple's binaries, which turns minutes into hours.
function warnSlowStarts() {
  const started = performance.now()
  spawnSync("/bin/echo")
  const cost = Math.round(performance.now() - started)
  if (cost < 100) return
  console.error(`Starting a process takes ${cost} ms here: macOS is checking every process this run starts. Start the tests with node (\`node test/run.js\` or \`node "$(command -v npm)" test\`), or add your terminal app under System Settings > Privacy & Security > Developer Tools.`)
}

// A test is affected when it reaches a changed file (test/affected.js).
function affected(ref, tests) {
  const changed = changedFiles(ref)
  const result = affectedTests(packageDir, changed, tests)
  console.error(`${result.selected.length} of ${tests.length} test files reach the ${changed.length} files changed since ${ref}.`)
  if (result.unreached.length) console.error(`No test reaches: ${result.unreached.map((file) => path.relative(packageDir, file)).join(", ")}`)
  // A changed source file no test reaches fails the run, unless test/untested.txt names it.
  const allowed = readFileSync(path.join(packageDir, "test", "untested.txt"), "utf8").split("\n").map((line) => line.replace(/#.*/, "").trim()).filter(Boolean)
  const untested = result.unreached.map((file) => path.relative(packageDir, file)).filter((file) => file.startsWith(`src${path.sep}`) && !allowed.includes(file))
  if (!untested.length) return result.selected
  console.error(`No test reaches ${untested.join(", ")}: add a test that imports or names ${untested.length === 1 ? "it" : "each"}, or list ${untested.length === 1 ? "it" : "them"} in test/untested.txt with the reason.`)
  process.exit(1)
}

// Committed changes since the merge base, plus staged, unstaged and untracked files.
function changedFiles(ref) {
  const root = git(["rev-parse", "--show-toplevel"]).trim()
  const fork = git(["merge-base", ref, "HEAD"]).trim()
  const names = [...git(["diff", "--name-only", "-z", fork]).split("\0"), ...git(["ls-files", "--others", "--exclude-standard", "--full-name", "-z"]).split("\0")]
  return [...new Set(names.filter(Boolean).map((name) => path.join(root, name)))]
}

function withoutBranches(config) {
  return config && config.split(/^(?=\[)/m).filter((section) => !section.startsWith("[branch ")).join("")
}

function configFile() {
  const result = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: packageDir, encoding: "utf8" })
  const file = result.status === 0 && path.join(result.stdout.trim(), "config")
  return file && existsSync(file) ? file : undefined
}

function git(args) {
  const result = spawnSync("git", args, { cwd: packageDir, encoding: "utf8" })
  if (result.status !== 0) fail(`git ${args.join(" ")} failed: ${result.stderr.trim()}`)
  return result.stdout
}

function fail(message) {
  console.error(message)
  process.exit(2)
}
