import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { applyCriterionChange, assessGoal, loadGoal, recordEvidence, setUserGoal } from "../src/goal.js"
import { recheckGoal, recheckNotice } from "../src/goal-recheck.js"
import { runBoundedCommand } from "../src/team-command.js"
import { removeLast } from "./fixtures/remove-last.js"

const node = JSON.stringify(process.execPath)
// Real check script: exits 1 when the target file contains "broken", else 0.
const CHECK = "const fs = require('fs'); process.exit(fs.readFileSync(process.argv[2], 'utf8').includes('broken') ? 1 : 0)\n"
// Replacement check script: verifies the "v2-ok" marker (exits 0 when present).
const REPLACEMENT_CHECK = "const fs = require('fs'); process.exit(fs.readFileSync(process.argv[2], 'utf8').includes('v2-ok') ? 0 : 1)\n"

async function goalFixture(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-race-")))
  removeLast(t, workspace)
  await mkdir(path.join(workspace, "src"), { recursive: true })
  await mkdir(path.join(workspace, "tools"), { recursive: true })
  await writeFile(path.join(workspace, "tools", "check.cjs"), CHECK)
  await writeFile(path.join(workspace, "tools", "check-v2.cjs"), REPLACEMENT_CHECK)
  await writeFile(path.join(workspace, "src", "app.js"), "export const ok = true\n")
  await setUserGoal(workspace, "App passes its checks")
  await applyCriterionChange(workspace, { action: "add", payload: { text: "Core check passes" }, reason: "Plan", by: "nurel" })
  const oldCmd = `${node} tools/check.cjs src/app.js`
  const newCmd = `${node} tools/check-v2.cjs src/app.js`
  const e1 = await recordEvidence(workspace, {
    criterion: "C1", kind: "check", outcome: "pass", command: oldCmd,
    summary: "initial observed check passed", files: ["src/app.js", "tools/check.cjs"],
    source: "observed", observed: { tool: "bash", exit: 0 }, by: "nurel",
  })
  return { workspace, oldCmd, newCmd, e1 }
}

const stateOf = async (workspace, id = "C1") =>
  (await assessGoal(workspace, await loadGoal(workspace))).criteria.find((item) => item.id === id)

test("L74 Item 7: controlled interleave (replacement before old result) discards stale re-run and keeps C1 met", { timeout: 60000 }, async (t) => {
  const fix = await goalFixture(t)
  // File changes: old check will exit 1 ("broken"), replacement check will exit 0 ("v2-ok").
  await writeFile(path.join(fix.workspace, "src", "app.js"), "// broken legacy check; v2-ok\n")
  assert.equal((await stateOf(fix.workspace)).state, "stale")

  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  let slotReleasedBeforePublish = false
  let slotHeld = false
  const machine = {
    async slot() {
      slotHeld = true
      return { async release() { slotHeld = false; slotReleasedBeforePublish = true } }
    },
    async run(input) {
      entered.resolve()
      await release.promise
      return runBoundedCommand(input)
    },
  }

  // Start real re-run of E1; pause it after source selection and before-run hashing.
  const recheckPromise = recheckGoal(fix.workspace, { machine })
  await entered.promise

  // While the old check is in flight, record an observed passing replacement for E1 -> C1 becomes met.
  const replacementRun = await runBoundedCommand({ directory: fix.workspace, command: fix.newCmd, deadline: Date.now() + 30000 })
  assert.equal(replacementRun.passed, true)
  const e2 = await recordEvidence(fix.workspace, {
    criterion: "C1", kind: "check", outcome: "pass", command: fix.newCmd,
    summary: "observed v2 check replaces E1", files: ["src/app.js", "tools/check.cjs"],
    replaces: [fix.e1.id], replaceReason: "Migrated check script to check-v2.cjs covering the same files",
    source: "observed", observed: { tool: "bash", exit: 0 }, by: "nurel",
  })
  assert.equal((await stateOf(fix.workspace)).state, "met")
  const countBeforeRelease = (await loadGoal(fix.workspace)).criteria[0].evidence.length

  // Release the old failing command (exits 1): slot must be released before publication and stale
  // result MUST be discarded under the ledger lock so C1 remains met with no extra failing entry.
  release.resolve()
  const pass = await recheckPromise
  assert.equal(slotHeld, false)
  assert.equal(slotReleasedBeforePublish, true)
  assert.equal((await stateOf(fix.workspace)).state, "met", "stale failing re-run must not flip replaced met criterion back to failing")
  assert.equal((await loadGoal(fix.workspace)).criteria[0].evidence.length, countBeforeRelease, "discarded re-run must not append a new evidence entry")
  assert.equal(pass.results.every((item) => item.discarded === true), true, "discarded stale re-run must be marked discarded")
  assert.equal(recheckNotice(await assessGoal(fix.workspace, await loadGoal(fix.workspace)), pass.results), "")
  assert.equal((await stateOf(fix.workspace)).sources.find((s) => s.id === e2.id)?.state, "met")
})

