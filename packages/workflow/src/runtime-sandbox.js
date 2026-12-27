import { existsSync } from "node:fs"
import { chmod, constants, lstat, mkdtemp, mkdir, open, readFile, realpath, readdir, rm, stat, writeFile, copyFile, symlink } from "node:fs/promises"
import http from "node:http"
import { tmpdir, homedir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { CAPABILITIES, RIPGREP, RUNTIME, cli, pluginModules, runtimeEnv, runtimeFolders, runtimePackages, runtimeProfile, useRuntime } from "./engine/index.js"
import { privateEnvironment } from "./privacy.js"
import { xdgFolders } from "./folders.js"
import { sandboxRipgrep } from "./ripgrep.js"
import { createProcessAudit } from "./runtime-topology.js"
import { processStarted } from "./processes.js"
import { LAUNCHER_VARIABLE } from "./signals.js"

// A private sandbox for runtime processes: the native tests and `nurelcode runtime verify` run the
// runtime here with HOME and XDG folders of their own, seeded so nothing is installed from npm.

// The node_modules folders beside the runtime a fixture runs (a candidate installed from npm into a
// folder of its own brings its plugin API there), and the verified pinned rg fixtures seed, found
// once per process (seedRipgrep).
// owner: this process as a launcher ("pid:start", LAUNCHER_VARIABLE), and pruned: the sweep of kept
// workspaces, each once per process (withRuntimeFixture).
const fixtureRuntime = { modules: [], ripgrep: undefined, owner: undefined, pruned: undefined }
// How long a kept workspace (keep, or a failure's) and a failure's evidence stay: nothing else
// removes them from the temporary folder, where hundreds had piled up.
const KEPT_MS = 3 * 24 * 3600000

// 1.4.3 installs config-directory dependencies before it loads plugins. Seed
// both locations and their lock entries so isolated tests never need npm/network.
// `version` is the plugin API's: the version of the runtime the fixture runs, else the pinned one.
// `folders`, under `directory`, are the ones seeded: a fixture's own layout by default.
export async function seedRuntimePlugins(directory, candidates, version = CAPABILITIES.version ?? RUNTIME.version, folders = ["config/opencode", path.join("project", RUNTIME.projectFolder)]) {
  const root = fileURLToPath(new URL("../../../", import.meta.url))
  const users = runtimeFolders({ HOME: homedir(), ...process.env })
  const modules = await pluginModules(candidates ?? [...fixtureRuntime.modules,
    path.join(homedir(), ".opencode/node_modules"), path.join(root, ".nurel/runtime/node_modules"), path.join(root, "node_modules"),
    ...[users.config.own, users.config.shared, users.cache.shared].map((folder) => path.join(folder, "node_modules")),
  ], version)
  if (!modules) throw new Error(`Installed ${runtimePackages(version).pluginPackage}@${version} is required for native fixtures; run setup first`)
  const dependencies = { [runtimePackages(version).pluginPackage]: version }
  for (const folder of folders) {
    const target = path.join(directory, folder)
    await mkdir(target, { recursive: true })
    await symlink(modules, path.join(target, "node_modules"), "dir")
    await writeFile(path.join(target, "package.json"), JSON.stringify({ dependencies }))
    await writeFile(path.join(target, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies } } }))
  }
}

