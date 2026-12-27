import { rmSync } from "node:fs"
import { rm } from "node:fs/promises"

// node:test runs a test's after hooks in the order they were registered, so a folder removed by
// an early hook can be written again by a later one (a slot or runner release). Registering the
// removal from inside an after hook puts it behind every hook registered by then. A job the test
// left running (a review's timeout marking its record "timed out") can still write after every
// hook, so each folder is removed once more when the test process exits.
const folders = new Set()
process.once("exit", () => { for (const directory of folders) rmSync(directory, { recursive: true, force: true }) })

export function removeLast(t, directory) {
  folders.add(directory)
  // A late writer can add a file while the folder is being removed (ENOTEMPTY): the removal is tried again.
  t.after(() => { t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })) })
}
