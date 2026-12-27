import { ChildProcess } from "node:child_process"
import { appendFileSync, existsSync } from "node:fs"
import { userInfo } from "node:os"
import path from "node:path"

// Loaded into every test process by test/run.js, and through NODE_OPTIONS into the node processes
// tests start. No process is started on the user's own runtime database, which holds every session
// of their real NurelCode: the runner points the XDG folders at its own, and an environment a test
// built from the real home (userInfo, whatever HOME says) is refused here, naming the variable.
// Every process started is recorded in NUREL_TEST_SPAWNS (its pid and when), so that the runner
// names and stops what a run left running.
const real = path.join(userInfo().homedir, ".local", "share", "nurelcode", "runtime", "opencode.db")
const spawn = ChildProcess.prototype.spawn
ChildProcess.prototype.spawn = function (options) {
  const database = options?.env?.OPENCODE_DB
  if (database && path.resolve(database) === real) {
    process.stderr.write(`Tests must not use the user's runtime database: refused ${options.file} with OPENCODE_DB=${database}. Give the test a home or XDG_DATA_HOME of its own.\n`)
    throw new Error(`Tests must not use the user's runtime database (${database})`)
  }
  const result = spawn.call(this, options)
  // A process left running after its run ended has nowhere to record what it starts.
  const record = process.env.NUREL_TEST_SPAWNS
  if (this.pid && record && existsSync(path.dirname(record))) appendFileSync(record, `${this.pid} ${Date.now()}\n`)
  return result
}