// Own only this test's children and workspace. Keep evidence on assertion failures
// as well as hangs: successful process exit does not imply a successful fixture. A server
// child runs until its `stop` signal aborts: SIGTERM, then SIGKILL after a grace period; that
// stop is its expected end, so the run resolves with how it exited once it is reaped. A record
// is `forced` when the fixture ended its child any other way, or killed a stopped server. A child
// run with `anyExit` resolves with whatever code it exits with. `runtime` must report `version`
// (by default, a version NurelCode has a profile for; null accepts any), and the work runs on
// that runtime's profile. `keep` keeps the workspace of a successful run too.
// A run may opt into cleanupMs of SIGTERM grace on cancellation/deadline so a
// terminal helper can reap its own process group before the final SIGKILL.
// POSIX children own a new group, stopped and joined before run returns; daemonized descendants
// outside that group are not covered. onSpawn synchronously observes the direct handle and group
// before waiting. Windows retains its direct-child cleanup.
// stdout: "file" captures through a private regular file: some runtimes exit
// before their large debug-config writes to a pipe finish. onStdout sees each piped chunk as it
// arrives, for a child that announces something while it runs.
// Every child finds the pinned rg in its runtime's cache folders (seedRipgrep), as a launch after
// setup does. Unless `internet`, every child's requests beyond loopback go to a proxy that refuses
// them (networkGuard), and the fixture fails naming where they went: a live runtime test must not
// need the internet.
export async function withRuntimeFixture({ name, timeout = 30000, signal, runtime, version, keep = false, topology = false, internet = false, onSpawn }, work) {
  // A fixture's git runs in its own temporary repository. Under git bisect run (or a hook) GIT_DIR names
  // the caller's checkout instead, and every git here, the test's own and its children's, would act on
  // that: on 2026-11-07 a bisect run straight through node --test committed to its worktree thousands
  // of times, never ended and set core.bare=true in the shared config. So they go, for this process too.
  for (const key of REPOSITORY_GIT) delete process.env[key]
  await (fixtureRuntime.pruned ??= pruneKept(Date.now() - KEPT_MS))
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-native-")))
  const guard = internet ? undefined : await networkGuard()
  const deadline = performance.now() + timeout - 5000
  const runs = []
  const audit = topology ? createProcessAudit(directory) : undefined
  const run = async (command, args, options, { name: label = "runtime", timeout: limit = 20000, stop, anyExit = false, cleanupMs = 0, stdout = "pipe", terminal = false, onStdout } = {}) => {
    if (!Number.isSafeInteger(cleanupMs) || cleanupMs < 0 || cleanupMs > 10000) throw new Error("Child cleanup grace must be between 0 and 10000 ms")
    if (!["pipe", "file"].includes(stdout)) throw new Error("Child stdout capture must be pipe or file")
    const duration = Math.min(limit, deadline - performance.now())
    if (duration <= 0) throw new Error("Runtime fixture has no remaining child deadline")
    // Every child is started as a runtime is: a runtime finds its project through PWD, and nothing is
    // shared, updated, fetched or installed behind the test's back (privateEnvironment), unless its
    // own variables say otherwise.
    const started = options.cwd === undefined ? options.env : runtimeEnv({ ...privateEnvironment({}), ...options.env ?? process.env }, { cwd: options.cwd })
    const guarded = { ...started ?? process.env, ...guard?.env }
    // The child is detached: a runtime among them ends with this process as with its launcher
    // (src/launcher-plugin.js), a test killed outright too, instead of serving on for weeks. Any
    // launcher the child was given stays last, the one its services name (src/services-plugin.js).
    const owner = await (fixtureRuntime.owner ??= processStarted(process.pid).then((start) => start === undefined ? "" : `${process.pid}:${start}`))
    const env = { ...guarded, [LAUNCHER_VARIABLE]: [owner, guarded[LAUNCHER_VARIABLE]].filter(Boolean).join(" ") }
    await seedRipgrep(env ?? process.env, directory)
    const record = { name: label, command, args, timeout: duration, cleanupMs, terminal, stdout: [], stderr: [],
      ...(stdout === "file" ? { stdoutFile: path.join(directory, `child-${runs.length}.stdout`) } : {}) }
    runs.push(record)
    const output = record.stdoutFile ? await open(record.stdoutFile, "wx", 0o600) : undefined
    const child = spawn(command, args, { ...options, env, detached: process.platform !== "win32", stdio: ["ignore", output?.fd ?? "pipe", "pipe"] })
    record.pid = child.pid
    if (process.platform !== "win32") record.group = child.pid
    audit?.track(child, record)
    child.stdout?.on("data", (chunk) => {
      record.stdout.push(chunk)
      onStdout?.(chunk)
    })
    child.stderr.on("data", (chunk) => record.stderr.push(chunk))
    // Whether the process ended before anyone stopped it, from its exit rather than its pipes, which a
    // child of it may hold open past its stop.
    child.once("exit", () => { record.exitedFirst = !record.terminated })
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("close", (code, exitSignal) => { Object.assign(record, { code, signal: exitSignal }); resolve(code) })
    })
    let grace
    // Opted-in PTY helpers need time to reap their own process group before the
    // helper is killed. Other child runs retain their immediate hard stop.
    const abort = () => {
      record.terminated = true
      record.forced = true
      record.groupKillAt = Date.now() + cleanupMs
      signalChild(child, record, cleanupMs ? "SIGTERM" : "SIGKILL")
      if (cleanupMs && grace === undefined) grace = setTimeout(() => signalChild(child, record, "SIGKILL"), cleanupMs)
    }
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
    const halt = () => {
      record.terminated = true
      record.stopped = true
      record.groupKillAt = Date.now() + 10000
      signalChild(child, record, "SIGTERM")
      grace = setTimeout(() => {
        record.forced = true
        signalChild(child, record, "SIGKILL")
      }, 10000)
    }
    stop?.addEventListener("abort", halt, { once: true })
    if (stop?.aborted) halt()
    let timer
    let failure
    try {
      onSpawn?.(child, { name: label, group: record.group })
      const code = await Promise.race([closed, new Promise((_, reject) => {
        timer = setTimeout(() => { record.timedOut = true; reject(new Error(`${label} exceeded its ${Math.round(duration)} ms deadline`)) }, duration)
      })])
      if (record.stdoutFile) record.stdout = [await readFile(record.stdoutFile)]
      if (terminal) audit?.terminal(label, Buffer.concat(record.stderr).toString())
      if (code !== 0 && !record.stopped && !anyExit) throw new Error(`${label} exited ${code} (${record.signal ?? "no signal"}): ${Buffer.concat(record.stderr).toString()}`)
      return { stdout: Buffer.concat(record.stdout).toString(), stderr: Buffer.concat(record.stderr).toString(), pid: child.pid, code, signal: record.signal, exitedFirst: record.exitedFirst }
    } catch (error) {
      failure = error
      record.error = described(error)
      throw error
    } finally {
      clearTimeout(timer)
      clearTimeout(grace)
      grace = undefined
      signal?.removeEventListener("abort", abort)
      stop?.removeEventListener("abort", halt)
      if (child.exitCode === null && child.signalCode === null) {
        abort()
        // A descendant retaining a pipe must not turn the deadline into another hang.
        let reap
        await Promise.race([closed.catch(() => {}), new Promise((resolve) => { reap = setTimeout(resolve, cleanupMs + 1000) })])
        clearTimeout(reap)
        clearTimeout(grace)
      }
      // Once the child is reaped or given up on, a descendant still holding its inherited pipes must
      // not hold this process too; what they carried so far is kept.
      child.stdout?.destroy()
      child.stderr.destroy()
      try { await cleanupChild(child, record) }
      catch (error) {
        if (record.error === undefined) throw error
        throw withDiagnostics(failure, `\n${described(error)}`, { cleanupCode: error.code })
      }
      finally {
        await output?.close()
        if (record.stdoutFile) record.stdout = [await readFile(record.stdoutFile)]
      }
    }
  }
  const previous = CAPABILITIES.version
  try {
    if (runtime) {
      // Even --version starts the runtime's logging into its data folder: asked here, in a home of its own.
      const reported = (await run(runtime, cli.version(), { cwd: directory, env: sandboxEnvironment(path.join(directory, "version-home")) }, { name: "version", timeout: 15000 })).stdout.trim()
      const accepted = version === null || (version === undefined ? runtimeProfile(reported).known : runtimeProfile(reported).version === version)
      if (!accepted) throw new Error(`Native fixtures require ${version ? `runtime ${version}` : "a runtime version NurelCode has a profile for"}; got ${reported}`)
      useRuntime(reported)
      fixtureRuntime.modules = ancestors(await realpath(runtime)).map((folder) => path.basename(folder) === "node_modules" ? folder : path.join(folder, "node_modules"))
    }
    const result = await work({ directory, run, topology: audit })
    if (guard?.outside.length) throw Object.assign(new Error(guard.reached()), { code: OUTSIDE })
    if (!keep && (!audit || (await audit.finish()).ok)) await rm(directory, { recursive: true, force: true })
    return result
  } catch (error) {
    const capture = await preserveFailure(directory, name, runs, error).then((evidence) => ({ evidence, note: "" }),
      (failure) => ({ evidence: directory, note: `\nDiagnostic capture failed: ${described(failure)}` }))
    // A failure of its own may come from a request the guard refused.
    const reached = guard?.outside.length && error?.code !== OUTSIDE ? `\n${guard.reached()}` : ""
    throw withDiagnostics(error, `${reached}${capture.note}\nRuntime diagnostics: ${capture.evidence}\nKept workspace: ${directory}`, { diagnostics: capture.evidence, workspace: directory })
  } finally {
    await audit?.finish()
    await guard?.close()
    if (runtime) useRuntime(previous)
  }
}

