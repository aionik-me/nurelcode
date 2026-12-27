import net from "node:net"
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { copyFileSync, existsSync, fstatSync, statSync, truncateSync } from "node:fs"
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { isatty } from "node:tty"
import { FILE_LIMIT, peer } from "./companion.js"
import { companionProvider, fakeForwards, macDirectory, serveCompanion } from "./companion-server.js"
import { exitCode, forwardSignals } from "./signals.js"
import { controlSocketPath } from "./socket-path.js"
import { RENDEZVOUS_SH, nurelFolders } from "./folders.js"
import { DIAGNOSIS, ENDS, duration, endedHow, lastWords, readDiagnosis, reconnecting, runLog, terminalKeeper } from "./ssh-session.js"

// The Mac's side of the companion (src/companion.js): nurelcode ssh connects to a machine with the
// companion riding along, nurelcode remote does and resumes a NurelCode session hosted there
// (src/host.js), nurelcode send hands files to NurelCode there, and nurelcode companion
// serves it for plain ssh, riding along on the connections ssh shares for the hosts nurelcode
// companion install named (src/companion-install.js, the only command that edits a setting).

/**
 * The name plain ssh gives the connection it shares with the companion, in ~/.ssh: the block nurelcode
 * companion install adds sets ControlPath ~/.ssh/nurelcode-%C there. ssh ends at once when the folder
 * of a ControlPath is missing or the path passes 104 bytes, and ~/.ssh exists wherever its config does.
 */
export const SHARED_PREFIX = "nurelcode-"
const SHARED = /^nurelcode-[0-9a-f]{40}$/
// What ssh is told to reach when it only talks to a shared connection: a name that never resolves, with
// no config read, so a connection that ended under it reaches nothing else.
const NOWHERE = "nurelcode-companion.invalid"

// ssh's options that take a value, and those that would take the connection away from the companion.
const VALUED = new Set("BbcDEeFIiJLlmOoPpQRSWw")
const REFUSED = {
  f: "nurelcode ssh stays in the foreground with ssh (no -f): the companion ends with it",
  M: "nurelcode ssh shares the connection itself (no -M or -S)",
  S: "nurelcode ssh shares the connection itself (no -M or -S)",
  O: "nurelcode ssh does not control another connection (no -O)",
  W: "nurelcode ssh needs a session, not -W",
}

/**
 * Runs ssh, remote, send or companion with their own arguments (args[0] names which).
 */
export async function companionCommand(args) {
  const { commandHelp } = await import("./help.js")
  const setup = args[0] === "companion" && ["install", "uninstall", "status"].includes(args[1])
  if (["-h", "--help", "help"].includes(args[setup ? 2 : 1]) || (args[0] !== "companion" && args.length === 1)) return void process.stdout.write(commandHelp([args[0]]))
  // A terminal that went away (its window closed) fails each write to it: a run still ends as it
  // should, logged, its ssh and companion ended, rather than dying at the next word it passes on.
  process.stdout.on("error", () => {})
  process.stderr.on("error", () => {})
  if (args[0] === "ssh") return sshCommand(args.slice(1))
  if (args[0] === "remote") return remoteCommand(args.slice(1))
  if (args[0] === "send") return sendCommand(args.slice(1))
  if (!setup) return serveCommand(args.slice(1))
  const { installCompanion, uninstallCompanion, companionStatus } = await import("./companion-install.js")
  if (args[1] === "install") return installCompanion(args.slice(2))
  if (args[1] === "uninstall") return uninstallCompanion(args.slice(2))
  return companionStatus(args.slice(2))
}

/**
 * ssh's arguments apart: { options, destination, command }, refusing what would take the
 * connection away from the companion (REFUSED).
 */
export function splitSsh(args, index = 0, options = []) {
  const arg = args[index]
  if (arg === undefined) return { options, destination: undefined, command: [] }
  // ssh reads a destination that starts with - as an option (-oProxyCommand=… runs a command).
  if (arg === "-" || arg === "--" && args[index + 1]?.startsWith("-")) throw new Error("An ssh destination never starts with -")
  if (arg === "--") return { options, destination: args[index + 1], command: args.slice(index + 2) }
  if (!arg.startsWith("-")) return { options, destination: arg, command: args.slice(index + 1) }
  const flags = arg.slice(1)
  const valued = [...flags].findIndex((flag) => VALUED.has(flag))
  const refused = [...valued < 0 ? flags : flags.slice(0, valued + 1)].find((flag) => REFUSED[flag])
  if (refused) throw new Error(REFUSED[refused])
  if (valued < 0 || valued < flags.length - 1) return splitSsh(args, index + 1, [...options, arg])
  if (args[index + 1] === undefined) throw new Error(`ssh's -${flags[valued]} needs a value`)
  return splitSsh(args, index + 2, [...options, arg, args[index + 1]])
}

/**
 * splitSsh as OpenSSH reads its arguments: options after HOST, up to the command, are options too
 * (ssh HOST -f goes to the background), so they are checked the same way; not after a -- before HOST.
 */
export function sshParts(args) {
  const split = splitSsh(args)
  if (args[split.options.length] === "--" || !split.command[0]?.startsWith("-") || split.command[0] === "-") return split
  if (split.command[0] === "--") return { ...split, command: split.command.slice(1) }
  const trailing = splitSsh(split.command)
  return { options: [...split.options, ...trailing.options], destination: split.destination, command: trailing.destination === undefined ? [] : [trailing.destination, ...trailing.command] }
}

/**
 * nurelcode ssh [--remote-dir DIR] [--reconnect] [ssh options] HOST [command]: the companion listens
 * on a socket in this Mac's companion folder while ssh runs, sharing its connection (a ControlMaster of
 * its own there). Once ssh has signed in, the companion asks that connection for the remote companion
 * folder (made 0700; --remote-dir names another) and forwards a socket of its own name there, which
 * NurelCode finds; a fixed name would fail, since sshd leaves a socket behind when the connection
 * ends and binds no new one over it. ssh owns the terminal: nothing is printed while it runs; what
 * went wrong, and once per host how plain ssh carries the companion too, follow when it ends.
 * ssh is kept alive (keepalive) so a dead link ends it in about a minute; why it ended goes to
 * SESSIONS_LOG. With --reconnect a command (tmux attach, say) runs again over a new connection after
 * a drop, the companion riding along on each (reconnecting).
 */
export async function sshCommand(args, env = process.env) {
  const own = ownOptions(args)
  const split = sshParts(own.rest)
  const destination = split.destination
  if (!destination) throw new Error("Use nurelcode ssh [ssh options] HOST; see nurelcode ssh --help")
  if (own.reconnect && !split.command.length) throw new Error("nurelcode ssh --reconnect runs a command again after a dropped connection: nurelcode ssh --reconnect HOST COMMAND (tmux attach, for example)")
  if (process.platform !== "darwin" && !env.NURELCODE_COMPANION_FAKE) throw new Error("nurelcode ssh runs on a Mac: its companion uses the Mac's clipboard, Preview and browser. Use plain ssh here.")
  const folder = await ownFolder()
  const socket = path.join(folder, `ssh-${process.pid}.sock`)
  if (Buffer.byteLength(socket) > 103) throw new Error(`${folder} is too long a path for the companion's socket: macOS allows 104 bytes`)
  // ssh creates its connection socket under a longer temporary name first; a long home folder puts it elsewhere.
  const master = await controlSocketPath(`ssh-${process.pid}.master`, { folder })
  const keeper = terminalKeeper()
  const terminal = ownTerminal()
  const log = runLog({ command: "ssh", destination })
  const seen = { remote: undefined }
  const result = await reconnecting(async (again) => {
    const started = Date.now()
    const session = await sshSession({ split, socket, master, remote: own.remote, env, diagnose: again, keeper, terminal })
    const how = endedHow({ code: session.code, signal: session.signal, stderr: session.stderr, connected: session.connected, forwarded: session.forwarded })
    // ssh puts its own terminal settings back; what a program on HOST had turned on stays after a drop.
    if (how.kind === "lost") keeper.restore()
    if (session.diagnosis) await log.diagnosis(session.diagnosis.fields)
    if (session.error) process.stderr.write(`nurelcode ssh: your Mac's companion did not reach ${destination}: ${session.error.message}\n`)
    seen.remote ??= session.remote
    return { ...session, how, again, ran: Date.now() - started }
  }, { destination, retry: own.reconnect, log, dropLine: (reason, seconds) => `Connection to ${destination} lost (${reason}). Reconnecting in ${seconds}s… (Ctrl+C stops)\n` })
  process.stderr.write(sshEnding(result, destination, split.command.length > 0))
  if (seen.remote && !result.stopped && !result.gaveUp) await hintOnce(folder, destination)
  process.exitCode = result.stopped ? exitCode(null, result.stopped) : result.gaveUp ? 255 : exitCode(result.code, result.signal)
}

