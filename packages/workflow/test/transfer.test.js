import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { randomBytes } from "node:crypto"
import { listTransfers, parseLocation, planTransfer, rsyncEngine, runTransfer, sshHosts } from "../src/transfer.js"
import { removeLast } from "./fixtures/remove-last.js"

async function folders(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-transfer-")))
  removeLast(t, root)
  const source = path.join(root, "data")
  await mkdir(path.join(source, "models/sub"), { recursive: true })
  await writeFile(path.join(source, "models/big.bin"), randomBytes(3_000_000))
  await writeFile(path.join(source, "models/sub/mid.bin"), randomBytes(1_000_000))
  await writeFile(path.join(source, "notes.txt"), "small\n")
  await writeFile(path.join(source, "skip.tmp"), "excluded\n")
  return { root, source, destination: path.join(root, "copy"), workspace: path.join(root, "workspace") }
}

test("a folder goes over in parallel streams, largest first, and is verified file by file", async (t) => {
  const { source, destination, workspace } = await folders(t)
  const plan = await planTransfer({ source, destination, streams: 3, excludes: ["*.tmp"] })
  assert.deepEqual([plan.files, plan.streams.length, plan.streams[0].files[0]], [3, 3, "models/big.bin"], "the biggest file leads the first stream")
  const updates = []
  const record = await runTransfer(plan, { workspace, update: (change) => updates.push(change.state) })
  assert.deepEqual([record.state, record.verified, record.attempts], ["done", true, 1])
  assert.deepEqual(await readFile(path.join(destination, "models/big.bin")), await readFile(path.join(source, "models/big.bin")))
  assert.equal(await readFile(path.join(destination, "notes.txt"), "utf8"), "small\n")
  await assert.rejects(readFile(path.join(destination, "skip.tmp")), /ENOENT/, "excluded files stay behind")
  assert.ok(updates.includes("verifying") && updates.at(-1) === "done")
  assert.deepEqual((await listTransfers(workspace)).map((item) => [item.id, item.state]), [[record.id, "done"]])
})

test("a file damaged at the destination is found by the checksum pass and sent again", async (t) => {
  const { source, destination, workspace } = await folders(t)
  await runTransfer(await planTransfer({ source, destination, streams: 2 }), { workspace })
  // Same size and time, different bytes: only a checksum notices.
  const damaged = path.join(destination, "models/sub/mid.bin")
  const original = await readFile(path.join(source, "models/sub/mid.bin"))
  const bytes = Buffer.from(original)
  bytes[100] ^= 0xff
  await writeFile(damaged, bytes)
  const { utimes, stat } = await import("node:fs/promises")
  const times = await stat(path.join(source, "models/sub/mid.bin"))
  await utimes(damaged, times.atime, times.mtime)
  const again = await runTransfer(await planTransfer({ source, destination, streams: 2 }), { workspace })
  assert.deepEqual([again.state, again.verified], ["done", true])
  assert.ok(again.attempts >= 1)
  assert.deepEqual(await readFile(damaged), original)
})

test("locations are local paths or hosts this machine's SSH knows", async () => {
  assert.equal(parseLocation("/tmp/x").local, "/tmp/x")
  assert.deepEqual(parseLocation("me@gpu-box:/data/models", { hosts: ["gpu-box"] }), { host: "gpu-box", user: "me", path: "/data/models", text: "me@gpu-box:/data/models" })
  assert.throws(() => parseLocation("nowhere:/x", { hosts: ["gpu-box"] }), /Unknown host nowhere: add it to ~\/\.ssh\/config/)
  assert.match((await rsyncEngine()).binary, /rsync$/)
})

