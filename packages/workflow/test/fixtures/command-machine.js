import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import path from "node:path"
import { promisify } from "node:util"

// A trusted fixture command through the machine boundary, using only execFile's owned child.
// No production process discovery or cleanup table is part of this contract fixture.
export function commandMachine(root, executable) {
  return {
    settings: async () => ({ waitMs: 1000 }),
    acquire: async () => ({ release: async () => {} }),
    async run({ directory, command, env, deadline, signal, maxOutputBytes }) {
      assert(path.resolve(directory) === root || path.resolve(directory).startsWith(root + path.sep))
      assert(command.startsWith(`exec '${executable.replaceAll("'", "'\\''")}' `))
      const started = Date.now()
      const answer = await promisify(execFile)("/bin/sh", ["-c", command], {
        cwd: directory, env, signal, timeout: Math.max(1, Math.min(60000, deadline - Date.now())), maxBuffer: maxOutputBytes,
      }).then((result) => ({ ...result, code: 0, passed: true }), (error) => ({
        stdout: error.stdout ?? "", stderr: error.stderr ?? error.message, code: Number.isInteger(error.code) ? error.code : null,
        passed: false, timedOut: error.killed === true, aborted: signal?.aborted === true,
      }))
      return { ...answer, elapsedMs: Date.now() - started }
    },
  }
}
