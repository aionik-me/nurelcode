import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { writeSync } from "node:fs"
import { appendFile, chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { isatty } from "node:tty"
import { terminalRestore } from "./signals.js"
import { RENDEZVOUS_SH, nurelFolders } from "./folders.js"

// How the connections nurelcode ssh and nurelcode remote make (src/companion-ssh.js) end, and come
// back after a drop: why each ended, in a log of its own
// on this Mac; the waits between reconnects; the terminal put back between them; and a read-only
// look at HOST after a drop (or nurelcode remote --doctor) that says what else ended there and why.

/**
 * Where each ended connection is told in one line: the time, host, the run it was part of,
 * duration, exit, why, and whether the run connected again (runLog). 0600.
 */
export const SESSIONS_LOG = path.join(nurelFolders().state, "ssh-sessions.log")
// Older lines go once the log passes this; a line is about 150 bytes.
const LOG_LIMIT = 256 * 1024
const LOG_KEEP = 1000

/**
 * The waits before each reconnect, in seconds (the last repeats), and how long a drop is retried. The
 * first try connects again almost every time (67 of 68 drops in a night's log), so it comes at once.
 */
export const RECONNECT_DELAYS = [0.25, 2, 4, 8, 15]
export const RECONNECT_BUDGET_MS = 10 * 60 * 1000
// A connection that drops again this soon after it came back (a flapping link) is the same outage.
const STEADY_MS = 60000

// Why ssh ended, read from its error output: a sign-in refused is never retried, a connection that
// went (or could not be made again) is.
const AUTH = [
  [/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i, "host key not trusted"],
  [/Permission denied|Too many authentication failures|No more authentication methods|Authentication failed/i, "permission denied"],
]
const LOST = [
  [/Timeout, server .* not responding/i, "no answer to keepalives"],
  [/Connection reset/i, "connection reset"],
  [/Broken pipe/i, "broken pipe"],
  [/closed by remote host|Connection closed by /i, "closed by the remote host"],
  [/timed out/i, "timed out"],
  [/Connection refused/i, "connection refused"],
  [/Network is unreachable|No route to host|Host is down/i, "network unreachable"],
  [/Could not resolve hostname|Name or service not known|nodename nor servname|Temporary failure in name resolution/i, "host name not resolved"],
  [/Software caused connection abort|Connection aborted/i, "connection aborted"],
  [/Corrupted MAC|message authentication code incorrect|Bad packet length/i, "connection corrupted"],
]
// The lines ssh itself writes when a connection it had signed in on goes: once signed in, its error
// output carries HOST's command's too, whose own "Connection refused" (a curl there) is no drop. A
// connection that is up can no longer be refused or fail to resolve: those come before the sign-in,
// when nothing of HOST's has run, and all ssh says then is read.
const OWN = /^(?:Timeout, server |client_loop: |packet_write_(?:wait|poll): |Read from remote host |Write failed: |Connection to \S+ closed by remote host|Connection (?:reset|closed) by |ssh_dispatch_run_fatal: |Corrupted MAC|Bad packet length|Received disconnect from |Disconnected from |mux_client_|Shared connection to )/
// Signals that mean the user ended ssh (a key, a closed terminal, kill); any other is a failure.
const USER_SIGNALS = new Set(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"])

/** What each kind of end is called in the line printed after ssh ends. */
export const ENDS = { quit: "user quit", lost: "connection lost", auth: "sign-in refused", failed: "remote command failed", unreachable: "could not connect" }

/**
 * How one ssh run ended: { kind, reason }, kind one of ENDS' keys. code and signal: ssh's exit;
 * stderr: its error output (the shared connection's too); connected: whether it had signed in;
 * dropped: whether the shared connection under it ended by itself (nurelcode remote's), which is
 * a lost connection whatever ssh printed; forwarded: a signal this process got and passed on to
 * ssh while it ran (forwardSignals), which makes the end the user's. The reason is a fixed phrase,
 * never ssh's own words.
 */
export function endedHow({ code, signal, stderr = "", connected = true, dropped = false, forwarded }) {
  if (signal) return { kind: USER_SIGNALS.has(signal) ? "quit" : "failed", reason: signal }
  // OpenSSH ends with 255 on a hangup (a closed terminal), Ctrl+C or TERM, and the shared connection
  // under it ends with it: no drop, though it looks like one.
  if (forwarded) return { kind: "quit", reason: forwarded }
  if (code !== 255) return code === 0 ? { kind: "quit", reason: "exit 0" } : { kind: "failed", reason: `exit ${code}` }
  // Only a try that never signed in was refused: once signed in, ssh's output still holds what the
  // sign-in said (a mistyped password's "Permission denied, please try again"), which a later drop is not.
  const auth = !connected && AUTH.find(([pattern]) => pattern.test(stderr))
  if (auth) return { kind: "auth", reason: auth[1] }
  const said = connected ? stderr.split("\n").map((line) => line.replace(/^\r+/, "")).filter((line) => OWN.test(line)).join("\n") : stderr
  const lost = LOST.find(([pattern]) => pattern.test(said))
  if (!lost && !dropped) return { kind: "failed", reason: "exit 255" }
  return { kind: connected ? "lost" : "unreachable", reason: lost?.[1] ?? "connection closed" }
}

/**
 * Runs attempt(again) and, while what it reports is a lost connection and `retry` holds, waits
 * (RECONNECT_DELAYS) and runs it again, printing why. attempt resolves { connected, how, code,
 * signal, ... }: connected says it signed in (and then ran until how ended it). After a drop only a
 * connection that could not be made yet is tried again, for RECONNECT_BUDGET_MS from the drop; a
 * connection that drops again within STEADY_MS of coming back keeps that drop's growing waits and
 * budget, so a flapping link is not retried forever. A
 * sign-in refused, a command that failed or the user stop it. Ctrl+C in a wait stops (stopped: the
 * signal's name). Each attempt's end, and a stop, goes to the run's log (runLog), saying whether
 * the run connects again. Resolves the last attempt's result, with stopped or gaveUp when one applies.
 * dropLine(reason, seconds): the line printed when a connection is lost.
 */
export async function reconnecting(attempt, { destination, retry, dropLine, log }) {
  const run = async (again, lost) => {
    const started = Date.now()
    const result = await attempt(again)
    const retried = result.connected ? result.how.kind === "lost" && retry : lost !== undefined && result.how.kind === "unreachable"
    const outage = lost !== undefined && (!result.connected || Date.now() - started < STEADY_MS)
    const gaveUp = retried && outage && Date.now() - lost.at > RECONNECT_BUDGET_MS
    await log.ended({ ...result, started }, retried && !gaveUp ? "reconnect" : "end")
    if (!retried) return result
    if (gaveUp) return { ...result, gaveUp: true }
    return wait(result, outage ? { ...lost, reason: result.how.reason, tries: lost.tries + 1 } : { at: Date.now(), reason: result.how.reason, tries: 0 })
  }
  const wait = async (result, lost) => {
    const seconds = RECONNECT_DELAYS[Math.min(lost.tries, RECONNECT_DELAYS.length - 1)]
    const started = Date.now()
    const stopped = await pause(seconds, lost.tries ? `Still no connection to ${destination} (${lost.reason}). Reconnecting in ${seconds}s… (Ctrl+C stops)\n` : dropLine(lost.reason, seconds))
    if (!stopped) return run(true, lost)
    await log.stopped(started, stopped)
    return { ...result, stopped }
  }
  return run(false, undefined)
}

// Prints `line` and waits `seconds`; resolves undefined, or the name of a signal that ended the wait
// (Ctrl+C). Ctrl+C is caught before the line invites it.
function pause(seconds, line) {
  const names = ["SIGINT", "SIGTERM", "SIGHUP"]
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(undefined), seconds * 1000)
    const handlers = names.map((name) => [name, () => finish(name)])
    const finish = (signal) => {
      clearTimeout(timer)
      handlers.forEach(([name, handler]) => process.off(name, handler))
      resolve(signal)
    }
    handlers.forEach(([name, handler]) => process.once(name, handler))
    process.stderr.write(line)
  })
}