// Read without blocking the runtime's event loop (they once ran spawnSync there, for up to 25 s).
test("the hosts a transfer may name are read from the SSH config, none when there is none", async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-transfer-")))
  removeLast(t, root)
  await writeFile(path.join(root, "config"), "Host gpu-box build-*\n  HostName 10.0.0.2\nHost box\n")
  const hosts = sshHosts(path.join(root, "config"))
  assert.ok(hosts instanceof Promise)
  assert.deepEqual(await hosts, ["gpu-box", "box"])
  assert.deepEqual(await sshHosts(path.join(root, "none")), [])
  assert.ok(rsyncEngine({ NUREL_RSYNC: "/nonexistent/rsync" }) instanceof Promise)
})

test("one big file to another machine goes in parallel byte ranges, is verified by SHA-256, and resumes with only the missing ranges", async (t) => {
  const { chmod } = await import("node:fs/promises")
  const { createHash } = await import("node:crypto")
  const { runRangeTransfer } = await import("../src/transfer.js")
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-ranges-")))
  removeLast(t, root)
  // A stand-in for ssh: drops its options and the host, and runs the command here.
  const ssh = path.join(root, "fake-ssh")
  await writeFile(ssh, '#!/bin/sh\nwhile [ "$1" = "-o" ]; do shift 2; done\nshift\nexec sh -c "$1"\n')
  await chmod(ssh, 0o755)
  const file = path.join(root, "model.gguf")
  const data = randomBytes(5 * 1024 * 1024 + 12345)
  await writeFile(file, data)
  const remote = path.join(root, "remote")
  const plan = { source: { local: file, text: file }, destination: { host: "gpu-box", path: remote, text: `gpu-box:${remote}` }, folder: false, files: 1, bytes: data.length }
  const workspace = path.join(root, "workspace")
  const record = await runRangeTransfer(plan, { workspace, ssh, streams: 3 })
  assert.deepEqual([record.state, record.verified, record.streams, record.ranges], ["done", true, 3, [0, 1, 2]], record.error)
  assert.deepEqual(await readFile(path.join(remote, "model.gguf")), data)
  assert.equal(record.sha256, createHash("sha256").update(data).digest("hex"))
  // Interrupted after range 0: running again sends ranges 1 and 2 only.
  await rm(path.join(remote, "model.gguf"))
  const partial = path.join(remote, "model.gguf.nurel-partial")
  await writeFile(partial, Buffer.concat([data.subarray(0, 2 * 1024 * 1024), Buffer.alloc(data.length - 2 * 1024 * 1024)]))
  const sent = []
  const resumed = await runRangeTransfer(plan, { workspace, ssh, streams: 3, resume: { ...record, state: "running", ranges: [0], verified: undefined, sha256: undefined },
    update: (change) => sent.push(change.ranges?.length) })
  assert.deepEqual([resumed.state, resumed.verified], ["done", true], resumed.error)
  assert.deepEqual(await readFile(path.join(remote, "model.gguf")), data)
  assert.ok(!sent.includes(0), "range 0 was not sent again")
})

test("a big file sent to host:~/folder lands in the home folder there, as rsync's smaller files do, never in a folder named ~", async (t) => {
  const { chmod } = await import("node:fs/promises")
  const { runRangeTransfer } = await import("../src/transfer.js")
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-ranges-home-")))
  removeLast(t, root)
  const home = path.join(root, "home")
  await mkdir(home)
  // A stand-in for ssh: drops its options and the host, and runs the command from the home folder, as sshd does.
  const ssh = path.join(root, "fake-ssh")
  await writeFile(ssh, `#!/bin/sh\nwhile [ "$1" = "-o" ]; do shift 2; done\nshift\ncd '${home}' && exec sh -c "$1"\n`)
  await chmod(ssh, 0o755)
  const file = path.join(root, "model.gguf")
  const data = randomBytes(3 * 1024 * 1024 + 7)
  await writeFile(file, data)
  const workspace = path.join(root, "workspace")
  for (const [target, landed] of [["~/models/big", path.join(home, "models", "big")], ["~", home], ["~/", home]]) {
    const plan = { source: { local: file, text: file }, destination: { host: "gpu-box", path: target, text: `gpu-box:${target}` }, folder: false, files: 1, bytes: data.length }
    const record = await runRangeTransfer(plan, { workspace, ssh, streams: 2 })
    assert.deepEqual([record.state, record.verified], ["done", true], `${target}: ${record.error}`)
    assert.deepEqual(await readFile(path.join(landed, "model.gguf")), data, target)
  }
  assert.equal(existsSync(path.join(home, "~")), false, "no folder named ~")
})