// One ssh run of nurelcode ssh, the companion serving while it runs and forwarded once ssh has signed
// in: { code, signal, forwarded, stderr, connected, remote, error, diagnosis }. forwarded: the first
// signal passed on to ssh. diagnose: look at HOST once connected (remoteDiagnosis), after a drop.
async function sshSession({ split, socket, master, remote, env, diagnose, keeper, terminal }) {
  const control = (options, command) => controlSsh(master, split.destination, options, command)
  const server = await serveCompanion({ socket, provider: companionProvider(env), forwards: sshForwards(control), destination: split.destination, terminal })
  const child = keeper.spawn(["-o", "ControlMaster=auto", "-o", `ControlPath=${master}`, "-o", "ControlPersist=no", ...terminalOption(split, isatty(0) && isatty(1)),
    ...split.options, ...keepalive(split.options), split.destination, ...split.command])
  const stderr = tee(child.stderr)
  const state = { connected: false, remote: undefined, error: undefined, diagnosis: undefined, forwarded: undefined }
  const stopSignals = forwardSignals(child, (name) => { state.forwarded ??= name })
  // A short session may end while the companion is still attaching: that is no failure to report.
  void connected(master, child).then(() => {
    state.connected = true
    if (diagnose) state.diagnosis = remoteDiagnosis(control, split.destination)
    return attachRemote(control, socket, remote)
  }).then((target) => { state.remote = target }, (error) => { if (child.exitCode === null && child.signalCode === null) state.error = error })
  const [code, signal] = await finished(child, "nurelcode ssh")
  stopSignals()
  const diagnosis = await state.diagnosis
  await server.close()
  await rm(master, { force: true })
  return { code, signal, forwarded: state.forwarded, stderr: stderr(), connected: state.connected, remote: state.remote, error: state.error, diagnosis }
}

// The line nurelcode ssh prints when it is done, when there is something to say: why the connection
// ended, unless the user ended it; after a drop, what was found on HOST.
function sshEnding(result, destination, command) {
  const how = result.how
  const found = result.diagnosis ? result.diagnosis.lines.map((line) => `${line}\n`).join("") : ""
  // Ctrl+C in a wait, or while a new connection signs in (ssh ends with it).
  if (result.stopped || result.again && !result.connected && how.kind === "quit") return `Stopped reconnecting to ${destination}.\n`
  if (result.gaveUp) return `nurelcode ssh: no connection to ${destination} for 10 minutes (last: ${how.reason}); stopped trying.\n`
  if (how.kind === "lost") return `nurelcode ssh: connection to ${destination} lost (${how.reason}) after ${duration(result.ran)}.${command ? " nurelcode ssh --reconnect runs the command again by itself after a drop." : ""}\n`
  if (!result.again) return found
  if (how.kind === "auth") return `nurelcode ssh: ${destination} refused the sign-in (${how.reason}); not reconnecting.\n`
  if (how.kind === "failed") return `${found}nurelcode ssh: the command on ${destination} ended after reconnecting (${ENDS.failed}, ${how.reason}).\n`
  return found
}

/**
 * nurelcode remote [--session ID | --dir DIR | --new | --doctor] HOST [ssh options]:
 * one ssh connection to HOST, shared (a ControlMaster of its own, signing in on this terminal), with
 * the companion riding along as with nurelcode ssh. Through it HOST lists its NurelCode sessions (host
 * list --json); the user picks one here (pickSession), or the options name it; then ssh -t runs
 * nurelcode host attach on HOST, which starts or reuses the project's host there and runs the terminal
 * UI in this terminal, in the Mac's saved theme and glyphs. Quitting the UI leaves the host and its
 * agents running. A connection that is lost is made again (reconnecting) and attached again at once:
 * HOST's attach of this run (--run, the run's log id) ends the one the drop left, if sshd kept it,
 * and reopens what its UI had on screen, its session and unsent draft (src/host.js). A look at HOST
 * (remoteDiagnosis) runs beside that attach, logged, and is told once the run ends or a try to
 * connect again fails, never over the UI; --doctor only takes that look.
 */
