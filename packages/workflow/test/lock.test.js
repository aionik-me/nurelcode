import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, readdir, symlink, writeFile, utimes } from "node:fs/promises"
import { tmpdir, uptime } from "node:os"
import path from "node:path"
import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { setTimeout } from "node:timers/promises"
import { promisify } from "node:util"
import { withLock, alive, isLocal, otherBoot, otherProcess, processMark, provenHere, HOST, readLockDiagnostics, readMachineID, thisMachine } from "../src/lock.js"
import { processStarted } from "../src/processes.js"
import { removeLast } from "./fixtures/remove-last.js"

const lockModule = new URL("../src/lock.js", import.meta.url).href

async function directory(t) {
  const value = await mkdtemp(path.join(tmpdir(), "nurel-lock-"))
  removeLast(t, value)
  return value
}

// Each process does read, yield, write increments of a shared counter under the lock.
function writers(counter, count, rounds) {
  const script = `const { withLock } = await import(${JSON.stringify(lockModule)}); const { readFile, writeFile } = await import("node:fs/promises")
    for (let i = 0; i < ${rounds}; i++) await withLock(${JSON.stringify(`${counter}.lock`)}, async () => {
      const value = Number(await readFile(${JSON.stringify(counter)}, "utf8")); await new Promise((resolve) => setTimeout(resolve, 3)); await writeFile(${JSON.stringify(counter)}, String(value + 1))
    }, { timeoutMs: 30000 })`
  return Array.from({ length: count }, () => spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"] }))
}

async function finish(children) {
  const errors = children.map((child) => { const chunks = []; child.stderr.on("data", (chunk) => chunks.push(chunk)); return chunks })
  const codes = await Promise.all(children.map(async (child) => (await once(child, "exit"))[0]))
  return { codes, errors: Buffer.concat(errors.flat()).toString() }
}

async function deadPid() {
  const exited = spawn(process.execPath, ["-e", ""])
  await once(exited, "exit")
  return exited.pid
}

test("independent processes serialize read-modify-write through the lock without losing updates", async (t) => {
  const counter = path.join(await directory(t), "counter")
  await writeFile(counter, "0")
  const result = await finish(writers(counter, 6, 20))
  assert.deepEqual(result.codes, [0, 0, 0, 0, 0, 0], result.errors)
  assert.equal(await readFile(counter, "utf8"), "120")
})

test("many processes reclaiming the same dead owner's lock never lose an update (review finding #21)", async (t) => {
  const counter = path.join(await directory(t), "counter")
  await writeFile(counter, "0")
  for (let round = 0; round < 3; round++) {
    await writeFile(`${counter}.lock.${round * 100 + 7}`, JSON.stringify({ token: "dead", pid: await deadPid() }))
    const result = await finish(writers(counter, 8, 2))
    assert.deepEqual(result.codes, Array(8).fill(0), result.errors)
    assert.equal(await readFile(counter, "utf8"), String((round + 1) * 16))
  }
  assert.ok((await readdir(path.dirname(counter))).filter((entry) => entry.startsWith("counter.lock.")).length <= 3, "old generations are pruned")
})

test("a holder from another boot of this machine holds nothing, whoever has its pid now; a record without a boot is held as before", { skip: !processMark().boot && "this machine's boot cannot be read" }, async (t) => {
  const folder = await directory(t)
  // pid 1 always runs; a record of another boot cannot be its.
  const earlier = { token: "earlier", pid: 1, host: HOST, queueID: "earlier", requestedAt: 1, at: 1 }
  const here = { machine: processMark().machine }
  await writeFile(path.join(folder, "warm-coder-1.lock.4"), JSON.stringify({ ...earlier, ...here, boot: "00000000-0000-4000-8000-000000000000" }))
  assert.equal(alive(1, HOST), true, "any process with the pid, without a mark")
  assert.equal(alive(1, HOST, { ...here, boot: "00000000-0000-4000-8000-000000000000" }), false)
  assert.equal(alive(1, HOST, { ...here, boot: processMark().boot }), true, "the same boot, with no start ticks to tell")
  // An older NurelCode's mark names no machine: once this machine names its own, that boot proves nothing.
  assert.equal(alive(1, HOST, { boot: "00000000-0000-4000-8000-000000000000" }), Boolean(processMark().machine))
  assert.equal(alive(process.pid, HOST, processMark()), true, "this process, as it marks its records")
  // Waiting for the old record's holder lasts the acquisition's whole timeout: a long one, which only that wait reaches.
  const started = performance.now()
  assert.equal(await withLock(path.join(folder, "warm-coder-1.lock"), async () => "taken", { timeoutMs: 60000 }), "taken")
  assert.ok(performance.now() - started < 30000, `without waiting for the old record: ${Math.round(performance.now() - started)} ms of a 60 s timeout`)
  await writeFile(path.join(folder, "warm-coder-2.lock.4"), JSON.stringify(earlier))
  await assert.rejects(withLock(path.join(folder, "warm-coder-2.lock"), () => assert.fail("a record without a boot may still be its holder's"), { timeoutMs: 400 }), { code: "NUREL_LOCK_TIMEOUT" })
})

test("other-process ownership uses kernel marks while keeping unknown and remote owners held", { skip: !processMark().boot && "this machine's boot cannot be read", timeout: 10000 }, async (t) => {
  const holder = spawn(process.execPath, ["--input-type=module", "-e",
    `const { HOST, processMark } = await import(${JSON.stringify(lockModule)}); process.send({ pid: process.pid, host: HOST, ...processMark() }); setInterval(() => {}, 1000)`],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] })
  const exited = once(holder, "close")
  t.after(async () => {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill()
    await exited
  })
  const [owner] = await once(holder, "message")
  assert.equal(owner.pid, holder.pid)
  assert.equal(alive(owner.pid, owner.host, owner), true)
  assert.equal(typeof otherProcess(owner), "string", "the actual marked owner still holds its work")
  assert.equal(typeof otherProcess({ pid: owner.pid, host: HOST }), "string", "without a mark, a live pid is still held conservatively")
  assert.equal(typeof otherProcess({ ...owner, host: `${HOST}-elsewhere`, machine: TWIN_MACHINE, boot: "another-boot" }), "string", "another host is never judged by this machine's process identity")
  assert.equal(otherProcess({ pid: process.pid, host: HOST, ...processMark() }), undefined, "this process's own record is unchanged")
  assert.equal(alive(owner.pid, HOST, { ...owner, boot: `earlier-${owner.boot}` }), false)
  assert.equal(otherProcess({ ...owner, boot: `earlier-${owner.boot}` }), undefined, "a different boot's owner is gone even when its pid was reused")
  if (Number.isSafeInteger(owner.start))
    assert.equal(otherProcess({ ...owner, start: owner.start + 1 }), undefined, "different Linux start ticks identify another process too")
})