test("L74 Item 7: same-source newer observation mid-run discards stale re-run, superseded blocked note is not written, and old-result-before-replacement clears cleanly", { timeout: 60000 }, async (t) => {
  // Interleave A: unrelated same-source observed pass recorded while old re-run is held -> old failing re-run discarded.
  const fix1 = await goalFixture(t)
  await writeFile(path.join(fix1.workspace, "src", "app.js"), "// broken\n")
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  t.after(() => release.resolve())
  const recheckPromise = recheckGoal(fix1.workspace, {
    machine: {
      async slot() { return { async release() {} } },
      async run(input) { entered.resolve(); await release.promise; return runBoundedCommand(input) },
    },
  })
  await entered.promise
  const newer = await recordEvidence(fix1.workspace, {
    criterion: "C1", kind: "check", outcome: "pass", command: fix1.oldCmd,
    summary: "newer observed run of same source", files: ["src/app.js", "tools/check.cjs"],
    source: "observed", observed: { tool: "bash", exit: 0 }, by: "nurel",
  })
  assert.equal((await stateOf(fix1.workspace)).state, "met")
  const beforeCount = (await loadGoal(fix1.workspace)).criteria[0].evidence.length
  release.resolve()
  const pass1 = await recheckPromise
  assert.equal((await stateOf(fix1.workspace)).state, "met", "superseded re-run must not overwrite newer same-source observation")
  assert.equal((await loadGoal(fix1.workspace)).criteria[0].evidence.length, beforeCount)
  assert.equal(pass1.results.every((item) => item.discarded === true), true)
  assert.equal((await stateOf(fix1.workspace)).sources.find((s) => s.id === newer.id)?.state, "met")

  // Interleave B: old failing re-run finishes FIRST, then observed replacement arrives -> C1 clears to met.
  const fix2 = await goalFixture(t)
  await writeFile(path.join(fix2.workspace, "src", "app.js"), "// broken legacy; v2-ok\n")
  const pass2 = await recheckGoal(fix2.workspace)
  assert.deepEqual(pass2.results.map((item) => [item.id, item.outcome]), [["E1", "fail"]])
  assert.equal((await stateOf(fix2.workspace)).state, "failing")
  const latestFailID = (await stateOf(fix2.workspace)).failing[0]
  assert.notEqual(latestFailID, fix2.e1.id)
  await recordEvidence(fix2.workspace, {
    criterion: "C1", kind: "check", outcome: "pass", command: fix2.newCmd,
    summary: "observed v2 replaces failing re-run", files: ["src/app.js", "tools/check.cjs"],
    replaces: [latestFailID], replaceReason: "v2 check replaces failing legacy check",
    source: "observed", observed: { tool: "bash", exit: 0 }, by: "nurel",
  })
  assert.equal((await stateOf(fix2.workspace)).state, "met")

  // Interleave C: re-run that concludes blocked (exit 127) AFTER E1 was already replaced must NOT write a stale blocked note.
  const fix3 = await goalFixture(t)
  await writeFile(path.join(fix3.workspace, "src", "app.js"), "// v2-ok\n")
  const entered3 = Promise.withResolvers()
  const release3 = Promise.withResolvers()
  t.after(() => release3.resolve())
  const recheck3 = recheckGoal(fix3.workspace, {
    machine: {
      async slot() { return { async release() {} } },
      async run() {
        entered3.resolve()
        await release3.promise
        return { passed: false, code: 127, stdout: "", stderr: "not found", elapsedMs: 1, timedOut: false, aborted: false, background: false }
      },
    },
  })
  await entered3.promise
  await recordEvidence(fix3.workspace, {
    criterion: "C1", kind: "check", outcome: "pass", command: fix3.newCmd,
    summary: "observed v2 replaces E1 before blocked conclusion", files: ["src/app.js", "tools/check.cjs"],
    replaces: [fix3.e1.id], replaceReason: "replaced before blocked exit",
    source: "observed", observed: { tool: "bash", exit: 0 }, by: "nurel",
  })
  release3.resolve()
  const pass3 = await recheck3
  assert.equal(pass3.results.every((item) => item.discarded === true), true, "superseded blocked re-run must be discarded")
  const recheckRaw = await readFile(path.join(fix3.workspace, ".nurel", "goal-recheck.json"), "utf8").catch(() => "")
  assert.equal(recheckRaw.includes(fix3.e1.id), false, "superseded source must not be left in goal-recheck.json blocked record")
})

