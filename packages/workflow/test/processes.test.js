import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { chmod, mkdir, mkdtemp, open, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { processIdentity, processStarted, processTable, workingIn } from "../src/processes.js"
import { removeLast } from "./fixtures/remove-last.js"

const processesModule = new URL("../src/processes.js", import.meta.url).href

test("the process metadata table binds the current PID, parent and start without command lines", async () => {
  const current = (await processTable()).find((row) => row.pid === process.pid)
  assert.equal(current.parentPID, process.ppid)
  assert.ok(current.group > 0)
  assert.match(current.state, /^[A-Za-z]/)
  assert.ok(Math.abs(current.start - await processStarted(process.pid)) < 2000)
  assert.deepEqual(Object.keys(current).sort(), ["group", "parentPID", "pid", "start", "state"])
})

test("a process table that cannot be read or parsed never stands for an empty host", async () => {
  for (const text of ["", "unexpected output", "123 1 123 S Wed Foo 21 23:00:07 2026"])
    await assert.rejects(processTable({ run: async () => text }), /process metadata table/)
  await assert.rejects(processTable({ run: async () => { throw new Error("metadata denied") } }), /metadata denied/)
})

test("a process identity and its numeric start agree for the current process", async () => {
  const current = await processIdentity(process.pid)
  assert.match(current.state, /^[A-Za-z]/)
  assert.ok(Math.abs(current.start - (Date.now() - process.uptime() * 1000)) < 2000)
  assert.ok(Math.abs(await processStarted(process.pid) - current.start) <= 2000)
  assert.equal(await processIdentity(0), undefined)
  assert.equal(await processStarted(-1), undefined)
})

test("Linux process records retain state and start, including a zombie and a stopped process", async (t) => {
  const proc = await mkdtemp(path.join(tmpdir(), "nurel-process-identity-"))
  removeLast(t, proc)
  await mkdir(path.join(proc, "123"))
  await writeFile(path.join(proc, "stat"), "cpu 1 2 3 4\nbtime 1700000000\n")
  for (const state of ["S", "Z", "T"]) {
    // A /proc/<pid>/stat record, with a command containing spaces and a closing parenthesis;
    // starttime (field 22) is 12,345 ticks. It is a file fixture, not a host process inspection.
    await writeFile(path.join(proc, "123", "stat"), `123 (a launcher) name) ${state} 1 2 3 0 -1 4194304 0 0 0 0 1 0 0 0 20 0 1 0 12345 0 0\n`)
    assert.deepEqual(await processIdentity(123, { platform: "linux", proc }), { state, start: 1700000123450 })
    assert.equal(await processStarted(123, { platform: "linux", proc }), 1700000123450)
  }
  assert.equal(await processIdentity(124, { platform: "linux", proc }), undefined)
  await writeFile(path.join(proc, "stat"), "an unreadable boot record\n")
  assert.equal(await processIdentity(123, { platform: "linux", proc }), undefined)
})

test("what works in a folder is every process of this user whose working folder, open file or mapped file is in it, from /proc", async (t) => {
  const proc = await mkdtemp(path.join(tmpdir(), "nurel-proc-"))
  removeLast(t, proc)
  const folder = path.join(proc, "checkout")
  await mkdir(folder)
  const processes = { 101: { cwd: folder }, 102: { cwd: "/", fd: { 3: path.join(folder, "notes.txt") } },
    103: { cwd: "/", maps: `7f00-7f01 r-xp 0 08:01 9 ${path.join(folder, "node_modules/lib.so")} (deleted)\n` }, 104: { cwd: "/", fd: { 0: "pipe:[7]" } } }
  for (const [pid, entry] of Object.entries(processes)) {
    await mkdir(path.join(proc, pid, "fd"), { recursive: true })
    await symlink(entry.cwd, path.join(proc, pid, "cwd"))
    for (const [fd, target] of Object.entries(entry.fd ?? {})) await symlink(target, path.join(proc, pid, "fd", fd))
    await writeFile(path.join(proc, pid, "maps"), entry.maps ?? "")
  }
  const found = await workingIn([folder, path.join(proc, "elsewhere")], { platform: "linux", proc })
  assert.deepEqual([[...found.keys()], found.get(folder).sort((one, other) => one.pid - other.pid)], [[folder],
    [{ pid: 101, path: folder }, { pid: 102, path: path.join(folder, "notes.txt") }, { pid: 103, path: path.join(folder, "node_modules/lib.so") }]])
  // A process of this user whose entries cannot be read could work in any folder.
  await rm(path.join(proc, "104", "cwd"))
  await writeFile(path.join(proc, "104", "cwd"), "")
  await assert.rejects(workingIn([folder], { platform: "linux", proc }), /could not read process 104's open files/)
})

test("what works in a folder on macOS is lsof's listing, and a process of this user it could not list makes it unknown", async () => {
  const folder = "/Users/me/project/.nurel/reviews/review-1"
  const ps = ` 11  501 Ss\n 12  501 S\n 13    0 Ss\n 14  501 Z\n ${process.pid}  501 S\n`
  const lsof = `p11\nfcwd\nn${folder}\np12\nfcwd\nn/\nf3\nn${folder}/src/app.js\nf4\nn*:8080\np${process.pid}\nftxt\nn/usr/bin/node\n`
  const run = (listing, table = ps) => async (file) => file === "ps" ? table : listing
  assert.deepEqual(await workingIn([folder], { platform: "darwin", uid: 501, run: run(lsof) }), new Map([[folder, [{ pid: 11, path: folder }, { pid: 12, path: `${folder}/src/app.js` }]]]))
  // This process (alive) is one of this user's that the listing left out; 13 is root's, 14 a zombie.
  await assert.rejects(workingIn([folder], { platform: "darwin", uid: 501, run: run(lsof.replace(`p${process.pid}\nftxt\nn/usr/bin/node\n`, "")) }), new RegExp(`could not read process ${process.pid}'s open files`))
  await assert.rejects(workingIn([folder], { platform: "darwin", uid: 501, run: run("garbage\n") }), /Unreadable process listing/)
  // This process shown trying to exit (macOS's "?Es+"), which lsof cannot read, is no unknown.
  assert.deepEqual(await workingIn([folder], { platform: "darwin", uid: 501, run: run(lsof.replace(`p${process.pid}\nftxt\nn/usr/bin/node\n`, ""), ps.replace(` ${process.pid}  501 S`, ` ${process.pid}  501 ?Es+`)) }),
    new Map([[folder, [{ pid: 11, path: folder }, { pid: 12, path: `${folder}/src/app.js` }]]]))
  // This process, live at the first ps and left out by lsof, is a zombie (or gone) when ps is asked again:
  // it ended between the two listings, which is no unknown either, though it still answers a signal.
  for (const after of [ps.replace(` ${process.pid}  501 S`, ` ${process.pid}  501 Z`), ps.replace(` ${process.pid}  501 S\n`, "")]) {
    const tables = [ps, after]
    assert.deepEqual(await workingIn([folder], { platform: "darwin", uid: 501, run: async (file) => file === "ps" ? tables.shift() : lsof.replace(`p${process.pid}\nftxt\nn/usr/bin/node\n`, "") }),
      new Map([[folder, [{ pid: 11, path: folder }, { pid: 12, path: `${folder}/src/app.js` }]]]))
    assert.deepEqual(tables, [], "ps was asked a second time")
  }
})

// A /proc of `count` processes of this user, each working in / with one file of `folder` open, and
// the last with a library of `folder` mapped (read last, so a look that read the limit's refusals as
// empty misses it). It is a file fixture, not a host process inspection. /proc names files by their
// real paths, as filesInUse reads them: macOS's own temporary folder (/var/folders) is a link.
async function busyProc(t, count) {
  const proc = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-busy-proc-")))
  removeLast(t, proc)
  const folder = path.join(proc, "checkout")
  await mkdir(folder)
  await Promise.all(Array.from({ length: count }, async (_, index) => {
    const entry = path.join(proc, String(1000 + index))
    await mkdir(path.join(entry, "fd"), { recursive: true })
    await symlink("/", path.join(entry, "cwd"))
    await symlink(path.join(folder, `notes-${index}.txt`), path.join(entry, "fd", "3"))
    await writeFile(path.join(entry, "maps"), `7f00-7f01 r-xp 0 08:01 9 ${index === count - 1 ? path.join(folder, "lib.so") : `/usr/lib/lib${index}.so`}\n`.repeat(64))
  }))
  return { proc, folder }
}

// What a look (workingIn or filesInUse) through `proc` finds in a process whose open-file limit is 64
// (soft and hard: node cannot raise it), with every descriptor it has left taken first and given back
// after `releaseMs` (never, without one) when `full`: { found } (how many it found) or { code, message }.
async function lookUnderLimit({ proc, folder }, { look = "workingIn", full = false, releaseMs } = {}) {
  const script = `const { workingIn, filesInUse } = await import(${JSON.stringify(processesModule)}); const { openSync, closeSync } = await import("node:fs")
    const held = []
    for (;;) { if (!${full}) break; try { held.push(openSync(process.execPath, "r")) } catch { break } }
    const release = () => held.splice(0).forEach((fd) => closeSync(fd))
    if (${releaseMs !== undefined}) setTimeout(release, ${releaseMs ?? 0})
    const outcome = await (${JSON.stringify(look)} === "workingIn" ? workingIn([${JSON.stringify(folder)}], { platform: "linux", proc: ${JSON.stringify(proc)} }).then((found) => found.get(${JSON.stringify(folder)})?.length ?? 0)
      : filesInUse(${JSON.stringify(folder)}, { platform: "linux", proc: ${JSON.stringify(proc)} }).then((found) => found.size))
      .then((found) => ({ found }), (error) => ({ code: error.code ?? null, message: error.message }))
    release()
    process.stdout.write(JSON.stringify(outcome))`
  const result = await promisify(execFile)("/bin/sh", ["-c", 'ulimit -n 64 && exec "$@"', "nurel-proc-fixture", process.execPath, "--input-type=module", "-e", script])
  return JSON.parse(result.stdout)
}

test("a look through /proc reads every process of a busy machine under a low open-file limit, a few at a time", async (t) => {
  // Each of 300 processes' entries opened at once ran past the limit: what works in a folder failed as
  // unknown (the launch's retire pass did nothing), and the files in use read the refused maps as
  // empty, so a library in use was missed.
  const busy = await busyProc(t, 300)
  assert.deepEqual([await lookUnderLimit(busy), await lookUnderLimit(busy, { look: "filesInUse" })], [{ found: 300 }, { found: 1 }])
})

test("a look through /proc that meets the open-file limit waits a moment and reads on, and one the limit keeps refusing is unknown, never empty", async (t) => {
  const busy = await busyProc(t, 40)
  assert.deepEqual(await lookUnderLimit(busy, { full: true, releaseMs: 150 }), { found: 40 }, "the descriptors given back meanwhile serve the same look")
  assert.deepEqual(await lookUnderLimit(busy, { look: "filesInUse", full: true, releaseMs: 150 }), { found: 1 })
  for (const look of ["workingIn", "filesInUse"]) {
    const refused = await lookUnderLimit(busy, { look, full: true })
    assert.equal(refused.code, "EMFILE", `${look}: ${JSON.stringify(refused)}`)
  }
})

// Write one synthetic /proc/<pid> entry with optional stat metadata and unreadable probes.
// Regular files at cwd (ENOTDIR/EINVAL on readlink) or chmod 000 on maps/fd simulate Linux EACCES.
async function writeProcEntry(proc, pid, { comm = "proc", state = "S", ppid = 1, pgrp = pid, sid = pid, ticks = 1000, cwd = "/", fd = {}, maps = "", denyCwd = false, denyFd = false, denyMaps = false, omitStat = false } = {}) {
  const dir = path.join(proc, String(pid))
  await mkdir(path.join(dir, "fd"), { recursive: true })
  if (!omitStat) await writeFile(path.join(dir, "stat"), `${pid} (${comm}) ${state} ${ppid} ${pgrp} ${sid} 0 -1 4194304 0 0 0 0 1 0 0 0 20 0 1 0 ${ticks} 0 0\n`)
  if (denyCwd) await writeFile(path.join(dir, "cwd"), "")
  else if (cwd !== null) await symlink(cwd, path.join(dir, "cwd"))
  for (const [num, target] of Object.entries(fd)) await symlink(target, path.join(dir, "fd", num))
  if (denyFd) await chmod(path.join(dir, "fd"), 0o000)
  await writeFile(path.join(dir, "maps"), maps)
  if (denyMaps) await chmod(path.join(dir, "maps"), 0o000)
}

test("Linux /proc inspection ignores unlinked unreadable supervisors, refuses linked unreadable processes, preserves partial reads, and isolates per-folder uncertainty", { skip: process.getuid?.() === 0 }, async (t) => {
  const proc = await mkdtemp(path.join(tmpdir(), "nurel-proc-link-"))
  t.after(async () => {
    // Restore permissions on chmod-000 entries before removal.
    const fix = async (folder) => {
      await chmod(folder, 0o700).catch(() => undefined)
      const entries = await import("node:fs/promises").then((fs) => fs.readdir(folder, { withFileTypes: true }).catch(() => []))
      for (const entry of entries) {
        const full = path.join(folder, entry.name)
        if (entry.isDirectory()) await fix(full)
        else await chmod(full, 0o600).catch(() => undefined)
      }
    }
    await fix(proc)
    await rm(proc, { recursive: true, force: true })
  })
  const btime = 1700000000
  const startOf = (ticks) => btime * 1000 + ticks * 10
  await writeFile(path.join(proc, "stat"), `cpu 1 2 3 4\nbtime ${btime}\n`)
  const folderA = path.join(proc, "checkout-a")
  const folderB = path.join(proc, "checkout-b")
  await Promise.all([mkdir(folderA), mkdir(folderB)])

  // Unlinked systemd user manager + (sd-pam) child: unreadable, with no link to either checkout.
  await writeProcEntry(proc, 200, { comm: "systemd", ppid: 1, pgrp: 200, sid: 200, ticks: 500, denyCwd: true, denyMaps: true })
  await writeProcEntry(proc, 201, { comm: "(sd-pam)", ppid: 200, pgrp: 200, sid: 200, ticks: 501, denyCwd: true, denyFd: true, denyMaps: true })
  // Process that exited mid-read (missing cwd symlink -> ENOENT): ignored as today.
  await writeProcEntry(proc, 202, { comm: "exiting", ppid: 1, pgrp: 202, sid: 202, ticks: 502, cwd: null })
  assert.deepEqual(await workingIn([folderA, folderB], { platform: "linux", proc }), new Map(), "unlinked unreadable supervisors do not block Linux inspection")

  // Partial read directly inside folderA: maps denied, cwd readable in folderA -> counts as linked
  // uncertainty for folderA (never enters the direct proven/stop map) and leaves folderB unaffected.
  await writeProcEntry(proc, 210, { comm: "partial-app", ppid: 1, pgrp: 210, sid: 210, ticks: 600, cwd: folderA, denyMaps: true })
  await assert.rejects(workingIn([folderA], { platform: "linux", proc }), /could not read process 210 \(partial-app\)'s open files/)
  const partialUncertain = new Map()
  const partial = await workingIn([folderA, folderB], { platform: "linux", proc, uncertain: partialUncertain })
  assert.equal(partial.has(folderA), false, "a partially unreadable process never enters the proven map")
  assert.match(partialUncertain.get(folderA), /could not read process 210 \(partial-app\)'s open files/)
  assert.equal(partialUncertain.has(folderB), false, "partial read in folderA does not affect unrelated folderB")
  assert.equal(partial.has(folderB), false)
  await chmod(path.join(proc, "210", "maps"), 0o600)
  await rm(path.join(proc, "210"), { recursive: true, force: true })

  // Readable worker in folderA + unreadable child of that worker -> refused naming pid and command.
  await writeProcEntry(proc, 300, { comm: "worker", ppid: 1, pgrp: 300, sid: 300, ticks: 700, cwd: folderA })
  await writeProcEntry(proc, 301, { comm: "child-secret", ppid: 300, pgrp: 301, sid: 301, ticks: 710, denyCwd: true, denyFd: true, denyMaps: true })
  await assert.rejects(workingIn([folderA], { platform: "linux", proc }), /could not read process 301 \(child-secret\)'s open files/)

  // Denied probe followed by mid-read exit or PID reuse: a FIFO at maps pauses the scan strictly
  // after initial stat (ticks 710), readable fd/3 inside folderA, and denied cwd, letting the test
  // remove the process or advance its start ticks by 1 before confirmUnreadable re-reads stat.
  // Both metadata and earlier partial paths must be discarded so fd/3 never leaks into the proven map.
  for (const mode of ["exit", "reuse"]) {
    await chmod(path.join(proc, "301", "fd"), 0o700).catch(() => undefined)
    await chmod(path.join(proc, "301", "maps"), 0o600).catch(() => undefined)
    await rm(path.join(proc, "301"), { recursive: true, force: true })
    await mkdir(path.join(proc, "301", "fd"), { recursive: true })
    await writeFile(path.join(proc, "301", "stat"), "301 (child-secret) S 300 301 301 0 -1 4194304 0 0 0 0 1 0 0 0 20 0 1 0 710 0 0\n")
    await writeFile(path.join(proc, "301", "cwd"), "")
    await symlink(path.join(folderA, "leaked.txt"), path.join(proc, "301", "fd", "3"))
    const fifo = path.join(proc, "301", "maps")
    await promisify(execFile)("mkfifo", [fifo])
    const pending = workingIn([folderA], { platform: "linux", proc })
    const writer = await open(fifo, "w")
    if (mode === "exit") await rm(path.join(proc, "301"), { recursive: true, force: true })
    else await writeFile(path.join(proc, "301", "stat"), "301 (reused-other) S 1 301 301 0 -1 4194304 0 0 0 0 1 0 0 0 20 0 1 0 711 0 0\n")
    await writer.close()
    assert.deepEqual((await pending).get(folderA), [{ pid: 300, path: folderA, ticks: 700 }], `denied probe followed by mid-read ${mode} must discard both uncertainty and earlier partial paths`)
  }
  await rm(path.join(proc, "301"), { recursive: true, force: true })
  await writeProcEntry(proc, 301, { comm: "child-secret", ppid: 300, pgrp: 301, sid: 301, ticks: 710, denyCwd: true, denyFd: true, denyMaps: true })

  // Per-folder uncertainty keeps folderA uncertain while leaving unrelated folderB eligible.
  const uncertain = new Map()
  const isolated = await workingIn([folderA, folderB], { platform: "linux", proc, uncertain })
  assert.deepEqual(isolated.get(folderA), [{ pid: 300, path: folderA, ticks: 700 }])
  assert.match(uncertain.get(folderA), /could not read process 301 \(child-secret\)'s open files/)
  assert.equal(uncertain.has(folderB), false, "sibling checkout without link is not tainted")
  assert.equal(isolated.has(folderB), false)
  await chmod(path.join(proc, "301", "fd"), 0o700)
  await chmod(path.join(proc, "301", "maps"), 0o600)
  await rm(path.join(proc, "301"), { recursive: true, force: true })

  // Unreadable member of the readable worker's session -> refused.
  await writeProcEntry(proc, 302, { comm: "sess-peer", ppid: 1, pgrp: 302, sid: 300, ticks: 720, denyCwd: true, denyFd: true, denyMaps: true })
  await assert.rejects(workingIn([folderA], { platform: "linux", proc }), /could not read process 302 \(sess-peer\)'s open files/)
  await chmod(path.join(proc, "302", "fd"), 0o700)
  await chmod(path.join(proc, "302", "maps"), 0o600)
  await rm(path.join(proc, "302"), { recursive: true, force: true })

  // Unreadable member of the readable worker's process group -> refused.
  await writeProcEntry(proc, 303, { comm: "grp-peer", ppid: 1, pgrp: 300, sid: 303, ticks: 730, denyCwd: true, denyFd: true, denyMaps: true })
  await assert.rejects(workingIn([folderA], { platform: "linux", proc }), /could not read process 303 \(grp-peer\)'s open files/)
  await chmod(path.join(proc, "303", "fd"), 0o700)
  await chmod(path.join(proc, "303", "maps"), 0o600)
  await rm(path.join(proc, "303"), { recursive: true, force: true })
  await rm(path.join(proc, "300"), { recursive: true, force: true })

  // Caller-supplied root ancestry (exact kernel start ticks) + self identity (previously observed reparented descendant / recorded service).
  await writeProcEntry(proc, 400, { comm: "runtime-root", ppid: 1, pgrp: 400, sid: 400, ticks: 800, cwd: "/" })
  await writeProcEntry(proc, 401, { comm: "hidden-desc", ppid: 400, pgrp: 401, sid: 401, ticks: 810, denyCwd: true, denyFd: true, denyMaps: true })
  await assert.rejects(workingIn([folderA], { platform: "linux", proc, linked: [{ pid: 400, ticks: 800 }] }), /could not read process 401 \(hidden-desc\)'s open files/)
  // Unreadable process itself matching a previously observed reparented descendant by exact kernel start ticks.
  await writeProcEntry(proc, 402, { comm: "reparented", ppid: 1, pgrp: 402, sid: 402, ticks: 820, denyCwd: true, denyFd: true, denyMaps: true })
  await assert.rejects(workingIn([folderA], { platform: "linux", proc, linked: [{ pid: 402, ticks: 820 }] }), /could not read process 402 \(reparented\)'s open files/)
  // Near-in-time PID reuse (1 tick = 10 ms difference), bare PID, or timestamp-only entry must not match.
  assert.deepEqual(await workingIn([folderA], { platform: "linux", proc, linked: [{ pid: 402, ticks: 821 }, { pid: 402 }, { pid: 402, start: startOf(820) }] }), new Map())
})
