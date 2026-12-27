import { spawn } from "node:child_process"
import { access, realpath } from "node:fs/promises"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { commandStarted } from "./memory-guard.js"
import { keyVariables } from "./keys.js"
import { RUN_OUTCOME_VARIABLE } from "./cut-off.js"

// One plain command, optionally after cd FOLDER &&: the only setup plannedSetup reads.
const PLAIN_SETUP = /^\s*(?:cd\s+([\w.@+/-]+)\s*&&\s*)?([\w.@+=/:,-]+(?:[ \t]+[\w.@+=/:,-]+)*)\s*$/
// The package managers whose plain install plannedSetup knows: the flags that name the folder it
// installs in, its install words (yarn alone installs) and the lockfiles its strict form needs.
const MANAGERS = {
  npm: { folders: ["--prefix"], installs: ["ci", "clean-install", "install", "i"], lockfiles: ["package-lock.json", "npm-shrinkwrap.json"] },
  pnpm: { folders: ["--dir", "-C"], installs: ["install", "i"], lockfiles: ["pnpm-lock.yaml"] },
  yarn: { folders: ["--cwd"], installs: ["install", undefined], lockfiles: ["yarn.lock"] },
}

export function validCommandResult(result) {
  return result && typeof result.passed === "boolean"
    && result.completionScope === "foreground-and-original-process-group"
    && ["stdout", "stderr"].every((field) => typeof result[field] === "string" && result[field].length <= 65536)
    && ["timedOut", "aborted", "background", "truncated"].every((field) => typeof result[field] === "boolean")
    && (result.code === null || Number.isInteger(result.code) && result.code >= 0 && result.code <= 255)
    && (result.killedBy === null || typeof result.killedBy === "string") && Number.isSafeInteger(result.elapsedMs) && result.elapsedMs >= 0
    && result.passed === (result.code === 0 && result.killedBy === null && !result.timedOut && !result.aborted && !result.background)
}

// Runs a deliberately configured setup/test shell command, never model-authored
// shell text. Completion covers the foreground shell/original process group,
// not daemonized descendants: setsid/setpgid/double-fork can escape it. Setup
// and tests must finish in the foreground; run services through a separate
// lifecycle manager. This is not an OS containment boundary.
// It owns only this child process group; it never signals native
// harness or inference processes. Commands retain normal OS authority.
// onSpawn(processGroupPID) is told the group the command leads once it has started.
// How long the command's process group may take to empty after its foreground exits.
const LINGER_MS = 1000

// A headless launcher stops the runtime at its wall limit. Detached render and
// test groups cannot receive that signal, and a dying runtime cannot wait for
// the normal abort grace timer. Track only this process's live bounded commands.
const active = new Set()
const endings = ["SIGTERM", "SIGINT", "SIGHUP", "exit"]
function stopActive(signal) {
  active.forEach((group) => group("SIGKILL"))
  // An existing runtime handler owns shutdown. Otherwise restore and deliver
  // the original signal so the launcher still observes the same termination.
  if (typeof signal !== "string" || process.listenerCount(signal) !== 1) return
  process.off(signal, stopActive)
  process.kill(process.pid, signal)
}

function trackHeadless(group) {
  if (process.platform === "win32" || !process.env[RUN_OUTCOME_VARIABLE]) return
  if (!active.size) endings.forEach((event) => process.prependListener(event, stopActive))
  active.add(group)
  return () => {
    active.delete(group)
    if (!active.size) endings.forEach((event) => process.off(event, stopActive))
  }
}

