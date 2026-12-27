// NurelCode's own processes (nurelcode, nurel, collab) end on a rejection nothing handled, as Node.js
// would, but give the terminal back first and then say what it was where the shell shows it: the
// loading screen (src/launch-screen.js) holds the output streams on the alternate screen, and Node's
// own report would be drawn there and vanish with it. release() gives the terminal back (the
// screen's release, which also replays what the launch said meanwhile); the exit is 1.
export function endOnUnhandled(release = () => {}) {
  process.on("unhandledRejection", (reason) => {
    try { release() } catch {}
    process.stderr.write(`NurelCode stopped on an error nothing handled: ${reason instanceof Error ? reason.stack : String(reason)}\n`)
    process.exit(1)
  })
}
