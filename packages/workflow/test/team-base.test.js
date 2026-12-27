import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import path from "node:path"
import { effectiveTaskBase } from "../src/team-base.js"
import { readTaskBase } from "../src/team-base-record.js"
import { runGit } from "../src/team-worktree.js"
import { reviewTask } from "./fixtures/review-task.js"

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const execute = promisify(execFile)
const object = async (directory) => ({ commit: (await runGit(directory, ["rev-parse", "HEAD"])).toString().trim(), tree: (await runGit(directory, ["rev-parse", "HEAD^{tree}"])).toString().trim() })

// These root-authored receipts exercise the resolver, not review/native approval
// or rebase publication authority. That publisher and the broker wiring follow.
async function fixture(t) {
  const setup = await reviewTask(t)
  const original = { commit: setup.task.baseCommit, tree: setup.task.baseTree, receiptID: null, sequence: 0 }
  const records = setup.store.records("rebases")
  const publish = async (record, { replace = false } = {}) => {
    const { digest, ...payload } = record
    await setup.store.withStoreLock(() => records[replace ? "write" : "publish"](`${record.id}.json`, { ...payload, digest: hash(payload) }))
  }
  const advance = async ({ fromBase = original, sequence = 1, priorCandidate = setup.task.candidate } = {}) => {
    const writerBefore = await object(setup.task.worktree)
    await writeFile(path.join(setup.workspace, `parallel-${sequence}.txt`), `Other coder ${sequence}\n`)
    await setup.git(["add", `parallel-${sequence}.txt`])
    await setup.git(["commit", "-qm", `parallel ${sequence}`])
    const target = { ...await object(setup.workspace), branch: await setup.git(["symbolic-ref", "--short", "HEAD"]) }
    await runGit(setup.task.worktree, ["-c", "core.editor=true", "rebase", "--onto", target.commit, fromBase.commit])
    const record = { version: 1, id: `${setup.task.id}-${sequence}`, phase: "rebased", operationID: `rebase-${randomUUID().replaceAll("-", "")}`,
      taskID: setup.task.id, snapshotDigest: setup.task.snapshotDigest, sequence, target,
      fromBase: { commit: fromBase.commit, tree: fromBase.tree, receiptID: fromBase.receiptID }, toBase: { commit: target.commit, tree: target.tree },
      priorCandidate, priorReviewID: setup.review.id, verdictDigest: hash({ fixture: "opaque prior verdict identity" }), checkDigest: hash({ fixture: "opaque prior check identity" }),
      writerBefore, writerAfter: await object(setup.task.worktree), writeEpoch: setup.task.writeEpoch, publishedAt: Date.now() }
    return { ...record, digest: hash(record) }
  }
  return { ...setup, original, records, publish, advance }
}

test("assignment base survives moved target, mutable journals and conflict receipts", async (t) => {
  const setup = await fixture(t)
  const record = await setup.advance()
  await setup.store.records("rebase-operations").publish(`${record.operationID}.json`, record)
  await setup.store.records("rebase-conflicts").publish(`${record.operationID}.json`, record)
  assert.deepEqual(await readTaskBase(setup.store, setup.task), setup.original)
  assert.deepEqual(await effectiveTaskBase(setup.workspace, setup.task), setup.original)
})

test("a completed actual Git rebase advances only the effective base and preserves original task limits", async (t) => {
  const setup = await fixture(t)
  const before = await setup.store.task(setup.task.id)
  const record = await setup.advance()
  await setup.publish(record)
  const expected = { ...record.toBase, receiptID: record.id, sequence: 1 }
  assert.deepEqual(await setup.store.withStoreLock(() => readTaskBase(setup.store, setup.task)), expected)
  assert.deepEqual(await effectiveTaskBase(setup.workspace, setup.task), expected)
  assert.deepEqual(await setup.store.task(setup.task.id), before)
  assert.deepEqual(await effectiveTaskBase(setup.workspace, setup.task, { receiptID: null }), setup.original)
})

test("caller overrides cannot replace assignment base or frozen permission scope", async (t) => {
  const setup = await fixture(t)
  const record = await setup.advance()
  await assert.rejects(readTaskBase(setup.store, { ...setup.task, baseCommit: record.toBase.commit, baseTree: record.toBase.tree }), /immutable assignment/)
  const changed = structuredClone(setup.task)
  changed.snapshot.permission.taskPaths = null
  await assert.rejects(effectiveTaskBase(setup.workspace, changed), /immutable assignment/)
})

test("completed receipts reject damaged identity, digest, phase, predecessor and task epoch", async (t) => {
  const setup = await fixture(t)
  const record = await setup.advance()
  for (const change of [
    (value) => { value.phase = "conflict" },
    (value) => { value.taskID = `task-${"0".repeat(32)}` },
    (value) => { value.snapshotDigest = "0".repeat(64) },
    (value) => { value.sequence = 2 },
    (value) => { value.fromBase.receiptID = `${setup.task.id}-2` },
    (value) => { value.writeEpoch = 1 },
    (value) => { value.priorCandidate.ref = "refs/heads/main" },
  ]) {
    const changed = structuredClone(record)
    change(changed)
    await setup.publish(changed, { replace: true })
    await assert.rejects(readTaskBase(setup.store, setup.task), /Damaged|predecessor/)
  }
  await setup.records.write(`${record.id}.json`, { ...record, digest: "0".repeat(64) })
  await assert.rejects(readTaskBase(setup.store, setup.task), /Damaged/)
})