export async function remoteCommand(args, env = process.env) {
  const own = remoteOptions(args)
  const split = splitSsh(own.rest)
  // ssh's options may follow HOST, as ssh takes them; a command may not.
  const trailing = splitSsh(split.command)
  if (!split.destination) throw new Error("Use nurelcode remote [--session ID | --dir DIR | --new] HOST [ssh options]; see nurelcode remote --help")
  if (trailing.destination) throw new Error("nurelcode remote runs NurelCode on HOST, not a command; nurelcode ssh HOST COMMAND runs one")
  if (otherHome(own.dir, split.destination)) throw new Error(otherHome(own.dir, split.destination))
  if (process.platform !== "darwin" && !env.NURELCODE_COMPANION_FAKE) throw new Error("nurelcode remote runs on a Mac: its companion uses the Mac's clipboard, Preview and browser. On this machine, ssh HOST and run nurelcode host attach there.")
  const [{ readThemeChoice }, { LOOK_VARIABLE, carriedLook }] = await Promise.all([import("./theme.js"), import("./runtime-folders.js")])
  const options = [...split.options, ...trailing.options]
  const destination = split.destination
  const folder = await ownFolder()
  const socket = path.join(folder, `ssh-${process.pid}.sock`)
  if (Buffer.byteLength(socket) > 103) throw new Error(`${folder} is too long a path for the companion's socket: macOS allows 104 bytes`)
  const master = await controlSocketPath(`ssh-${process.pid}.master`, { folder })
  const keeper = terminalKeeper()
  const log = runLog({ command: "remote", destination })
  const kept = `NurelCode keeps running on ${destination}; nurelcode remote ${destination} reconnects.`
  const first = { target: undefined }
  // The latest look at HOST after a drop, and the one last told.
  const looked = { diagnosis: undefined, told: undefined }
  const tell = () => {
    if (!looked.diagnosis || looked.told === looked.diagnosis) return
    looked.told = looked.diagnosis
    process.stderr.write(looked.diagnosis.lines.map((line) => `${line}\n`).join(""))
  }
  const terminal = ownTerminal()
  const result = await reconnecting(async (again) => {
    const started = Date.now()
    // Each connection's companion answers only HOST's UI started below, which gets its token (a HOST
    // too old to hand it back is answered without), and nurelcode send here, which reads it from this
    // Mac's private companion folder.
    const lock = { token: randomBytes(24).toString("base64url"), required: first.target?.tokens ?? true }
    await writeFile(path.join(folder, `ssh-${process.pid}.token`), lock.token, { mode: 0o600 })
    const link = await remoteConnection({ master, socket, destination, options, env, terminal, lock, stopped: async (signal) => {
      await log.stopped(started, signal)
      if (again) process.stderr.write(`\nStopped reconnecting to ${destination}. ${kept}\n`)
    } })
    if (!link.signedIn) {
      link.unguard()
      const [code, signal] = await link.closed
      await link.end()
      tell()
      return { connected: false, how: endedHow({ code, signal, stderr: link.stderr(), connected: false }), code, signal, again }
    }
    if (own.doctor) return remoteDoctor(link, destination, log)
    const attaching = attachRemote(link.control, socket).then(() => undefined, (error) => error)
    const target = first.target ?? await remoteTarget(link.control, own, destination, log.run).catch(async (error) => {
      link.unguard()
      await link.end()
      throw error
    })
    link.unguard()
    if (!target) {
      await link.end()
      return { connected: true, how: { kind: "quit", reason: "left the picker" }, code: 130, signal: null, again }
    }
    if (!first.target && !target.tokens) process.stderr.write(`nurelcode remote: ${destination} runs an older NurelCode, so your Mac's companion there answers any process of yours on it, not only its terminal UI; run nurelcode update there.\n`)
    first.target ??= target
    lock.required = target.tokens
    const looking = again ? remoteDiagnosis(link.control, destination).then(async (diagnosis) => {
      if (diagnosis) await log.diagnosis(diagnosis.fields)
      return diagnosis
    }) : Promise.resolve(undefined)
    if (again) process.stderr.write(`Reconnected to ${destination}; resuming the session.\n`)
    // A companion that could not reach HOST is told now, here and to HOST's UI (whose companion
    // errors say why), not only after the session: the first attach waits for the forward up to 3 s
    // (it is made while the user picks); one after a drop never waits, the attach coming first, and
    // a failure told late is told as the connection ends.
    const unreached = again ? undefined : await Promise.race([attaching, new Promise((resolve) => setTimeout(resolve, 3000, undefined).unref())])
    if (unreached) process.stderr.write(`nurelcode remote: your Mac's companion did not reach ${destination}: ${unreached.message}\n`)
    // HOST's terminal UI starts in the Mac's saved theme and glyphs, and its look settings (the sidebar,
    // tool details…), read again at each attach (src/host.js attachHost). The command's sh exports
    // them for that one command (remoteScript), whatever the login shell; a HOST too old to read them
    // starts in its own.
    const look = readThemeChoice(nurelFolders(env).config)
    const settings = await carriedLook(env).catch(() => "")
    const carried = [...look?.theme ? [`NURELCODE_THEME=${look.theme}`] : [], ...look?.glyphs ? [`NURELCODE_GLYPHS=${look.glyphs}`] : [],
      ...settings ? [`${LOOK_VARIABLE}=${settings}`] : [], ...lock.required ? [`NURELCODE_COMPANION_TOKEN=${lock.token}`] : [],
      ...unreached ? [`NURELCODE_COMPANION_PROBLEM=${unreached.message.replace(/\s+/g, " ").slice(0, 300)}`] : []]
    const command = remoteNurelcode(["host", "attach", ...target.args], carried)
    const child = keeper.spawn(["-o", `ControlPath=${master}`, "-o", "ControlMaster=no", ...terminalOption({ options, command: [command] }, isatty(0) && isatty(1)),
      ...options, ...keepalive(options), destination, command])
    const stderr = tee(child.stderr)
    const forwarded = { signal: undefined }
    const stopSignals = forwardSignals(child, (name) => { forwarded.signal ??= name })
    const [code, signal] = await finished(child, "nurelcode remote")
    stopSignals()
    // A lost connection ends the shared connection by itself, at about the moment the attach through it ends.
    const dropped = code === 255 && await Promise.race([link.closed.then(() => !link.ending()), new Promise((resolve) => setTimeout(resolve, 1000, false))])
    const how = endedHow({ code, signal, stderr: link.stderr() + stderr(), dropped, forwarded: forwarded.signal })
    // What HOST said last, read before the terminal is put back: on a terminal its error output came
    // with the rest of its output, which the restore may clear from the screen.
    const said = how.kind === "failed" ? lastWords(keeper.said() || stderr()) : []
    if (how.kind !== "quit") keeper.restore()
    // The look at HOST goes through this connection: it finishes before the connection ends.
    looked.diagnosis = await looking ?? looked.diagnosis
    await link.end()
    const late = await attaching
    if (late && !unreached) process.stderr.write(`nurelcode remote: your Mac's companion did not reach ${destination}: ${late.message}\n`)
    return { connected: true, how, code, signal, again, said }
  }, { destination, retry: true, log, dropLine: (reason, seconds) => `Connection to ${destination} lost (${reason}). NurelCode keeps running there in its host, no tmux needed. Reconnecting in ${seconds}s… (Ctrl+C stops)\n` })
  const how = result.how
  await rm(path.join(folder, `ssh-${process.pid}.token`), { force: true })
  tell()
  if (result.stopped) process.stderr.write(`Stopped reconnecting to ${destination}. ${kept}\n`)
  else if (result.gaveUp) process.stderr.write(`nurelcode remote: no connection to ${destination} for 10 minutes (last: ${how.reason}); stopped trying. ${kept}\n`)
  else if (result.again && how.kind === "auth") process.stderr.write(`nurelcode remote: ${destination} refused the sign-in (${how.reason}); not reconnecting. ${kept}\n`)
  else if (result.connected && how.kind === "failed") process.stderr.write(`nurelcode remote: NurelCode's terminal UI on ${destination} ended (${ENDS.failed}, ${how.reason}).${result.said?.length ? ` ${destination} said:\n${result.said.map((line) => `  ${line}\n`).join("")}` : "\n"}`)
  process.exitCode = result.stopped ? exitCode(null, result.stopped) : result.gaveUp ? 255 : exitCode(result.code, result.signal) || (result.connected ? 0 : 255)
}

/**
 * nurelcode remote's shared connection to HOST: ssh -N as the ControlMaster, signing in on this
 * terminal, with the companion serving for it. Resolves once it has signed in or ended:
 * { signedIn, control, closed, end, ending, stderr, unguard }. Until unguard(), this process ending
 * (Ctrl+C, SIGTERM, a closed terminal's SIGHUP) ends the connection and the companion with it, rather
 * than leaving them behind, then awaits stopped(signal) and exits.
 */
async function remoteConnection({ master, socket, destination, options, env, terminal, lock, stopped }) {
  const control = (extra, command) => controlSsh(master, destination, extra, command)
  const server = await serveCompanion({ socket, provider: companionProvider(env), forwards: sshForwards(control), destination, terminal, lock })
  // Signing in (a password, a host key question) happens on this terminal, and ssh's own message says why it failed.
  const connection = spawn("ssh", ["-o", "ControlMaster=yes", "-o", `ControlPath=${master}`, "-o", "ControlPersist=no", "-N", ...options, ...keepalive(options), destination],
    { stdio: ["ignore", "inherit", "pipe"] })
  const stderr = tee(connection.stderr)
  const closed = finished(connection, "nurelcode remote")
  const state = { ending: undefined, stopping: false }
  const end = () => state.ending ??= (async () => {
    connection.kill("SIGTERM")
    await closed
    await server.close()
    await rm(master, { force: true })
  })()
  const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((name) => [name, () => {
    state.stopping = true
    void end().then(() => stopped(name)).finally(() => process.exit(exitCode(null, name)))
  }])
  handlers.forEach(([name, handler]) => process.once(name, handler))
  // A stop ends this process in its handler: a sign-in it cut short is told to no one, so the run
  // ends once, as stopped, and is never logged a second time as a try that failed.
  const signedIn = await connected(master, connection).then(() => true, () => state.stopping ? new Promise(() => {}) : false)
  return { signedIn, control, closed, end, ending: () => state.ending !== undefined, stderr,
    unguard: () => handlers.forEach(([name, handler]) => process.off(name, handler)) }
}

// nurelcode remote --doctor: the look at HOST alone, printed and logged; the connection then ends.
async function remoteDoctor(link, destination, log) {
  const diagnosis = await remoteDiagnosis(link.control, destination)
  link.unguard()
  await link.end()
  if (!diagnosis) throw new Error(`nurelcode remote --doctor could not look at ${destination}: its shell did not run the check`)
  process.stdout.write(diagnosis.lines.map((line) => `${line}\n`).join(""))
  await log.diagnosis(diagnosis.fields)
  return { connected: true, how: { kind: "quit", reason: "doctor" }, code: 0, signal: null, again: false }
}

