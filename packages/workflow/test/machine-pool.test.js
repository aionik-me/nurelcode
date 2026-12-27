import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawnSync } from "node:child_process"
import { access, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { setTimeout } from "node:timers/promises"
import { saveRegistry, validateRegistry } from "../src/registry.js"
import { HEAVY_DEFAULTS, defaultHeavySlots, machineReport, machineSettings, updateMachine } from "../src/machine-config.js"
import { LONG_WAIT_MS, admission, heavyCommand, machinePool, NICE_RULES, niceCommand, niceStatement, plainCommand } from "../src/machine-pool.js"
import { HOST } from "../src/lock.js"
import { bashTimeoutMs } from "../src/engine/index.js"
import { writerPermissions } from "../src/team-writer.js"
import { createReviewChecks } from "../src/team-review-checks.js"
import { inspectTestGates } from "../src/team-test-gates.js"
import { teamStore } from "../src/team-store.js"
import { lowered } from "./fixtures/priority.js"
import { createTaskRunner } from "../src/team-runner.js"
import { taskToolHooks } from "../src/team-tool-hooks.js"
import { createTaskWorktree, matchesTaskPattern, runGit } from "../src/team-worktree.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { reviewCheckTask } from "./fixtures/review-check-task.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)

// A registry file and a slot folder of the test's own: never the user's config folder.
async function poolFixture(t, machine = { heavySlots: 1 }) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-machine-pool-"))
  removeLast(t, directory)
  const registry = path.join(directory, "workflow.json")
  await saveRegistry(registry, { ...teamRegistry(), machine })
  return { directory, registry, pool: machinePool({ registry, directory: path.join(directory, "slots"), pollMs: 10 }) }
}