test("a contender whose wall clock jumped never enters a lock its live owner holds", async (t) => {
  const base = path.join(await directory(t), "clock.lock")
  const holder = spawn(process.execPath, ["--input-type=module", "-e",
    `const { withLock } = await import(${JSON.stringify(lockModule)}); await withLock(${JSON.stringify(base)}, async () => { process.stdout.write("held\\n"); await new Promise((resolve) => setTimeout(resolve, 2500)) })`], { stdio: ["ignore", "pipe", "inherit"] })
  const exited = once(holder, "exit")
  await once(holder.stdout, "data")
  // Only the contender's clock jumps, past the time since this machine started (an NTP correction, a suspend).
  const contender = spawn(process.execPath, ["--input-type=module", "-e",
    `const real = Date.now; Date.now = () => real() + Number(process.env.NUREL_TEST_CLOCK_JUMP_MS)
    const { withLock } = await import(${JSON.stringify(lockModule)})
    await withLock(${JSON.stringify(base)}, () => process.stdout.write("entered"), { timeoutMs: 800 }).catch((error) => process.stdout.write(error.code))`],
  { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, NUREL_TEST_CLOCK_JUMP_MS: String(Math.round((uptime() + 60) * 1000)) } })
  const said = []
  contender.stdout.on("data", (chunk) => said.push(chunk))
  assert.equal((await once(contender, "exit"))[0], 0)
  assert.equal(Buffer.concat(said).toString(), "NUREL_LOCK_TIMEOUT", "refused while the owner holds it")
  assert.equal((await exited)[0], 0)
})

test("a waiter whose wall clock jumps (a sleep, an NTP correction) waits its whole timeout, in memory and on the files", { timeout: 30000 }, async (t) => {
  const folder = await directory(t)
  const held = path.join(folder, "held.lock")
  const holder = spawn(process.execPath, ["--input-type=module", "-e",
    `const { withLock } = await import(${JSON.stringify(lockModule)}); await withLock(${JSON.stringify(held)}, async () => { process.stdout.write("held\\n"); await new Promise((resolve) => setTimeout(resolve, 1500)) })`], { stdio: ["ignore", "pipe", "inherit"] })
  const exited = once(holder, "exit")
  await once(holder.stdout, "data")
  const waiter = spawn(process.execPath, ["--input-type=module", "-e",
    `const real = Date.now
    const { withLock } = await import(${JSON.stringify(lockModule)})
    const queued = ${JSON.stringify(path.join(folder, "queued.lock"))}
    void withLock(queued, () => new Promise((resolve) => setTimeout(resolve, 1000)))
    const waits = [withLock(queued, () => "entered", { timeoutMs: 10000 }), withLock(${JSON.stringify(held)}, () => "entered", { timeoutMs: 10000 })]
    setTimeout(() => { Date.now = () => real() + 3600000 }, 200)
    process.stdout.write(JSON.stringify(await Promise.all(waits.map((wait) => wait.catch((error) => error.code)))))`], { stdio: ["ignore", "pipe", "inherit"] })
  const said = []
  waiter.stdout.on("data", (chunk) => said.push(chunk))
  assert.equal((await once(waiter, "exit"))[0], 0)
  assert.deepEqual(JSON.parse(Buffer.concat(said).toString()), ["entered", "entered"])
  assert.equal((await exited)[0], 0)
})

test("a live owner keeps the lock however long it pauses, and its release lets the next writer in", async (t) => {
  const base = path.join(await directory(t), "x.lock")
  const holder = spawn(process.execPath, ["--input-type=module", "-e",
    `const { withLock } = await import(${JSON.stringify(lockModule)}); await withLock(${JSON.stringify(base)}, async () => { process.stdout.write("held\\n"); await new Promise((resolve) => setTimeout(resolve, 1500)) })`], { stdio: ["ignore", "pipe", "inherit"] })
  const exited = once(holder, "exit")
  await once(holder.stdout, "data")
  await assert.rejects(withLock(base, () => assert.fail("must not run while the owner is alive"), { timeoutMs: 600 }), /Timed out waiting for x\.lock, held since .* by process \d+ on this machine/)
  assert.equal(await withLock(base, () => "next", { timeoutMs: 5000 }), "next")
  assert.equal((await exited)[0], 0)
})

test("a generation that cannot be read or names no holder, which no process can hold, is set aside with its bytes and the lock is taken", { skip: process.getuid?.() === 0, timeout: 20000 }, async (t) => {
  const old = new Date(Date.now() - 60000)
  const cases = {
    "torn": async (file) => { await writeFile(file, "{") },
    "holder-less": async (file) => { await writeFile(file, "{}") },
    "a pid that is no number": async (file) => { await writeFile(file, JSON.stringify({ token: "t", pid: "4242" })) },
    "unreadable": async (file) => { await writeFile(file, JSON.stringify({ token: "t", pid: process.pid })); await chmod(file, 0) },
    "listed but never opens": async (file) => { await symlink(path.join(path.dirname(file), "nowhere"), file) },
  }
  for (const [kind, damage] of Object.entries(cases)) {
    const folder = await directory(t)
    const base = path.join(folder, "x.lock")
    await damage(`${base}.1`)
    await utimes(`${base}.1`, old, old).catch(() => undefined)
    assert.equal(await withLock(base, () => "ran", { timeoutMs: 5000 }), "ran", kind)
    assert.equal(JSON.parse(await readFile(`${base}.2`, "utf8")).released, true, `${kind}: taken over it, and released`)
    const aside = await readdir(path.join(folder, "damaged"))
    assert.deepEqual(aside.map((name) => name.replace(/^\d+-/, "")), ["x.lock.1"], `${kind}: kept aside`)
    assert.equal((await readdir(folder)).includes("x.lock.1"), false)
  }
})

test("a lock folder that cannot be listed is waited on, never taken as free, and its error answers at the deadline", { skip: process.getuid?.() === 0, timeout: 10000 }, async (t) => {
  const folder = await directory(t)
  const file = path.join(folder, "x.lock")
  // The owner is another process: within one process a second caller waits in memory instead.
  const holder = spawn(process.execPath, ["--input-type=module", "-e",
    `const { withLock } = await import(${JSON.stringify(lockModule)}); await withLock(${JSON.stringify(file)}, async () => { process.stdout.write("held\\n"); await new Promise((resolve) => process.stdin.once("data", resolve)) })`],
    { stdio: ["pipe", "pipe", "inherit"] })
  const exited = once(holder, "exit")
  await once(holder.stdout, "data")
  try {
    await chmod(folder, 0o300)
    const started = Date.now()
    // Taken as empty, the folder once had this acquisition publish generations that never won, in a
    // hot loop that never reached its deadline.
    await assert.rejects(withLock(file, () => assert.fail("entered a lock folder it could not list"), { timeoutMs: 300 }), { code: "EACCES" })
    assert.ok(Date.now() - started < 3000, "it answered at its deadline")
    const entering = withLock(file, () => "entered", { timeoutMs: 5000 })
    await setTimeout(150)
    await chmod(folder, 0o700)
    assert.equal(await Promise.race([entering, setTimeout(300, "waiting")]), "waiting", "listed again, the live owner still holds it")
    holder.stdin.end("go\n")
    assert.equal(await entering, "entered")
  } finally {
    await chmod(folder, 0o700)
    if (!holder.stdin.writableEnded) holder.stdin.end("go\n")
    await exited
  }
})

