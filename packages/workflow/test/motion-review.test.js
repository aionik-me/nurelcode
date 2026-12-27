import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildMotionRecord, captureBudget, planMotion, validateMotionSpec } from "../src/motion.js"
import { reviewMotion } from "../src/motion-review.js"
import { readShotMotion, recordShot, saveFrames } from "../src/screenshots.js"
import { teamGuide } from "../src/team-guide.js"
import { runGit } from "../src/team-worktree.js"
import { formatTesting, readSettings, resolveTesting, setTestingKey } from "../src/test-tiers.js"
import { motionSpec } from "./fixtures/motion-subject.js"
import { removeLast } from "./fixtures/remove-last.js"

// What reviewers and main read about motion (design/motion-evidence.md §5.1, §12, §14): motion shots
// checked on read, the spec's acceptance changes in review, the testing.json pointer and the guidance.
const TASK = `task-${"a".repeat(32)}`

// tracked: the base commits .nurel/testing.json, as a project that shares its test settings does;
// pointer: what its motion names (null: no motion key).
async function repository(t, spec, { tracked = false, pointer = "motion/spec.json" } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-motion-review-")))
  removeLast(t, workspace)
  const git = async (args) => (await runGit(workspace, args)).toString().trim()
  await git(["init", "-q"])
  await git(["config", "user.name", "Fixture"])
  await git(["config", "user.email", "fixture@nurel.invalid"])
  await mkdir(path.join(workspace, "motion"), { recursive: true })
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  await writeFile(path.join(workspace, ".nurel", "testing.json"), JSON.stringify(pointer === null ? {} : { motion: pointer }))
  await writeFile(path.join(workspace, "readme.txt"), "base\n")
  if (spec !== undefined) await writeFile(path.join(workspace, "motion/spec.json"), spec)
  await git(["add", "readme.txt", ...spec === undefined ? [] : ["motion/spec.json"], ...tracked ? [".nurel/testing.json"] : []])
  await git(["commit", "-qm", "base"])
  const base = await git(["rev-parse", "HEAD"])
  // The candidate: another spec text (undefined deletes it) and other files by path (null deletes
  // one), as a coder's commit would hold them; the workspace goes back to the base, as main's does.
  const candidate = async (text, files = {}) => {
    const changes = { ...files, ...text === null ? {} : { "motion/spec.json": text ?? null } }
    for (const [name, content] of Object.entries(changes)) {
      if (content === null) await git(["rm", "-q", name])
      else {
        await mkdir(path.dirname(path.join(workspace, name)), { recursive: true })
        await writeFile(path.join(workspace, name), content)
        await git(["add", name])
      }
    }
    await git(["commit", "-qm", "candidate"])
    const commit = await git(["rev-parse", "HEAD"])
    await git(["reset", "-q", "--hard", base])
    return { taskID: TASK, base: { commit: base }, candidate: { commit, files: Object.keys(changes) } }
  }
  return { workspace, candidate }
}