// Where failure evidence is kept: a folder of this user's own in the temporary folder.
const failuresFolder = () => path.join(tmpdir(), `nurel-runtime-failures-${process.getuid()}`)

// Removes the fixtures' workspaces (nurel-native-*) and failure evidence in the temporary folder last
// changed before `before`. A folder that cannot be read or removed stays.
async function pruneKept(before) {
  const failures = failuresFolder()
  const candidates = [
    ...(await readdir(tmpdir()).catch(() => [])).filter((name) => name.startsWith("nurel-native-")).map((name) => path.join(tmpdir(), name)),
    ...(await readdir(failures).catch(() => [])).map((name) => path.join(failures, name)),
  ]
  await Promise.all(candidates.map(async (folder) => {
    const info = await stat(folder).catch(() => undefined)
    if (info && info.mtimeMs < before) await rm(folder, { recursive: true, force: true }).catch(() => {})
  }))
}

// The variables that point git at a repository other than the one its working folder is in.
const REPOSITORY_GIT = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX"]

// The host a proxied request names: an absolute URL, or host:port for a tunnel.
const hostOf = (target) => target.includes("://") && URL.canParse(target) ? new URL(target).hostname : target.replace(/:\d+$/, "")

// The code of the failure a fixture ends with when a child reached beyond loopback.
const OUTSIDE = "NUREL_FIXTURE_OUTSIDE"
// What the guard leaves alone: the fixture's own servers, all on loopback.
const LOOPBACK = "127.0.0.1,localhost,::1"

