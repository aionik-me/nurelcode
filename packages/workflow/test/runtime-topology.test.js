import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once, EventEmitter } from "node:events"
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { createProcessAudit, topologyContract } from "../src/runtime-topology.js"
import { withRuntimeFixture } from "../src/runtime-sandbox.js"
import { processSnapshot, processStartTicks, processTable, workingIn } from "../src/processes.js"
import { removeLast } from "./fixtures/remove-last.js"

test("C21 observes a joined child and leaves an unrelated owned process alone", { timeout: 10000 }, async (t) => {
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  const ended = once(other, "close")
  t.after(async () => { other.kill("SIGTERM"); await ended })
  await withRuntimeFixture({ name: t.name, topology: true }, async ({ run, topology }) => {
    await run(process.execPath, ["-e", 'require("node:child_process").spawnSync(process.execPath, ["-e", ""]);'], {})
    const report = await topology.finish()
    assert.equal(report.ok, true, report.detail)
    assert.deepEqual(report.leftovers, [])
    assert.equal(report.roots.length, 1)
    assert.ok(!report.observed.some((row) => row.pid === other.pid))
    assert.equal(other.exitCode, null)
  })
})

test("a server self-report cannot attach C21 to an unowned shared process", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-topology-service-"))
  removeLast(t, directory)
  const audit = createProcessAudit(directory, { table: async () => [], working: async () => new Map() })
  t.after(() => audit.finish())
  const child = new EventEmitter()
  child.pid = 4242
  audit.track(child, { name: "owned launcher" })
  child.emit("exit")
  audit.attest("server", 9999)
  const report = await audit.finish()
  assert.equal(report.ok, false)
  assert.match(report.detail, /server reported no bound owned process identity/)
  assert.deepEqual(report.leftovers, [])
})

// Real orphan counterexamples, stopped through a private file and bounded by a
// child-local five-second timer even if a test fails before publishing that file.
// A real orphan escapes its run's process group, as a daemon does, so the run's group
// join leaves it alone: only the observer can report it.
for (const escaped of [false, true]) test(`C21 retains a ${escaped ? "previously observed escaped" : "private workspace"} descendant after its parent exits`, { timeout: 12000 }, async (t) => {
  const outside = await mkdtemp(path.join(tmpdir(), "nurel-topology-outside-"))
  const state = { directory: undefined, pid: undefined, start: undefined }
  t.after(async () => {
    if (state.directory) await writeFile(path.join(state.directory, "stop"), "stop")
    const running = async () => (await processTable()).some((row) => row.pid === state.pid && (!state.start || row.start === state.start) && !row.state.startsWith("Z"))
    const until = Date.now() + 6000
    while (state.pid && await running() && Date.now() < until) await setTimeout(20)
    assert.equal(await running(), false, "the owned counterexample must stop running; an unreadable PID query is not exit evidence")
    await Promise.all([outside, state.directory].filter(Boolean).map((folder) => rm(folder, { recursive: true, force: true })))
  })
  await withRuntimeFixture({ name: t.name, topology: true }, async ({ directory, run, topology }) => {
    state.directory = directory
    const child = `const fs = require("node:fs");
      const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(path.join(directory, "stop"))})) process.exit(0) }, 25);
      setTimeout(() => process.exit(0), 5000);
      process.send({ pid: process.pid }); process.disconnect();`
    const parent = `const fs = require("node:fs");
      const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}],
        { cwd: ${JSON.stringify(escaped ? outside : directory)}, detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
      child.on("message", value => {
        fs.writeFileSync(${JSON.stringify(path.join(directory, "ready"))}, JSON.stringify(value)); child.unref();
        ${escaped ? `setInterval(() => { if (fs.existsSync(${JSON.stringify(path.join(directory, "release"))})) process.exit(0) }, 20);` : "process.exit(0);"}
      });`
    const pending = run(process.execPath, ["-e", parent], { cwd: directory }, { timeout: 7000 })
      .then((value) => ({ value }), (error) => ({ error }))
    try {
      const until = Date.now() + 3000
      while (!state.pid) {
        const ready = await readFile(path.join(directory, "ready"), "utf8").then(JSON.parse, (error) => { if (error.code !== "ENOENT") throw error })
        state.pid = ready?.pid
        assert.ok(Date.now() < until, "the real descendant starts")
        if (!state.pid) await setTimeout(10)
      }
      state.start = (await processTable()).find((row) => row.pid === state.pid)?.start
      assert.ok(state.start, "bind the real child's start before allowing its parent to exit")
      if (escaped) {
        while (!(await topology.sample())?.some((row) => row.pid === state.pid)) {
          assert.ok(Date.now() < until, "bind the descendant while its owned parent lives")
          await setTimeout(10)
        }
        await writeFile(path.join(directory, "release"), "release")
      }
      const result = await pending
      assert.equal(result.value?.code, 0, result.error?.message)
      const report = await topology.finish()
      assert.equal(report.ok, false)
      const leaked = report.leftovers.find((row) => row.pid === state.pid)
      assert.ok(leaked, JSON.stringify(report))
      assert.equal(leaked.group, state.pid, "the orphan leads a group of its own, outside the run's joined group")
      if (escaped) {
        assert.equal(leaked.source, "descendant")
        assert.notEqual(leaked.parentPID, report.roots[0].pid, "identity survives actual reparenting")
      }
      assert.ok(report.observed.some((row) => row.pid === state.pid))
    } finally {
      await writeFile(path.join(directory, "release"), "release")
      await writeFile(path.join(directory, "stop"), "stop")
      await pending
    }
  })
  assert.ok(await readFile(path.join(state.directory, "process-topology.json")), "a failed audit retains its evidence and workspace")
})