/**
 * The look at HOST (DIAGNOSIS) through the shared connection, read (readDiagnosis); undefined when
 * the connection or HOST's shell did not run it.
 */
async function remoteDiagnosis(control, destination) {
  const looked = await control(["-T"], remoteScript(DIAGNOSIS, "nurelcode-doctor"))
  return /^uid=/m.test(looked.stdout) ? readDiagnosis(looked.stdout, destination) : undefined
}

// Resolves [code, signal] once child has ended and its output (what is piped of it) is read: ssh's
// last words arrive after its exit, and its last screen goes out before the terminal is put back. A
// process ssh started may hold that output open: half a second at most; what it sends after a drop
// is discarded once the terminal is put back (terminalKeeper).
function finished(child, name) {
  return new Promise((resolve) => {
    child.once("error", (error) => {
      process.stderr.write(`${name}: ssh did not start: ${error.message}\n`)
      resolve([255, null])
    })
    child.once("exit", (code, signal) => {
      const open = [child.stdout, child.stderr].filter((stream) => stream && !stream.readableEnded)
      const timer = setTimeout(() => resolve([code, signal]), 500)
      void Promise.all(open.map((stream) => new Promise((ended) => stream.once("end", ended)))).then(() => {
        clearTimeout(timer)
        resolve([code, signal])
      })
    })
  })
}

// Passes ssh's error output on to this terminal as it comes, keeping its end to tell why ssh ended.
function tee(stream) {
  const kept = { text: "" }
  stream.on("data", (chunk) => {
    process.stderr.write(chunk)
    kept.text = (kept.text + chunk).slice(-8192)
  })
  return () => kept.text
}

// --session ID, --dir DIR, --new (each also as --option=VALUE) and --doctor, wherever they are, and the rest: ssh's.
function remoteOptions(args, index = 0, own = { session: undefined, dir: undefined, new: false, doctor: false, rest: [] }) {
  const arg = args[index]
  if (arg === undefined) {
    if (own.doctor && (own.session !== undefined || own.dir !== undefined || own.new)) throw new Error("nurelcode remote --doctor only looks at HOST: leave out --session, --dir and --new")
    return own
  }
  if (arg === "--new") return remoteOptions(args, index + 1, { ...own, new: true })
  if (arg === "--doctor") return remoteOptions(args, index + 1, { ...own, doctor: true })
  const named = ["session", "dir"].find((name) => arg === `--${name}` || arg.startsWith(`--${name}=`))
  if (!named) return remoteOptions(args, index + 1, { ...own, rest: [...own.rest, arg] })
  const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[index + 1]
  if (!value || value.startsWith("-")) throw new Error(`--${named} needs a value`)
  if (own.session !== undefined && named === "dir" || own.dir !== undefined && named === "session") throw new Error("--session names a session in its own folder: use --session ID or --dir DIR")
  return remoteOptions(args, index + (arg.includes("=") ? 1 : 2), { ...own, [named]: value })
}

/**
 * What host attach opens on HOST: { args }, its arguments: the session given, DIR's newest session or
 * a new one, or the one picked here from HOST's list, with this run (--run, when HOST's attach takes
 * it: its list says so) so that after a drop HOST reopens what the run had on screen. undefined when
 * the user leaves the picker. The list is asked for once a run: one fast query, which also finds a
 * HOST without NurelCode, or with one too old to host.
 */
async function remoteTarget(control, own, destination, run) {
  const listing = await remoteListing(control, destination)
  const runs = listing.runs === true ? ["--run", run] : []
  // tokens: HOST's UI hands the companion's token back in its hello (companionLink), so the companion may require it.
  const tokens = listing.companionToken === true
  // A folder as host attach finds it: ~ and a relative one from HOST's home, where ssh starts it.
  const onHost = (folder) => path.posix.resolve(listing.home, folder.replace(/^~(?=$|\/)/, listing.home))
  // A folder follows --, so one named -x is still a folder.
  if (own.session !== undefined) return { args: [...runs, "--session", own.session], tokens }
  if (own.dir !== undefined || own.new) return { args: [...runs, ...own.new ? ["--new"] : [], ...own.dir !== undefined ? ["--", own.dir] : []], tokens }
  // Only a picker in a terminal reads keys: with none, the options must name the session.
  if (!process.stdin.isTTY) throw new Error("nurelcode remote needs a terminal to choose a session; name one with --session ID, --dir DIR or --new")
  const { pickSession } = await import("./session-picker.js")
  const last = listing.sessions[0]?.directory
  const shown = (directory) => directory === listing.home || directory?.startsWith(`${listing.home}/`) ? `~${directory.slice(listing.home.length)}` : directory
  const place = (folder, create) => otherHome(folder, destination) ? Promise.resolve({ refused: `${otherHome(folder, destination)}; type another folder.` }) : hostFolder(control, onHost(folder), { destination, shown, create })
  const picked = await pickSession({ input: process.stdin, output: process.stdout, listing, destination, defaultFolder: last && shown(last), place })
  if (!picked) return undefined
  // The folder as it was found (or made) there, whatever host attach's own folder would make of the typed one.
  return { args: [...runs, ...picked.session ? ["--session", picked.session] : ["--new", "--", picked.folder]], tokens }
}

/**
 * Why `folder`, as typed for HOST, cannot be read there when it starts with ~name (another user's
 * home): only ~ (the user's own home, which HOST's list names) is read here; another's home is in
 * HOST's passwd, which this Mac cannot look up, and HOST's attach would take ~name for a folder of
 * that name. undefined for any other folder.
 */
function otherHome(folder, destination) {
  const name = /^~[^/]+/.exec(folder ?? "")?.[0]
  if (name) return `${folder} is in another user's home (${name}), which nurelcode remote does not look up on ${destination}: give that folder in full`
}

/**
 * Where `folder` (a full path on HOST) stands there, through the shared connection, made first
 * (mkdir -p, mode 0755) when `create` is true and nothing stands in the way: { folder } once it is a
 * folder there; { missing } (the folder as `shown` shows it) when it is not there yet and could be
 * made; or { refused }, the line saying why it cannot be a project folder, for the picker to show
 * before it asks for a folder again. Only this makes a project folder on HOST: host attach never does.
 */
export async function hostFolder(control, folder, { destination, shown = (name) => name, create = false }) {
  const looked = await control(["-T"], remoteScript(FOLDER, "nurelcode-folder", [folder, ...create ? ["create"] : []]))
  // The last line, past anything a login script printed first.
  const answer = looked.stdout.trim().split("\n").at(-1) ?? ""
  const word = answer.split(" ")[0]
  const detail = answer.slice(word.length + 1).trim()
  const named = shown(folder)
  if (word === "folder") return { folder }
  if (word === "missing") return { missing: named }
  if (word === "file") return { refused: `${named} exists on ${destination} but is not a folder; type another folder.` }
  if (word === "blocked") return { refused: `${named} can't be created on ${destination}: ${shown(detail)} is not a folder; type another folder.` }
  if (word === "denied") return { refused: `${named} can't be created on ${destination}: you can't write in ${shown(detail)}; type another folder.` }
  if (word === "failed") return { refused: `${named} could not be created on ${destination}: ${detail || "mkdir failed"}; type another folder.` }
  return { refused: `Could not look for ${named} on ${destination}: ${looked.stderr.trim().split("\n").at(-1) || `exit ${looked.code}`}; type the folder again, or another.` }
}