for (const failure of [false, true]) test(failure ? "parallel range failure waits for outstanding checkpoint publications" : "parallel range completions publish each durable progress record in order", { timeout: 30000 }, async (t) => {
  const { chmod, readdir } = await import("node:fs/promises")
  const { setTimeout } = await import("node:timers/promises")
  const { runRangeTransfer } = await import("../src/transfer.js")
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-transfer-record-")))
  t.after(async () => {
    // An independent fence also covers the deliberately failing early-return control.
    const until = Date.now() + 15000
    while ((await readdir(barrier)).filter((name) => name.endsWith(".finished")).length < 6 && Date.now() < until) await setTimeout(10)
    await rm(root, { recursive: true, force: true })
  })
  const barrier = path.join(root, "barrier")
  await mkdir(barrier)
  const ssh = path.join(root, "controlled-ssh.cjs")
  // Run the real dd/hash/rename commands locally, then release all six real
  // range processes together so their progress publications overlap.
  await writeFile(ssh, `#!${process.execPath}
const fs = require("node:fs/promises")
const path = require("node:path")
const { spawnSync } = require("node:child_process")
const { setTimeout } = require("node:timers/promises")
const barrier = ${JSON.stringify(barrier)}
const failure = ${JSON.stringify(failure)}
const command = process.argv.at(-1)
const ran = spawnSync("/bin/sh", ["-c", command], { stdio: "inherit" })
if (ran.status !== 0) process.exit(ran.status ?? 1)
if (!command.startsWith("dd of=")) process.exit(0)
;(async () => {
  await fs.writeFile(path.join(barrier, String(process.pid)), "ready")
  const until = Date.now() + 10000
  while ((await fs.readdir(barrier)).filter((name) => /^\\d+$/.test(name)).length < 6) {
    if (Date.now() > until) throw new Error("all six controlled ranges must arrive")
    await setTimeout(5)
  }
  const release = path.join(barrier, "release")
  const marker = path.join(barrier, String(process.pid) + ".release")
  await fs.writeFile(marker, String(Date.now() + 100))
  await fs.link(marker, release).catch((error) => { if (error.code !== "EEXIST") throw error })
  await fs.rm(marker)
  const at = Number(await fs.readFile(release, "utf8"))
  while (Date.now() < at) await setTimeout(1)
  if (failure && !command.includes("seek=0 ")) await setTimeout(250)
  await fs.writeFile(path.join(barrier, String(process.pid) + ".finished"), "finished")
  if (failure && command.includes("seek=0 ")) process.exitCode = 17
})().catch((error) => { console.error(error.message); process.exitCode = 1 })
`)
  await chmod(ssh, 0o755)
  const file = path.join(root, "payload.bin")
  const data = randomBytes(6 * 1024 * 1024)
  await writeFile(file, data)
  const destination = path.join(root, "destination")
  const workspace = path.join(root, "workspace")
  const progress = []
  const record = await runRangeTransfer({ source: { local: file, text: file }, destination: { host: "controlled", path: destination, text: `controlled:${destination}` },
    folder: false, files: 1, bytes: data.length }, { workspace, ssh, streams: 6, update: (change) => progress.push(change) })
  assert.equal((await readdir(barrier)).filter((name) => /^\d+$/.test(name)).length, 6, "all six actual range processes reached the barrier")
  if (failure) {
    assert.equal((await readdir(barrier)).filter((name) => name.endsWith(".finished")).length, 6, "terminal failure must wait for all owned range completions")
    assert.equal(record.state, "failed")
    assert.match(record.error, /exited 17/)
    assert.deepEqual(record.ranges, [1, 2, 3, 4, 5])
    assert.deepEqual(progress.at(-1), record, "the terminal callback is the returned committed record")
    assert.deepEqual(JSON.parse(await readFile(path.join(workspace, ".nurel/transfers", `${record.id}.json`), "utf8")), record)
    return
  }
  assert.deepEqual([record.state, record.verified, record.ranges], ["done", true, [0, 1, 2, 3, 4, 5]], record.error)
  assert.deepEqual(progress.filter((change) => change.state === "running").map((change) => change.ranges.length), [0, 1, 2, 3, 4, 5, 6], "each completed range is published once in order")
  assert.deepEqual(JSON.parse(await readFile(path.join(workspace, ".nurel/transfers", `${record.id}.json`), "utf8")), record)
  assert.deepEqual(await readFile(path.join(destination, "payload.bin")), data)
})