test("a lock held on another machine is never taken over, however old, and the timeout names that machine", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-lock-host-"))
  removeLast(t, directory)
  const file = path.join(directory, "store.lock")
  // A real critical section in another process stays open while its record is made to look foreign
  // and old. (Within one process, a second caller waits in memory behind the first.)
  const holder = spawn(process.execPath, ["--input-type=module", "-e",
    `const { withLock } = await import(${JSON.stringify(lockModule)}); await withLock(${JSON.stringify(file)}, async () => { process.stdout.write("held\\n"); await new Promise((resolve) => process.stdin.once("data", resolve)) })`],
    { stdio: ["pipe", "pipe", "inherit"] })
  const exited = once(holder, "exit")
  await once(holder.stdout, "data")
  const record = JSON.parse(await readFile(`${file}.1`, "utf8"))
  await writeFile(`${file}.1`, JSON.stringify({ ...record, host: `${HOST}-other`, machine: TWIN_MACHINE, at: Date.now() - 3600000 }))
  try {
    // Its holder cannot be seen from here: the user releases it with a command, never by editing files.
    await assert.rejects(withLock(file, () => assert.fail("entered while the other machine's owner was active"), { timeoutMs: 200 }), (error) => {
      assert.match(error.message, new RegExp(`held by nurelcode on ${HOST}-other`))
      assert.ok(error.message.includes(`if that session has ended, close it there, or release the lock here with: nurelcode lock release ${file} --host ${HOST}-other`), error.message)
      assert.doesNotMatch(error.message, /remove/)
      return true
    })
  } finally { holder.stdin.end("go\n"); await exited }
})

test("a pid from another host is never judged locally; a local dead pid is dead", () => {
  assert.equal(alive(999999999, `${HOST}-other`), true)
  assert.equal(alive(999999999, HOST), false)
  assert.equal(alive(999999999), false, "a record without a host is from this machine")
  assert.equal(alive(process.pid, HOST), true)
})

// A machine identity in readMachineID's shape that is not this machine's: another machine that has
// this machine's host name (two Macs both named MacBook-Pro.local sharing a synced project folder).
const TWIN_MACHINE = "0123456789abcdef0123456789abcdef"
const EARLIER_BOOT = "00000000-0000-4000-8000-000000000000"

test("this machine's identity is a hash of its system id, read from ioreg or the machine-id files and taken only in their own shape", () => {
  const listing = (uuid) => `+-o J316sAP  <class IOPlatformExpertDevice, id 0x100000243, registered, matched, active, busy 0 (0 ms), retain 34>\n    {\n      "IOPlatformSerialNumber" = "XYZ"\n      "IOPlatformUUID" = "${uuid}"\n    }\n`
  const uuid = "1B4E28BA-2FA1-11D2-883F-0016D3CCA427"
  const mac = readMachineID({ platform: "darwin", run: () => listing(uuid) })
  assert.match(mac, /^[a-f0-9]{32}$/)
  assert.ok(!mac.includes(uuid.slice(0, 8).toLowerCase()), "the system's id itself is never what is recorded")
  assert.equal(readMachineID({ platform: "darwin", run: () => listing(uuid.toLowerCase()) }), mac, "the same machine reads as itself")
  assert.notEqual(readMachineID({ platform: "darwin", run: () => listing("2B4E28BA-2FA1-11D2-883F-0016D3CCA427") }), mac)
  for (const output of [listing("not-a-uuid"), listing("1B4E28BA-2FA1-11D2-883F"), listing("00000000-0000-0000-0000-000000000000"), "", "IOPlatformUUID 1B4E28BA-2FA1-11D2-883F-0016D3CCA427"])
    assert.equal(readMachineID({ platform: "darwin", run: () => output }), undefined, JSON.stringify(output))
  assert.equal(readMachineID({ platform: "darwin", run: () => { throw new Error("ioreg missing") } }), undefined)

  const id = "4c0f2a9e5b7d4e1f8a3c6b9d0e2f4a6c"
  const files = (contents) => (file) => {
    if (contents[file] === undefined) throw Object.assign(new Error(`ENOENT: ${file}`), { code: "ENOENT" })
    return contents[file]
  }
  const linux = readMachineID({ platform: "linux", read: files({ "/etc/machine-id": `${id}\n` }) })
  assert.match(linux, /^[a-f0-9]{32}$/)
  assert.notEqual(linux, id)
  assert.equal(readMachineID({ platform: "linux", read: files({ "/var/lib/dbus/machine-id": `${id}\n` }) }), linux, "D-Bus's copy where there is no /etc/machine-id")
  assert.equal(readMachineID({ platform: "linux", read: files({ "/etc/machine-id": "uninitialized\n", "/var/lib/dbus/machine-id": `${id}\n` }) }), linux, "a machine-id not yet initialised is no id")
  for (const contents of [{}, { "/etc/machine-id": "" }, { "/etc/machine-id": id.toUpperCase() }, { "/etc/machine-id": id.slice(1) }, { "/etc/machine-id": "0".repeat(32) }])
    assert.equal(readMachineID({ platform: "linux", read: files(contents) }), undefined, JSON.stringify(contents))
  assert.equal(readMachineID({ platform: "win32", run: () => listing(uuid), read: files({ "/etc/machine-id": id }) }), undefined, "another system names no machine")
  // This process marks its records with the identity it reads.
  assert.equal(processMark().machine, readMachineID())
})

