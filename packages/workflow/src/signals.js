import { constants } from "node:os"
import { alive } from "./lock.js"
import { processIdentity } from "./processes.js"

// Forward termination signals, including SIGHUP from a closed terminal, so the
// runtime exits with the launcher instead of being orphaned. forwarded(signal) hears each one.
// A child that ignores them would keep itself and the launcher waiting on it alive for good, so a
// second signal, or the child still running graceMs after the first, kills it outright. A second
// SIGHUP is no second signal: a closed terminal sends one to the launcher's group and its shell
// passes another on, and the child gets to end as a closed terminal ends it.
export function forwardSignals(child, forwarded = () => {}, { graceMs = 10000 } = {}) {
  const state = { asked: false, timer: undefined }
  const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) => {
    const handler = () => {
      forwarded(signal)
      // A child that has ended needs nothing more, nor a timer that would hold this process.
      if (child.exitCode !== null || child.signalCode !== null) return
      if (state.asked) return void (signal !== "SIGHUP" && child.kill("SIGKILL"))
      state.asked = true
      child.kill(signal)
      state.timer = setTimeout(() => child.kill("SIGKILL"), graceMs)
    }
    process.on(signal, handler)
    return [signal, handler]
  })
  child.once("exit", () => clearTimeout(state.timer))
  return () => {
    clearTimeout(state.timer)
    handlers.forEach(([signal, handler]) => process.off(signal, handler))
  }
}

// The launchers a runtime ends with (src/launcher-plugin.js), in its environment: each "pid:start"
// (start as processStarted reads it), separated by spaces. A launcher that /restart starts again
// is told its starter's (RELAUNCH_VARIABLE) and adds its own, so killing the first ends the runtime
// of the last. Neither reaches a nurelcode run in a session's shell (src/engine/index.js runtimeEnv).
export const LAUNCHER_VARIABLE = "NUREL_LAUNCHER"
export const RELAUNCH_VARIABLE = "NUREL_RELAUNCHED_BY"
// Two readings of one process's start differ by up to a second (src/processes.js).
const START_SLACK_MS = 2000

/**
 * Calls gone once when any of launchers (LAUNCHER_VARIABLE's value) has ended: its pid is no
 * process, an unreaped exited process, or another process (one that started at another time). Whether it is alive is asked
 * every intervalMs, its start every tenth time. The watch keeps no process alive; returns what stops it.
 */
export function watchLaunchers(launchers, gone, { intervalMs = 1000, started, identify = processIdentity } = {}) {
  const watched = launchers.split(" ").flatMap((item) => {
    const [pid, start] = item.split(":").map(Number)
    return Number.isSafeInteger(pid) && pid > 0 && Number.isFinite(start) ? [{ pid, start }] : []
  })
  if (!watched.length) return () => {}
  const state = { ticks: 0, checking: false, stopped: false }
  const timer = setInterval(() => {
    if (state.stopped || state.checking) return
    state.checking = true
    state.ticks += 1
    const full = state.ticks % 10 === 0
    void Promise.all(watched.map(async (item) => {
      if (!alive(item.pid)) return true
      if (!full) return false
      // Keep the start-only observer option for callers that supply it. The default reads state
      // and start together: kill(pid, 0) still succeeds for an exited child awaiting its parent.
      // An unreadable identity (ps failing under load) tells nothing; a gone pid shows above.
      return replaced(started ? { start: await started(item.pid) } : await identify(item.pid), item.start)
    })).then((ended) => {
      if (state.stopped || !ended.includes(true)) return
      state.stopped = true
      clearInterval(timer)
      gone()
    }).catch(() => {}).finally(() => { state.checking = false })
  }, intervalMs)
  timer.unref?.()
  return () => { state.stopped = true; clearInterval(timer) }
}

/**
 * Whether the launcher "pid:start" has ended, as watchLaunchers judges it: its pid is no process,
 * an unreaped exited one, or another process. One that cannot be told (a malformed value, ps
 * failing for a pid that is still a process) has not; a read that failed because the launcher
 * exited as it was read (ps finds no such process) is told by looking at the pid again.
 */
export async function launcherEnded(launcher, options) {
  return ["gone", "replaced"].includes(await launcherState(launcher, options))
}

/**
 * What became of the launcher "pid:start": "running" (its pid is that process still), "gone" (no
 * process, or an unreaped exited one), "replaced" (its pid is another process now, one that started at
 * another time) or "unknown" (a malformed value, or a pid whose start cannot be read). Only "running"
 * makes a signal to the pid safe.
 */
export async function launcherState(launcher, { identify = processIdentity } = {}) {
  const [pid, start] = launcher.split(":").map(Number)
  if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(start)) return "unknown"
  if (!alive(pid)) return "gone"
  const current = await identify(pid)
  if (!current) return alive(pid) ? "unknown" : "gone"
  if (/^[ZXx]/.test(current.state ?? "")) return "gone"
  return current.start !== undefined && Math.abs(current.start - start) > START_SLACK_MS ? "replaced" : "running"
}

// Whether a launcher's pid now reads (current: processIdentity's) as an unreaped exited process or
// another process, one that started at another time.
const replaced = (current, start) => /^[ZXx]/.test(current?.state ?? "") || current?.start !== undefined && Math.abs(current.start - start) > START_SLACK_MS

export function exitCode(code, signal) {
  return code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 0)
}

// What a launcher writes to its terminal once the runtime has ended. A terminal UI turns on mouse
// reports, focus events and bracketed paste; a runtime that dies without turning them off (killed,
// crashed, its connection gone) leaves the shell printing every mouse move as escape codes. Turning
// them off again is harmless after a clean exit. Popping the enhanced key modes, showing the cursor
// and leaving the alternate screen are only for an abnormal end: after a clean one they would undo
// the shell's own key modes or move the cursor over the exit screen.
// `screen` is where a program on another machine (nurelcode ssh's HOST) left the terminal, when known.
// Leaving the alternate screen puts the cursor back from the slot ESC 7 also saves, and Terminal.app
// shares that slot between the screens: a program that saved its cursor there (tmux does) moves the
// shell's cursor to where it saved it. So from "alternate" the shell's screen is cleared and what
// follows starts at its top (the scrollback keeps what was there); on "main" the alternate screen is
// not left at all and what follows continues below the program's last output. Either way a scroll
// region the program left is reset, which moves the cursor home: on "main", and when the screen is
// not known, it is reset between a save and a restore of the cursor.
export function terminalRestore(code, signal, screen) {
  const modes = "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[?2004l"
  if (code === 0 && !signal) return modes
  const keys = `${modes}\x1b[<u\x1b[>4;0m\x1b[?25h`
  if (screen === "alternate") return `${keys}\x1b[?1049l\x1b[0m\x1b[r\x1b[H\x1b[2J`
  // The colors are reset before the cursor is saved, so restoring it brings no colors back.
  if (screen === "main") return `${keys}\x1b[0m\x1b7\x1b[r\x1b8\r\n`
  return `${keys}\x1b[?1049l\x1b7\x1b[r\x1b8\x1b[0m\r\n`
}