/**
 * Remembers this terminal's settings (stty -g) and runs ssh on it: spawn(args) starts ssh with the
 * terminal (its error output piped, for the caller to read). On a terminal ssh's output passes on
 * through this process, which notes whether HOST is on the alternate screen (screenAfter); nothing is
 * read from the terminal, so all the user types goes to ssh. restore() puts the terminal back after
 * ssh ended abnormally: raw mode off, echo on, and the modes a terminal UI on HOST left on (mouse
 * reports, bracketed paste, enhanced keys, a scroll region) off, with the escape codes the launcher
 * uses after a runtime that died (terminalRestore). HOST's screen decides where what follows goes:
 * from the alternate screen, the shell's screen is cleared and it starts at the top; on the shell's
 * screen, it continues below HOST's last output. said() is the text HOST left on its screen since it
 * last switched or cleared it (screenAfter), which a clear after a failure would hide; undefined when
 * ssh's output went straight to a terminal-less output.
 */
export function terminalKeeper() {
  const saved = isatty(0) ? spawnSync("stty", ["-g"], { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8" }).stdout?.trim() : ""
  const state = { screen: FRESH_SCREEN, piped: false, stop: () => {} }
  return {
    spawn: (args) => {
      const child = spawn("ssh", args, { stdio: ["inherit", isatty(1) ? "pipe" : "inherit", "pipe"] })
      state.screen = FRESH_SCREEN
      state.piped = Boolean(child.stdout)
      if (!child.stdout) return child
      const pass = (chunk) => {
        process.stdout.write(chunk)
        state.screen = screenAfter(state.screen, chunk.toString("latin1"))
      }
      child.stdout.on("data", pass)
      state.stop = () => {
        child.stdout.off("data", pass)
        child.stdout.destroy()
      }
      return child
    },
    said: () => state.piped ? Buffer.from(state.screen.text, "latin1").toString("utf8") : undefined,
    restore: () => {
      // A process on HOST's side may hold ssh's output open past the drop: what it still sends would
      // land after the terminal is put back, or amid the next connection's screen. It is discarded.
      state.stop()
      // The terminal may be gone (a closed window): a failed write changes nothing.
      if (isatty(1)) writeSafely(terminalRestore(255, null, state.screen.alternate ? "alternate" : "main"))
      if (saved) spawnSync("stty", [saved], { stdio: ["inherit", "ignore", "ignore"] })
    },
  }
}

// Whether ssh's output left HOST on the alternate screen, as a terminal reads it: a private mode set
// or reset (CSI ? Ps;...;Ps h or l) naming 47, 1047 or 1049 among its modes switches it, a full reset
// (ESC c) leaves it, and nothing inside a string (a title, a passthrough) counts. text: what HOST
// wrote since it last switched screens, reset or cleared the screen (CSI 2 J), without escape
// sequences, at most TEXT_LIMIT characters. A sequence cut between two reads waits in tail for the rest.
const FRESH_SCREEN = { alternate: false, tail: "", text: "" }
const ALTERNATE = new Set(["47", "1047", "1049"])
const TEXT_LIMIT = 4096
// Each escape sequence, split out with what lies between: a control sequence, a string (a title, a
// passthrough, ended by BEL, ST or the next escape) and any other escape.
const SEQUENCE = /(\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[P_^X](?:[^\x07\x1b]|\x1b[^\\])*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]?)/
const UNFINISHED = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*|[P_^X](?:[^\x07\x1b]|\x1b[^\\])*\x1b?)?$/

