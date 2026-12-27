import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, realpath, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { teamStore } from "../src/team-store.js"
import { reserveTestGate, finishTestGate, inspectTestGates } from "../src/team-test-gates.js"
import { removeLast } from "./fixtures/remove-last.js"

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url))

async function fixture(t, initialize = true) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-test-gate-cli-")))
  removeLast(t, workspace)
  return { workspace, store: initialize ? await teamStore(workspace) : undefined }
}

function run(workspace, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "--workspace", workspace, "--registry", path.join(workspace, "missing.json"), ...args], { stdio: ["ignore", "pipe", "pipe"] })
    const output = { stdout: "", stderr: "" }
    child.stdout.on("data", (chunk) => { output.stdout += chunk })
    child.stderr.on("data", (chunk) => { output.stderr += chunk })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, ...output }))
  })
}

test("test gate inspection works without a registry or creating missing team state", async (t) => {
  const setup = await fixture(t, false)
  const result = await run(setup.workspace, ["team", "reconcile", "--test-gates"])
  assert.equal(result.code, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [])
  await assert.rejects(stat(path.join(setup.workspace, ".nurel")), /ENOENT/)
  const help = await run(setup.workspace, ["team", "reconcile", "-h"])
  assert.match(help.stdout, /--test-gate ID --assume-stopped/)
})

test("CLI reset targets one exact unconfirmed gate and records an assumption without creating a pass", async (t) => {
  const setup = await fixture(t)
  const claim = { id: "1".repeat(32), reviewID: `review-${"2".repeat(32)}`, taskID: `task-${"3".repeat(32)}`,
    identityHash: "4".repeat(64), limit: 1, ownerPID: process.pid, requestedAt: Date.now(), deadlineAt: Date.now() + 60000 }
  await setup.store.withStoreLock(async () => {
    assert.equal(await reserveTestGate(setup.store, claim), true)
    await finishTestGate(setup.store, claim.id, { stopped: false, detail: "fixture unknown cleanup" })
  })
  const before = await run(setup.workspace, ["team", "reconcile", "--test-gates"])
  assert.equal(before.code, 0, before.stderr)
  assert.equal(JSON.parse(before.stdout)[0].state, "unknown")
  const denied = await run(setup.workspace, ["team", "reconcile", "--test-gate", claim.id])
  assert.equal(denied.code, 1)
  assert.match(denied.stderr, /assume-stopped/)
  const reset = await run(setup.workspace, ["team", "reconcile", "--test-gate", claim.id, "--assume-stopped"])
  assert.equal(reset.code, 0, reset.stderr)
  const record = JSON.parse(reset.stdout)
  assert.equal(record.status, "operator-reset")
  assert.equal(record.commandCompletionVerified, false)
  assert.equal(await setup.store.records(`review-checks/${claim.reviewID}`).read("test.json"), undefined)
  assert.deepEqual(await inspectTestGates(setup.store), [])
  assert.deepEqual(JSON.parse((await run(setup.workspace, ["team", "reconcile", "--test-gate", claim.id, "--assume-stopped"])).stdout), record)
  await assert.rejects(setup.store.withStoreLock(() => reserveTestGate(setup.store, claim)), /old waiter cannot dispatch/)
})

test("test gate flags reject wrong commands and mixed recovery selections before accessing a registry", async (t) => {
  const setup = await fixture(t, false)
  for (const args of [["team", "show", "--test-gates"], ["team", "reconcile", "--test-gates", "--lanes"],
    ["team", "reconcile", "--test-gates", "--resolve", "damaged"], ["team", "reconcile", "--test-gates", "--assume-stopped"],
    ["team", "reconcile", "--test-gate", "bad", "--assume-stopped"], ["team", "show", "--test-concurrency", "2"]]) {
    const result = await run(setup.workspace, args)
    assert.equal(result.code, 1, JSON.stringify(args))
    assert.doesNotMatch(result.stderr, /missing\.json.*ENOENT/)
  }
})

test("test gate metadata accepts a carried approval as an opaque check ID", async (t) => {
  const setup = await fixture(t)
  const claim = { id: "1".repeat(32), reviewID: `approval-${"2".repeat(32)}`, taskID: `task-${"3".repeat(32)}`,
    identityHash: "4".repeat(64), limit: 1, ownerPID: process.pid, requestedAt: Date.now(), deadlineAt: Date.now() + 60000 }
  await setup.store.withStoreLock(() => reserveTestGate(setup.store, claim))
  assert.equal((await inspectTestGates(setup.store))[0].reviewID, claim.reviewID)
  await setup.store.withStoreLock(() => finishTestGate(setup.store, claim.id, { stopped: true }))
  assert.deepEqual(await inspectTestGates(setup.store), [])
})

test("an old running claim with no completion receipt is not displaced by age or a new store", async (t) => {
  const setup = await fixture(t)
  const claim = { id: "1".repeat(32), reviewID: `review-${"2".repeat(32)}`, taskID: `task-${"3".repeat(32)}`,
    identityHash: "4".repeat(64), limit: 1, ownerPID: process.pid, requestedAt: Date.now() - 120000, deadlineAt: Date.now() - 60000 }
  await setup.store.withStoreLock(() => reserveTestGate(setup.store, claim))
  const reopened = await teamStore(setup.workspace)
  const waiting = { ...claim, id: "5".repeat(32), reviewID: `review-${"6".repeat(32)}`, taskID: `task-${"7".repeat(32)}`,
    requestedAt: Date.now(), deadlineAt: Date.now() + 60000 }
  assert.equal(await reopened.withStoreLock(() => reserveTestGate(reopened, waiting)), false)
  assert.equal((await inspectTestGates(reopened)).find((item) => item.id === claim.id).state, "running")
  assert.equal(await reopened.records(`review-checks/${waiting.reviewID}`).read("test.json"), undefined)
})

test("an expired waiting request cannot block a later test after active capacity is freed", async (t) => {
  const setup = await fixture(t)
  const claim = { id: "1".repeat(32), reviewID: `review-${"2".repeat(32)}`, taskID: `task-${"3".repeat(32)}`,
    identityHash: "4".repeat(64), limit: 1, ownerPID: process.pid, requestedAt: Date.now() - 120000, deadlineAt: Date.now() + 60000 }
  const expired = { ...claim, id: "5".repeat(32), reviewID: `review-${"6".repeat(32)}`, deadlineAt: Date.now() - 60000 }
  const next = { ...claim, id: "7".repeat(32), reviewID: `review-${"8".repeat(32)}`, requestedAt: Date.now() }
  await setup.store.withStoreLock(async () => {
    assert.equal(await reserveTestGate(setup.store, claim), true)
    assert.equal(await reserveTestGate(setup.store, expired), false)
    await finishTestGate(setup.store, claim.id, { stopped: true })
    assert.equal(await reserveTestGate(setup.store, next), true)
  })
  assert.deepEqual((await inspectTestGates(setup.store)).map((item) => item.id), [next.id])
})