// A local proxy that refuses every request and records where it went, and the variables that send
// a child's requests there, except to loopback. The runtime's fetch (Bun's) honours them, and resets
// a tunnel the proxy refuses at once, so a request that would need the internet fails fast instead
// of waiting on it (release 147's gate stalled 20 s on the runtime downloading ripgrep).
async function networkGuard() {
  const outside = []
  // A name under .invalid never resolves (RFC 6761): a fixture's placeholder destination can't reach
  // the internet, so it is refused like the rest without counting as a request beyond loopback.
  const note = (target) => {
    if (!/\.invalid$/i.test(hostOf(target))) outside.push(target)
  }
  const proxy = http.createServer((request, response) => {
    note(request.url)
    response.writeHead(502).end()
  })
  proxy.on("connect", (request, socket) => {
    note(request.url)
    socket.on("error", () => {}).end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
  })
  await new Promise((resolve, reject) => proxy.once("error", reject).listen(0, "127.0.0.1", resolve))
  const url = `http://127.0.0.1:${proxy.address().port}`
  return {
    outside,
    env: { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NO_PROXY: LOOPBACK, no_proxy: LOOPBACK },
    reached: () => `A child of the fixture reached beyond its loopback servers, which a live runtime test must not need: ${[...new Set(outside)].join(", ")}`,
    close: () => new Promise((resolve) => {
      proxy.closeAllConnections()
      proxy.close(() => resolve())
    }),
  }
}

// The pinned rg (src/ripgrep.js) in the cache folders a child's runtime looks in: the shared one,
// where a runtime started directly looks and which a launcher's data move carries to NurelCode's
// own, and NurelCode's own once that is the active one. Only folders inside the fixture; none when
// no verified copy can be had (the runtime then downloads one, which the guard refuses and names).
async function seedRipgrep(env, directory) {
  const folders = runtimeFolders(env)
  const files = (folders ? [folders.cache.shared, ...folders.cache.active === folders.cache.own ? [folders.cache.own] : []] : [])
    .map((folder) => path.join(folder, RIPGREP.folder, RIPGREP.binary)).filter((file) => file.startsWith(`${directory}${path.sep}`) && !existsSync(file))
  if (!files.length) return
  const source = await (fixtureRuntime.ripgrep ??= sandboxRipgrep())
  if (!source) return
  for (const file of files) {
    await mkdir(path.dirname(file), { recursive: true })
    await copyFile(source, file, constants.COPYFILE_FICLONE)
    await chmod(file, 0o755)
  }
}

// Only this spawned child's original group is authority to signal. ESRCH revokes that authority;
// subsequent cleanup cannot signal the same number after the kernel has reused it.
function signalChild(child, record, signal) {
  if (!record.group) return child.kill(signal)
  if (record.groupGone) return false
  try {
    if (signal === "SIGKILL") record.groupKillSent = true
    return process.kill(-record.group, signal)
  } catch (error) {
    if (error.code === "ESRCH") record.groupGone = true
    if (error.code !== "ESRCH") record.cleanupError = described(error)
    return false
  }
}

