import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { privateBinary, withRuntimeLaunch } from "../../src/runtime.js"
import { runtimeFolders } from "../../src/engine/index.js"

// Setup's validation calls cli.js directly; unlike entry.js it keeps its real command line. This
// process likewise names its managed binary in argv, so its own ps row must not prove a live runtime.
const folder = process.env.NUREL_LAUNCH_SELF_FOLDER
const home = process.env.NUREL_LAUNCH_SELF_HOME
assert.ok(folder && home)
assert.deepEqual(process.argv.slice(2), ["--runtime", privateBinary(folder)])
const folders = runtimeFolders({ HOME: home })
const launch = () => withRuntimeLaunch(privateBinary(folder), path.join(home, "version.json"), () => runtimeFolders({ HOME: home }).data.active, { folder, data: { HOME: home } })
// The parent owns the input pipe: EOF also ends the peer if this helper is interrupted before its
// finally block runs, so a timed-out test cannot leave an unbounded process behind.
const peer = process.env.NUREL_LAUNCH_SELF_PEER === "yes" ? spawn(process.execPath, ["-e", "process.stdin.resume(); process.stdin.once('end', () => process.exit(0)); process.stdout.write('ready')"],
  { argv0: path.join(process.env.NUREL_LAUNCH_SELF_PEER_ROOT ?? folder, "bin", "nurelcode"), stdio: ["pipe", "pipe", "pipe"] }) : undefined
const closed = peer && once(peer, "close")
try {
  if (peer) await once(peer.stdout, "data")
  // An external scoped verifier may restrict ps to these actual owned handles. Normal tests use
  // the OS directly; neither version supplies a synthetic process row to the implementation.
  if (process.env.NUREL_LAUNCH_SELF_SCOPE) await writeFile(process.env.NUREL_LAUNCH_SELF_SCOPE, JSON.stringify({ caller: process.pid, peer: peer?.pid }))
  if (peer) {
    assert.equal(await launch(), folders.data.shared, "another real process still names the managed runtime")
    assert.equal(await readFile(path.join(folders.data.shared, "snapshot", "project", "HEAD"), "utf8"), "ref")
    peer.stdin.end()
    await closed
    assert.equal(peer.exitCode, 0, "the owned input pipe closes the peer")
    if (process.env.NUREL_LAUNCH_SELF_SCOPE) await writeFile(process.env.NUREL_LAUNCH_SELF_SCOPE, JSON.stringify({ caller: process.pid }))
  }
  assert.equal(await launch(), folders.data.own, "the launcher itself is no running runtime")
  assert.equal(await readFile(path.join(folders.data.own, "snapshot", "project", "HEAD"), "utf8"), "ref")
  process.stdout.write(JSON.stringify({ migrated: true, genuinePeerHeldMigration: Boolean(peer) }) + "\n")
} finally {
  if (peer?.exitCode === null && peer.signalCode === null) {
    peer.kill("SIGTERM")
    await closed
  }
}