test("L74 Item 8: stale-ID refusal names current active ID and every omitted requirement together, and valid handoff covers latest observation immutably", { timeout: 60000 }, async (t) => {
  const fix = await goalFixture(t)
  await writeFile(path.join(fix.workspace, "src", "app.js"), "// broken legacy; v2-ok\n")
  // Re-run of E1 records observed failure E2 on the same authoritative source key -> E1 is superseded by E2.
  const pass = await recheckGoal(fix.workspace)
  assert.deepEqual(pass.results.map((item) => [item.id, item.outcome]), [["E1", "fail"]])
  const failing = await stateOf(fix.workspace)
  assert.equal(failing.state, "failing")
  assert.equal(failing.failing[0], "E2")

  // 1. Naming stale E1 with multiple omissions (missing replace_reason, wrong family, missing file,
  //    partial read, attested instead of observed) MUST fail in ONE response naming E2 AND every omission.
  await assert.rejects(
    recordEvidence(fix.workspace, {
      criterion: "C1", kind: "review", outcome: "pass",
      summary: "attested partial review attempt naming old E1",
      files: [{ path: "src/app.js", sha256: "a".repeat(64), provenance: "read-bracketed", range: { offset: 1, limit: 3 } }],
      replaces: [fix.e1.id],
      source: "attested",
      by: "nurel",
    }),
    (error) => {
      assert.match(error.message, /\bE2\b/, `error must name current active evidence ID E2: ${error.message}`)
      assert.match(error.message, /replace_reason/i, `error must name missing replace_reason: ${error.message}`)
      assert.match(error.message, /test or check/i, `error must name wrong family: ${error.message}`)
      assert.match(error.message, /tools\/check\.cjs/, `error must name omitted file tools/check.cjs: ${error.message}`)
      assert.match(error.message, /partial read/i, `error must name partial read: ${error.message}`)
      assert.match(error.message, /observed/i, `error must name omitted observed provenance: ${error.message}`)
      return true
    },
  )

  // 2. If a newer observation E3 of the same source adds an extra file, replacing displayed E1
  //    without that file MUST be refused naming E3 and the extra file.
  await writeFile(path.join(fix.workspace, "src", "extra.js"), "export const extra = 1\n")
  const e3 = await recordEvidence(fix.workspace, {
    criterion: "C1", kind: "check", outcome: "fail", command: fix.oldCmd,
    summary: "observed failure of same source covering extra.js too",
    files: ["src/app.js", "tools/check.cjs", "src/extra.js"],
    source: "observed", observed: { tool: "bash", exit: 1 }, by: "nurel",
  })
  assert.equal(e3.id, "E3")
  await assert.rejects(
    recordEvidence(fix.workspace, {
      criterion: "C1", kind: "check", outcome: "pass", command: fix.newCmd,
      summary: "observed v2 missing extra.js",
      files: ["src/app.js", "tools/check.cjs"],
      replaces: [fix.e1.id], replaceReason: "v2 check replaces legacy check",
      source: "observed", observed: { tool: "bash", exit: 0 }, by: "nurel",
    }),
    (error) => {
      assert.match(error.message, /\bE3\b/, `error must name latest active E3: ${error.message}`)
      assert.match(error.message, /src\/extra\.js/, `error must enforce E3's entire scope including src/extra.js: ${error.message}`)
      return true
    },
  )

  // 3. Valid observed replacement naming displayed E1 covering E3's entire scope hands off cleanly
  //    to E3 under the ledger lock, leaving E1, E2, and E3 immutable and moving C1 to met.
  const before = structuredClone((await loadGoal(fix.workspace)).criteria[0].evidence)
  const e4 = await recordEvidence(fix.workspace, {
    criterion: "C1", kind: "check", outcome: "pass", command: fix.newCmd,
    summary: "observed v2 check replacing displayed E1 after E3",
    files: ["src/app.js", "tools/check.cjs", "src/extra.js"],
    replaces: [fix.e1.id], replaceReason: "v2 check replaces legacy check across all files",
    source: "observed", observed: { tool: "bash", exit: 0 }, by: "nurel",
  })
  const afterEvidence = (await loadGoal(fix.workspace)).criteria[0].evidence
  assert.deepEqual(afterEvidence.slice(0, before.length), before, "prior observations E1, E2, E3 stay immutable")
  assert.deepEqual(e4.replaces, ["E3"], "handoff records replacement against current active observation E3")
  assert.equal((await stateOf(fix.workspace)).state, "met", "C1 becomes met without stranding E3 active")
})

