#!/usr/bin/env node
import { spawn } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"

// An older Node.js (one the launcher found on PATH once setup's was gone) is refused in plain words
// before NurelCode's own modules load, which it may not even parse.
if (Number(process.versions.node.split(".")[0]) < 22) {
  process.stderr.write(`NurelCode needs Node.js 22 or newer; this is Node.js ${process.versions.node} (${process.execPath}). Run ./install in ${fileURLToPath(new URL("../../..", import.meta.url))} to set it up.\n`)
  process.exit(1)
}
const refusal = (await import("./supported-platform.js")).platformRefusal()
if (refusal) {
  process.stderr.write(`${refusal}\n`)
  process.exit(1)
}
const { REMOVED_VARIABLE, removedNotice, safeNodeOptions } = await import("./node-options.js")
const { exitCode, forwardSignals } = await import("./signals.js")

// Listed as nurelcode, not node, in ps and top.
process.title = "nurelcode"

// NODE_OPTIONS flags that break Node's fetch go, for this process's children too. bin/nurelcode
// removes them before Node starts; a start without it (the installed shortcut, node entry.js) had
// them in effect here as well, so it starts again without them.
const flags = safeNodeOptions(process.env.NODE_OPTIONS)
if (flags.removed.length) {
  process.stderr.write(`${removedNotice(flags.removed)}\n`)
  process.env[REMOVED_VARIABLE] = flags.removed.join(" ")
  delete process.env.NODE_OPTIONS
  if (flags.value !== undefined) process.env.NODE_OPTIONS = flags.value
}
if (flags.removed.length && typeof WebAssembly === "undefined") process.exit(await new Promise((resolve) => {
  const child = spawn(process.execPath, [...process.execArgv.filter((arg) => !safeNodeOptions(arg).removed.length), ...process.argv.slice(1)], { stdio: "inherit" })
  const unforward = forwardSignals(child)
  child.once("error", (error) => { unforward(); process.stderr.write(`Cannot start NurelCode again: ${error.message}\n`); resolve(1) })
  child.once("exit", (code, signal) => { unforward(); resolve(exitCode(code, signal)) })
}))

// The CLI finds the registry every project shares and keeps the caller's folder as the project.
const args = process.argv.slice(2)
const command = args.length ? args[0] === "help" ? ["--help", ...args.slice(1)] : args : ["run"]
// The runtime is resolved by the CLI itself (runtimeExecutable), so every command agrees.
// Keep the original process.argv for the CLI's restarts from the UI. Only its
// normalized dispatch arguments differ; no intermediate Node process is needed.
// A launch of the terminal UI in a terminal shows NurelCode's loading screen before the CLI's modules
// load (src/launch-screen.js), and the CLI takes it over: a host attach or the launch's own runtime
// starts on it. A host's own launch (src/host.js HOST_VARIABLE) has no terminal of its own.
const screen = process.stdin.isTTY && process.stdout.isTTY && process.env.TERM !== "dumb" && !process.env.NURELCODE_HOST_RECORD
  ? await import("./launch-screen.js").then((module) => {
    const launch = module.plainLaunch(command)
    return launch && module.launchScreen({ sessionID: launch.session, workspace: path.resolve(launch.workspace ?? process.cwd()) })
  }).catch(() => undefined) : undefined
const { endOnUnhandled } = await import("./unhandled.js")
endOnUnhandled(() => screen?.release())
const { main } = await import("./cli.js")
await main(command, { screen })
  .catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = error.exitCode ?? 1 })