test("a record of another machine with this host name is never judged by this machine's processes or boots; one naming no machine counts by its pid and proves no boot; only one naming this machine proves its boot", { skip: !processMark().machine && "this machine's identity cannot be read" }, async (t) => {
  const dead = await deadPid()
  const boot = processMark().boot
  // (c) The same host name and another machine identity: another machine.
  const twin = { host: HOST, machine: TWIN_MACHINE }
  assert.equal(thisMachine(twin), false)
  assert.equal(provenHere(twin), false)
  assert.equal(alive(dead, HOST, twin), true, "its pid means nothing here: it counts as running, as another host's does")
  assert.equal(alive(dead, HOST, { ...twin, boot: EARLIER_BOOT }), true)
  assert.equal(otherBoot({ ...twin, boot: EARLIER_BOOT }), undefined, "its boots are its own: never an earlier one of this machine")
  assert.equal(isLocal({ pid: process.pid, ...twin }), false, "this pid there is another process")
  assert.equal(otherProcess({ pid: dead, ...twin }), `NurelCode process ${dead} on another machine named ${HOST}`)
  // (d) A record of this machine under the host name it had before, by its identity: on macOS, whose host
  // name follows its network, this machine's; elsewhere, where a machine-id is copied with an image,
  // conservatively another machine's.
  const renamed = { host: `${HOST}-renamed`, machine: processMark().machine, boot: EARLIER_BOOT }
  assert.deepEqual([thisMachine(renamed), alive(dead, renamed.host, renamed), otherBoot(renamed)], process.platform === "darwin" ? [true, false, Boolean(boot) || undefined] : [false, true, undefined])
  // A machine in another shape is no machine NurelCode can place: as another machine's, its pid never
  // names a process here, this one included.
  const damaged = { host: HOST, machine: "not a machine id" }
  assert.deepEqual([thisMachine(damaged), provenHere(damaged), alive(dead, HOST, damaged), isLocal({ pid: process.pid, ...damaged })], [false, false, true, false])
  // Liveness of this host's records, by pid: the same whether they name this machine or none.
  for (const here of [{ host: HOST, machine: processMark().machine }, { host: HOST }, {}]) {
    const label = JSON.stringify(here)
    assert.equal(thisMachine(here), true, label)
    assert.equal(alive(dead, here.host, here), false, label)
    assert.equal(alive(process.pid, here.host, { ...here, boot }), true, label)
    assert.equal(isLocal({ pid: process.pid, ...here }), true, label)
    assert.equal(otherProcess({ pid: dead, ...here }), undefined, label)
  }
  // Only a record naming this machine's identity proves its boot, an earlier one or this one.
  assert.equal(provenHere({ host: HOST, machine: processMark().machine }), true)
  assert.deepEqual([otherBoot({ host: HOST, machine: processMark().machine, boot: EARLIER_BOOT }), otherBoot({ host: HOST, machine: processMark().machine, boot })],
    boot ? [true, false] : [undefined, undefined])
  // (a) (b) (d) An older NurelCode's record (no machine), or one naming a machine in another shape, may be
  // another machine's with this host name: whatever boot it names, or none, it proves nothing, and its
  // pid counts as running while any process has it.
  for (const legacy of [{ host: HOST }, {}, { host: HOST, machine: "not a machine id" }]) {
    const label = JSON.stringify(legacy)
    assert.equal(provenHere(legacy), false, label)
    for (const named of [{ boot }, { boot: EARLIER_BOOT }, {}]) assert.equal(otherBoot({ ...legacy, ...named }), undefined, `${label} ${JSON.stringify(named)}`)
    assert.equal(alive(1, legacy.host, { ...legacy, boot: EARLIER_BOOT }), true, `${label}: pid 1 runs, and an older boot is no proof it is another process`)
    assert.equal(alive(process.pid, legacy.host, { ...legacy, boot, start: -1 }), true, `${label}: nor are start ticks of this boot`)
  }
  // A lock it holds is never taken over from here, and the timeout says how to release it.
  const file = path.join(await directory(t), "twin.lock")
  await writeFile(`${file}.1`, JSON.stringify({ token: "twin", pid: dead, host: HOST, machine: TWIN_MACHINE, boot: EARLIER_BOOT, queueID: "twin", requestedAt: 1, at: Date.now() }))
  await assert.rejects(withLock(file, () => assert.fail("entered while another machine's owner holds the lock"), { timeoutMs: 200 }), (error) => {
    assert.ok(error.message.includes(`held by nurelcode on another machine named ${HOST} since`), error.message)
    assert.ok(error.message.includes(`nurelcode lock release ${file} --host ${HOST}`), error.message)
    return true
  })
  // The same record from this machine names a process that has ended: the lock is taken at once.
  await writeFile(`${file}.1`, JSON.stringify({ token: "here", pid: dead, host: HOST, machine: processMark().machine, queueID: "here", requestedAt: 1, at: Date.now() }))
  assert.equal(await withLock(file, async () => "taken", { timeoutMs: 2000 }), "taken")
})

test("two processes holding locks under the same host name and different machine identities never take over each other's lock, whatever their pids say here", { skip: !processMark().machine && "this machine's identity cannot be read", timeout: 15000 }, async (t) => {
  const folder = await directory(t)
  const mine = path.join(folder, "mine.lock")
  const theirs = path.join(folder, "theirs.lock")
  const dead = await deadPid()
  // Each holder's record is made to read as the other machine reads it: another machine's identity,
  // and a pid no process has here. (Two processes of one machine cannot have two identities.)
  const elsewhere = async (file) => writeFile(`${file}.1`, JSON.stringify({ ...JSON.parse(await readFile(`${file}.1`, "utf8")), pid: dead, machine: TWIN_MACHINE }))
  await withLock(mine, async () => {
    const holder = spawn(process.execPath, ["--input-type=module", "-e",
      `const { withLock } = await import(${JSON.stringify(lockModule)}); const next = () => new Promise((resolve) => process.stdin.once("data", resolve))
      await withLock(${JSON.stringify(theirs)}, async () => {
        process.stdout.write("held\\n"); await next()
        const outcome = await withLock(${JSON.stringify(mine)}, () => "entered", { timeoutMs: 300 }).catch((error) => error.code)
        process.stdout.write(outcome + "\\n"); await next()
      })`], { stdio: ["pipe", "pipe", "inherit"] })
    const exited = once(holder, "exit")
    t.after(() => holder.kill())
    assert.equal(String((await once(holder.stdout, "data"))[0]).trim(), "held")
    await elsewhere(mine)
    await elsewhere(theirs)
    await assert.rejects(withLock(theirs, () => assert.fail("took over the other machine's lock"), { timeoutMs: 300 }),
      (error) => error.code === "NUREL_LOCK_TIMEOUT" && error.message.includes(`held by nurelcode on another machine named ${HOST}`))
    const answer = once(holder.stdout, "data")
    holder.stdin.write("try\n")
    assert.equal(String((await answer)[0]).trim(), "NUREL_LOCK_TIMEOUT", "nor did the other process take over this one's")
    holder.stdin.end("release\n")
    assert.equal((await exited)[0], 0)
  })
  // Each released its own lock as it always does: both are free now.
  assert.deepEqual(await Promise.all([mine, theirs].map((file) => withLock(file, async () => "free", { timeoutMs: 1000 }))), ["free", "free"])
})

test("a lock record an older NurelCode wrote, naming no machine, is judged as that NurelCode judged it: one of another boot is free whoever has its pid, one of this boot is held while its pid runs", { skip: !processMark().boot && "this machine's boot cannot be read" }, async (t) => {
  const folder = await directory(t)
  const dead = await deadPid()
  const older = (fields) => ({ token: "older", host: HOST, queueID: "older", requestedAt: 1, at: Date.now(), ...fields })
  // A crash before a restart left it. Pids start low again after a restart, so a live process may
  // have its pid now (pid 1 always runs): its boot still says it is gone.
  for (const pid of [dead, 1]) {
    const file = path.join(folder, `crashed-${pid}.lock`)
    await writeFile(`${file}.3`, JSON.stringify(older({ pid, boot: EARLIER_BOOT })))
    // Waiting for the old record's holder lasts the acquisition's whole timeout: a long one, which only that wait reaches.
    const started = performance.now()
    assert.equal(await withLock(file, async () => "taken", { timeoutMs: 60000 }), "taken", `pid ${pid}`)
    assert.ok(performance.now() - started < 30000, `pid ${pid}: without waiting for the old record: ${Math.round(performance.now() - started)} ms of a 60 s timeout`)
  }
  // One of this boot is held while its process runs, and the timeout says how to release it.
  const live = path.join(folder, "live.lock")
  await writeFile(`${live}.3`, JSON.stringify(older({ pid: 1, boot: processMark().boot })))
  await assert.rejects(withLock(live, () => assert.fail("entered a lock its live owner holds"), { timeoutMs: 300 }), (error) => {
    assert.match(error.message, /held since .* by process 1 on this machine/)
    assert.equal(error.message.includes(`its record, from an older NurelCode, names no machine: if that session has ended, release the lock with: nurelcode lock release ${live} --host ${HOST}`),
      Boolean(processMark().machine), error.message)
    return true
  })
  // What removes or retires work still takes nothing from such a record's boot (src/lock.js provenHere).
  assert.equal(otherBoot(older({ pid: dead, boot: EARLIER_BOOT })), processMark().machine ? undefined : true)
  // A record naming another machine with this host name is never free from here, whatever its boot.
  const twin = path.join(folder, "twin.lock")
  await writeFile(`${twin}.3`, JSON.stringify(older({ pid: dead, boot: EARLIER_BOOT, machine: TWIN_MACHINE })))
  if (processMark().machine) await assert.rejects(withLock(twin, () => assert.fail("took over another machine's lock"), { timeoutMs: 300 }), { code: "NUREL_LOCK_TIMEOUT" })
})