test("L74 Item 8: stale ID from an earlier criterion revision does not hand off across revisions", { timeout: 60000 }, async (t) => {
  const fix = await goalFixture(t)
  // Revise C1 to rev 2 and record a failing observation E2 of the same command under rev 2.
  await applyCriterionChange(fix.workspace, { action: "revise", payload: { criterion: "C1", text: "Core check passes under stricter wording" }, reason: "Tighten wording", by: "nurel" })
  const rev2Fail = await recordEvidence(fix.workspace, {
    criterion: "C1", kind: "check", outcome: "fail", command: fix.oldCmd,
    summary: "failing run under rev 2", files: ["src/app.js", "tools/check.cjs"],
    source: "observed", observed: { tool: "bash", exit: 1 }, by: "nurel",
  })
  assert.equal(rev2Fail.id, "E2")
  assert.equal(rev2Fail.rev, 2)

  // Naming rev-1 E1 MUST NOT silently hand off to rev-2 E2.
  const replaced = await recordEvidence(fix.workspace, {
    criterion: "C1", kind: "check", outcome: "pass", command: fix.newCmd,
    summary: "v2 check naming rev-1 E1", files: ["src/app.js", "tools/check.cjs"],
    replaces: [fix.e1.id], replaceReason: "replace rev-1 evidence",
    source: "observed", observed: { tool: "bash", exit: 0 }, by: "nurel",
  })
  assert.deepEqual(replaced.replaces, [fix.e1.id], "must not hand off across criterion revisions")
  assert.equal((await stateOf(fix.workspace)).state, "failing", "rev-2 failure E2 stays active")
})