test("C21 rejects inspection failure and does not confuse a reused PID with the old child", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-topology-contract-"))
  removeLast(t, directory)
  const denied = createProcessAudit(directory, { table: async () => { throw new Error("metadata denied") }, working: async () => new Map() })
  t.after(() => denied.finish())
  const failure = await denied.finish()
  assert.equal(failure.ok, false)
  assert.match(failure.detail, /metadata denied/)
  const row = { pid: 4242, parentPID: process.pid, group: 4242, start: Date.now(), state: "S" }
  const audit = createProcessAudit(directory, { table: async () => [{ ...row }], working: async () => new Map() })
  t.after(() => audit.finish())
  const child = new EventEmitter()
  child.pid = row.pid
  audit.track(child, { name: "owned" })
  await audit.sample()
  child.emit("exit")
  row.start += 10000
  row.parentPID = 1
  const report = await audit.finish()
  assert.equal(report.ok, true, report.detail)
  assert.deepEqual(report.leftovers, [])
})

test("C21 takes a server that leaves at its stop as exited on its own, and one killed after ignoring it as forced", { timeout: 20000 }, async (t) => {
  await withRuntimeFixture({ name: t.name, timeout: 20000, topology: true }, async ({ directory, run, topology }) => {
    // The audit this test fails on purpose keeps the workspace; a run that leaves one behind fails (test/run.js).
    removeLast(t, directory)
    const stop = new AbortController()
    const servers = [run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {}, { name: "leaves", timeout: 15000, stop: stop.signal }),
      run(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], {}, { name: "stays", timeout: 15000, stop: stop.signal })]
    await setTimeout(500)
    stop.abort()
    assert.deepEqual((await Promise.all(servers)).map((ended) => ended.signal), ["SIGTERM", "SIGKILL"])
    const report = await topology.finish()
    assert.equal(report.detail, "stays did not exit without fixture intervention")
    assert.deepEqual(report.leftovers, [])
  })
})

test("C21 refuses missing or forced terminal evidence and a descendant killed by helper cleanup", () => {
  const clean = { roots: [{ pid: 100, name: "tui", exited: true, forced: false }], observed: [], errors: [], leftovers: [],
    terminals: [{ name: "tui", pid: 101, forced: false, topology: { group: 101, beforeCleanup: [], error: null } }] }
  assert.equal(topologyContract(clean).ok, true)
  for (const terminal of [
    { name: "tui", pid: 101, forced: false },
    { ...clean.terminals[0], forced: true },
    { ...clean.terminals[0], topology: { group: 101, beforeCleanup: [], error: "inspection denied" } },
    { ...clean.terminals[0], topology: { group: 101, beforeCleanup: [{ pid: 102, state: "S", started: "owned" }], error: null } },
  ]) assert.equal(topologyContract({ ...clean, terminals: [terminal] }).ok, false)
  assert.equal(topologyContract({ ...clean, roots: [{ ...clean.roots[0], forced: true }] }).ok, false)
})