test("a candidate that changes the motion spec shows the reviewer every removed or weakened expectation as an acceptance change", async (t) => {
  const before = motionSpec({ failing: true, unknown: true })
  const repo = await repository(t, JSON.stringify(before))
  const after = structuredClone(before)
  after.expectations = after.expectations.filter((expectation) => expectation.id !== "gear-locks")
  after.expectations.find((expectation) => expectation.id === "aileron-follows").within = 600
  after.expectations.find((expectation) => expectation.id === "aileron-snappy").maxGap = 10
  after.expectations.push({ id: "flap-stays", scenario: "sweep", kind: "holds", signal: "flap.down", value: true, from: { after: "center", plus: 0 } })
  const note = await reviewMotion(repo.workspace, await repo.candidate(JSON.stringify(after)))
  assert.match(note, /^Acceptance changes in the motion spec motion\/spec\.json, base to candidate:\n/)
  assert.match(note, /\n- expectations\.aileron-follows within: 300 → 600 \(weakened\)\n/)
  assert.match(note, /\n- expectations\.gear-locks \(removed\)\n/)
  assert.match(note, /\nAlso expectations\.aileron-snappy maxGap: 20 → 10 \(tightened\); expectations\.flap-stays \(added\)\.\n/)
  assert.match(note, /A spec change that removes or weakens an expectation needs a reason from the task's criteria; without one it is a finding\.$/)

  const deleted = await reviewMotion(repo.workspace, await repo.candidate(undefined))
  assert.match(deleted, /^The candidate deletes the motion spec motion\/spec\.json: every expectation is removed \(aileron-range, aileron-follows, flap-holds, aileron-snappy, gear-locks\)/)
  const invalid = await reviewMotion(repo.workspace, await repo.candidate(JSON.stringify({ ...before, version: 3 })))
  assert.match(invalid, /^The candidate's motion spec motion\/spec\.json is invalid, so no motion check can run on it: version: must be 1 \(got 3\)/)
  const unchanged = await repo.candidate(JSON.stringify(before, null, 2))
  assert.equal(await reviewMotion(repo.workspace, unchanged), undefined, "a reformatted spec accepts what it did")
  assert.equal(await reviewMotion(repo.workspace, { ...unchanged, candidate: { ...unchanged.candidate, files: ["readme.txt"] } }), undefined, "a review that leaves the spec alone gets no note")

  const fresh = await repository(t, undefined)
  const added = await reviewMotion(fresh.workspace, await fresh.candidate(JSON.stringify(motionSpec())))
  assert.match(added, /^The candidate adds motion spec motion\/spec\.json with 3 expectations \(aileron-range, aileron-follows, flap-holds\): check that each is written from the task's criteria/)
})

test("a candidate that moves the motion pointer or turns motion off cannot hide removed or weakened expectations from review", async (t) => {
  const before = motionSpec({ failing: true, unknown: true })
  const relaxed = structuredClone(before)
  relaxed.expectations = relaxed.expectations.filter((expectation) => expectation.id !== "gear-locks")
  relaxed.expectations.find((expectation) => expectation.id === "aileron-follows").within = 600
  const repo = await repository(t, JSON.stringify(before), { tracked: true })
  const same = await reviewMotion(repo.workspace, await repo.candidate(JSON.stringify(relaxed)))
  assert.match(same, /^Acceptance changes in the motion spec motion\/spec\.json, base to candidate:\n- expectations\.aileron-follows within: 300 → 600 \(weakened\)\n- expectations\.aileron-follows maxGap: 30 → 60 \(weakened\)\n- expectations\.gear-locks \(removed\)\n/, "the same-path control, its inferred maxGap loosened with within")

  const moved = await reviewMotion(repo.workspace, await repo.candidate(null, { "motion/replacement.json": JSON.stringify(relaxed), ".nurel/testing.json": JSON.stringify({ motion: "motion/replacement.json" }) }))
  assert.match(moved, /^The candidate moves the motion spec \(\.nurel\/testing\.json motion\) from motion\/spec\.json to motion\/replacement\.json: an acceptance change\./)
  assert.match(moved, /\nAcceptance changes in the motion spec, motion\/spec\.json at the base to motion\/replacement\.json at the candidate:\n- expectations\.aileron-follows within: 300 → 600 \(weakened\)\n- expectations\.aileron-follows maxGap: 30 → 60 \(weakened\)\n- expectations\.gear-locks \(removed\)\n/)

  const off = await reviewMotion(repo.workspace, await repo.candidate(null, { ".nurel/testing.json": JSON.stringify({ motion: null }) }))
  assert.match(off, /^The candidate turns the motion check off: \.nurel\/testing\.json motion named motion\/spec\.json at the base and names none now\. That is an acceptance change/)
  assert.match(off, /\nWith the motion check off, every expectation is removed \(aileron-range, aileron-follows, flap-holds, aileron-snappy, gear-locks\)/)
  const dropped = await reviewMotion(repo.workspace, await repo.candidate(null, { ".nurel/testing.json": JSON.stringify({}) }))
  assert.match(dropped, /^The candidate turns the motion check off/, "removing the key turns it off as null does")
  const elsewhere = await reviewMotion(repo.workspace, await repo.candidate(null, { ".nurel/testing.json": JSON.stringify({ motion: "motion/absent.json" }) }))
  assert.match(elsewhere, /\nThe candidate holds no motion spec at motion\/absent\.json: every expectation is removed/)
  const broken = await reviewMotion(repo.workspace, await repo.candidate(null, { ".nurel/testing.json": "{ not json" }))
  assert.match(broken, /^The candidate's \.nurel\/testing\.json is invalid, so the motion spec it names cannot be read/)
  assert.equal(await reviewMotion(repo.workspace, await repo.candidate(null, { "readme.txt": "candidate\n" })), undefined, "a candidate that leaves both alone gets no note")

  const fresh = await repository(t, undefined, { tracked: true, pointer: null })
  const named = await reviewMotion(fresh.workspace, await fresh.candidate(null, { "motion/spec.json": JSON.stringify(motionSpec()), ".nurel/testing.json": JSON.stringify({ motion: "motion/spec.json" }) }))
  assert.match(named, /^The candidate names a motion spec in \.nurel\/testing\.json \(motion: motion\/spec\.json\), where the base named none\.\nThe candidate adds motion spec motion\/spec\.json with 3 expectations/)
})

test("a task's motion shots reach its reviewer checked on read: a sound record re-judged from its raw trace, a broken one as motion: unknown (malformed …)", async (t) => {
  const repo = await repository(t, JSON.stringify(motionSpec({ unknown: true })))
  const sound = await motionShot(repo.workspace)
  const tampered = await motionShot(repo.workspace, { sidecar: (text) => text.replace('"kind":"nurelcode-motion-trace"', '"kind":"nurelcode-motion-trace" ') })
  const missing = await motionShot(repo.workspace, { sidecar: () => undefined })
  const broken = await motionShot(repo.workspace, { trace: (trace) => ({ ...trace, overall: "pass" }) })
  const read = await readShotMotion(repo.workspace, sound)
  assert.deepEqual([read.ok, read.overall, read.rejudged], [true, "unknown", true])
  assert.equal((await readShotMotion(repo.workspace, tampered)).line, "motion: unknown (malformed: the raw trace's sha256 does not match the record)")
  assert.match((await readShotMotion(repo.workspace, missing)).line, /^motion: unknown \(malformed: its raw trace view-\d+-[0-9a-f]{8}\.trace\.json is missing or past 2097152 bytes\)$/)
  assert.equal((await readShotMotion(repo.workspace, broken)).line, "motion: unknown (malformed: the overall result does not follow from the verdicts)")
  assert.equal(await readShotMotion(repo.workspace, { id: sound.id }), undefined, "a shot without motion has none")

  const note = await reviewMotion(repo.workspace, { taskID: TASK, base: { commit: "x" }, candidate: { commit: "y", files: [] } })
  const lines = note.split("\n")
  assert.equal(lines[0], "Motion shots of this task, the newest first, checked when read; cite one a finding rests on as screens: <id>.")
  assert.ok(lines.includes(`- screens: ${sound.id}: motion unknown, re-judged from its raw trace: aileron-range pass, aileron-follows pass, flap-holds pass, gear-locks unknown (null)`), note)
  assert.ok(lines.includes(`- screens: ${broken.id}: motion: unknown (malformed: the overall result does not follow from the verdicts)`), note)
  assert.ok(lines.includes(`- screens: ${tampered.id}: motion: unknown (malformed: the raw trace's sha256 does not match the record)`), note)
  assert.equal(await reviewMotion(repo.workspace, { taskID: `task-${"b".repeat(32)}`, base: { commit: "x" }, candidate: { commit: "y", files: [] } }), undefined, "another task's shots are not this review's")
})

test("testing.json names the motion spec by its repo path, nurelcode testing show prints it, and anything else is refused with the reason", async (t) => {
  const repo = await repository(t, JSON.stringify(motionSpec()))
  assert.equal((await readSettings(repo.workspace)).motion, "motion/spec.json")
  const resolved = await resolveTesting(repo.workspace)
  assert.equal(resolved.motion, "motion/spec.json")
  assert.match(formatTesting(resolved, repo.workspace), /\n  motion +motion\/spec\.json  \(the motion spec; workflow_task_test runs its scenarios, numbers only\)\n/)
  for (const value of ["/etc/motion.json", "../motion.json", "motion/./spec.json", "motion/spec.js", 3, ""])
    await assert.rejects(setTestingKey(repo.workspace, "motion", value), /motion in .* must be the repo-relative path of the project's motion spec, a \.json file/, String(value))
  assert.equal((await setTestingKey(repo.workspace, "motion", null)).motion, null)
})

test("the guidance stays on demand: main's checking section asks for the spec, the subject and the numbers check first, and fidelity follows the user", () => {
  const guide = teamGuide({})
  assert.match(guide.sections.checking, /Moving parts: ask the coder who builds one to put its scenarios and expectations in the project's motion spec/)
  assert.match(guide.sections.checking, /written from the task's criteria as tests would be, never from what the code happens to do/)
  assert.match(guide.sections.checking, /window\.__motion with state\(\), a flat object of numbers and booleans, null where unknown, and for exact ticks also pause, step\(ms\), render and resume/)
  assert.match(guide.sections.checking, /coders run it before anyone asks for screenshots, and batch their fixes into one commit/)
  assert.match(guide.sections.checking, /Fidelity follows the user's ask: ask the user before any higher-fidelity capture of motion/)
  assert.doesNotMatch(guide.core, /motion/i, "nothing about motion in the prompt every request carries")
})

// A motion shot as a view records one: its frame, its record with the trace field, and the raw-trace
// sidecar beside it. trace and sidecar change what is written, to break it.
async function motionShot(workspace, { trace = (value) => value, sidecar = (text) => text } = {}) {
  const spec = validateMotionSpec(motionSpec({ unknown: true })).spec
  const plan = planMotion(spec, { scenario: "sweep" }).plan
  const saved = await saveFrames(workspace, [Buffer.from("png")])
  const id = path.basename(saved.files[0], ".png")
  const built = buildMotionRecord({ id, plan, spec: { file: "motion/spec.json", sha256: createHash("sha256").update("spec").digest("hex") }, mode: "owned",
    attempts: [{ n: 1, captures: true, reset: "page-load", trace: { samples: ownedSamples(plan) }, shots: [] }], budget: captureBudget(plan).summary() })
  assert.equal(built.ok, true, built.reason)
  const text = sidecar(built.sidecar.text)
  if (text !== undefined) await writeFile(path.join(saved.folder, built.sidecar.file), text)
  return recordShot(workspace, id, { source: "review", task: { id: TASK }, trace: trace(built.trace) })
}

// The fixture page's aileron on its owned clock, sampled every tick in Node.
function ownedSamples(plan) {
  const sim = { roll: 0, aileron: 0, flap: false }
  const ticks = Math.round(plan.scenario.endMs / plan.scenario.stepMs)
  const applied = new Set()
  return Array.from({ length: ticks + 1 }, (_, tick) => {
    const t = tick * plan.scenario.stepMs
    if (tick) {
      const left = 20 * sim.roll - sim.aileron
      const most = 0.1 * plan.scenario.stepMs
      sim.aileron += Math.abs(left) <= most ? left : Math.sign(left) * most
    }
    const due = plan.scenario.steps.filter((step) => step.at <= t + 1e-6 && !applied.has(step.index))
    due.forEach((step) => {
      applied.add(step.index)
      if (step.action.kind === "set") sim.roll = step.action.values.roll
      else sim.flap = true
    })
    return { tick, t, cells: [Math.round(sim.aileron * 1000) / 1000, sim.roll, sim.flap, "null"], ...due.length ? { steps: due.map((step) => ({ index: step.index, applied: true })) } : {} }
  })
}