test("historical reads reject cycles and cannot select another task's receipt", async (t) => {
  const setup = await fixture(t)
  const record = await setup.advance()
  await setup.publish({ ...record, fromBase: { ...record.fromBase, receiptID: record.id } })
  await assert.rejects(readTaskBase(setup.store, setup.task, { receiptID: record.id }), /Cyclic/)
  await assert.rejects(readTaskBase(setup.store, setup.task, { receiptID: `task-${"0".repeat(32)}-1` }), /Invalid/)
  assert.deepEqual(await readTaskBase(setup.store, setup.task, { receiptID: null }), setup.original)
})

test("a misplaced completed receipt fails closed instead of silently restoring the assignment base", async (t) => {
  const setup = await fixture(t)
  const record = await setup.advance()
  await setup.records.publish("misplaced.json", record)
  await assert.rejects(readTaskBase(setup.store, setup.task), /receipt.*filename|filename.*receipt/)
})

test("a valid receipt digest cannot hide mismatched Git object identity", async (t) => {
  const setup = await fixture(t)
  const record = await setup.advance()
  const changed = { ...record, toBase: { ...record.toBase, tree: setup.original.tree }, target: { ...record.target, tree: setup.original.tree } }
  await setup.publish(changed)
  assert.equal((await readTaskBase(setup.store, setup.task)).commit, record.toBase.commit)
  await assert.rejects(effectiveTaskBase(setup.workspace, setup.task), /tree object identity|conflicting tree/)
})

test("target may advance from the captured tip but a force move invalidates the effective base", async (t) => {
  const setup = await fixture(t)
  const record = await setup.advance()
  await setup.publish(record)
  await writeFile(path.join(setup.workspace, "later.txt"), "later target\n")
  await setup.git(["add", "later.txt"])
  await setup.git(["commit", "-qm", "later target"])
  assert.equal((await effectiveTaskBase(setup.workspace, setup.task)).commit, record.toBase.commit)
  await setup.git(["update-ref", `refs/heads/${record.target.branch}`, setup.original.commit])
  await assert.rejects(effectiveTaskBase(setup.workspace, setup.task), /ancestry/)
})

test("a completed receipt cannot legitimize a rebased writer delta outside its frozen paths", async (t) => {
  const setup = await fixture(t)
  const record = await setup.advance()
  await writeFile(path.join(setup.task.worktree, "OUTSIDE.txt"), "outside scope\n")
  await runGit(setup.task.worktree, ["add", "OUTSIDE.txt"])
  await runGit(setup.task.worktree, ["commit", "-qm", "outside fixture scope"])
  await setup.publish({ ...record, writerAfter: await object(setup.task.worktree) })
  await assert.rejects(effectiveTaskBase(setup.workspace, setup.task), /permission scope/)
})

test("immutable candidate pin identity is verified after a completed rebase", async (t) => {
  const setup = await fixture(t)
  const record = await setup.advance()
  await setup.publish(record)
  await setup.git(["update-ref", record.priorCandidate.ref, record.writerAfter.commit])
  await assert.rejects(effectiveTaskBase(setup.workspace, setup.task), /pin or object changed/)
})

test("a correctly pinned prior candidate must still have the recorded effective-base parent", async (t) => {
  const setup = await fixture(t)
  const record = await setup.advance()
  const commit = (await runGit(setup.workspace, ["commit-tree", record.priorCandidate.tree, "-p", record.toBase.commit, "-m", "fixture wrong parent"])).toString().trim()
  const ref = `refs/nurel/candidates/${setup.task.id}/${commit}`
  await setup.git(["update-ref", ref, commit])
  await setup.publish({ ...record, priorCandidate: { ...record.priorCandidate, commit, ref } })
  await assert.rejects(effectiveTaskBase(setup.workspace, setup.task), /different parent/)
})

test("predecessor links permit bounded abandoned sequence gaps and preserve historical base selection", async (t) => {
  const setup = await fixture(t)
  const first = await setup.advance()
  await setup.publish(first)
  const writer = await object(setup.task.worktree)
  const commit = (await runGit(setup.workspace, ["commit-tree", writer.tree, "-p", first.toBase.commit, "-m", "fixture second prior candidate"])).toString().trim()
  const ref = `refs/nurel/candidates/${setup.task.id}/${commit}`
  await setup.git(["update-ref", ref, commit])
  const second = await setup.advance({ fromBase: { ...first.toBase, receiptID: first.id }, sequence: 3,
    priorCandidate: { ...writer, writerCommit: writer.commit, commit, ref, files: ["src/api/app.js"] } })
  await setup.publish(second)
  assert.deepEqual(await effectiveTaskBase(setup.workspace, setup.task), { ...second.toBase, receiptID: second.id, sequence: 3 })
  assert.deepEqual(await effectiveTaskBase(setup.workspace, setup.task, { receiptID: first.id }), { ...first.toBase, receiptID: first.id, sequence: 1 })
  await setup.publish({ ...second, fromBase: { commit: setup.original.commit, tree: setup.original.tree, receiptID: null } }, { replace: true })
  await assert.rejects(readTaskBase(setup.store, setup.task), /predecessor/)
  assert.equal((await readTaskBase(setup.store, setup.task, { receiptID: first.id })).commit, first.toBase.commit)
})

test("metadata base resolution under the store lock requires no Git executable", async (t) => {
  const setup = await fixture(t)
  const record = await setup.advance()
  await setup.publish(record)
  const script = `import { teamStore } from ${JSON.stringify(new URL("../src/team-store.js", import.meta.url).href)};
    import { readTaskBase } from ${JSON.stringify(new URL("../src/team-base-record.js", import.meta.url).href)};
    const store = await teamStore(${JSON.stringify(setup.workspace)});
    const task = await store.task(${JSON.stringify(setup.task.id)});
    console.log(JSON.stringify(await store.withStoreLock(() => readTaskBase(store, task))));`
  const child = await execute(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, PATH: "/nonexistent-nurel-test-bin" } })
  assert.equal(JSON.parse(child.stdout).receiptID, record.id)
})