test("one file goes alone: the checksum pass verifies that file, and its siblings never leave", async (t) => {
  const { readdir } = await import("node:fs/promises")
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-transfer-file-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const folder = path.join(root, "ssh")
  await mkdir(folder)
  await writeFile(path.join(folder, "config"), "Host box\n")
  await writeFile(path.join(folder, "id_ed25519"), "a private key\n")
  await writeFile(path.join(folder, "known_hosts"), "box ssh-ed25519 AAAA\n")
  const destination = path.join(root, "copy")
  const record = await runTransfer(await planTransfer({ source: path.join(folder, "config"), destination }), { workspace: path.join(root, "workspace") })
  assert.deepEqual([record.state, record.verified, record.attempts, record.pid], ["done", true, 1, process.pid], JSON.stringify(record))
  assert.deepEqual(await readdir(destination), ["config"], "only the file named was sent")
})

test("an ssh that ends mid-range fails the transfer instead of the process, and running it again resumes the ranges that arrived", async (t) => {
  const { chmod } = await import("node:fs/promises")
  const { RANGE_MIN } = await import("../src/transfer.js")
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-ranges-drop-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const remote = path.join(root, "remote")
  const drop = path.join(root, "drop")
  // A stand-in for ssh: runs the command here, except that while `drop` exists every range but the
  // first ends at once, unread, as an ssh whose link dropped does.
  const ssh = path.join(root, "fake-ssh")
  await writeFile(ssh, `#!/bin/sh\nwhile [ "$1" = "-o" ]; do shift 2; done\nshift\ncase "$1" in "dd of="*"seek=0 "*) ;; "dd of="*) [ -e '${drop}' ] && exit 255 ;; esac\nexec sh -c "$1"\n`)
  await chmod(ssh, 0o755)
  const file = path.join(root, "model.gguf")
  const data = randomBytes(RANGE_MIN + 4 * 1024 * 1024)
  await writeFile(file, data)
  await writeFile(drop, "")
  const plan = await planTransfer({ source: file, destination: `box:${remote}` }, { hosts: ["box"] })
  const workspace = path.join(root, "workspace")
  const failed = await runTransfer(plan, { workspace, ssh })
  assert.deepEqual([failed.state, failed.ranges, failed.pid], ["failed", [0], process.pid], JSON.stringify(failed))
  await rm(drop)
  const sent = []
  const resumed = await runTransfer(plan, { workspace, ssh, update: (change) => sent.push(change.ranges?.length) })
  assert.deepEqual([resumed.id, resumed.state, resumed.verified, resumed.ranges], [failed.id, "done", true, [0, 1, 2, 3]], JSON.stringify(resumed))
  assert.ok(!sent.includes(0), "the range that arrived was not sent again")
  assert.deepEqual(await readFile(path.join(remote, "model.gguf")), data)
})