test("S328 Item 8: stale attestation hands off only to its later successor in ledger order and never replaces an earlier observed failure", { timeout: 60000 }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-s328-")))
  removeLast(t, workspace)
  await mkdir(path.join(workspace, "src"), { recursive: true })
  await mkdir(path.join(workspace, "tools"), { recursive: true })
  await writeFile(path.join(workspace, "tools", "check.cjs"), CHECK)
  await writeFile(path.join(workspace, "tools", "check-v2.cjs"), REPLACEMENT_CHECK)
  await writeFile(path.join(workspace, "src", "app.js"), "// broken; v2-ok\n")
  await setUserGoal(workspace, "App passes its checks")
  await applyCriterionChange(workspace, { action: "add", payload: { text: "Core check passes" }, reason: "Plan", by: "nurel" })
  const oldCmd = `${node} tools/check.cjs src/app.js`
  const newCmd = `${node} tools/check-v2.cjs src/app.js`

  // E1: observed failing check. E2 & E3: later attested failures of the same command.
  // Active sources before replacement are E1 (observed) and E3 (attested).
  const e1 = await recordEvidence(workspace, {
    criterion: "C1", kind: "check", outcome: "fail", command: oldCmd,
    summary: "observed failure E1", files: ["src/app.js", "tools/check.cjs"],
    source: "observed", observed: { tool: "bash", exit: 1 }, by: "nurel",
  })
  const e2 = await recordEvidence(workspace, {
    criterion: "C1", kind: "check", outcome: "fail", command: oldCmd,
    summary: "attested failure E2", files: ["src/app.js", "tools/check.cjs"],
    source: "attested", by: "nurel",
  })
  const e3 = await recordEvidence(workspace, {
    criterion: "C1", kind: "check", outcome: "fail", command: oldCmd,
    summary: "attested failure E3", files: ["src/app.js", "tools/check.cjs"],
    source: "attested", by: "nurel",
  })
  assert.deepEqual([e1.id, e2.id, e3.id], ["E1", "E2", "E3"])
  assert.deepEqual((await stateOf(workspace)).failing, ["E1", "E3"])

  // 1. Refusal naming stale E2 must point to its actual successor E3 (never earlier observed E1).
  await assert.rejects(
    recordEvidence(workspace, {
      criterion: "C1", kind: "check", outcome: "pass", command: newCmd,
      summary: "missing file attempt naming E2", files: ["src/app.js"],
      replaces: [e2.id], replaceReason: "replace E2",
      source: "attested", by: "nurel",
    }),
    (error) => {
      assert.match(error.message, /\bE3\b/, `must name later successor E3: ${error.message}`)
      assert.doesNotMatch(error.message, /\bE1\b/, `must not name earlier observed E1: ${error.message}`)
      assert.match(error.message, /tools\/check\.cjs/, `must name missing file: ${error.message}`)
      return true
    },
  )

  // 2. Valid observed replacement naming E2 hands off to E3 only, leaving earlier observed E1 active and failing.
  const e4 = await recordEvidence(workspace, {
    criterion: "C1", kind: "check", outcome: "pass", command: newCmd,
    summary: "observed v2 replacing stale E2", files: ["src/app.js", "tools/check.cjs"],
    replaces: [e2.id], replaceReason: "replace stale attestation",
    source: "observed", observed: { tool: "bash", exit: 0 }, by: "nurel",
  })
  assert.deepEqual(e4.replaces, ["E3"], "must hand off E2 to E3, never backwards to E1")
  const after = await stateOf(workspace)
  assert.equal(after.state, "failing", "earlier observed failure E1 must stay failing")
  assert.deepEqual(after.failing, ["E1"], "only E3 was replaced; E1 stays active")
  assert.equal(after.sources.find((s) => s.id === "E3")?.state, "replaced")
  assert.equal(after.sources.find((s) => s.id === "E1")?.state, "failing")
})