// The command runs without the key variables of registry's providers, nor any other keyVariables names.
export async function runBoundedCommand({ directory, command, deadline, signal, maxOutputBytes = 65536, killDelayMs = 200, env = process.env, allowEnv = [], registry, shell = "/bin/sh" }, { onSpawn } = {}) {
  const notStarted = (cause) => Object.assign(new Error(`Setup/test command did not start: ${cause.message}`, { cause }), { code: "NUREL_COMMAND_NOT_STARTED", started: false })
  try {
    if (typeof command !== "string" || !command.trim() || command.includes("\0") || command.length > 100000
      || typeof shell !== "string" || !shell.startsWith("/") || shell.includes("\0") || shell.length > 500
      || !Number.isSafeInteger(deadline) || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > 1024 * 1024
      || !Number.isSafeInteger(killDelayMs) || killDelayMs < 1 || killDelayMs > 2000
      || !Array.isArray(allowEnv) || allowEnv.length > 64 || allowEnv.some((name) => typeof name !== "string" || !/^[a-zA-Z_]\w*$/.test(name))) throw new Error("Invalid bounded setup/test command")
    signal?.throwIfAborted()
    const canonical = await realpath(directory)
    if (canonical !== directory) throw new Error("Setup/test directory must be canonical")
    if (deadline <= Date.now()) throw new Error("Setup/test deadline exceeded before command launch")
    signal?.throwIfAborted()
  } catch (error) { throw notStarted(error) }
  const started = performance.now()
  const output = { stdout: [], stderr: [], stdoutBytes: 0, stderrBytes: 0, truncated: false }
  const state = { timedOut: false, aborted: false, background: false, closed: false, escalated: false, cleanupError: null, denied: null, observing: false }
  const credentials = new Set(["SSH_AUTH_SOCK", ...await keyVariables(registry, env)])
  let child
  try {
    child = spawn(shell, ["-c", command], { cwd: directory, detached: true, stdio: ["ignore", "pipe", "pipe"],
      env: Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_") && (!credentials.has(key) || allowEnv.includes(key)))) })
  } catch (error) { throw notStarted(error) }
  // The memory guard looks while it runs (src/memory-guard.js).
  if (child.pid) commandStarted()
  let timer
  let escalation
  let launchError
  let settlement
  let rejectSettlement
  let deniedSettlement
  let lingering
  const unknownCleanup = () => Object.assign(new Error(`Setup/test process cleanup is unconfirmed for owned process group ${child.pid}${state.cleanupError ? `: ${state.cleanupError}` : ""}; do not retry until reconciled`), {
    code: "NUREL_COMMAND_CLEANUP_UNKNOWN", processGroupPID: child.pid,
  })
  const group = (name) => {
    if (!child.pid) return false
    try { process.kill(-child.pid, name); return true } catch (error) {
      if (error.code === "ESRCH") return false
      // macOS answers EPERM for a group whose members exited but are not reaped yet, as well as
      // for one it may not signal; settleDenied distinguishes them after foreground exit.
      if (error.code === "EPERM") { state.denied = error.message; return true }
      state.cleanupError = error.message
      return true
    }
  }
  // A denied group either empties within a moment (exited members being reaped) or stays: a
  // live survivor is still stopped, and only a group that stays denied is unknown cleanup.
  const settleDenied = async () => {
    for (const until = Date.now() + 1500; state.denied && Date.now() < until;) {
      await new Promise((resolve) => setTimeout(resolve, 50))
      try { process.kill(-child.pid, 0) } catch (error) {
        if (error.code === "ESRCH") { state.denied = null; return }
        if (error.code === "EPERM") continue
        state.cleanupError = error.message
        return
      }
      state.background = true
      group("SIGKILL")
    }
    if (state.denied) state.cleanupError = state.denied
  }
  // A denied survivor can keep inherited pipes open: reconcile when the denial is seen, at foreground
  // exit or during the grace, instead of waiting for the close event those pipes block.
  const reconcileDenied = () => settleDenied().then(() => {
    if (state.cleanupError) throw unknownCleanup()
    if (state.background && !state.closed) stop()
  })
  // A member that ends a moment after the foreground (a server its test just stopped, a worker being
  // reaped) was not left running: only one still there after LINGER_MS is, and that one is stopped.
  const linger = async () => {
    for (const until = Date.now() + LINGER_MS; Date.now() < until;) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      if (state.timedOut || state.aborted || !group(0)) return
      if (state.denied) return void await (deniedSettlement = reconcileDenied())
    }
    state.background = true
    stop()
  }
  const stop = () => {
    if (escalation || state.escalated) return
    group("SIGTERM")
    escalation = setTimeout(() => { state.escalated = true; group("SIGKILL") }, killDelayMs)
    settlement = setTimeout(() => {
      rejectSettlement(unknownCleanup())
    }, killDelayMs + 2000)
  }
  const abort = () => { state.aborted = true; stop() }
  signal?.addEventListener("abort", abort, { once: true })
  const collect = (channel, chunk) => {
    const remaining = maxOutputBytes - output[`${channel}Bytes`]
    if (remaining > 0) { const selected = chunk.subarray(0, remaining); output[channel].push(selected); output[`${channel}Bytes`] += selected.length }
    if (chunk.length > remaining) output.truncated = true
  }
  child.stdout.on("data", (chunk) => collect("stdout", chunk))
  child.stderr.on("data", (chunk) => collect("stderr", chunk))
  child.on("error", (error) => { launchError = error })
  // Detect survivors in the ORIGINAL group even if they closed their output.
  // Daemonized descendants are outside this observation; passed is foreground
  // exit evidence, never proof that arbitrary descendants have all stopped.
  child.on("exit", () => {
    if (state.timedOut || state.aborted || !group(0)) return
    if (!state.denied) {
      lingering = linger()
      void lingering.catch(rejectSettlement)
      return
    }
    deniedSettlement = reconcileDenied()
    void deniedSettlement.catch(rejectSettlement)
  })
  timer = setTimeout(() => { state.timedOut = true; stop() }, Math.min(2147483647, Math.max(1, deadline - Date.now())))
  if (signal?.aborted) abort()
  const untrack = child.pid > 1 ? trackHeadless(group) : undefined
  try {
    const ended = await new Promise((resolve, reject) => {
      rejectSettlement = reject
      child.once("close", (code, killedBy) => { state.closed = true; resolve({ code, killedBy }) })
      // A thrown observer stays marked, even when it throws undefined: the promise rejects through
      // finally, which joins the owned group before returning that observer's rejection.
      state.observing = true
      if (child.pid) onSpawn?.(child.pid)
      state.observing = false
    })
    await lingering
    clearTimeout(timer)
    // If the shell closed its output before a descendant stopped, still perform
    // escalation before returning. A successful foreground command adds no wait.
    if (escalation && !state.escalated) {
      clearTimeout(escalation)
      group("SIGKILL")
      state.escalated = true
    }
    if (launchError) throw child.pid ? launchError : notStarted(launchError)
    await (deniedSettlement ?? settleDenied())
    if (state.cleanupError) throw unknownCleanup()
    // Sending SIGKILL is not a join: another member can still be exiting when the foreground's
    // pipes close. Only an absent original group confirms this command's completion boundary.
    const until = Date.now() + 1500
    while (!await processGroupGone(child.pid, until)) {
      if (Date.now() >= until) throw unknownCleanup()
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    return { ...ended, completionScope: "foreground-and-original-process-group", passed: ended.code === 0 && !state.timedOut && !state.aborted && !state.background,
      timedOut: state.timedOut, aborted: state.aborted, background: state.background,
      stdout: Buffer.concat(output.stdout).toString("utf8"), stderr: Buffer.concat(output.stderr).toString("utf8"),
      truncated: output.truncated, elapsedMs: Math.round(performance.now() - started) }
  } finally {
    untrack?.()
    clearTimeout(timer)
    clearTimeout(escalation)
    clearTimeout(settlement)
    signal?.removeEventListener("abort", abort)
    if (!state.closed) {
      group("SIGKILL")
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      if (state.observing) {
        const until = Date.now() + 1500
        while (!await processGroupGone(child.pid, until)) {
          if (Date.now() >= until) throw unknownCleanup()
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      }
    }
  }
}

/**
 * Runs a configured setup command (the project's .nurel/testing.json setup, else team.worktreeSetup)
 * in a checkout as plannedSetup applies it there, with run (runBoundedCommand or the machine pool's,
 * called with the input). A skipped setup resolves a passing result that ran nothing; a result's note
 * says what was skipped or run instead. plan is plannedSetup's answer when the caller has it already.
 */
export async function runSetup(run, input, plan) {
  const planned = plan ?? await plannedSetup(input.directory, input.command)
  if (planned.skip) return { passed: true, code: 0, killedBy: null, timedOut: false, aborted: false, background: false, truncated: false,
    stdout: "", stderr: "", elapsedMs: 0, completionScope: "foreground-and-original-process-group", note: planned.skip }
  const result = await run({ ...input, command: planned.command })
  return planned.note && result && typeof result === "object" ? { ...result, note: planned.note } : result
}

/**
 * How a setup command applies in the checkout `directory`: { command } as given, { command, note }
 * when it runs in another form, or { skip } with the note that says why it does not run.
 * A setup is written for the project it came from (npm --prefix web ci), and meets checkouts without
 * its target: a fresh project, or one whose scaffold task has not written the manifest yet, where
 * every task failed before its coder ran. The plain npm, pnpm, yarn and pip installs are skipped when
 * the manifest or requirements file they install from is missing; npm ci without a lockfile runs npm
 * install without writing one (a new lockfile is an extra file a review checkout refuses), and a
 * frozen pnpm or yarn install without its lockfile runs unfrozen. Anything else runs as given.
 */
export async function plannedSetup(directory, command) {
  const found = typeof command === "string" ? PLAIN_SETUP.exec(command) : null
  if (!found) return { command }
  const folder = found[1] ?? "."
  const words = found[2].split(/[ \t]+/)
  const has = (name) => access(path.resolve(directory, folder, name)).then(() => true, () => false)
  const skip = (name) => ({ skip: `The setup \`${command.trim()}\` was skipped: this checkout has no ${path.join(folder, name)}.` })
  if (found[1] && !await has(".")) return skip(".")
  const pip = ["pip", "pip3"].includes(words[0]) ? words
    : ["python", "python3"].includes(words[0]) && words[1] === "-m" && ["pip", "pip3"].includes(words[2]) ? words.slice(2) : undefined
  if (pip) {
    const args = commandArgs(pip, ["-r", "--requirement", "-e", "--editable"])
    if (args.positional[0]?.word !== "install") return { command }
    const requirements = args.values.filter((item) => ["-r", "--requirement"].includes(item.flag)).map((item) => item.value)
    const projects = [...args.values.filter((item) => ["-e", "--editable"].includes(item.flag)).map((item) => item.value), ...args.positional.slice(1).map((item) => item.word)]
      .filter((name) => /^\.{1,2}(?:\/|$)/.test(name))
    const absent = await firstMissing(requirements, has)
    if (absent) return skip(absent)
    const unbuildable = await firstMissing(projects, async (project) => (await Promise.all(["pyproject.toml", "setup.py", "setup.cfg"].map((name) => has(path.join(project, name))))).some(Boolean))
    return unbuildable ? skip(path.join(unbuildable, "pyproject.toml")) : { command }
  }
  const manager = Object.hasOwn(MANAGERS, words[0]) ? MANAGERS[words[0]] : undefined
  if (!manager) return { command }
  const args = commandArgs(words, manager.folders)
  const [install, ...packages] = args.positional
  // Installing named packages needs no manifest; only a plain install reads one.
  if (!manager.installs.includes(install?.word) || packages.length) return { command }
  const target = args.values.find((item) => manager.folders.includes(item.flag))?.value ?? "."
  if (!await has(path.join(target, "package.json"))) return skip(path.join(target, "package.json"))
  const strict = words[0] === "npm" ? ["ci", "clean-install"].includes(install.word) ? install.index : -1
    : words.findIndex((word) => ["--frozen-lockfile", "--immutable"].includes(word))
  if (strict < 0 || (await Promise.all(manager.lockfiles.map((name) => has(path.join(target, name))))).some(Boolean)) return { command }
  const line = words.toSpliced(strict, 1, ...words[0] === "npm" ? ["install", "--no-package-lock"] : []).join(" ")
  const next = found[1] ? `cd ${found[1]} && ${line}` : line
  return { command: next, note: `The setup ran \`${next}\` in place of \`${command.trim()}\`: this checkout has no ${path.join(folder, target, manager.lockfiles[0])}.` }
}

// A command's positional words, each with its index in words, and the values of the given flags,
// written --flag value or --flag=value. Other flags take no value here.
function commandArgs(words, valued) {
  return words.slice(1).reduce((args, word, offset) => {
    if (args.pending) return { ...args, pending: undefined, values: [...args.values, { flag: args.pending, value: word }] }
    const [flag, value] = word.split(/=(.*)/s)
    if (valued.includes(flag)) return value === undefined ? { ...args, pending: flag } : { ...args, values: [...args.values, { flag, value }] }
    return word.startsWith("-") ? args : { ...args, positional: [...args.positional, { word, index: offset + 1 }] }
  }, { positional: [], values: [], pending: undefined })
}

async function firstMissing(names, present) {
  const found = await Promise.all(names.map(present))
  return names.find((_, index) => !found[index])
}

// Whether the process group a command led (runBoundedCommand starts each command as its group's
// leader) has no member left, judged as settleDenied judges it: only ESRCH proves the group empty;
// EPERM, which macOS also answers for members that exited but are not reaped yet, is asked again
// for a moment; a group that answers, or stays denied, may still be running.
export async function processGroupGone(pid, until = Date.now() + 1500) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  const code = (() => { try { process.kill(-pid, 0) } catch (error) { return error.code } })()
  if (code !== "EPERM" || Date.now() >= until) return code === "ESRCH"
  await new Promise((resolve) => setTimeout(resolve, 50))
  return processGroupGone(pid, until)
}