// What hostFolder runs on HOST with the folder's full path, and "create" to make it: one line, the
// folder's state. folder: it is one (made now, with create); missing: nothing there, and its nearest
// existing parent folder may be written in; file: something else is there; blocked P: P, part of its
// path, is no folder; denied P: P, its nearest existing parent, may not be written in; failed WHY:
// mkdir's own words. It reads only, unless it makes the folder.
const FOLDER = String.raw`p=$1
if [ -d "$p" ]; then echo folder; exit 0; fi
if [ -e "$p" ] || [ -L "$p" ]; then echo file; exit 0; fi
a=$(dirname "$p"); while [ ! -e "$a" ] && [ ! -L "$a" ]; do a=$(dirname "$a"); done
if [ ! -d "$a" ]; then echo "blocked $a"; exit 0; fi
if [ ! -w "$a" ] || [ ! -x "$a" ]; then echo "denied $a"; exit 0; fi
if [ "$2" != create ]; then echo missing; exit 0; fi
if e=$(mkdir -p -m 0755 "$p" 2>&1); then echo folder; else echo "failed $e" | tr '
' ' '; echo; fi`

// HOST's host list --json, or the one line saying why there is none and what to do.
async function remoteListing(control, destination) {
  const listed = await control(["-T"], remoteNurelcode("host list --json".split(" ")))
  if (listed.code === 127 && listed.stderr.includes(MISSING)) throw new Error(`NurelCode isn't installed on ${destination}: run ./install in a NurelCode checkout there (nurelcode ssh ${destination} opens a shell there with your Mac's companion).`)
  if (listed.code === 255) throw new Error(listed.stderr.trim() || `ssh could not reach ${destination}`)
  const listing = parsedListing(listed.stdout)
  if (listing) return listing
  const theirs = /NurelCode (\S+)/.exec((await control(["-T"], remoteNurelcode(["version"]))).stdout)?.[1]
  const ours = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version
  if (theirs && older(theirs, ours)) throw new Error(`${destination} runs NurelCode ${theirs}; run nurelcode update there.`)
  // A newer one may list in a format this one does not read, and its list said nothing wrong.
  if (theirs && older(ours, theirs)) throw new Error(`${destination} runs a newer NurelCode (${theirs}) than this Mac (${ours}): run nurelcode update here.`)
  throw new Error(`nurelcode host list failed on ${destination}: ${listed.stderr.trim().split("\n").at(-1) || `exit ${listed.code}`}`)
}

/**
 * The listing in host list's output: its last line that is one, past anything a login script
 * printed first, whose lines may begin with "{" too; undefined when none is.
 */
export function parsedListing(stdout) {
  return stdout.trim().split("\n").filter((line) => line.startsWith("{")).map((line) => {
    try {
      return JSON.parse(line)
    } catch {
      return undefined
    }
  }).findLast((listing) => listing?.v === 1 && Array.isArray(listing.sessions) && Array.isArray(listing.projects))
}

// Whether NurelCode version a (0.7.0-beta.131) is older than b; a release is newer than its betas.
function older(a, b) {
  const parts = (version) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z]+\.(\d+))?/.exec(version)
    return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] === undefined ? Infinity : Number(match[4])] : undefined
  }
  const [left, right] = [parts(a), parts(b)]
  return Boolean(left && right) && left.reduce((order, value, index) => order || Math.sign(value - right[index]), 0) < 0
}

// What HOST prints when no nurelcode is found: setup's launcher is on PATH, in ~/.local/bin or ~/bin,
// or on the PATH only a login shell sets (asked only when the others miss: a login shell is slow).
const MISSING = "NurelCode isn't installed here"
const FIND = `for c in "$(command -v nurelcode 2>/dev/null)" "$HOME/.local/bin/nurelcode" "$HOME/bin/nurelcode"; do [ -x "$c" ] && exec "$c" "$@"; done
c=$("\${SHELL:-/bin/sh}" -lc 'command -v nurelcode' </dev/null 2>/dev/null | tail -n 1)
[ -x "$c" ] && exec "$c" "$@"
echo "${MISSING}" >&2
exit 127`

// The command line ssh hands HOST's shell to run nurelcode there with `args`, each quoted.
const remoteNurelcode = (args, variables = []) => remoteScript(FIND, "nurelcode", args, variables)

/**
 * ["-t"] when ssh runs a command from a terminal (its input and output both are one) and its options
 * choose no terminal themselves (-t, -T, -s or -o RequestTTY): ssh allocates none for a command of
 * its own accord, so `nurelcode ssh HOST tmux attach` would end at once with tmux's "open terminal
 * failed: not a terminal". Otherwise [].
 */
export function terminalOption(split, terminal) {
  const chosen = clusters(split.options).some((cluster) => /[tTs]/.test(cluster.flags) || cluster.valued === "o" && /^requesttty\b/i.test(cluster.value))
  return split.command.length && terminal && !chosen ? ["-t"] : []
}

// What NurelCode's own connections keep alive with: a keepalive every 15 s through the connection, 4
// unanswered ending it (a dead link ends ssh in about a minute rather than hanging), TCP keepalives,
// and 10 s to connect. Passed on the command line only, never written to a config.
const KEEPALIVE = { ServerAliveInterval: "15", ServerAliveCountMax: "4", TCPKeepAlive: "yes", ConnectTimeout: "10" }

/**
 * KEEPALIVE as ssh options (-o NAME=VALUE), without those the user's own options set (-o NAME=VALUE or
 * -o "NAME VALUE"): theirs come first on the command line, and ssh takes the first value it is given.
 */
export function keepalive(options) {
  const named = new Set(clusters(options).filter((cluster) => cluster.valued === "o").map((cluster) => /^\s*(\w+)/.exec(cluster.value)?.[1].toLowerCase()))
  return Object.entries(KEEPALIVE).filter(([name]) => !named.has(name.toLowerCase())).flatMap(([name, value]) => ["-o", `${name}=${value}`])
}

// ssh's options as clusters: each one's flags up to the first that takes a value, that flag, and its
// value (joined to it, or the next argument).
function clusters(options) {
  return options.reduce((parsed, option) => {
    const open = parsed.at(-1)
    if (open?.awaiting) return [...parsed.slice(0, -1), { ...open, value: option, awaiting: false }]
    const at = [...option.slice(1)].findIndex((flag) => VALUED.has(flag))
    if (at < 0) return [...parsed, { flags: option.slice(1) }]
    return [...parsed, { flags: option.slice(1, at + 1), valued: option[at + 1], value: option.slice(at + 2), awaiting: at + 2 === option.length }]
  }, [])
}

// --remote-dir DIR (or --remote-dir=DIR) and --reconnect, before ssh's own arguments.
function ownOptions(args, own = { remote: undefined, reconnect: false }) {
  if (args[0] === "--reconnect") return ownOptions(args.slice(1), { ...own, reconnect: true })
  if (!args[0]?.startsWith("--remote-dir")) return { ...own, rest: args }
  const joined = args[0].startsWith("--remote-dir=")
  const remote = joined ? args[0].slice("--remote-dir=".length) : args[1]
  if (!path.isAbsolute(remote ?? "")) throw new Error("--remote-dir takes an absolute folder on the machine you connect to")
  return ownOptions(args.slice(joined ? 1 : 2), { ...own, remote })
}

// This Mac's companion folder, private, without the sockets of nurelcode ssh runs that ended.
async function ownFolder() {
  const folder = macDirectory()
  await mkdir(folder, { recursive: true, mode: 0o700 })
  await chmod(folder, 0o700)
  await Promise.all((await readdir(folder)).map(async (name) => {
    const pid = Number(/^ssh-(\d+)\.(?:sock|master|token)$/.exec(name)?.[1])
    if (pid && !alive(pid)) await rm(path.join(folder, name), { force: true })
  }))
  return folder
}

// The terminal device ssh reads the user's keys from (this process's input), whose reads the
// companion takes for key presses; undefined without one.
function ownTerminal() {
  return isatty(0) ? spawnSync("tty", [], { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8" }).stdout?.trim() || undefined : undefined
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

// Resolves once ssh's shared connection is up (after signing in); rejects when ssh ends first.
// Looked for, not watched: macOS reports no change at all while fseventsd is stalled.
function connected(master, child) {
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => { if (existsSync(master)) finish(resolve) }, 100)
    const ended = () => finish(() => reject(new Error("ssh ended before it connected")))
    const finish = (settle) => {
      clearInterval(timer)
      child.removeListener("exit", ended)
      child.removeListener("error", ended)
      settle()
    }
    // A spawn that failed (no ssh) ends with an error and no exit.
    child.once("exit", ended)
    child.once("error", ended)
  })
}

