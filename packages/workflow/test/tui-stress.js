import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { privateBinary } from "../src/runtime.js"

const cases = ["small", "moderate-history", "huge-part", "interrupted-stream", "live-window", "team-tasks"]
const selected = process.argv[2]
if (selected === "--help" || selected === "-h") {
  console.log(`Isolated native TUI stress checks on the pinned runtime (Python 3 + POSIX PTY required).
Usage: node test/tui-stress.js [${cases.join("|")}]
Omit a case to run all cases. team-tasks includes an event refresh and restart check.
Runs the private runtime setup installs; NURELCODE_TEST_OPENCODE names another runtime binary.
Uses fake inference and temporary HOME/XDG directories; never reads live sessions.
Retains synthetic SQLite, terminal captures and a summary under the printed evidence path.`)
  process.exit(0)
}
if (selected && !cases.includes(selected)) {
  console.error(`Unknown case ${selected}; use --help.`)
  process.exit(2)
}

const child = spawn("python3", [fileURLToPath(new URL("./fixtures/tui-stress/run.py", import.meta.url)), process.execPath, process.env.NURELCODE_TEST_OPENCODE ?? privateBinary()], {
  stdio: "inherit",
  env: { ...process.env, NUREL_STRESS_CASE: selected ?? "" },
})
// The Python runner owns and cleans its isolated native children on interruption.
const stop = (signal) => child.kill(signal)
const interrupt = () => stop("SIGINT")
const terminate = () => stop("SIGTERM")
process.on("SIGINT", interrupt)
process.on("SIGTERM", terminate)
// Each case bounds its own launch (30 s) and its own work (14 to 180 s, fixtures/tui-stress/run.py);
// this only ends a runner that hangs, so it is above their sum.
const timer = setTimeout(terminate, 600000)
child.once("error", (error) => {
  console.error(error.message)
  clearTimeout(timer)
  process.exitCode = 1
})
child.once("close", (code, signal) => {
  clearTimeout(timer)
  process.removeListener("SIGINT", interrupt)
  process.removeListener("SIGTERM", terminate)
  process.exitCode = code ?? (signal ? 1 : 0)
})
