import { hooks } from "./engine/index.js"
import { LAUNCHER_VARIABLE, watchLaunchers } from "./signals.js"
import { startupTimed } from "./startup.js"

// A runtime ends with the nurelcode that launched it. A launcher that can forwards its own end
// (SIGINT, SIGTERM, a closed terminal's SIGHUP: src/signals.js forwardSignals); one killed outright
// (SIGKILL, or an SSH connection dropped without tmux taking the launcher first) cannot, and its
// runtime and server ran on with nothing on screen. This plugin watches the launchers the runtime
// was started by (LAUNCHER_VARIABLE) and, once one is gone, ends the runtime as a closed terminal
// does: SIGHUP, which its terminal UI answers by restoring the terminal and exiting, and which ends
// a headless run. While every launcher lives (tmux detached, /restart's first launcher waiting on the
// next) it keeps running. The runtime imports a plugin module once, so one watch serves every Instance.
export default startupTimed("launcher-plugin", launcherPlugin)

const watch = { stop: undefined }

async function launcherPlugin() {
  watch.stop ??= watchLaunchers(process.env[LAUNCHER_VARIABLE] ?? "", () => {
    process.stderr.write(`NurelCode's launcher is gone (${process.env[LAUNCHER_VARIABLE]}); the runtime ends with it.\n`)
    process.kill(process.pid, "SIGHUP")
    // A runtime still running long after is killed: nothing is left to show it.
    setTimeout(() => process.kill(process.pid, "SIGKILL"), 15000).unref()
  })
  return hooks({})
}