/** screen (FRESH_SCREEN at first) after ssh wrote `text` (a read of its output, as latin1). */
export function screenAfter(screen, text) {
  const pending = screen.tail + text
  // A string never ended is not held without bound: it counts as read.
  const tail = UNFINISHED.exec(pending)?.[0] ?? ""
  const held = tail.length <= 4096 ? tail : ""
  // split keeps each sequence (odd places) between the text around it (even places).
  const read = pending.slice(0, pending.length - held.length).split(SEQUENCE).reduce((now, part, index) => {
    if (index % 2 === 0) return { ...now, text: (now.text + part).slice(-TEXT_LIMIT) }
    if (part === "\x1bc") return { alternate: false, text: "" }
    if (part === "\x1b[2J") return { ...now, text: "" }
    const mode = /^\x1b\[\?([\d;:]*)([hl])$/.exec(part)
    return mode && mode[1].split(";").some((name) => ALTERNATE.has(name.split(":")[0])) ? { alternate: mode[2] === "h", text: "" } : now
  }, { alternate: screen.alternate, text: screen.text })
  return { alternate: read.alternate, tail: held, text: read.text }
}

/**
 * What HOST's command last said, from what ssh passed on of it (terminalKeeper's said(), else its
 * error output): its last three lines with text, without control characters or ssh's own line
 * about the connection closing.
 */
export function lastWords(text) {
  return text.split("\n")
    .map((line) => line.replace(/\r+$/, "").split("\r").at(-1).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").trim().slice(0, 300))
    .filter((line) => line && !/^(?:Shared c|C)onnection to \S+ closed\.$/.test(line))
    .slice(-3)
}

function writeSafely(text) {
  try {
    writeSync(1, text)
  } catch {
    // No terminal to restore.
  }
}

/**
 * The lines SESSIONS_LOG gets for one run of nurelcode ssh or nurelcode remote (command), each
 * naming the run (run=ID, made here, and run: 8 hex digits) so that its connections, however many
 * drops it reconnected after, read as one run. ended(result, then): a connection that ended, or a try that could not
 * connect (result: started, code, signal, how from endedHow), then "reconnect" when the run
 * connects again after it and "end" when the run ends with it. stopped(started, signal): the user
 * ended the run while it waited or signed in again; it ends there. diagnosis(fields): what a look
 * at HOST found (readDiagnosis's fields). Only those: no options, no output of ssh's. A line that
 * cannot be written is said on the terminal, and never ends the run.
 */
export function runLog({ command, destination }) {
  const run = randomBytes(4).toString("hex")
  const line = (fields) => appendLog(`${new Date().toISOString()} host=${safe(destination)} command=${command} run=${run} ${fields}`)
    .catch((error) => process.stderr.write(`nurelcode: could not write ${SESSIONS_LOG}: ${error.message}\n`))
  const ended = (result, then) => line(`duration=${Math.max(0, Math.round((Date.now() - result.started) / 1000))}s end=${result.signal ? `signal:${result.signal}` : `exit:${result.code}`} class=${result.how.kind} reason=${safe(result.how.reason)} then=${then}`)
  return {
    run,
    ended,
    stopped: (started, signal) => ended({ started, signal, how: { kind: "quit", reason: signal } }, "end"),
    diagnosis: (fields) => line(`diagnosis ${Object.entries(fields).map(([name, value]) => `${name}=${safe(value)}`).join(" ")}`),
  }
}

async function appendLog(line) {
  await mkdir(path.dirname(SESSIONS_LOG), { recursive: true, mode: 0o700 })
  await appendFile(SESSIONS_LOG, `${line}\n`, { mode: 0o600 })
  // A log made before, or by hand, is made private too.
  await chmod(SESSIONS_LOG, 0o600)
  if ((await stat(SESSIONS_LOG)).size <= LOG_LIMIT) return
  const lines = (await readFile(SESSIONS_LOG, "utf8")).split("\n").filter(Boolean)
  await writeFile(SESSIONS_LOG, `${lines.slice(-LOG_KEEP).join("\n")}\n`, { mode: 0o600 })
}

// A value as one word of a log line: what a destination or a process name could hold besides
// becomes "?", so no line is broken or forged.
const safe = (value) => String(value).replaceAll(" ", "-").replace(/[^\w.,:@%+[\]/-]/g, "?").slice(0, 200) || "-"

/** How long a connection ran, as people read it: 45s, 12m 3s, 2h 5m. */
export function duration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`
}

/**
 * The look at HOST after a drop, as one shell script run through the connection (sh -c): whether
 * logind ends the user's processes at logout (KillUserProcesses, linger), whether a tmux server and
 * NurelCode's hosts still run, and out-of-memory kills from the system journal or the kernel log
 * when the user may read them; then what explains the drop itself: how long HOST has been up, whether
 * sshd sends keepalives (ClientAliveInterval, ClientAliveCountMax: without them a silent link keeps
 * its session, and an attach, until TCP gives up), how many attaches of nurelcode remote's runs still
 * run (their records in the hosts folder, src/host.js runFiles), and the lines of sshd's and the
 * kernel's log of the last hour that end links. Reads only: it changes nothing and never asks for a
 * password. Each slow part is cut off after a second.
 */
export const DIAGNOSIS = String.raw`u=$(id -un 2>/dev/null); n=$(id -u 2>/dev/null)
t() { if command -v timeout >/dev/null 2>&1; then timeout 1 "$@"; else "$@"; fi; }
echo "user=$u"; echo "uid=$n"
if command -v loginctl >/dev/null 2>&1; then
  echo "logind=yes"
  echo "linger=$(t loginctl show-user "$u" -p Linger --value 2>/dev/null)"
  echo "kill=$(t loginctl show-session -p KillUserProcesses --value 2>/dev/null)"
fi
[ -f "/var/lib/systemd/linger/$u" ] && echo "lingerfile=yes"
echo "killconf=$(cat /etc/systemd/logind.conf /etc/systemd/logind.conf.d/*.conf 2>/dev/null | sed -n 's/^[[:space:]]*KillUserProcesses[[:space:]]*=[[:space:]]*\([A-Za-z]*\).*/\1/p' | tail -n 1)"
if command -v tmux >/dev/null 2>&1; then echo "tmux=$(tmux list-sessions 2>/dev/null | wc -l | tr -d ' ')"; else echo "tmux=missing"; fi
h=0
for f in "${RENDEZVOUS_SH}"/hosts/[0-9a-f]*.json; do
  p=$(sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p' "$f" 2>/dev/null | head -n 1)
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null && h=$((h + 1))
done
echo "hosts=$h"
o=""
if command -v journalctl >/dev/null 2>&1; then
  j=$(t journalctl --no-pager -o short-iso --since=-24h _TRANSPORT=kernel + SYSLOG_IDENTIFIER=systemd-oomd 2>&1); s=$?
  case "$s:$j" in 124:*|*"insufficient permissions"*|*"not seeing messages"*|*"No journal files"*) ;; *) o=journal ;; esac
fi
if [ -z "$o" ] && j=$(t dmesg 2>/dev/null); then o=dmesg; fi
echo "oomsrc=$o"
[ -n "$o" ] && printf '%s\n' "$j" | grep -E 'Killed process [0-9]+|systemd-oomd.*Killed' | tail -n 20 | cut -c1-300 | sed 's/^/oom: /'
[ -r /proc/uptime ] && echo "uptime=$(cut -d. -f1 /proc/uptime)"
for k in ClientAliveInterval ClientAliveCountMax; do
  echo "$(echo "$k" | tr 'A-Z' 'a-z')=$(cat /etc/ssh/sshd_config.d/*.conf /etc/ssh/sshd_config 2>/dev/null | grep -i -E "^[[:space:]]*$k[[:space:]]" | head -n 1 | awk '{print $2}')"
done
a=0
for f in "${RENDEZVOUS_SH}"/hosts/run-*[0-9a-f].json; do
  p=$(sed -n 's/^{"v":1,"pid":\([0-9][0-9]*\).*/\1/p' "$f" 2>/dev/null)
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null && a=$((a + 1))
done
echo "attaches=$a"
l=""
if command -v journalctl >/dev/null 2>&1; then
  k=$(t journalctl --no-pager -o short-iso --since=-1h SYSLOG_IDENTIFIER=sshd + SYSLOG_IDENTIFIER=sshd-session + _TRANSPORT=kernel 2>&1); s=$?
  case "$s:$k" in 124:*|*"insufficient permissions"*|*"not seeing messages"*|*"No journal files"*) ;; *) l=journal ;; esac