test("overlapping audit samples share one inspection instead of queuing process polls", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-topology-polls-"))
  removeLast(t, directory)
  const state = { reads: 0, release: undefined }
  const gate = new Promise((resolve) => { state.release = resolve })
  const audit = createProcessAudit(directory, { table: async () => { state.reads++; await gate; return [] }, working: async () => new Map() })
  t.after(() => audit.finish())
  const pending = audit.sample()
  for (let count = 0; count < 100; count++) assert.equal(audit.sample(), pending)
  await Promise.resolve()
  assert.equal(state.reads, 1)
  state.release()
  await pending
  await audit.finish()
  assert.equal(state.reads, 2, "one in-flight observation and the final snapshot; no backlog")
})

test("a child's own exit before its stop is told apart from its pipes closing after it, which a grandchild can hold open", async (t) => {
  await withRuntimeFixture({ name: t.name, timeout: 20000 }, async ({ run }) => {
    const stop = new AbortController()
    // Exits at once, leaving a grandchild that holds its output open past the stop.
    const early = run(process.execPath, ["-e", 'require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], { stdio: ["ignore", "inherit", "inherit"] }); process.exit(0)'],
      {}, { name: "exits-first", timeout: 15000, stop: stop.signal, anyExit: true })
    const stays = run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {}, { name: "stays", timeout: 15000, stop: stop.signal, anyExit: true })
    await setTimeout(500)
    stop.abort()
    const [first, last] = await Promise.all([early, stays])
    assert.deepEqual([first.code, first.exitedFirst], [0, true], "it ended on its own before the stop")
    assert.equal(last.exitedFirst, false, "it ended at its stop")
  })
})