// A foreground exit alone does not stop its children. Keep the existing requested grace, kill the
// remaining original group, then require kernel-confirmed absence; uncertainty never becomes green.
async function cleanupChild(child, record) {
  if (!record.group || record.groupGone) return
  const deadline = Math.max(Date.now(), record.groupKillAt ?? 0) + 1500
  while (!record.groupGone) {
    try { process.kill(-record.group, 0) }
    catch (error) {
      if (error.code === "ESRCH") { record.groupGone = true; return }
      record.cleanupError = described(error)
    }
    if (record.groupKillAt === undefined) record.groupKillAt = Date.now()
    if (!record.groupKillSent && Date.now() >= record.groupKillAt) {
      record.forced = true
      signalChild(child, record, "SIGKILL")
    }
    if (record.groupGone) return
    if (Date.now() >= deadline) {
      const error = new Error([record.error, `Runtime child group ${record.group} has not stopped; cleanup is unknown${record.cleanupError ? `: ${record.cleanupError}` : ""}`].filter(Boolean).join("; "))
      error.code = "NUREL_RUNTIME_CLEANUP_UNKNOWN"
      throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

// An environment whose runtime reads and writes only below `home`: HOME and every XDG folder there,
// nothing of the caller's own runtime session or settings.
export function sandboxEnvironment(home) {
  const bases = xdgFolders({ HOME: home })
  return { ...privateEnvironment({}), PATH: process.env.PATH, LANG: process.env.LANG ?? "en_US.UTF-8", TERM: "xterm-256color",
    HOME: home, XDG_CONFIG_HOME: bases.config, XDG_DATA_HOME: bases.data, XDG_STATE_HOME: bases.state, XDG_CACHE_HOME: bases.cache }
}

// A file's folder and every folder above it, nearest first.
export function ancestors(file) {
  const parts = path.dirname(file).split(path.sep)
  return parts.map((_, index) => parts.slice(0, parts.length - index).join(path.sep) || path.sep)
}

// The failure a fixture throws, with where its diagnostics and workspace were kept: the thrown error
// itself where it takes them, else a new error whose cause is the thrown value, so the original and its
// stack stay in view. A frozen error, a DOMException (its message has only a getter) and a thrown value
// that is no object take none.
function withDiagnostics(error, note, fields) {
  if (Object(error) === error && Object.isExtensible(error) && Reflect.set(error, "message", `${described(error)}${note}`)) return Object.assign(error, fields)
  return Object.assign(new Error(`${described(error)}${note}`, { cause: error }), fields)
}

// A thrown value in words: an error's message, any other object's tag, anything else as a string.
const described = (value) => typeof value?.message === "string" ? value.message : Object(value) === value ? Object.prototype.toString.call(value) : String(value)

// Diagnostic capture has its own failure boundary so disk/log races never hide
// the original assertion or deadline; the isolated workspace is always kept.
async function preserveFailure(directory, name, runs, error) {
  // The evidence holds prompts and logs: a folder of this user's own that only they can open (on Linux
  // the temporary folder is shared, and a folder another user made first would be theirs), files 0600.
  const parent = failuresFolder()
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const owned = await lstat(parent)
  if (!owned.isDirectory() || owned.uid !== process.getuid() || owned.mode & 0o077) throw new Error(`${parent} is not a folder of this user's own that only they can open (0700); remove it to keep runtime failure evidence`)
  const slug = name.replace(/[^a-zA-Z0-9-]+/g, "-").slice(0, 65)
  const evidence = await mkdtemp(path.join(parent, `${slug}-${Date.now()}-`))
  await writeFile(path.join(evidence, "failure.json"), JSON.stringify({ name, directory, error: error?.stack ?? described(error) }, null, 2), { mode: 0o600 })
  for (const [index, record] of runs.entries()) {
    const prefix = `${index}-${record.name.replace(/[^a-zA-Z0-9-]+/g, "-")}`
    await writeFile(path.join(evidence, `${prefix}.stdout.log`), Buffer.concat(record.stdout), { mode: 0o600 })
    await writeFile(path.join(evidence, `${prefix}.stderr.log`), Buffer.concat(record.stderr), { mode: 0o600 })
    await writeFile(path.join(evidence, `${prefix}.json`), JSON.stringify({ ...record, stdout: undefined, stderr: undefined }, null, 2), { mode: 0o600 })
  }
  for (const file of await readdir(directory))
    if (/^requests\.jsonl(?:\.params)?$/.test(file)) {
      await copyFile(path.join(directory, file), path.join(evidence, file))
      await chmod(path.join(evidence, file), 0o600)
    }
  // A fixture's runtime keeps its data in data/: in NurelCode's own folder there, or the shared one (runtimeFolders).
  const logs = path.join(runtimeFolders({ HOME: directory, XDG_DATA_HOME: path.join(directory, "data") }).data.active, "log")
  const entries = await Promise.all((await readdir(logs).catch(() => [])).map(async (file) => ({ file, modified: (await stat(path.join(logs, file))).mtimeMs })))
  const newest = entries.sort((a, b) => b.modified - a.modified)[0]
  if (newest) await writeFile(path.join(evidence, "opencode.log.tail"), (await readFile(path.join(logs, newest.file))).subarray(-65536), { mode: 0o600 })
  return evidence
}