fi
echo "linksrc=$l"
[ -n "$l" ] && printf '%s\n' "$k" | grep -i -E 'Timeout, client not responding|Connection reset|Broken pipe|ssh_dispatch_run_fatal|link is down|carrier lost' | tail -n 50 | cut -c1-300 | sed 's/^/link: /'
exit 0`

// What ends a link, in the lines DIAGNOSIS finds in sshd's and the kernel's log: the field each is
// counted in, and how a person reads it.
const LINK_ENDS = [
  { field: "link-down", words: "link down", pattern: /link is down|carrier lost/i },
  { field: "sshd-timeout", words: "sshd gave up on a silent client", pattern: /Timeout, client not responding/i },
  { field: "reset", words: "connection reset", pattern: /Connection reset|Broken pipe|ssh_dispatch_run_fatal/i },
]

/**
 * What DIAGNOSIS printed, read: { fields, lines }. fields go to the log (recordDiagnosis); lines are
 * one line saying what runs on HOST and why things may have ended, one on what explains the drop
 * itself (HOST's uptime, sshd's keepalives, the attaches still running, what ended links in the last
 * hour), and a third with the fix the user may choose to run there when logind ends their processes
 * at logout.
 */
export function readDiagnosis(stdout, destination) {
  const output = stdout.split("\n")
  // The last of each, past anything a login script printed first.
  const found = Object.fromEntries(output.flatMap((line) => /^[a-z]+=/.test(line) ? [[line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()]] : []))
  const linger = /^(yes|no)$/.test(found.linger ?? "") ? found.linger : found.lingerfile === "yes" ? "yes" : found.logind ? "no" : undefined
  const kill = /^(yes|no)$/i.test(found.kill ?? "") ? found.kill.toLowerCase() : /^(yes|no)$/i.test(found.killconf ?? "") ? found.killconf.toLowerCase() : undefined
  const kills = found.oomsrc && found.oomsrc !== "none"
    ? output.filter((line) => line.startsWith("oom: ")).flatMap((line) => killed(line.slice(5), found.uid))
    : undefined
  const names = [...new Set((kills ?? []).map((item) => item.name))].slice(-3)
  const tmux = found.tmux === "missing" ? "tmux not installed" : Number(found.tmux) > 0 ? `tmux server running (${found.tmux} session${found.tmux === "1" ? "" : "s"})` : "tmux server not running"
  const hosts = Number(found.hosts) > 0 ? `${found.hosts} NurelCode host${found.hosts === "1" ? "" : "s"} running` : "no NurelCode host running"
  const logind = found.logind || kill ? `logind KillUserProcesses=${kill ?? "unknown"}, linger ${linger === "yes" ? "on" : linger === "no" ? "off" : "unknown"}` : undefined
  const span = found.oomsrc === "dmesg" ? "since boot" : "in 24 h"
  const memory = !kills ? "out-of-memory kills: unknown (no permission)"
    : kills.length ? `${kills.length} out-of-memory kill${kills.length === 1 ? "" : "s"} ${span} (${names.join(", ")}${kills.at(-1).at ? `; last at ${kills.at(-1).at}` : ""})`
      : `no out-of-memory kills ${span}`
  const advice = kill === "yes" && linger !== "yes"
    ? [`${destination} ends your processes when your last session there closes, tmux and NurelCode's hosts included. To keep them running, run on ${destination}: sudo loginctl enable-linger ${found.user || "$USER"}`]
    : []
  const interval = Number(found.clientaliveinterval || 0)
  const count = found.clientalivecountmax || "3"
  const keepalives = interval > 0 ? `sshd sends keepalives every ${interval} s, ending a session after ${count} unanswered`
    : "sshd sends no keepalives, so a silent link keeps its session, and its attach, until TCP gives up"
  const attached = Number(found.attaches) > 0 ? `${found.attaches} NurelCode UI${found.attaches === "1" ? "" : "s"} attached` : "no NurelCode UI attached"
  const events = found.linksrc ? output.filter((line) => line.startsWith("link: ")).map((line) => line.slice(6)) : undefined
  const ends = LINK_ENDS.map((end) => ({ ...end, seen: events?.filter((line) => end.pattern.test(line)) ?? [] }))
  const ended = !events ? "what ended links in the last hour: unknown (no permission to read sshd's and the kernel's log)"
    : ends.some((end) => end.seen.length) ? `in the last hour: ${ends.filter((end) => end.seen.length).map((end) => `${end.words} ${end.seen.length}× (last ${/^\d{4}-\d\d-\d\dT(\d\d:\d\d)/.exec(end.seen.at(-1))?.[1] ?? "unknown"})`).join(", ")}`
      : "in the last hour: no link ended in sshd's or the kernel's log"
  return {
    fields: { tmux: found.tmux ?? "unknown", hosts: found.hosts ?? "unknown", linger: linger ?? "unknown", "kill-user-processes": kill ?? "unknown",
      oom: kills ? String(kills.length) : "unknown", ...names.length ? { "oom-names": names.join(",") } : {},
      uptime: found.uptime ?? "unknown", "client-alive": interval > 0 ? `${interval}x${count}` : "0", attaches: found.attaches ?? "unknown",
      ...Object.fromEntries(ends.map((end) => [end.field, events ? String(end.seen.length) : "unknown"])) },
    lines: [`${destination}: ${[tmux, hosts, logind, memory].filter(Boolean).join(" · ")}`,
      `${destination}: ${[found.uptime && `up ${duration(Number(found.uptime) * 1000)}`, keepalives, attached, ended].filter(Boolean).join(" · ")}`, ...advice],
  }
}

// An out-of-memory kill of the user's in a line of the kernel log or systemd-oomd's: { name, at }.
// A kernel line names the process and, on newer kernels, its owner (UID:N); systemd-oomd names the
// unit it ended, under user-N.slice for the user's.
function killed(line, uid) {
  const at = /^\d{4}-\d\d-\d\dT(\d\d:\d\d)/.exec(line)?.[1]
  const kernel = /Killed process \d+ \(([^)]*)\)(?:.*?UID:(\d+))?/.exec(line)
  if (kernel) return kernel[2] === undefined || kernel[2] === uid ? [{ name: kernel[1], at }] : []
  const unit = /systemd-oomd.*Killed (\S+)/.exec(line)?.[1]
  if (!unit || !unit.includes(`/user-${uid}.slice/`)) return []
  return [{ name: path.posix.basename(unit).replace(/\.(?:scope|service)$/, ""), at }]
}