test("while this machine's identity cannot be read, its records name no machine and are judged by their host, as before; one naming a machine, in any shape, is another machine's", async () => {
  const dead = await deadPid()
  // NurelCode reads no machine id on a system other than macOS and Linux, as where it cannot be read.
  const script = `Object.defineProperty(process, "platform", { value: "aix" }); const { alive, HOST, isLocal, processMark, provenHere, thisMachine } = await import(${JSON.stringify(lockModule)})
    const judged = (record) => [thisMachine(record), provenHere(record), alive(${dead}, HOST, record), isLocal({ pid: process.pid, ...record })]
    process.stdout.write(JSON.stringify({ mark: processMark(), own: judged({ host: HOST }), twin: judged({ host: HOST, machine: ${JSON.stringify(TWIN_MACHINE)} }),
      malformed: judged({ host: HOST, machine: "not a machine id" }) }))`
  const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script])
  assert.deepEqual(JSON.parse(result.stdout), {
    mark: {},
    // This machine's own records name no machine: by host and pid, and its boot is this machine's word.
    own: [true, true, false, true],
    // A machine named where none can be read here may be any other: it counts as running and is never this process.
    twin: [false, false, true, false],
    // So does a machine in another shape.
    malformed: [false, false, true, false],
  })
})

test("callers in one process wait their turn in memory, in order, and a wait past its time names this process", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-lock-queue-"))
  removeLast(t, directory)
  const file = path.join(directory, "store.lock")
  const order = []
  const opened = Promise.withResolvers()
  const release = Promise.withResolvers()
  const first = withLock(file, async () => { order.push("first"); opened.resolve(); await release.promise })
  await opened.promise
  const late = withLock(file, () => order.push("late"), { timeoutMs: 100 })
  const second = withLock(file, () => order.push("second"), { timeoutMs: 5000 })
  const third = withLock(file, () => order.push("third"), { timeoutMs: 5000 })
  await assert.rejects(late, /Timed out waiting for store\.lock, held by another operation of this NurelCode process/)
  release.resolve()
  await Promise.all([first, second, third])
  assert.deepEqual(order, ["first", "second", "third"])
  // Each turn took one generation; nobody waiting created any.
  assert.equal((await readdir(directory)).filter((name) => /^store\.lock\.\d+$/.test(name)).length <= 3, true)
})

test("a waiter on another process's lock enters within one pause of its release, never a long poll later", { timeout: 30000 }, async (t) => {
  const base = path.join(await directory(t), "x.lock")
  const latencies = []
  for (let round = 0; round < 5; round++) {
    const holder = spawn(process.execPath, ["--input-type=module", "-e",
      `const { withLock } = await import(${JSON.stringify(lockModule)}); await withLock(${JSON.stringify(base)}, async () => { process.stdout.write("held\\n"); await new Promise((resolve) => setTimeout(resolve, 300)) })`], { stdio: ["ignore", "pipe", "inherit"] })
    const exited = once(holder, "exit")
    await once(holder.stdout, "data")
    // Long enough a wait that a polling waiter would be at its longest pause when the holder releases.
    const entered = await withLock(base, () => Date.now(), { timeoutMs: 10000, diagnostics: true })
    const released = (await readLockDiagnostics(base)).recent.findLast((record) => record.pid === holder.pid)?.releasedAt
    latencies.push(entered - released)
    await exited
  }
  latencies.sort((a, b) => a - b)
  // The pause has doubled up to its 25 ms by then: the waiter looks again within one of them. A pause
  // that kept doubling past it (a long poll) would be in its 256 ms pause at the release, about 210 ms
  // from its next look; the bound sits at half that, so the machine's load is not what it measures.
  assert.ok(latencies[2] < 100, `median wake-up ${latencies[2]} ms (${latencies.join(", ")})`)
})

// Two copies of the lock module in one process wait on each other through the files, as the runtime's
// terminal UI thread and its server thread do. On macOS a watch of the lock folder from either one
// rebuilds the process's FSEvents stream through fseventsd and holds the calling thread until it
// answers: a stalled fseventsd froze the runtime for ten minutes at a time (2026-11-04).
test("a writer waiting on another thread's lock and a reader behind its writer never watch the lock folder", { timeout: 20000 }, async (t) => {
  const base = path.join(await directory(t), "store.lock")
  const script = `const { createRequire, syncBuiltinESMExports } = await import("node:module")
    const fs = createRequire(import.meta.url)("node:fs"); const watch = fs.watch; const opened = []
    fs.watch = (...args) => { opened.push(String(args[0])); return watch(...args) }; syncBuiltinESMExports()
    const holder = await import(${JSON.stringify(`${lockModule}?holder`)}); const waiter = await import(${JSON.stringify(`${lockModule}?waiter`)})
    const hold = (ms) => { const entered = Promise.withResolvers(); const held = holder.withLock(${JSON.stringify(base)}, async () => { entered.resolve(); await new Promise((resolve) => setTimeout(resolve, ms)) }); return entered.promise.then(() => held) }
    const wrote = await hold(150); await waiter.withLock(${JSON.stringify(base)}, () => {}, { timeoutMs: 5000 }); await wrote
    const read = await hold(150); const generation = await waiter.withLock(${JSON.stringify(base)}, async (free) => (await free()).generation, { shared: true, timeoutMs: 5000 }); await read
    process.stdout.write(JSON.stringify({ opened, generation }))`
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] })
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  assert.equal((await once(child, "exit"))[0], 0)
  const result = JSON.parse(Buffer.concat(output).toString())
  assert.deepEqual(result.opened, [], "no watch of any folder")
  assert.equal(result.generation, 3, "the reader read once the second writer had released")
})