test("C21 fails when an unreadable process is linked to a tracked root or previously observed reparented descendant, and ignores unrelated supervisors", { skip: process.getuid?.() === 0 }, async (t) => {
  const proc = await mkdtemp(path.join(tmpdir(), "nurel-topology-proc-"))
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-topology-dir-"))
  removeLast(t, directory)
  t.after(async () => {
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
  const makeProc = async (pid, { comm, ppid, ticks, deny = false }) => {
    const dir = path.join(proc, String(pid))
    await mkdir(path.join(dir, "fd"), { recursive: true })
    await writeFile(path.join(dir, "stat"), `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194304 0 0 0 0 1 0 0 0 20 0 1 0 ${ticks} 0 0\n`)
    if (deny) {
      await writeFile(path.join(dir, "cwd"), "")
      await chmod(path.join(dir, "fd"), 0o000)
      await writeFile(path.join(dir, "maps"), "")
      await chmod(path.join(dir, "maps"), 0o000)
      return
    }
    await symlink("/", path.join(dir, "cwd"))
    await writeFile(path.join(dir, "maps"), "")
  }
  // Unrelated unreadable systemd + (sd-pam) stay alive throughout.
  await makeProc(200, { comm: "systemd", ppid: 1, ticks: 100, deny: true })
  await makeProc(201, { comm: "(sd-pam)", ppid: 200, ticks: 101, deny: true })
  const table = () => processSnapshot({ platform: "linux", proc })
  const ticks = (pid) => processStartTicks(pid, { platform: "linux", proc })
  const working = (folders, options) => workingIn(folders, { ...options, platform: "linux", proc })
  // Case 1: tracked root exits cleanly with only unrelated unreadable supervisors -> audit passes.
  await makeProc(400, { comm: "clean", ppid: 1, ticks: 500 })
  const cleanAudit = createProcessAudit(directory, { table, working, ticks })
  const cleanChild = new EventEmitter()
  cleanChild.pid = 400
  cleanAudit.track(cleanChild, { name: "clean" })
  await cleanAudit.sample()
  await rm(path.join(proc, "400"), { recursive: true, force: true })
  cleanChild.emit("exit")
  const cleanReport = await cleanAudit.finish()
  assert.equal(cleanReport.ok, true, cleanReport.detail)

  // Case 2: descendant observed with its exact ticks from the same /proc snapshot reparents to PID 1
  // and becomes unreadable -> audit fails by exact kernel identity.
  await makeProc(410, { comm: "leaky", ppid: 1, ticks: 600 })
  await makeProc(411, { comm: "hidden-orphan", ppid: 410, ticks: 610 })
  const linkedAudit = createProcessAudit(directory, { table, working, ticks })
  const linkedChild = new EventEmitter()
  linkedChild.pid = 410
  linkedAudit.track(linkedChild, { name: "leaky" })
  await linkedAudit.sample()
  await rm(path.join(proc, "410"), { recursive: true, force: true })
  await rm(path.join(proc, "411"), { recursive: true, force: true })
  await makeProc(411, { comm: "hidden-orphan", ppid: 1, ticks: 610, deny: true })
  linkedChild.emit("exit")
  const linkedReport = await linkedAudit.finish()
  assert.equal(linkedReport.ok, false)
  assert.match(linkedReport.detail, /could not read process 411 \(hidden-orphan\)'s open files/)
  await chmod(path.join(proc, "411", "fd"), 0o700)
  await chmod(path.join(proc, "411", "maps"), 0o600)
  await rm(path.join(proc, "411"), { recursive: true, force: true })

  // Case 3: near-in-time PID reuse (1 tick later, 10 ms) after descendant exits does not falsely match.
  await makeProc(420, { comm: "parent", ppid: 1, ticks: 700 })
  await makeProc(421, { comm: "short-child", ppid: 420, ticks: 710 })
  const reuseAudit = createProcessAudit(directory, { table, working, ticks })
  const reuseChild = new EventEmitter()
  reuseChild.pid = 420
  reuseAudit.track(reuseChild, { name: "parent" })
  await reuseAudit.sample()
  // Parent and child 421 exit; an unrelated unreadable process reuses PID 421 just 1 tick later.
  await rm(path.join(proc, "420"), { recursive: true, force: true })
  await rm(path.join(proc, "421"), { recursive: true, force: true })
  await makeProc(421, { comm: "unrelated", ppid: 1, ticks: 711, deny: true })
  reuseChild.emit("exit")
  const reuseReport = await reuseAudit.finish()
  assert.equal(reuseReport.ok, true, reuseReport.detail)
  await chmod(path.join(proc, "421", "fd"), 0o700)
  await chmod(path.join(proc, "421", "maps"), 0o600)
  await rm(path.join(proc, "421"), { recursive: true, force: true })

  // Case 4: first-observation workspace fallback requires Linux ticks from workingIn to agree with
  // the process snapshot row before remembering a PID (prevents attaching a reused PID during the gap).
  const freshTicks = Math.floor((Date.now() - btime * 1000) / 10)
  await makeProc(430, { comm: "root-ws", ppid: 1, ticks: freshTicks })
  await makeProc(431, { comm: "short-ws", ppid: 1, ticks: freshTicks + 1 })
  await rm(path.join(proc, "431", "cwd"))
  await symlink(directory, path.join(proc, "431", "cwd"))
  const wsAudit = createProcessAudit(directory, {
    table,
    ticks,
    working: async (folders, options) => {
      const found = await working(folders, options)
      // Simulate PID 431 exiting and being reused 1 tick later between the file scan and table snapshot.
      await rm(path.join(proc, "431"), { recursive: true, force: true })
      await makeProc(431, { comm: "new-owner", ppid: 1, ticks: freshTicks + 2 })
      return found
    },
  })
  const wsChild = new EventEmitter()
  wsChild.pid = 430
  wsAudit.track(wsChild, { name: "root-ws" })
  await wsAudit.sample()
  await rm(path.join(proc, "430"), { recursive: true, force: true })
  wsChild.emit("exit")
  const wsReport = await wsAudit.finish()
  assert.equal(wsReport.ok, true, wsReport.detail)
  assert.equal(wsReport.observed.some((row) => row.pid === 431), false, "reused PID between file scan and snapshot must not be attached as workspace evidence")

  // Case 5: a Linux workspace match whose stat identity was absent in the file scan preserves
  // uncertainty without remembering a bare-PID historical link.
  await makeProc(432, { comm: "root-ws-unverified", ppid: 1, ticks: freshTicks })
  const unverifiedAudit = createProcessAudit(directory, {
    table,
    ticks,
    working: async () => new Map([[directory, [{ pid: 431, path: directory }]]]),
  })
  const unverifiedChild = new EventEmitter()
  unverifiedChild.pid = 432
  unverifiedAudit.track(unverifiedChild, { name: "root-ws-unverified" })
  await unverifiedAudit.sample()
  await rm(path.join(proc, "432"), { recursive: true, force: true })
  unverifiedChild.emit("exit")
  const unverifiedReport = await unverifiedAudit.finish()
  assert.equal(unverifiedReport.ok, false)
  assert.match(unverifiedReport.detail, /could not confirm identity of workspace process 431/)
  assert.equal(unverifiedReport.observed.some((row) => row.pid === 431), false, "unverified Linux workspace match must not seed a bare-PID historical link")
})
