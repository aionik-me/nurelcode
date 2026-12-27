import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { teamStore } from "../../src/team-store.js"

// The caller lowers only this child's file limit before starting Node, on macOS and Linux alike.
const limit = spawnSync("/bin/sh", ["-c", "ulimit -n"], { encoding: "utf8" })
assert.equal(limit.status, 0, limit.stderr)
assert.equal(Number(limit.stdout.trim()), 64)
await teamStore(process.argv[2])
process.stdout.write(JSON.stringify({ openFiles: 64 }))