test("the lock's state says free only while no holder is midway, and a released generation stays the one it was", async (t) => {
  const { lockState } = await import(lockModule)
  const file = path.join(await directory(t), "store.lock")
  assert.deepEqual(await lockState(file), { generation: 0, free: true })
  const release = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const holding = withLock(file, async () => { entered.resolve(); await release.promise })
  await entered.promise
  const held = await lockState(file)
  assert.equal(held.free, false)
  release.resolve()
  await holding
  assert.deepEqual(await lockState(file), { generation: held.generation, free: true }, "released, the same generation reads free")
})

// One reader's turn that looks once, then waits for `release` before it finishes.
function slowReader(file, release, options = {}) {
  const looked = Promise.withResolvers()
  const reading = withLock(file, async (free) => {
    looked.resolve(await free())
    await release.promise
    return "read"
  }, { shared: true, timeoutMs: 5000, operation: "slow reader", ...options })
  return { looked: looked.promise, reading }
}

test("a reader takes no generation of the lock: writers elsewhere and here enter while it reads", async (t) => {
  const { lockState } = await import(lockModule)
  const file = path.join(await directory(t), "store.lock")
  const release = Promise.withResolvers()
  const reader = slowReader(file, release)
  assert.deepEqual(await reader.looked, { generation: 0, free: true })
  assert.deepEqual(await lockState(file), { generation: 0, free: true }, "reading takes no generation")
  // Entering at all proves it: the reader reads on until it is released below, past this acquisition's timeout.
  const outcome = await measuredAcquisition(file, 3000)
  assert.equal(outcome.value, "entered", `another process never waits on a reader (${JSON.stringify(outcome)})`)
  const started = performance.now()
  assert.equal(await withLock(file, () => "written", { timeoutMs: 3000 }), "written")
  assert.ok(performance.now() - started < 200, "a reader that met no writer holds up none here")
  release.resolve()
  assert.equal(await reader.reading, "read")
})

test("readers waiting behind a writer of this process read together as it finishes; the next writer waits for them only briefly", async (t) => {
  const { lockState } = await import(lockModule)
  const file = path.join(await directory(t), "store.lock")
  const order = []
  const first = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const writing = withLock(file, async () => { entered.resolve(); await first.promise; order.push("first writer") }, { timeoutMs: 5000 })
  await entered.promise
  const release = Promise.withResolvers()
  const readers = [slowReader(file, release), slowReader(file, release)]
  const next = withLock(file, () => order.push("next writer"), { timeoutMs: 5000 })
  await setTimeout(50)
  assert.deepEqual(order, [], "readers wait for the writer ahead of them")
  first.resolve()
  await writing
  const finished = performance.now()
  const looks = await Promise.all(readers.map((reader) => reader.looked))
  order.push("readers")
  const { generation } = await lockState(file)
  assert.deepEqual(looks, [{ generation, free: true }, { generation, free: true }], "both read the first writer's released generation")
  // The readers are still reading: the next writer goes on once their grace (250 ms) has passed. Waiting
  // the readers out instead would last until its 5 s timeout.
  await next
  const waited = performance.now() - finished
  assert.ok(waited >= 200 && waited < 2500, `the next writer waited ${Math.round(waited)} ms for the readers`)
  release.resolve()
  await Promise.all(readers.map((reader) => reader.reading))
  assert.deepEqual(order, ["first writer", "readers", "next writer"])
})

test("a reader past its time names the writer it waited for; a writer queued behind one that waits on another process names that process", async (t) => {
  const file = path.join(await directory(t), "store.lock")
  const release = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const holding = withLock(file, async () => { entered.resolve(); await release.promise }, { timeoutMs: 5000, operation: "long writer" })
  await entered.promise
  await assert.rejects(withLock(file, async (free) => free(), { shared: true, timeoutMs: 100, operation: "pending read" }),
    /Timed out waiting for store\.lock, held by another operation of this NurelCode process.*\(long writer/)
  release.resolve()
  await holding
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { withLock } = await import(${JSON.stringify(lockModule)})
    await withLock(${JSON.stringify(file)}, async () => { console.log("held"); await new Promise((resolve) => setTimeout(resolve, 20000)) }, { operation: "holder elsewhere" })`],
  { stdio: ["ignore", "pipe", "ignore"] })
  t.after(() => child.kill())
  await once(child.stdout, "data")
  const head = withLock(file, () => "never", { timeoutMs: 1500, operation: "queue head" }).catch((error) => error)
  const behind = await withLock(file, () => "never", { timeoutMs: 1000, operation: "behind" }).catch((error) => error)
  assert.equal(behind.waitKind, "memory")
  assert.match(behind.message, new RegExp(`held since .* by process ${child.pid} on this machine \\(holder elsewhere, .*\\); queue head of this process waits for it first`))
  assert.equal((await head).waitKind, "physical")
})

// One acquisition in a child process of its own, timed and charged only for its own CPU: its outcome,
// how long it took and the CPU it used. It reports itself still pending if it outlives its deadline
// by 3 s, as an acquisition that spins does.
// An acquisition at its deadline finishes the look for a record's holders it is in (lsof, which takes
// seconds on a loaded machine) to name them: lookMs is one such look, timed in the same process just
// before, so a bound can allow for it however loaded the machine is.
async function measuredAcquisition(file, timeoutMs) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    const { anchorOf, possibleOwners, withLock } = await import(${JSON.stringify(lockModule)})
    const lookCpu = process.cpuUsage()
    const looked = performance.now()
    await possibleOwners({ anchor: anchorOf(${JSON.stringify(file)}), record: ${JSON.stringify(`${file}.1`)}, holds: "which has the lock open" }).catch(() => [])
    const lookMs = performance.now() - looked
    const lookUsed = process.cpuUsage(lookCpu)
    const lookCpuMs = (lookUsed.user + lookUsed.system) / 1000
    const started = performance.now()
    const cpu = process.cpuUsage()
    const report = (outcome) => {
      const used = process.cpuUsage(cpu)
      process.stdout.write(JSON.stringify({ ...outcome, lookMs, lookCpuMs, elapsedMs: performance.now() - started, cpuMs: (used.user + used.system) / 1000 }))
      process.exit(0)
    }
    setTimeout(() => report({ code: "STILL_PENDING" }), ${timeoutMs + 3000} + 2 * lookMs)
    await withLock(${JSON.stringify(file)}, () => "entered", { timeoutMs: ${timeoutMs} }).then((value) => report({ value }), (error) => report({ code: error.code, message: error.message }))`],
    { stdio: ["ignore", "pipe", "inherit"] })
  const chunks = []
  child.stdout.on("data", (chunk) => chunks.push(chunk))
  assert.equal((await once(child, "exit"))[0], 0)
  return JSON.parse(Buffer.concat(chunks).toString())
}

