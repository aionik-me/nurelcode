import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { setTimeout } from "node:timers/promises"
import { mkdtemp, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { teamStore } from "../src/team-store.js"
import { createTeamScheduler, laneFile } from "../src/team-transport.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { readTeamLog } from "../src/team-log.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)
const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))
const transport = new URL("../src/team-transport.js", import.meta.url).href
const main = { reference: "lan/main", provider: { baseURL: "http://fixture.invalid:8090/v1" }, model: { slot: 0 }, main: true }

async function run(directory, args) {
  return execute(process.execPath, [cli, "--workspace", directory, "--registry", path.join(directory, "missing-registry.json"), ...args], { timeout: 5000 })
    .then(({ stdout, stderr }) => ({ code: 0, output: stdout, errors: stderr }),
      (error) => ({ code: error.code, output: error.stdout, errors: error.stderr }))
}

async function fixture(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-lane-cli-")))
  removeLast(t, directory)
  const store = await teamStore(directory)
  await store.registerCoordinator({ sessionID: "ses_main", directory })
  const scheduler = await createTeamScheduler({ workspace: directory, configuredLanes: [main] })
  const worker = async (name, slot = 1) => {
    const frozen = snapshot(name)
    if (slot === null) delete frozen.model.provider.models.writer.slot
    else frozen.model.provider.models.writer.slot = slot
    if (slot === null) {
      frozen.model.provider.baseURL = "http://worker.invalid:11434/v1"
      frozen.model.destination = "http://worker.invalid:11434"
    }
    frozen.model.lane = slot === null ? "worker.invalid:11434" : `fixture.invalid:8090#${slot}`
    frozen.team.concurrency = slot === null ? 2 : 1
    const task = await store.createTask({ snapshot: frozen, coordinator: { sessionID: "ses_main", directory },
      title: name, prompt: "Synthetic task", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
    await mkdir(task.worktree, { recursive: true })
    const bound = await store.bindSession(task.id, { revision: task.revision, sessionID: `ses_${name}` })
    await store.transition(task.id, { revision: bound.revision, state: "running", phase: "executing" })
    return { actor: { sessionID: `ses_${name}`, directory: task.worktree }, modelReference: frozen.model.reference, taskID: task.id }
  }
  const unknown = async (request) => {
    const ticket = await scheduler.acquire(request)
    await scheduler.dispatch(ticket)
    await scheduler.finish(ticket, { outcome: "cancelled" })
    return ticket
  }
  const bytes = (ticket) => readFile(path.join(store.directory, laneFile(ticket.lane)), "utf8")
  const reset = (ticket) => run(directory, ["team", "reconcile", "--lane", ticket.lane, "--token", ticket.token, "--assume-stopped"])
  return { directory, store, scheduler, worker, unknown, bytes, reset }
}

test("lane help and an empty listing need no registry and create no team state", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-lane-help-"))
  removeLast(t, directory)
  for (const args of [["-h"], ["team", "-h"], ["team", "reconcile", "-h"]]) {
    const result = await run(directory, args)
    assert.equal(result.code, 0, result.errors)
    assert.match(result.output, args.length === 1 ? /team reconcile/ : /--lanes/)
    if (args.length === 3) {
      assert.match(result.output, /--lane KEY --token UUID --assume-stopped/)
      assert.match(result.output, /remote completion unproven/)
      assert.match(result.output, /192\.0\.2\.21:8090#1/)
    }
  }
  const result = await run(directory, ["team", "reconcile", "--lanes"])
  assert.equal(result.code, 0, result.errors)
  assert.deepEqual(JSON.parse(result.output), [])
  await assert.rejects(stat(path.join(directory, ".nurel")), /ENOENT/)
})

test("listing an unknown token is read-only and works with a missing registry", async (t) => {
  const { directory, unknown, worker, bytes } = await fixture(t)
  const ticket = await unknown(await worker("a"))
  const before = await bytes(ticket)
  const result = await run(directory, ["team", "reconcile", "--lanes"])
  assert.equal(result.code, 0, result.errors)
  const [lane] = JSON.parse(result.output)
  assert.equal(lane.lane, ticket.lane)
  assert.equal(lane.reconcile, "manual")
  assert.equal(lane.leases[0].token, ticket.token)
  assert.equal(lane.leases[0].sessionID, "ses_a")
  assert.equal(lane.leases[0].reason, "cancelled")
  assert.equal(await bytes(ticket), before)
})

test("lane listing ignores unrelated JSON and reports damaged lanes alongside healthy quarantine", async (t) => {
  const { directory, store, worker, unknown, bytes } = await fixture(t)
  const ticket = await unknown(await worker("list-damage"))
  const before = await bytes(ticket)
  await writeFile(path.join(store.directory, "lanes", "notes.json"), "Not a scheduler record")
  const damaged = `${"a".repeat(64)}.json`
  await writeFile(path.join(store.directory, "lanes", damaged), "{truncated")
  const result = await run(directory, ["team", "reconcile", "--lanes"])
  assert.equal(result.code, 0, result.errors)
  const listing = JSON.parse(result.output)
  assert.equal(listing.length, 2)
  assert.equal(listing.find((entry) => entry.lane === ticket.lane).leases[0].token, ticket.token)
  assert.equal(listing.find((entry) => entry.file === damaged).status, "damaged")
  assert.equal(await bytes(ticket), before)
  assert.equal(await readFile(path.join(store.directory, "lanes", damaged), "utf8"), "{truncated")
})

test("operator reset targets one token and preserves sibling lanes, tasks and request budgets", async (t) => {
  const { store, worker, unknown, bytes, reset } = await fixture(t)
  const request = await worker("a")
  const a = await unknown(request)
  const b = await unknown(await worker("b", 2))
  const sibling = await bytes(b)
  const task = await store.task(request.taskID)
  assert.equal(task.counters.modelRequests, 1)
  const result = await reset(a)
  assert.equal(result.code, 0, result.errors)
  assert.deepEqual(JSON.parse(result.output), { lane: a.lane, token: a.token, status: "reset",
    outcome: "operator reset (remote completion unproven)", remoteCompletionVerified: false })
  const lane = JSON.parse(await bytes(a))
  assert.deepEqual(lane.leases, [])
  assert.equal(lane.completed.at(-1).token, a.token)
  assert.match(lane.completed.at(-1).outcome, /unproven/)
  // The user's decision is on record: who made it, when and what it assumed.
  const [note] = (await readTeamLog(store.directory)).filter((entry) => entry.type === "note" && entry.task === request.taskID)
  assert.equal(note.from, "user")
  assert.ok(Number.isSafeInteger(Date.parse(note.at)), "the note is dated")
  assert.equal(note.detail, `The user reset task ${request.taskID}'s model request ${a.token} on lane ${a.lane} with --assume-stopped: they assume it stopped; NurelCode did not verify that the server stopped generating it`)
  assert.equal(await bytes(b), sibling)
  assert.deepEqual(await store.task(request.taskID), task)
  const settled = await bytes(a)
  const repeated = await reset(a)
  assert.equal(repeated.code, 0, repeated.errors)
  assert.equal(JSON.parse(repeated.output).status, "already-settled")
  assert.equal(await bytes(a), settled)
})

test("a token present in both completed and quarantined work is damaged and cannot be reset", async (t) => {
  const { store, worker, unknown, bytes, reset } = await fixture(t)
  const ticket = await unknown(await worker("duplicate-token"))
  await store.withStoreLock(async (transaction) => {
    const lane = await transaction.readRecord(laneFile(ticket.lane))
    lane.completed.push({ token: ticket.token, sessionID: "ses_duplicate-token", outcome: "completed", endedAt: Date.now() })
    await transaction.writeRecord(laneFile(ticket.lane), lane)
  })
  const before = await bytes(ticket)
  const result = await reset(ticket)
  assert.equal(result.code, 1)
  assert.match(result.errors, /Invalid generation lane/)
  assert.equal(await bytes(ticket), before)
})

test("reset preserves another dispatched lease on a shared unpinned endpoint", async (t) => {
  const { worker, scheduler, unknown, bytes, reset } = await fixture(t)
  const a = await unknown(await worker("a", null))
  const b = await scheduler.acquire(await worker("b", null))
  await scheduler.dispatch(b)
  const before = JSON.parse(await bytes(a))
  assert.equal(before.leases.length, 2)
  const result = await reset(a)
  assert.equal(result.code, 0, result.errors)
  const after = JSON.parse(await bytes(a))
  assert.deepEqual(after.leases, before.leases.filter((entry) => entry.token !== a.token))
  assert.deepEqual(after.queue, before.queue)
  assert.equal(after.nextTicket, before.nextTicket)
  assert.equal(after.capacity, before.capacity)
  await scheduler.finish(b, { outcome: "completed", finishReason: "stop" })
})

test("incomplete, conflicting and misplaced lane flags fail without changing lane state", async (t) => {
  const { directory, unknown, worker, bytes } = await fixture(t)
  const ticket = await unknown(await worker("a"))
  const before = await bytes(ticket)
  const target = ["--lane", ticket.lane, "--token", ticket.token]
  for (const args of [
    ["team", "reconcile", ...target],
    ["team", "reconcile", "--lane", ticket.lane, "--assume-stopped"],
    ["team", "reconcile", "--assume-stopped"],
    ["team", "reconcile", "--lanes", ...target, "--assume-stopped"],
    ["team", "reconcile", "--lanes", "--resolve", "damaged"],
    ["team", "show", "--lanes"],
    ["team", "reconcile", "extra", "--lanes"],
    ["doctor", ...target, "--assume-stopped"],
  ]) {
    const result = await run(directory, args)
    assert.equal(result.code, 1, JSON.stringify({ args, result }))
    assert.doesNotMatch(result.errors, /missing-registry/)
    assert.equal(await bytes(ticket), before)
  }
})

test("living granted, dispatching and wrong-token requests cannot be reset", async (t) => {
  const { scheduler, worker, bytes, reset } = await fixture(t)
  const ticket = await scheduler.acquire(await worker("a"))
  const granted = await bytes(ticket)
  assert.equal((await reset(ticket)).code, 1)
  assert.equal(await bytes(ticket), granted)
  await scheduler.dispatch(ticket)
  const dispatched = await bytes(ticket)
  assert.equal((await reset(ticket)).code, 1)
  assert.equal(await bytes(ticket), dispatched)
  await scheduler.finish(ticket, { outcome: "cancelled" })
  const unknown = await bytes(ticket)
  for (const wrong of [{ ...ticket, lane: "fixture.invalid:8090#99" },
    { ...ticket, token: "00000000-0000-0000-0000-000000000000" }, { ...ticket, token: "../bad" }])
    assert.equal((await reset(wrong)).code, 1)
  assert.equal(await bytes(ticket), unknown)
})

test("a queued token cannot be reset even with an explicit operator assumption", { timeout: 10000 }, async (t) => {
  const { scheduler, worker, unknown, bytes, reset } = await fixture(t)
  const ticket = await unknown(await worker("a"))
  const controller = new AbortController()
  t.after(() => controller.abort())
  const pending = scheduler.acquire({ ...await worker("b"), signal: controller.signal })
  const rejected = assert.rejects(pending, /abort|cancel/i)
  const deadline = Date.now() + 2000
  let queue
  while (Date.now() < deadline) {
    queue = JSON.parse(await bytes(ticket)).queue
    if (queue.length) break
    await setTimeout(5)
  }
  assert.equal(queue.length, 1, "Actual scheduler queued the second request")
  const before = await bytes(ticket)
  assert.equal((await reset({ ...ticket, token: queue[0].token })).code, 1)
  assert.equal(await bytes(ticket), before)
  controller.abort()
  await rejected
})

test("corrupt lane metadata is reported and refuses reset without mutation", async (t) => {
  const { directory, store, worker, unknown, bytes, reset } = await fixture(t)
  const ticket = await unknown(await worker("a"))
  await store.withStoreLock(async (transaction) => {
    const lane = await transaction.readRecord(laneFile(ticket.lane))
    lane.capacity = 2 // A pinned slot can never have two permits.
    await transaction.writeRecord(laneFile(ticket.lane), lane)
  })
  const before = await bytes(ticket)
  const listed = await run(directory, ["team", "reconcile", "--lanes"])
  assert.equal(listed.code, 0, listed.errors)
  const [damaged] = JSON.parse(listed.output)
  assert.equal(damaged.status, "damaged")
  assert.match(damaged.detail, /Invalid generation lane/)
  const result = await reset(ticket)
  assert.equal(result.code, 1)
  assert.match(result.errors, /Invalid generation lane/)
  assert.equal(await bytes(ticket), before)
})

test("a damaged lane record names the command that sets it aside, which does so, bytes kept, only on the operator's assumption", async (t) => {
  const { directory, store, scheduler, worker, unknown, bytes } = await fixture(t)
  const ticket = await unknown(await worker("a"))
  await store.withStoreLock(async (transaction) => {
    const lane = await transaction.readRecord(laneFile(ticket.lane))
    lane.capacity = 2 // A pinned slot can never have two permits.
    await transaction.writeRecord(laneFile(ticket.lane), lane)
  })
  const before = await bytes(ticket)
  await assert.rejects(scheduler.inspect(ticket.lane), (error) => error.message
    === `Invalid generation lane record ${ticket.lane}; once nothing runs on that server, set it aside: nurelcode team reconcile --lane='${ticket.lane}' --assume-stopped`)
  const [listed] = JSON.parse((await run(directory, ["team", "reconcile", "--lanes"])).output)
  assert.equal(listed.setAside, `nurelcode team reconcile --lane ${path.basename(laneFile(ticket.lane))} --assume-stopped`)
  const refused = await run(directory, ["team", "reconcile", "--lane", ticket.lane])
  assert.equal(refused.code, 1)
  assert.match(refused.errors, /--lane KEY --assume-stopped/)
  assert.equal(await bytes(ticket), before, "nothing moves without the operator's assumption")

  const aside = await run(directory, ["team", "reconcile", "--lane", ticket.lane, "--assume-stopped"])
  assert.equal(aside.code, 0, aside.errors)
  const result = JSON.parse(aside.output)
  const kept = result.detail.match(/; kept as (\/.*\/\.nurel\/team\/damaged\/\d+-[a-f0-9]{64}\.json)$/)?.[1]
  assert.deepEqual({ ...result, detail: result.detail.replace(/; kept as .*$/, "") }, { lane: ticket.lane, status: "set aside",
    detail: `its record could not be read (Invalid generation lane record ${ticket.lane}; once nothing runs on that server, set it aside: nurelcode team reconcile --lane='${ticket.lane}' --assume-stopped)` })
  assert.equal(await readFile(kept, "utf8"), before, "its bytes are kept")
  assert.equal(await scheduler.inspect(ticket.lane).then(() => "reads"), "reads", "the lane starts empty")

  // A record whose key cannot be read goes aside by the file --lanes names; a lane that reads never does.
  const corrupt = `${"b".repeat(64)}.json`
  await writeFile(path.join(store.directory, "lanes", corrupt), "{truncated")
  const damaged = JSON.parse((await run(directory, ["team", "reconcile", "--lanes"])).output).find((entry) => entry.file === corrupt)
  assert.equal(damaged.setAside, `nurelcode team reconcile --lane ${corrupt} --assume-stopped`)
  assert.equal((await run(directory, damaged.setAside.split(" ").slice(1))).code, 0)
  await stat(path.join(store.directory, "lanes", corrupt)).then(() => assert.fail("still there"), (error) => assert.equal(error.code, "ENOENT"))
  const healthy = await unknown(await worker("b", 2))
  const kept2 = await bytes(healthy)
  const readable = await run(directory, ["team", "reconcile", "--lane", healthy.lane, "--assume-stopped"])
  assert.equal(readable.code, 1)
  assert.match(readable.errors, new RegExp(`Generation lane ${healthy.lane} can be read, so it stays; reset one quarantined request with --token`))
  assert.equal(await bytes(healthy), kept2)
})

test("listing rejects a lane record stored under another physical key's filename", async (t) => {
  const { directory, store, worker, unknown, bytes, reset } = await fixture(t)
  const a = await unknown(await worker("a"))
  const b = await unknown(await worker("b", 2))
  await store.withStoreLock(async (transaction) => {
    await transaction.writeRecord(laneFile(a.lane), await transaction.readRecord(laneFile(b.lane)))
  })
  const before = await bytes(a)
  const listed = await run(directory, ["team", "reconcile", "--lanes"])
  assert.equal(listed.code, 0, listed.errors)
  const damaged = JSON.parse(listed.output).find((entry) => entry.file === path.basename(laneFile(a.lane)))
  assert.equal(damaged.status, "damaged")
  assert.match(damaged.detail, /Invalid generation lane filename/)
  assert.equal((await reset(a)).code, 1)
  assert.equal(await bytes(a), before)
})

test("a real exited dispatcher is displayed as unknown without rewriting and can be explicitly reset", async (t) => {
  const { directory, store, worker, bytes, reset } = await fixture(t)
  const request = await worker("a")
  const code = `
    const { createTeamScheduler } = await import(${JSON.stringify(transport)});
    const scheduler = await createTeamScheduler({ workspace: process.argv[1], configuredLanes: JSON.parse(process.argv[2]) });
    const ticket = await scheduler.acquire(JSON.parse(process.argv[3]));
    await scheduler.dispatch(ticket);
    process.stdout.write(JSON.stringify(ticket));
  `
  const child = await execute(process.execPath, ["--input-type=module", "-e", code, directory, JSON.stringify([main]), JSON.stringify(request)], { timeout: 5000 })
  const ticket = JSON.parse(child.stdout)
  const task = await store.task(request.taskID)
  const before = await bytes(ticket)
  assert.equal(JSON.parse(before).leases[0].state, "dispatching")
  const listed = await run(directory, ["team", "reconcile", "--lanes"])
  assert.equal(listed.code, 0, listed.errors)
  assert.equal(JSON.parse(listed.output)[0].leases[0].reason, "owner exited")
  assert.equal(await bytes(ticket), before)
  const result = await reset(ticket)
  assert.equal(result.code, 0, result.errors)
  assert.deepEqual(JSON.parse(await bytes(ticket)).leases, [])
  assert.deepEqual(await store.task(request.taskID), task)
})