// Runs ssh through the shared connection (never signing in again) with `options`, and `command` on
// the remote machine when given; resolves { code, stdout, stderr }.
function controlSsh(master, destination, options, command) {
  return new Promise((resolve) => {
    const child = spawn("ssh", ["-o", `ControlPath=${master}`, "-o", "ControlMaster=no", "-o", "BatchMode=yes", ...options, destination, ...command ? [command] : []],
      { stdio: ["ignore", "pipe", "pipe"] })
    const output = { stdout: "", stderr: "" }
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000)
    child.stdout.on("data", (chunk) => { output.stdout += chunk })
    child.stderr.on("data", (chunk) => { output.stderr += chunk })
    child.once("error", (error) => { output.stderr += error.message })
    child.once("close", (code) => {
      clearTimeout(timer)
      resolve({ code, ...output })
    })
  })
}

const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`

/**
 * The command line ssh hands HOST's login shell to run `script` in sh, as `name` (its $0) with `args`
 * ($1…) and `variables` (NAME=VALUE, exported): sh -c and one quoted word that prints all of that
 * back (printf's octal escapes) and evals it. Nothing else of it reaches the login shell, whatever that
 * is: tcsh and csh refuse a quoted word that spans lines ("Unmatched '") and expand ! even inside
 * single quotes, and fish reads backslashes there, so the word holds only letters, digits, a few marks
 * and printf's escapes (\ and three digits).
 */
export function remoteScript(script, name, args = [], variables = []) {
  const whole = [...variables.map((variable) => `export ${quote(variable)}`), `set -- ${args.map(quote).join(" ")}`, script].join("\n")
  const escaped = [...Buffer.from(whole)].map((byte) => /[A-Za-z0-9 _.,:/=+]/.test(String.fromCharCode(byte)) ? String.fromCharCode(byte) : `\\${byte.toString(8).padStart(3, "0")}`).join("")
  return `sh -c ${quote(`eval "$(printf '${escaped}')"`)} ${name}`
}

// The Mac's end of the companion's rendezvous (src/companion.js companionDirectory): the remote
// companion folder, its real path printed. NurelCode's own is made private (0700) whatever it was.
// $1 (--remote-dir) is the user's: made private when it is not there yet, and otherwise used only
// when it is a folder of theirs that no one else may read or write, as the companion's socket folder
// must be (SHORT_FOLDER_SCRIPT); one too open is said so and left as it is, never chmodded unasked.
export const COMPANION_FOLDER_SCRIPT = `umask 077; d="\${1:-${RENDEZVOUS_SH}/companion}"
if [ -z "$1" ] || [ ! -e "$d" ]; then mkdir -p "$d" && chmod 700 "$d" || exit 1
elif [ ! -d "$d" ] || [ ! -O "$d" ]; then echo "$d is not a folder of yours" >&2; exit 1
else m=$(ls -ldL "$d" | cut -c1-10); case $m in d???------) ;; *) echo "$d is open to other users ($m): run chmod 700 on it there, or name another --remote-dir" >&2; exit 1 ;; esac
fi
cd "$d" && pwd -P`

// A short private folder for the companion's socket on a machine whose companion folder is too long a
// path for one ($1: a hash of that folder): in its runtime folder, else /tmp, made 0700 and used only
// when it is a folder of this user's, not a link; its path printed.
export const SHORT_FOLDER_SCRIPT = `umask 077; d="\${XDG_RUNTIME_DIR:-/tmp}/nurelcode-$1"; [ \${#d} -le 60 ] || d="/tmp/nurelcode-$1"
mkdir -p "$d" 2>/dev/null; if [ -d "$d" ] && [ ! -L "$d" ] && [ -O "$d" ] && chmod 700 "$d"; then echo "$d"; else echo "$d is not a private folder of yours" >&2; exit 1; fi`

// Makes the remote companion folder (0700) and forwards a new socket there to this one. sshd binds a
// socket path of up to about 100 bytes, which a home of over about 48 characters passes: the socket
// then goes to a short private folder (SHORT_FOLDER_SCRIPT), linked from the companion folder, where
// NurelCode follows the link (companionLink). Resolves the remote socket's path.
async function attachRemote(control, socket, remote) {
  const prepared = await control(["-T"], remoteScript(COMPANION_FOLDER_SCRIPT, "nurelcode-companion", [remote ?? ""]))
  const folder = prepared.stdout.split("\n").map((line) => line.trim()).findLast((line) => line.startsWith("/"))
  if (prepared.code !== 0 || !folder) throw new Error(`the companion folder there could not be used: ${prepared.stderr.trim() || `exit ${prepared.code}`}`)
  const name = `${randomBytes(6).toString("hex")}.sock`
  const long = Buffer.byteLength(`${folder}/${name}`) > 100
  const short = long ? await control(["-T"], remoteScript(SHORT_FOLDER_SCRIPT, "nurelcode-companion", [createHash("sha256").update(folder).digest("hex").slice(0, 12)])) : undefined
  const place = long ? short.stdout.split("\n").map((line) => line.trim()).findLast((line) => line.startsWith("/")) : folder
  if (!place || short && short.code !== 0) throw new Error(`${folder} is too long a path for the companion's socket (sshd binds up to 100 bytes) and no short folder could be made there: ${short.stderr.trim() || `exit ${short.code}`}`)
  const target = `${place}/${name}`
  if (/[\s:]/.test(target + socket) || Buffer.byteLength(target) > 100) throw new Error(`${target} cannot be forwarded (spaces, colons or over 100 bytes)`)
  const forwarded = await control(["-O", "forward", "-R", `${target}:${socket}`])
  if (forwarded.code !== 0) throw new Error(`ssh did not forward the companion: ${forwarded.stderr.trim() || `exit ${forwarded.code}`}`)
  if (!long) return target
  const linked = await control(["-T"], remoteScript("ln -s \"$1\" \"$2\"", "nurelcode-companion", [target, `${folder}/${name}`]))
  if (linked.code !== 0) throw new Error(`the companion's socket ${target} could not be linked from ${folder}: ${linked.stderr.trim() || `exit ${linked.code}`}`)
  return target
}

/**
 * Forwards ports of the remote machine to this Mac's loopback address through the session's own ssh
 * connection (ssh -O forward -L), per NurelCode session: on the same port when it is free here, else
 * the next free one; closed with ssh -O cancel, and with the connection. A forward counts as active
 * while ssh opens it, so closing its session then cancels it once ssh has opened it.
 */
export function sshForwards(control) {
  const active = []
  const free = (port) => new Promise((resolve) => {
    const probe = net.createServer()
    probe.once("error", () => resolve(false))
    probe.listen({ host: "127.0.0.1", port, exclusive: true }, () => probe.close(() => resolve(true)))
  })
  const spec = (entry) => `127.0.0.1:${entry.local}:${entry.host}:${entry.port}`
  const forward = async (target, local, tries) => {
    if (tries > 20 || local > 65535) throw new Error(`no port is free on your Mac from ${Math.max(1024, target.port)}`)
    if (!await free(local)) return forward(target, local + 1, tries + 1)
    const result = await control(["-O", "forward", "-L", spec({ ...target, local })])
    if (result.code === 0) return local
    if (/in use|bind/i.test(result.stderr)) return forward(target, local + 1, tries + 1)
    throw new Error(`ssh did not forward port ${target.port}: ${result.stderr.trim() || `exit ${result.code}`}`)
  }
  // One still opening (no local port yet) is cancelled by open, once ssh has opened it.
  const cancel = async (entries) => {
    entries.forEach((entry) => active.splice(active.indexOf(entry), 1))
    await Promise.all(entries.filter((entry) => entry.local !== undefined).map((entry) => control(["-O", "cancel", "-L", spec(entry)])))
  }
  return {
    open(session, target) {
      const existing = active.find((entry) => entry.session === session && entry.host === target.host && entry.port === target.port)
      if (existing) return existing.opening
      const entry = { session, host: target.host, port: target.port, local: undefined }
      entry.opening = forward(target, Math.max(1024, target.port), 0).then(async (local) => {
        entry.local = local
        if (active.includes(entry)) return local
        await control(["-O", "cancel", "-L", spec(entry)])
        throw new Error(`the forward of port ${target.port} was closed before ssh opened it`)
      }, (error) => {
        if (active.includes(entry)) active.splice(active.indexOf(entry), 1)
        throw error
      })
      active.push(entry)
      return entry.opening
    },
    close: (session, port) => cancel(active.filter((entry) => entry.session === session && entry.port === port)),
    closeAll: (session) => cancel(active.filter((entry) => entry.session === session)),
  }
}

// How plain ssh carries the companion too, printed once per host after a session, unless nurelcode
// companion install already names that host.
async function hintOnce(folder, destination) {
  const host = destination.replace(/^[^@]*@/, "")
  const marker = path.join(folder, "hinted.json")
  // A record cut short (a full disk) only means the hint shows again; it is written whole below.
  const hinted = await readFile(marker, "utf8").then(JSON.parse).catch(() => ({}))
  const { installedHosts } = await import("./companion-install.js")
  // A block the user broke only means the hint shows: install says what to mend.
  if (hinted[destination] || (await installedHosts().catch(() => [])).includes(host)) return
  await writeFile(marker, `${JSON.stringify({ ...hinted, [destination]: true }, null, 2)}\n`, { mode: 0o600 })
  process.stdout.write(`\nnurelcode ssh: your Mac's companion rode along. Plain ssh ${host} can carry it too, services included,
after you run this once on this Mac:

  nurelcode companion install ${host}

It starts the companion at login and adds one marked block to ~/.ssh/config, backing the file up
first; nurelcode companion uninstall ${host} undoes it.

`)
}

/**
 * nurelcode companion [--socket PATH]: serves the companion until stopped (from login once nurelcode
 * companion install made it a LaunchAgent). It rides along on each connection plain ssh shares for the
 * hosts install named (rideAlong), and answers on this Mac's fixed socket too, for nurelcode send and
 * RemoteForward lines of the user's own, without services there (no connection of its own to forward
 * them through; with NURELCODE_COMPANION_FAKE, in tests, they are reached where they are).
 */
async function serveCommand(args, env = process.env) {
  const named = args[0] === "--socket" ? args[1] : args[0]?.startsWith("--socket=") ? args[0].slice(9) : undefined
  if (args.length && !named) throw new Error("Use nurelcode companion [--socket PATH], or nurelcode companion install|uninstall|status; see nurelcode companion --help")
  if (process.platform !== "darwin" && !env.NURELCODE_COMPANION_FAKE) throw new Error("nurelcode companion runs on a Mac: it uses the Mac's clipboard, Preview and browser")
  const folder = await ownFolder()
  keepLog()
  const socket = named ? path.resolve(named) : path.join(folder, "companion.sock")
  const provider = companionProvider(env)
  const server = await serveCompanion({ socket, provider, forwards: env.NURELCODE_COMPANION_FAKE ? fakeForwards(env.NURELCODE_COMPANION_FAKE) : undefined })
  const rides = await rideAlong(folder, provider)
  process.stdout.write(`NurelCode's Mac companion listens on ${socket} and rides along on plain ssh to the hosts nurelcode companion install named; Ctrl+C stops it.\n`)
  await new Promise((resolve) => ["SIGINT", "SIGTERM", "SIGHUP"].forEach((name) => process.once(name, resolve)))
  await rides.close()
  await server.close()
}

/**
 * Rides along on each connection plain ssh shares in ~/.ssh (SHARED): as nurelcode ssh does on its
 * own, a companion of its own in this Mac's companion folder (cm-HASH.sock), forwarded into the remote
 * companion folder through that connection, which opens services too. A connection that ends (its
 * socket goes, or a new one takes its name) takes its companion along, and the next connection under
 * that name waits for it to let its socket go; one the companion could not reach is tried again on a
 * later look at ~/.ssh once its wait is over (rideFailed), a new connection under its name too. Only one companion serves (the fixed socket is claimed first), so the
 * cm- sockets a stopped one left are its own to remove. Resolves { close() }.
 */
async function rideAlong(folder, provider) {
  const shared = path.join(homedir(), ".ssh")
  await Promise.all((await readdir(folder)).filter((name) => /^cm-[0-9a-f]+\.sock$/.test(name)).map((name) => rm(path.join(folder, name), { force: true })))
  const rides = new Map()
  // What rideFailed keeps of each connection name it could not ride along on, and the inode of the
  // connection its last try was on.
  const failed = new Map()
  const state = { scanning: Promise.resolve(), queued: false, closed: false }
  const ride = (master, ino, previous) => {
    const hash = path.basename(master).slice(SHARED_PREFIX.length, SHARED_PREFIX.length + 12)
    const socket = path.join(folder, `cm-${hash}.sock`)
    const control = (options, command) => controlSsh(master, NOWHERE, ["-F", "/dev/null", ...options], command)
    const own = { server: undefined, closed: false }
    const entry = {
      ino,
      async close() {
        own.closed = true
        await started
        await own.server?.close()
      },
    }
    const started = (async () => {
      // The connection that had this name before lets its socket go first.
      await previous
      if (own.closed) return
      own.server = await serveCompanion({ socket, provider, forwards: sshForwards(control) })
      if (own.closed) return
      log(`rides along on ssh's shared connection ${hash} into ${await attachRemote(control, socket)}`)
      failed.delete(master)
    })().catch(async (error) => {
      await own.server?.close()
      own.server = undefined
      // Forgotten, so a later scan tries this connection again once its wait is over.
      if (rides.get(master) === entry) rides.delete(master)
      // A connection that ended while it was set up failed for that alone.
      if (own.closed) return
      const tried = rideFailed(failed.get(master), error.message, hash)
      failed.set(master, { ...tried, ino })
      if (tried.line) log(tried.line)
    })
    return entry
  }
  const scan = async () => {
    state.queued = false
    if (state.closed) return
    const names = (await readdir(shared).catch(() => [])).filter((name) => SHARED.test(name))
    const found = new Map((await Promise.all(names.map(async (name) => {
      const info = await stat(path.join(shared, name)).catch(() => undefined)
      return info?.isSocket() && info.uid === process.getuid?.() ? [path.join(shared, name), info.ino] : undefined
    }))).filter(Boolean))
    // ssh removes the socket of a connection that ended; one killed outright leaves it, and the next
    // ssh to that host replaces it (another inode) with a connection of its own.
    // A ride whose connection went is closed and kept under its name while it closes, so a new
    // connection there waits for it to let its socket go; once closed, its marker goes unless
    // a new connection has taken the name.
    ;[...rides].filter(([master, entry]) => !found.has(master) && entry.ino !== undefined).forEach(([master, entry]) => {
      const closing = entry.close()
      const marker = { ino: undefined, close: () => closing }
      rides.set(master, marker)
      void Promise.resolve(closing).finally(() => { if (rides.get(master) === marker) rides.delete(master) }).catch(() => {})
    })
    // One that could not be ridden along on waits (rideFailed); once given up, only a new connection is tried.
    const waiting = (master, ino) => failed.has(master) && (Date.now() < failed.get(master).at || failed.get(master).tries >= RIDE_TRIES && failed.get(master).ino === ino)
    ;[...found].filter(([master, ino]) => rides.get(master)?.ino !== ino && !waiting(master, ino)).forEach(([master, ino]) => rides.set(master, ride(master, ino, rides.get(master)?.close())))
  }
  // Scans run one at a time, and a burst of changes in ~/.ssh queues one more.
  const rescan = () => {
    if (state.queued) return state.scanning
    state.queued = true
    state.scanning = state.scanning.then(scan)
    return state.scanning
  }
  // ~/.ssh is looked at each second rather than watched: macOS reports no change at all while
  // fseventsd is stalled, and a look is one readdir.
  const timer = setInterval(() => { if (!state.closed) void rescan() }, 1000)
  await rescan()
  return {
    async close() {
      state.closed = true
      clearInterval(timer)
      await state.scanning
      await Promise.all([...rides.values()].map((entry) => entry.close()))
    },
  }
}

/**
 * What the companion keeps of a connection name (ssh's %C: a host, port and user) it could not ride
 * along on, once one more try failed with `message`: { reason, tries, at, line }. A try that fails for
 * the same reason counts on, another reason starts over. The next try waits until `at`: RIDE_WAIT_MS,
 * doubling up to RIDE_WAIT_CAP_MS; after RIDE_TRIES it is given up for RIDE_FORGET_MS, and then only a
 * new connection under that name is tried. line: what the companion's log says, at the first failure
 * and when it gives up, else undefined: a host that never takes the companion (a git host, an sshd with
 * AllowStreamLocalForwarding no) is not tried, nor logged, each second.
 */
export function rideFailed(previous, message, hash, now = Date.now()) {
  // A forward's socket is named anew at each try: the same refusal is the same reason.
  const reason = message.replace(/[0-9a-f]{12}\.sock/g, "….sock")
  const tries = previous?.reason === reason ? previous.tries + 1 : 1
  if (tries >= RIDE_TRIES) return { reason, tries, at: now + RIDE_FORGET_MS, line: tries === RIDE_TRIES ? `stopped trying to ride along on ssh's shared connection ${hash} after ${tries} tries: ${message}. A host without a shell (a git host) or whose sshd sets AllowStreamLocalForwarding no never takes the companion: leave it out (nurelcode companion uninstall HOST). Once it is fixed, nurelcode companion install restarts the companion, which tries again; a new connection to it is tried after an hour.` : undefined }
  const wait = Math.min(RIDE_WAIT_MS * 2 ** (tries - 1), RIDE_WAIT_CAP_MS)
  return { reason, tries, at: now + wait, line: tries === 1 ? `could not ride along on ssh's shared connection ${hash}: ${message}; trying again in ${wait / 1000} s, then less often` : undefined }
}

const RIDE_TRIES = 8
const RIDE_WAIT_MS = 2000
const RIDE_WAIT_CAP_MS = 120000
const RIDE_FORGET_MS = 3600000

// A line in the companion's log: its LaunchAgent's output, or the terminal it runs in.
const log = (line) => {
  keepLog()
  process.stdout.write(`${new Date().toISOString()} ${line}\n`)
}

/**
 * Keeps the companion's log (its LaunchAgent's output, src/companion-install.js) under LOG_LIMIT: once
 * past it, it is copied to companion.log.1 (the copy before goes) and emptied in place. Only when this
 * process's output is that file; launchd appends to it, so what follows lands at its start.
 */
function keepLog() {
  const file = path.join(macDirectory(), "companion.log")
  const output = fstatSync(1)
  const info = statSync(file, { throwIfNoEntry: false })
  if (!info || info.ino !== output.ino || info.dev !== output.dev || info.size <= LOG_LIMIT) return
  copyFileSync(file, `${file}.1`)
  truncateSync(file, 0)
}

const LOG_LIMIT = 1024 * 1024

/**
 * nurelcode send FILE… [--to TARGET]: hands files to NurelCode on a machine this Mac is connected to
 * (nurelcode ssh, or plain ssh with nurelcode companion): a picture or PDF attaches to its prompt as
 * a paste does, any other file lands in its project's .nurel/attachments. With several NurelCode
 * sessions connected it picks the one focused last, else the newest; --to names one by its project
 * folder, host, the destination given to nurelcode ssh, or its id.
 */
async function sendCommand(args) {
  const to = args.includes("--to") ? args[args.indexOf("--to") + 1] : args.find((arg) => arg.startsWith("--to="))?.slice(5)
  // Without its target, --to would send to whichever NurelCode is found.
  if (args.includes("--to") && to === undefined) throw new Error("nurelcode send --to needs a TARGET: a project folder, host, ssh destination or session id; see nurelcode send --help")
  const files = args.filter((arg, index) => arg !== "--to" && args[index - 1] !== "--to" && !arg.startsWith("--to="))
  if (!files.length || to === "") throw new Error("Use nurelcode send FILE… [--to TARGET]; see nurelcode send --help")
  const read = await Promise.all(files.map(async (file) => {
    const info = await stat(file).catch(() => { throw new Error(`${file} does not exist`) })
    if (!info.isFile()) throw new Error(`${file} is not a file`)
    if (info.size > FILE_LIMIT) throw new Error(`${file} is over ${FILE_LIMIT / 1048576} MB`)
    return { name: path.basename(file), data: (await readFile(file)).toString("base64") }
  }))
  const companions = await liveCompanions(macDirectory())
  const close = () => companions.forEach((companion) => companion.link.close())
  const sessions = companions.flatMap((companion) => companion.sessions.map((session) => ({ ...session, companion })))
  const target = sessions.filter((session) => !to || [session.id, session.host, session.project, path.basename(session.project), String(session.pid),
    session.companion.destination, session.companion.destination?.replace(/^[^@]*@/, "")].includes(to) || session.id.startsWith(to))
    .sort((a, b) => Number(b.focused) - Number(a.focused) || b.at - a.at)[0]
  if (!target) {
    close()
    if (!companions.length) throw new Error("No nurelcode ssh connection runs on this Mac (nor nurelcode companion)")
    if (!sessions.length) throw new Error(`No NurelCode on ${companions.map((companion) => companion.destination ?? companion.host).join(", ")} has found the companion yet: start it there, or wait a moment`)
    throw new Error(`No connected NurelCode matches --to ${to}. Connected: ${sessions.map((session) => `${path.basename(session.project) || session.id} on ${session.host} (${session.id})`).join(", ")}`)
  }
  const where = `NurelCode in ${target.project || "its folder"} on ${target.host}`
  // One file at a time, each told as it lands.
  for (const file of read) {
    const line = await target.companion.link.request("send", { session: target.id, name: file.name, data: file.data }, { timeout: 120000 })
      .then((reply) => `Sent ${file.name} to ${where}: ${reply.attached ? "attached to its prompt" : `saved at ${reply.file}`}`, (error) => {
        process.exitCode = 1
        return `${file.name} was not sent to ${where}: ${error.message}`
      })
    process.stdout.write(`${line}\n`)
  }
  close()
}

/**
 * The companions this Mac runs (their sockets in its companion folder), with the NurelCode sessions
 * connected to each: [{ link, host, destination, sessions }]; the caller closes each link.
 */
export async function liveCompanions(folder) {
  const names = (await readdir(folder).catch(() => [])).filter((name) => name.endsWith(".sock"))
  const found = await Promise.all(names.map(async (name) => {
    // nurelcode remote's companion answers this Mac's own nurelcode send with the token it keeps beside its socket.
    const token = await readFile(path.join(folder, name.replace(/\.sock$/, ".token")), "utf8").catch(() => undefined)
    return new Promise((resolve) => {
      const socket = net.connect(path.join(folder, name))
      const timer = setTimeout(() => {
        socket.destroy()
        resolve(undefined)
      }, 1000)
      socket.once("error", () => {
        clearTimeout(timer)
        resolve(undefined)
      })
      socket.once("connect", () => {
        const link = peer(socket)
        link.request("hello", { role: "send", ...token ? { token } : {} }, { timeout: 1000 }).then(async (hello) => {
          const listed = await link.request("sessions", {}, { timeout: 1000 })
          clearTimeout(timer)
          resolve({ link, host: hello.host, destination: hello.destination, sessions: listed.sessions ?? [] })
        }).catch(() => {
          clearTimeout(timer)
          link.close()
          resolve(undefined)
        })
      })
    })
  }))
  return found.filter(Boolean)
}