test("an acquisition waiting on a lock it cannot judge (EACCES, a live holder's damaged record) uses bounded CPU and answers at its deadline; one nothing can hold recovers at once", { skip: process.getuid?.() === 0, timeout: 60000 }, async (t) => {
  const old = new Date(Date.now() - 60000)
  const cases = {
    // The lock folder cannot be listed.
    "unlistable folder": async (folder) => { await chmod(folder, 0o300) },
    // A live holder's record cannot be read, however old it looks: the holder has the lock's anchor open.
    "live holder's unreadable record": async (folder, t) => {
      const file = path.join(folder, "x.lock")
      const holder = spawn(process.execPath, ["--input-type=module", "-e",
        `const { withLock } = await import(${JSON.stringify(lockModule)}); await withLock(${JSON.stringify(file)}, async () => { process.stdout.write("held\\n"); await new Promise((resolve) => process.stdin.once("data", resolve)) })`],
        { stdio: ["pipe", "pipe", "inherit"] })
      const exited = once(holder, "exit")
      t.after(async () => { if (!holder.stdin.writableEnded) holder.stdin.end("go\n"); await exited })
      await once(holder.stdout, "data")
      await chmod(`${file}.1`, 0)
      await utimes(`${file}.1`, old, old)
      return holder.pid
    },
    // Its newest generation is listed but never opens and nothing can hold the lock: once taken for one
    // pruned meanwhile, it was listed again at once, without end and past the deadline.
    "listed but never opens": async (folder) => {
      await writeFile(path.join(folder, "x.lock.1"), JSON.stringify({ token: "t", pid: await deadPid(), released: true }))
      await symlink(path.join(folder, "nowhere"), path.join(folder, "x.lock.2"))
    },
  }
  const results = {}
  for (const [kind, prepare] of Object.entries(cases)) {
    const folder = await directory(t)
    const holder = await prepare(folder, t)
    try {
      // One nothing can hold enters once the acquisition proves that no process has its anchor open, an
      // lsof that takes seconds on a busy machine: its deadline is long, as only an acquisition that never
      // enters waits it out. The others answer at their 300 ms deadline.
      results[kind] = { ...await measuredAcquisition(path.join(folder, "x.lock"), kind === "listed but never opens" ? 30000 : 300), holder }
    } finally {
      await chmod(folder, 0o700)
      await chmod(path.join(folder, "x.lock.1"), 0o600).catch(() => undefined)
    }
  }
  t.diagnostic(JSON.stringify(results))
  assert.deepEqual(Object.fromEntries(Object.entries(results).map(([kind, result]) => [kind, result.code ?? result.value])),
    { "unlistable folder": "EACCES", "live holder's unreadable record": "NUREL_LOCK_TIMEOUT", "listed but never opens": "entered" })
  const held = results["live holder's unreadable record"]
  assert.match(held.message, new RegExp(`whose newest record cannot be judged: it may be held by process ${held.holder}, which has the lock open\\. The record is set aside by itself once nothing can hold it`), "the timeout names who may hold it")
  for (const [kind, result] of Object.entries(results)) {
    // An entry proves itself in time: past its deadline the acquisition throws instead. The others answer
    // at the deadline, after the look for holders they are in, well before the probe's own mark (3.3 s
    // and two looks) for an acquisition that never answers.
    assert.ok(result.value || result.elapsedMs >= 290 && result.elapsedMs < 2000 + 2 * result.lookMs, `${kind}: answered in ${Math.round(result.elapsedMs)} ms, one look for holders taking ${Math.round(result.lookMs)} ms`)
    // A waiting acquisition sleeps between looks (one in-process /proc scan on Linux costs lookCpuMs);
    // one that spins uses a core beyond the single scan plus polling overhead.
    const cpuBound = kind === "unlistable folder" ? 100 : 100 + Math.ceil(result.lookCpuMs * 1.5)
    assert.ok(result.cpuMs < cpuBound, `${kind}: ${Math.round(result.cpuMs)} ms of CPU over ${Math.round(result.elapsedMs)} ms (bound ${cpuBound} ms, one scan ${Math.round(result.lookCpuMs)} ms)`)
  }
})

test("a lock's anchor that cannot be opened (another user's) never keeps the lock from being taken", { skip: process.getuid?.() === 0 }, async (t) => {
  const folder = await directory(t)
  await writeFile(path.join(folder, ".x.lock.held"), "")
  await chmod(path.join(folder, ".x.lock.held"), 0)
  assert.equal(await withLock(path.join(folder, "x.lock"), () => "ran", { timeoutMs: 1000 }), "ran")
})

test("on macOS a pid another process took since its record was written names a process that has ended: its start tells them apart", { skip: (process.platform !== "darwin" && "macOS only") || (!processMark().boot && "this machine's boot cannot be read"), timeout: 30000 }, async (t) => {
  const holder = spawn(process.execPath, ["--input-type=module", "-e",
    `const { HOST, processMark } = await import(${JSON.stringify(lockModule)}); process.send({ pid: process.pid, host: HOST, ...processMark() }); setInterval(() => {}, 1000)`],
  { stdio: ["ignore", "ignore", "inherit", "ipc"] })
  const exited = once(holder, "close")
  t.after(async () => {
    holder.kill()
    await exited
  })
  const [owner] = await once(holder, "message")
  assert.ok(Number.isSafeInteger(owner.started), "the mark names when its process started")
  assert.ok(Math.abs(owner.started - await processStarted(owner.pid)) <= 2000, "as src/processes.js reads it")
  assert.equal(alive(process.pid, HOST, { ...processMark(), started: processMark().started - 60000 }), false, "this process too is told by its start")
  // An earlier process that had this pid, dead since: the pid's process now started a minute later.
  const earlier = { ...owner, started: owner.started - 60000 }
  // The pid's start is read in the background: until then the pid counts as the record's process.
  const until = performance.now() + 10000
  while (alive(owner.pid, owner.host, earlier) && performance.now() < until) await setTimeout(20)
  assert.equal(alive(owner.pid, owner.host, earlier), false, "the pid's process started at another time")
  assert.equal(alive(owner.pid, owner.host, owner), true, "the process the record names still runs")
  // Its lock is free; the live holder's is not.
  const folder = await directory(t)
  const record = { token: "earlier", queueID: "earlier", requestedAt: 1, at: 1 }
  await writeFile(path.join(folder, "reused.lock.1"), JSON.stringify({ ...record, ...earlier }))
  assert.equal(await withLock(path.join(folder, "reused.lock"), () => "taken", { timeoutMs: 10000 }), "taken")
  await writeFile(path.join(folder, "live.lock.1"), JSON.stringify({ ...record, ...owner }))
  await assert.rejects(withLock(path.join(folder, "live.lock"), () => assert.fail("entered while its live holder runs"), { timeoutMs: 1500 }), { code: "NUREL_LOCK_TIMEOUT" })
})