const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error }))
async function until(check, label, timeout = 10000) {
  const deadline = Date.now() + timeout
  while (!await check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`)
    await setTimeout(5)
  }
}

test("machine slots admit first come first served, free on release, and report holders and waiters", async (t) => {
  const { pool } = await poolFixture(t)
  const hold = { until: Infinity, holdMs: 60000 }
  const first = await pool.acquire({ ...hold, command: "npm test", project: "/work/a" })
  const order = []
  const second = pool.acquire({ ...hold, command: "node --test", project: "/work/b" }).then((slot) => { order.push("second"); return slot })
  await until(async () => (await pool.inspect()).waiting.length === 1, "the second waiter")
  const third = pool.acquire({ ...hold, command: "make", project: "/work/c" }).then((slot) => { order.push("third"); return slot })
  await until(async () => (await pool.inspect()).waiting.length === 2, "the third waiter")
  const state = await pool.inspect()
  assert.equal(state.size, 1)
  assert.deepEqual(state.running.map((entry) => [entry.command, entry.project, entry.pid, entry.host]), [["npm test", "/work/a", process.pid, HOST]])
  assert.deepEqual(state.waiting.map((entry) => entry.command), ["node --test", "make"], "waiters are listed in arrival order")
  await setTimeout(50)
  assert.deepEqual(order, [], "nobody passes a full pool")
  await first.release()
  const next = await second
  await setTimeout(50)
  assert.deepEqual(order, ["second"], "the earliest waiter goes first; the later one still waits")
  await next.release()
  await (await third).release()
  assert.deepEqual(order, ["second", "third"])
  assert.deepEqual(await pool.inspect().then((current) => [current.running, current.waiting]), [[], []])
})

test("a slot held by an exited process or past its hold time is freed; another host's live slot is kept", async (t) => {
  const { pool, directory } = await poolFixture(t, { heavySlots: 2 })
  // A process this test started and that has exited: kill(pid, 0) answers ESRCH.
  const gone = spawnSync(process.execPath, ["-e", ""]).pid
  const now = Date.now()
  const entry = (id, fields) => ({ id, pid: process.pid, host: HOST, state: "running", command: id, project: null, requestedAt: now, startedAt: now, expiresAt: now + 600000, ...fields })
  await mkdir(path.join(directory, "slots"), { recursive: true })
  await writeFile(path.join(directory, "slots", "slots.json"), JSON.stringify({ version: 1, entries: [
    entry("exited", { pid: gone }), entry("expired", { expiresAt: now - 1 }), entry("elsewhere", { host: "another-host", pid: 1 }),
    entry("stale-waiter", { state: "waiting", seenAt: now - 120000 }), { id: "damaged" },
  ] }))
  const state = await pool.inspect()
  assert.deepEqual(state.running.map((item) => item.id), ["elsewhere"], "only the other host's slot survives")
  assert.deepEqual(state.waiting, [])
  const slot = await pool.acquire({ command: "npm test", until: Date.now() + 1000, holdMs: 60000 })
  await assert.rejects(pool.acquire({ command: "npm test", until: Date.now() + 50, holdMs: 60000 }), { code: "NUREL_HEAVY_SLOTS_FULL" })
  await slot.release()
})

test("a bounded wait is refused with a reason and an aborted wait leaves no waiter behind", async (t) => {
  const { pool } = await poolFixture(t)
  const holder = await pool.acquire({ command: "npm test", until: Date.now() + 1000, holdMs: 60000 })
  await assert.rejects(pool.acquire({ command: "node --test", until: Date.now() + 60, holdMs: 60000 }),
    (error) => error.code === "NUREL_HEAVY_SLOTS_FULL" && /stayed full .*try again or ask main/.test(error.message))
  assert.equal((await pool.inspect()).waiting.length, 0, "a refused waiter is removed")
  const controller = new AbortController()
  const aborted = settle(pool.acquire({ command: "node --test", until: Infinity, holdMs: 60000, signal: controller.signal }))
  await until(async () => (await pool.inspect()).waiting.length === 1, "the abortable waiter")
  controller.abort()
  assert.equal((await aborted).error?.name, "AbortError")
  assert.equal((await pool.inspect()).waiting.length, 0, "an aborted waiter is removed")
  await holder.release()
})

test("a slot's bounds computed from a length in seconds take whole milliseconds; a missing bound is still refused", async (t) => {
  const { pool } = await poolFixture(t)
  // A composed film of 16.542 s: its hold, 16.542 × 20,000 + 60,000 ms, is 390840.00000000006.
  const holdMs = Math.max(120000, 16.542 * 20000) + 60000
  assert.equal(Number.isInteger(holdMs), false)
  const slot = await pool.acquire({ command: "ffmpeg compose film.mp4", until: Date.now() + 1000.5, holdMs })
  assert.equal((await pool.inspect()).running.length, 1)
  await slot.release()
  for (const bad of [{ until: Date.now() + 1000 }, { until: Date.now() + 1000, holdMs: NaN }, { until: undefined, holdMs: 60000 }, { until: Date.now() + 1000, holdMs: 0 }])
    await assert.rejects(pool.acquire({ command: "ffmpeg", ...bad }), /needs a wait bound and a hold time/)
})

// TE6: a checkout's setup is bounded by its own run (runMs), never by a wait for a slot.
test("a slot for a command bounded by its own run waits however long the slots stay full, and holds for that run from when it is granted", async (t) => {
  const { pool } = await poolFixture(t, { heavySlots: 1, heavy: ["make*"] })
  const holder = await pool.acquire({ command: "npm test", until: Date.now() + 1000, holdMs: 60000 })
  const pending = settle(pool.slot({ command: "make deps", project: "/work/a", runMs: 100 }))
  await until(async () => (await pool.inspect()).waiting.length === 1, "the setup's waiter")
  await setTimeout(300)
  assert.equal((await pool.inspect()).waiting.length, 1, "three times its run's bound later it still waits")
  await holder.release()
  const granted = Date.now()
  const slot = (await pending).value
  const held = (await pool.inspect()).running[0]
  assert.equal(held.command, "make deps")
  assert.ok(held.expiresAt >= granted + 100 && held.expiresAt <= Date.now() + 100 + 60000, "held for its run and the grace after it, from its grant")
  await slot.release()
  await (await pool.slot({ command: "echo light", runMs: 100 })).release()
  assert.deepEqual((await pool.inspect()).running, [], "a light command holds nothing")
})

test("heavy commands are found in any simple command of a Bash line", () => {
  const heavy = (command) => heavyCommand(command, HEAVY_DEFAULTS)
  for (const command of ["npm test", "npm test -- --watch", "npm run test:unit", "npm run build", "npm ci", "pnpm install",
    "cd packages/workflow && npm test", "cd x; node --test --test-concurrency=1 test/a.test.js", "CI=1 npm test",
    "FOO='a b' BAR=\"c d\" npm test", "env CI=1 node --test", "npm test 2>&1 | tail -20", "git status; make", "make",
    "./node_modules/.bin/vitest run", "/usr/local/bin/npm ci", "(cd sub && pytest -q)", "time cargo build --release",
    "timeout 300 go test ./...", "nice -n 5 tsc -p .", "npx vitest run", "docker compose up --build -d", "ls\nnpm test",
    `${niceStatement(10)}; npm test`, "echo $(npm test)"])
    assert.equal(heavy(command), true, command)
  for (const command of ["npm run lint", "ls | grep make", "echo \"npm test\"", "git commit -m 'run npm test; ok'", "cat README.md",
    "node script.js", "docker compose up -d", "git log --oneline", "npmtest", "bash -c \"npm test\"", ""])
    assert.equal(heavy(command), false, command)
  assert.equal(heavyCommand("./scripts/run-checks.sh --all", ["run-checks.sh*"]), true, "a custom pattern names the program")
  assert.equal(heavyCommand("npm test", []), false, "an empty list marks nothing heavy")
})

test("the priority prefix keeps cd, &&, pipes, quotes, assignments and the exit code, in every POSIX shell", async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-nice-")))
  removeLast(t, directory)
  await mkdir(path.join(directory, "sub"))
  const shells = []
  for (const shell of ["/bin/sh", "/bin/bash", "/bin/zsh", "/bin/dash"]) if (await access(shell).then(() => true, () => false)) shells.push(shell)
  const run = (shell, command) => execute(shell, ["-c", niceCommand(command, 10)], { cwd: directory }).then(({ stdout }) => ({ code: 0, stdout }), (error) => ({ code: error.code, stdout: error.stdout }))
  for (const shell of shells) {
    assert.deepEqual(await run(shell, "cd sub && pwd -P"), { code: 0, stdout: `${path.join(directory, "sub")}\n` }, shell)
    assert.deepEqual(await run(shell, "FOO=bar; echo \"$FOO\" | tr a-z A-Z"), { code: 0, stdout: "BAR\n" }, shell)
    assert.deepEqual(await run(shell, "FOO=1 sh -c 'echo \"$FOO\"' && echo 'a  b' \"c;d\""), { code: 0, stdout: "1\na  b c;d\n" }, shell)
    assert.deepEqual(await run(shell, "(cd sub; pwd -P) | cat; false || echo recovered"), { code: 0, stdout: `${path.join(directory, "sub")}\nrecovered\n` }, shell)
    assert.deepEqual(await run(shell, "echo one; exit 3"), { code: 3, stdout: "one\n" }, shell)
    assert.deepEqual(await run(shell, "# a leading comment\necho two"), { code: 0, stdout: "two\n" }, shell)
    // Everything the line starts inherits the lower priority, 10 below this process's own.
    assert.equal(Number((await run(shell, "sh -c 'ps -o nice= -p $$'")).stdout.trim()), lowered(10), shell)
  }
  const written = "cd sub && npm test"
  assert.equal(niceCommand(niceCommand(written, 10), 5), `${niceStatement(5)}; ${written}`, "a resent prefixed command is wrapped once")
  assert.equal(plainCommand(niceCommand(written, 10)), written)
  assert.equal(niceCommand(written, 0), written, "nice 0 runs the command as written")
  // A restricted Bash policy denies every command it does not list; its rules allow the prefix.
  for (const nice of [1, 10, 19]) assert.ok(NICE_RULES.some((rule) => matchesTaskPattern(niceStatement(nice), rule)), `nice ${nice}`)
  const restricted = { worktree: "/project/.nurel/worktrees/task-" + "1".repeat(32), id: "task-" + "1".repeat(32), snapshot: snapshot() }
  assert.deepEqual(writerPermissions(restricted).filter((rule) => rule.permission === "bash").map((rule) => [rule.pattern, rule.action]),
    [["*", "deny"], ["pwd", "allow"], ...NICE_RULES.map((rule) => [rule, "allow"])])
})

test("on Linux a command lowers the priority it actually inherited", { skip: process.platform !== "linux" }, async () => {
  const child = `
    import { execFileSync } from "node:child_process"
    import { getPriority } from "node:os"
    import { niceCommand } from "${new URL("../src/machine-pool.js", import.meta.url).href}"
    console.log(getPriority())
    process.stdout.write(execFileSync("/bin/sh", ["-c", niceCommand("ps -o nice= -p $$", 3)]))
  `
  const result = await execute("nice", ["-n", "1", process.execPath, "--input-type=module", "-e", child])
  const levels = result.stdout.trim().split(/\s+/).map(Number)
  assert.deepEqual(levels, [lowered(1), lowered(4)])
})

test("automatic heavy slots respect CPU and memory limits without overriding manual settings", () => {
  const GiB = 1024 ** 3
  assert.equal(defaultHeavySlots({ cpus: 32, total: 9 * GiB, constrained: 0 }), 2)
  assert.equal(defaultHeavySlots({ cpus: 32, total: 128 * GiB, constrained: 8 * GiB - 1 }), 1)
  assert.equal(defaultHeavySlots({ cpus: 32, total: 12 * GiB, constrained: 64 * GiB }), 3)
  assert.equal(defaultHeavySlots({ cpus: 11, total: 128 * GiB, constrained: 0 }), 2)
  assert.equal(defaultHeavySlots({ cpus: 1, total: GiB, constrained: 0 }), 1)
  assert.equal(defaultHeavySlots({ cpus: 2048, total: 2048 * GiB, constrained: 0 }), 256)
  const manual = updateMachine({}, { "heavy-slots": "37" })
  assert.equal(machineSettings(manual).heavySlots, 37)
  const automatic = updateMachine(manual, { "heavy-slots": "default" })
  assert.equal(machineSettings(automatic).heavySlots, defaultHeavySlots())
  assert.match(machineReport(automatic, { running: [], waiting: [] }), /automatic .*CPUs .*GiB usable RAM/)
})

test("machine settings validate in the registry and machine set changes them", () => {
  const registry = teamRegistry()
  assert.equal(machineSettings(registry).heavySlots >= 1, true)
  assert.deepEqual(machineSettings(validateRegistry({ ...registry, machine: { heavySlots: 3, nice: 0, waitMs: 60000, heavy: [] } })),
    { heavySlots: 3, nice: 0, waitMs: 60000, heavy: [], uploadLimitMB: 1024 })
  for (const machine of [{ heavySlots: 0 }, { heavySlots: 1.5 }, { nice: 20 }, { nice: -1 }, { waitMs: 10 }, { heavy: ["npm test*", "npm test*"] },
    { heavy: [" npm test"] }, { heavy: ["a\u0007"] }, { heavy: "npm test" }, { slots: 2 }, []])
    assert.throws(() => validateRegistry({ ...registry, machine }), /machine/, JSON.stringify(machine))
  const changed = updateMachine(registry, { "heavy-slots": "2", nice: "5", "wait-ms": "60000", heavy: ["npm test*", "make*"] })
  assert.deepEqual(changed.machine, { heavySlots: 2, nice: 5, waitMs: 60000, heavy: ["npm test*", "make*"] })
  assert.deepEqual(updateMachine(changed, { heavy: ["none"] }).machine.heavy, [])
  assert.equal(updateMachine(changed, { "heavy-slots": "default", nice: "default", "wait-ms": "default", heavy: ["default"] }).machine, undefined)
  assert.throws(() => validateRegistry(updateMachine(registry, { "heavy-slots": "two" })), /heavySlots/)
  assert.throws(() => updateMachine(registry, { heavy: ["default", "make*"] }), /alone/)
  assert.throws(() => updateMachine(registry, {}), /machine set/)
})

test("a review test takes a machine slot while first in its workspace's line, before any running record, and an aborted wait never launches", async (t) => {
  const { pool } = await poolFixture(t)
  const setup = await reviewCheckTask(t)
  const holder = await pool.acquire({ command: "npm test", until: Date.now() + 1000, holdMs: 600000 })
  const checks = createReviewChecks({ store: setup.store, machine: pool })
  // The configured test command matches no heavy pattern: a review test always takes a slot.
  const controller = new AbortController()
  const aborted = settle(checks.execute(setup.review.id, "test", { signal: controller.signal }))
  await until(async () => (await pool.inspect()).waiting.length === 1, "the review test waiting for a machine slot", 180000)
  assert.deepEqual((await pool.inspect()).waiting.map((entry) => [entry.command, entry.project]), [["test -f src/api/app.js", setup.workspace]])
  assert.deepEqual((await inspectTestGates(setup.store)).map((claim) => claim.state), ["waiting"], "it waits first in its workspace's line")
  assert.equal(await setup.folder.read("test.json"), undefined, "a restart during the wait leaves no unconfirmed record")
  controller.abort()
  assert.equal((await aborted).error?.name, "AbortError")
  assert.equal(await setup.folder.read("test.json"), undefined, "the aborted test never launched")
  assert.deepEqual(await inspectTestGates(setup.store), [], "its workspace gate is free again")
  assert.equal((await pool.inspect()).waiting.length, 0)

  const check = checks.execute(setup.review.id, "test")
  await until(async () => (await pool.inspect()).waiting.length === 1, "the next review test waiting", 180000)
  await holder.release()
  assert.equal((await check).status, "passed")
  assert.deepEqual(await pool.inspect().then((state) => [state.running, state.waiting]), [[], []], "the slot is freed after the run")
  assert.deepEqual(await inspectTestGates(setup.store), [])
})

test("a sandbox setup takes a slot only when it is heavy, and runs at lower priority either way", async (t) => {
  const { pool, directory } = await poolFixture(t, { heavySlots: 1, heavy: ["sleep*"] })
  const folder = await realpath(directory)
  const holder = await pool.acquire({ command: "npm test", until: Date.now() + 1000, holdMs: 60000 })
  const light = await pool.runInSlot({ directory: folder, command: "ps -o nice= -p $$", deadline: Date.now() + 60000 })
  assert.equal(light.stdout.trim(), String(lowered(10)), "a light setup passes a full pool")
  const heavy = pool.runInSlot({ directory: folder, command: "sleep 0; echo installed", deadline: Date.now() + 60000 })
  await until(async () => (await pool.inspect()).waiting.length === 1, "the heavy setup waiting")
  await holder.release()
  assert.equal((await heavy).stdout, "installed\n")
  assert.deepEqual(await pool.inspect().then((state) => [state.running, state.waiting]), [[], []])
})

// A coder with an unrestricted Bash policy, bound to its first input, as in team-tools.test.js.
async function coderFixture(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-machine-coder-")))
  removeLast(t, workspace)
  await runGit(workspace, ["init", "-q"])
  await runGit(workspace, ["config", "user.name", "Fixture"])
  await runGit(workspace, ["config", "user.email", "fixture@nurel.invalid"])
  await mkdir(path.join(workspace, "src/api"), { recursive: true })
  await writeFile(path.join(workspace, "src/api/account.js"), "base\n")
  await runGit(workspace, ["add", "."])
  await runGit(workspace, ["commit", "-qm", "base"])
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const frozen = snapshot()
  frozen.permission.bash = null
  const oid = (value) => runGit(workspace, ["rev-parse", value]).then((bytes) => bytes.toString().trim())
  const task = await store.createTask({ coordinator, snapshot: frozen, title: "Task", prompt: "Implement", baseCommit: await oid("HEAD"), baseTree: await oid("HEAD^{tree}") })
  await createTaskWorktree(workspace, task)
  const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: "ses_coder" })
  await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
  const runner = createTaskRunner(store)
  const owner = await runner.acquire(task.id)
  t.after(() => runner.release(owner.ticket).catch(() => {}))
  const admission = await runner.admit(owner.ticket, { kind: "task", text: task.prompt, system: "Frozen profile" })
  const actor = { sessionID: "ses_coder", directory: task.worktree }
  await runner.bind(actor, { partID: admission.payload.parts[0].id, messageID: "msg_user" })
  return { store, task, actor, runner }
}

test("through the coder hook two heavy commands with one slot run one after the other, a light one passes, and an abort ends a wait", async (t) => {
  const { pool } = await poolFixture(t)
  const { store, task, actor, runner } = await coderFixture(t)
  // The native session as the hooks read it: the current assistant message and its tool parts,
  // which the waiting note is written to through the runtime's part route.
  const parts = new Map()
  const notes = []
  const part = (callID, command) => parts.set(callID, { id: `prt_${callID}`, sessionID: actor.sessionID, messageID: "msg_assistant", type: "tool", tool: "bash", callID,
    state: { status: "running", input: { command, description: "Run" }, time: { start: Date.now() } } })
  const client = {
    session: { async messages() { return { data: [{ info: { id: "msg_assistant", role: "assistant", agent: "nurel-writer", sessionID: actor.sessionID, parentID: "msg_user",
      providerID: task.snapshot.model.providerID, modelID: task.snapshot.model.alias, time: {} }, parts: [...parts.values()].map((item) => structuredClone(item)) }] } } },
    _client: { async patch({ body }) { notes.push(body.state.title ?? body.state.status); parts.set(body.callID, body); return { data: body } } },
  }
  const tool = Object.assign((definition) => definition, { schema: anySchema() })
  const hooks = await taskToolHooks({ input: { directory: actor.directory, client }, store, runner, tool, machine: pool })
  const call = (callID, command) => {
    part(callID, command)
    return { call: { sessionID: actor.sessionID, callID, tool: "bash" }, args: { command, description: "Run" } }
  }
  const before = (item) => hooks["tool.execute.before"](item.call, { args: item.args })
  const after = (item) => hooks["tool.execute.after"]({ ...item.call, args: item.args })
  const first = call("call_first", "npm test")
  await before(first)
  assert.equal(first.args.command, `${niceStatement(10)}; npm test`, "a coder's command runs at lower priority")
  // The runtime stores the input it runs when the command starts, and completes the call with it.
  parts.get("call_first").state.input.command = first.args.command
  const second = call("call_second", "cd src && npm run build")
  const waiting = settle(before(second))
  await until(async () => (await pool.inspect()).waiting.length === 1, "the second heavy command waiting")
  await until(async () => notes.includes("waiting for a test slot (0 ahead)"), "the waiting note")
  const light = call("call_light", "ls src")
  await before(light)
  assert.equal(light.args.command, `${niceStatement(10)}; ls src`, "a light command passes a full pool")
  await after(light)
  assert.equal(light.args.command, "ls src", "the finished call records the command as written")
  assert.equal((await Promise.race([waiting, setTimeout(50).then(() => "still waiting")])), "still waiting")
  await after(first)
  assert.deepEqual([first.args.command, parts.get("call_first").state.input.command], ["npm test", "npm test"], "the call records the command as written")
  assert.ok(!(await waiting).error, (await waiting).error?.message)
  assert.equal(second.args.command, `${niceStatement(10)}; cd src && npm run build`)
  assert.deepEqual((await pool.inspect()).running.map((entry) => entry.command), ["cd src && npm run build"])

  // While the second still holds the slot, a third heavy command waits; its call is aborted.
  const third = call("call_third", "node --test")
  const aborted = settle(before(third))
  await until(async () => notes.includes("waiting for a test slot (0 ahead)") && parts.get("call_third").state.title === "waiting for a test slot (0 ahead)", "the third note")
  await hooks.event({ event: { type: "message.part.updated", properties: { part: { ...parts.get("call_third"), state: { status: "error", error: "Tool execution aborted", metadata: { interrupted: true } } } } } })
  assert.match((await aborted).error?.message ?? "", /ended while it waited/)
  assert.deepEqual([parts.get("call_third").state.status, parts.get("call_third").state.metadata.interrupted], ["error", true], "a note written over the runtime's abort is put back")
  assert.equal((await pool.inspect()).waiting.length, 0)
  await after(second)
  assert.deepEqual(await pool.inspect().then((state) => [state.running, state.waiting]), [[], []])
  assert.deepEqual(await store.records(`tool-claims/${task.id}`).list(), [], "every tool claim was released")
  assert.equal((await store.task(task.id)).counters.toolCalls, 4)
})

test("machine show and set work through the CLI against the given registry", async (t) => {
  const { registry } = await poolFixture(t, { heavySlots: 2 })
  const cli = new URL("../src/cli.js", import.meta.url).pathname
  const config = await mkdtemp(path.join(tmpdir(), "nurel-machine-config-"))
  removeLast(t, config)
  const run = (args) => execute(process.execPath, [cli, "--registry", registry, ...args], { env: { ...process.env, XDG_CONFIG_HOME: config } })
  const shown = await run(["machine", "show"])
  assert.match(shown.stdout, /Heavy-command slots: 2 · 0 in use · 0 waiting/)
  assert.match(shown.stdout, new RegExp(`State: ${path.join(config, "nurelcode", "machine", "heavy-slots").replaceAll("/", "\\/")}`))
  const set = await run(["machine", "set", "--heavy-slots", "3", "--nice", "0", "--heavy", "npm test*"])
  assert.match(set.stdout, /Heavy-command slots: 3 · /)
  assert.match(set.stdout, /normal \(nice off\)/)
  assert.deepEqual(JSON.parse(await readFile(registry, "utf8")).machine, { heavySlots: 3, nice: 0, heavy: ["npm test*"] })
  assert.match(shown.stdout, /Files browser upload limit: 1024 MB per file/)
  await run(["machine", "set", "--upload-limit-mb", "4096"])
  assert.match((await run(["machine", "show"])).stdout, /4096 MB per file/)
  for (const value of ["0", "1.5", "8589934592", "NaN"])
    await assert.rejects(run(["machine", "set", "--upload-limit-mb", value]), /uploadLimitMB/)
  assert.equal(JSON.parse(await readFile(registry, "utf8")).machine.uploadLimitMB, 4096)
  assert.match((await run(["machine", "set", "--upload-limit-mb", "default"])).stdout, /1024 MB per file/)
  assert.deepEqual(JSON.parse(await readFile(registry, "utf8")).machine, { heavySlots: 3, nice: 0, heavy: ["npm test*"] })
  await assert.rejects(run(["machine", "set", "--heavy-slots", "0"]), /heavySlots/)
  await assert.rejects(run(["team", "show", "--heavy-slots", "2"]), /applies to machine set/)
})

test("full suites never take the last slot and wait behind short runs until they have waited long", () => {
  const now = Date.now()
  const run = (id, long) => ({ id, state: "running", long, requestedAt: now - 60000, startedAt: now - 60000 })
  const wait = (id, long, ago = 0) => ({ id, state: "waiting", long, requestedAt: now - ago, seenAt: now })
  // Two full suites run: the third waits even with a slot free, and a short gate that came later takes it.
  assert.deepEqual([...admission([run("a", true), run("b", true), wait("c", true, 5000), wait("d", false)], 3, now)], ["d"])
  // Short runs go before an earlier full suite, which still gets a free slot once they have one.
  assert.deepEqual([...admission([wait("full", true, 60000), wait("short1", false, 1000), wait("short2", false)], 3, now)], ["short1", "short2", "full"])
  assert.deepEqual([...admission([run("x", false), wait("full", true, 60000), wait("short", false)], 2, now)], ["short"])
  // A full suite that waited long goes in its order of arrival, but still not into the last slot.
  assert.deepEqual([...admission([run("x", false), wait("full", true, LONG_WAIT_MS + 1000), wait("short", false)], 2, now)], ["full"])
  assert.deepEqual([...admission([run("a", true), wait("full", true, LONG_WAIT_MS + 1000), wait("short", false)], 2, now)], ["short"])
  // One slot: a full suite may use it, as nothing could be held back.
  assert.deepEqual([...admission([wait("full", true)], 1, now)], ["full"])
})

test("a slot held by an older NurelCode, which does not say whether it is a full suite, counts as one", () => {
  const now = Date.now()
  const legacy = { id: "legacy", state: "running", requestedAt: now - 60000, startedAt: now - 60000 }
  const entries = [legacy, { id: "b", state: "running", long: true, requestedAt: now - 1000, startedAt: now - 1000 },
    { id: "c", state: "waiting", long: true, requestedAt: now - 500, seenAt: now }, { id: "d", state: "waiting", long: false, requestedAt: now, seenAt: now }]
  assert.deepEqual([...admission(entries, 3, now)], ["d"], "the last slot stays for the short run")
})

// A negative bash timeout once held a machine slot for less than the command ran, freeing it mid-run.
test("the bash timeout a slot is held for is the runtime's default unless it is a whole number of milliseconds a timer holds", () => {
  const variable = "OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS"
  assert.equal(bashTimeoutMs({}), 120000)
  assert.equal(bashTimeoutMs({ [variable]: "600000" }), 600000)
  for (const value of ["-5000", "0", "2147483648", "1e400", "12.5", "soon"]) assert.equal(bashTimeoutMs({ [variable]: value }), 120000, value)
})

// A schema stand-in that takes any chain of calls (z.number().int().min(1).describe(...)): the
// coder's tools describe their arguments with it.
function anySchema() {
  const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain })
  return chain
}