test("a call its caller awaits while holding the same lock times out saying why; one its caller only starts takes its turn after it", async (t) => {
  const file = path.join(await directory(t), "store.lock")
  await assert.rejects(withLock(file, () => withLock(file, () => "nested", { operation: "inner", timeoutMs: 200 }), { timeoutMs: 10000 }),
    (error) => error.code === "NUREL_LOCK_TIMEOUT" && /^inner asked for store\.lock while its own caller holds it/.test(error.reentered))
  await assert.rejects(withLock(file, () => withLock(file, (free) => free(), { shared: true, timeoutMs: 200 }), { timeoutMs: 10000 }),
    (error) => error.code === "NUREL_LOCK_TIMEOUT" && typeof error.reentered === "string", "a read inside its own writer's turn too")
  // A write the caller starts and does not await is queued behind it, as a second writer would be.
  const queued = await withLock(file, () => ({ later: withLock(file, () => "after its caller") }))
  assert.equal(await queued.later, "after its caller")
  assert.equal(await withLock(file, () => withLock(`${file}.other`, () => "another lock")), "another lock")
  const later = Promise.withResolvers()
  await withLock(file, () => { void setTimeout(50).then(() => withLock(file, () => "after its turn")).then(later.resolve, later.reject) })
  assert.equal(await later.promise, "after its turn")
  const nested = Promise.withResolvers()
  await withLock(file, () => withLock(`${file}.other`, () => { void setTimeout(50).then(() => withLock(file, () => "after both turns")).then(nested.resolve, nested.reject) }))
  assert.equal(await nested.promise, "after both turns", "an outer turn that ended holds nothing for work started inside an inner one")
})

test("the temporaries of a lock's records a crash left behind go once they are old; a writer's current one stays", async (t) => {
  const folder = await directory(t)
  // Cleanup checks age only once and requires strictly more than one hour.
  const old = new Date(Date.now() - 3600000 - 1000)
  const left = ["x.lock.3.0f2b5e0a-crash.tmp", "x.lock.timeout.0f2b5e0a-crash.tmp"]
  const fresh = "x.lock.4.0f2b5e0a-writing.tmp"
  const others = "y.lock.3.0f2b5e0a-crash.tmp"
  for (const name of [...left, fresh, others]) await writeFile(path.join(folder, name), "{")
  for (const name of [...left, others]) await utimes(path.join(folder, name), old, old)
  assert.equal(await withLock(path.join(folder, "x.lock"), () => "ran"), "ran")
  // The housekeeping runs after the turn is taken, never waited for.
  const until = performance.now() + 5000
  while ((await readdir(folder)).some((name) => left.includes(name)) && performance.now() < until) await setTimeout(20)
  assert.deepEqual((await readdir(folder)).filter((name) => name.endsWith(".tmp")).sort(), [fresh, others].sort())
})

test("an acquisition that fails after opening the lock's anchor closes it, never leaving it to garbage collection", { skip: process.getuid?.() === 0, timeout: 20000 }, async (t) => {
  const folder = await directory(t)
  const file = path.join(folder, "x.lock")
  // The anchor opens (it exists, and is writable), but no generation can be published in the folder.
  await writeFile(path.join(folder, ".x.lock.held"), "")
  await chmod(folder, 0o500)
  try {
    const child = spawn(process.execPath, ["--expose-gc", "--unhandled-rejections=strict", "--input-type=module", "-e",
      `const { withLock } = await import(${JSON.stringify(lockModule)})
      process.on("warning", (warning) => { process.stderr.write(warning.message); process.exitCode = 1 })
      process.stdout.write(await withLock(${JSON.stringify(file)}, () => "entered", { timeoutMs: 500 }).catch((error) => error.code))
      for (let i = 0; i < 5; i++) { gc(); await new Promise((resolve) => setTimeout(resolve, 20)) }`], { stdio: ["ignore", "pipe", "pipe"] })
    const said = { out: [], err: [] }
    child.stdout.on("data", (chunk) => said.out.push(chunk))
    child.stderr.on("data", (chunk) => said.err.push(chunk))
    const [code] = await once(child, "exit")
    assert.equal(Buffer.concat(said.out).toString(), "EACCES")
    assert.equal(Buffer.concat(said.err).toString(), "", "no handle was closed by the collector")
    assert.equal(code, 0)
  } finally {
    await chmod(folder, 0o700)
  }
})

test("on macOS a record naming this machine's identity is this machine's whatever host name it gives (a Mac's name follows its network)", { skip: (process.platform !== "darwin" && "macOS only") || (!processMark().machine && "this machine's identity cannot be read") }, async (t) => {
  const dead = await deadPid()
  const renamed = { host: `${HOST}-before-the-network-changed`, ...processMark() }
  assert.equal(thisMachine(renamed), true)
  assert.equal(provenHere(renamed), true)
  assert.equal(alive(dead, renamed.host, renamed), false, "its process is judged here, and has ended")
  assert.equal(otherProcess({ pid: dead, ...renamed }), undefined)
  assert.equal(thisMachine({ ...renamed, machine: TWIN_MACHINE }), false, "another machine's identity under another host is another machine's")
  assert.equal(thisMachine({ host: renamed.host }), false, "a record naming no machine is judged by its host")
  // A crashed holder's lock under the old name is free.
  const base = path.join(await directory(t), "x.lock")
  await writeFile(`${base}.1`, JSON.stringify({ token: "crashed", pid: dead, queueID: "crashed", requestedAt: 1, at: 1, ...renamed }))
  assert.equal(await withLock(base, () => "taken", { timeoutMs: 2000 }), "taken")
})

test("a release that cannot read or write its generation never keeps the lock held, nor fails an action that committed", { skip: process.getuid?.() === 0, timeout: 30000 }, async (t) => {
  const folder = await directory(t)
  // Its generation cannot be read while it is released (EMFILE, EIO or EACCES), then can again.
  const unread = path.join(folder, "unread.lock")
  assert.equal(await withLock(unread, async () => { await chmod(`${unread}.1`, 0); return "committed" }, { timeoutMs: 2000 }), "committed")
  await chmod(`${unread}.1`, 0o600)
  assert.equal(await withLock(unread, () => "next", { timeoutMs: 2000 }), "next", "this process's own unreleased record holds nothing")
  // Its release cannot be written at all (ENOSPC, a folder that refuses writes): the action's work stands.
  const unwritten = path.join(folder, ".nurel", "team", "locks", "x.lock")
  await mkdir(path.dirname(unwritten), { recursive: true })
  try {
    assert.equal(await withLock(unwritten, async () => { await chmod(path.dirname(unwritten), 0o500); return "committed" }, { timeoutMs: 2000 }), "committed")
  } finally {
    await chmod(path.dirname(unwritten), 0o700)
  }
  assert.equal(JSON.parse(await readFile(`${unwritten}.1`, "utf8")).released, undefined, "the release could not be written")
  const log = path.join(folder, ".nurel", "team", "log")
  assert.match(await readFile(path.join(log, (await readdir(log))[0]), "utf8"), /Could not mark the lock x\.lock\.1 released \(EACCES/, "the team's log says so")
  assert.equal(await withLock(unwritten, () => "next", { timeoutMs: 2000 }), "next")
  // The next turn's release frees it for every other process too.
  const other = spawn(process.execPath, ["--input-type=module", "-e",
    `const { withLock } = await import(${JSON.stringify(lockModule)}); process.stdout.write(await withLock(${JSON.stringify(unwritten)}, () => "entered", { timeoutMs: 2000 }))`], { stdio: ["ignore", "pipe", "inherit"] })
  const said = []
  other.stdout.on("data", (chunk) => said.push(chunk))
  assert.equal((await once(other, "exit"))[0], 0)
  assert.equal(Buffer.concat(said).toString(), "entered")
})
