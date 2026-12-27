import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { assignmentNote, judge, parseExact, planCases, resolveObligation, show, validateChallengeSettings, validateManifest } from "../src/challenge.js"
import { reviewChallenge, runChallenge, waiveChallenge } from "../src/challenge-run.js"
import { createReviewChecks, gateGaps, observedFailure, reviewCheckIdentity } from "../src/team-review-checks.js"
import { createTaskTests, taskTestIdentity } from "../src/team-task-tests.js"
import { runBoundedCommand } from "../src/team-command.js"
import { freezeTask } from "../src/team-config.js"
import { resolveTesting, setTestingKey } from "../src/test-tiers.js"
import { teamStore } from "../src/team-store.js"
import { commitTask, createTaskWorktree, prepareTaskCandidate, runGit } from "../src/team-worktree.js"
import { createReviewWorktree } from "../src/team-review-worktree.js"
import { reviewCheckTask } from "./fixtures/review-check-task.js"
import { assetTarget } from "./fixtures/asset-target.js"
import { partsModel } from "./fixtures/glb.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)
const BRIEF = "Count the ordered sequences of 1- and 2-steps that sum to n: three steps can be climbed as 1+1+1, 1+2 or 2+1."
const ANCHOR = { input: "[3]", output: "3", quote: "1+1+1, 1+2 or 2+1" }
const FOLDER = "src/api/challenges"
// ways(n): ordered 1/2-step sequences summing to n, Fibonacci F(n + 1), exact at any size.
const WAYS = "export function ways(n) { let a = 1n, b = 1n; for (let i = 1; i < n; i++) [a, b] = [b, a + b]; return n === 0 ? 1n : b }\n"
// The definition, enumerated: every sequence is walked, so it has no recurrence of its own to get wrong.
const ENUMERATED = "export function ways(n) { const walk = (left) => left === 0 ? 1n : left < 0 ? 0n : walk(left - 1) + walk(left - 2); return walk(n) }\n"
// The unordered reading (multisets of 1s and 2s), which agrees with the ordered one through n = 2.
const UNORDERED = "export function ways(n) { return BigInt(Math.floor(n / 2) + 1) }\n"
const REF = `${FOLDER}/ways.ref.js#ways`
const policyOf = (input = {}, project = {}) => resolveObligation({ subjects: ["src/api/ways.js#ways"], require: ["small"], anchors: [], reason: "a computed count", ...input },
  { folder: FOLDER, ...project }, { brief: BRIEF })
const manifest = (extra = {}) => JSON.stringify({ subject: "src/api/ways.js#ways", compare: "exact", domain: { n: { int: [0, 12] } },
  references: [{ ref: REF, formulation: "enumeration" }], ...extra })
const files = ({ subject = WAYS, reference = ENUMERATED, spec = manifest(), more = {} } = {}) =>
  ({ "src/api/ways.js": subject, [`${FOLDER}/ways.ref.js`]: reference, [`${FOLDER}/ways.json`]: spec, ...more })

// The merge gate on a challenged candidate, counting the command runs: the gate's own command and each challenge side.
async function gate(t, { challenge = policyOf(), command = "true", assets, ...candidate } = {}) {
  const fixture = await reviewCheckTask(t, { command, challenge, prompt: BRIEF, files: files(candidate), assets })
  const runs = { command: 0, sides: 0 }
  const checks = createReviewChecks({ store: fixture.store, run: (input) => {
    runs[input.command.includes("challenge-adapter") ? "sides" : "command"]++
    return runBoundedCommand(input)
  } })
  return { ...fixture, runs, checks, result: await checks.execute(fixture.review.id, "test") }
}

const rowsOf = (result, group) => result.challenge.rows.filter((row) => row.group === group)

test("exact JSON keeps every integer exact and shows values plainly", () => {
  assert.deepEqual(parseExact("{\"n\": 7540113804746346429, \"x\": 2.5, \"y\": 3.0, \"z\": [1e21]}"), { n: { $int: "7540113804746346429" }, x: 2.5, y: { $int: "3" }, z: [{ $int: "1000000000000000000000" }] })
  assert.equal(show(parseExact("[12200160415121876738, \"a\"]")), "[12200160415121876738, \"a\"]")
  assert.throws(() => parseExact("{\"a\": 1,}"), /expected/)
  assert.equal(Object.getPrototypeOf(parseExact("{\"__proto__\": {\"polluted\": 1}}")), Object.prototype)
})

test("the obligation freezes main's anchors only when quoted verbatim from the brief, and main may turn a project default off with a reason", () => {
  const frozen = policyOf({ anchors: [ANCHOR], boundaries: ["[92]"], require: ["small", "boundary"] })
  assert.deepEqual(frozen.anchors, [{ input: [{ $int: "3" }], output: { $int: "3" }, quote: ANCHOR.quote }])
  assert.deepEqual([frozen.by, frozen.folder, frozen.floor, frozen.limits.sideMs, frozen.interpreters[".py"]], ["main", FOLDER, 64, 30000, "python3"])
  assert.throws(() => policyOf({ anchors: [{ ...ANCHOR, quote: "1+1+1 or 1+2 or 2+1" }] }), /does not occur verbatim in the brief/)
  assert.throws(() => policyOf({ require: ["formula"] }), /formula is not available yet/)
  assert.throws(() => policyOf({ anchors: [{ ...ANCHOR, input: "three" }] }), /not JSON/)
  assert.deepEqual(resolveObligation({ subjects: [], require: [], reason: "plain refactor" }, { subjects: ["src/a.js#a"], require: ["small"], reason: "counts" }, { brief: BRIEF }), { off: "plain refactor" })
  const project = resolveObligation(undefined, { subjects: ["src/a.js#a"], require: ["boundary"], reason: "counts", limits: { sideMs: 5000 } }, { brief: BRIEF })
  assert.deepEqual([project.by, project.subjects, project.limits.sideMs, project.limits.cases], ["project", ["src/a.js#a"], 5000, 4096])
  assert.equal(resolveObligation(undefined, { interpreters: { ".ts": "npx tsx" } }, { brief: BRIEF }), undefined, "settings alone obligate nothing")
  assert.throws(() => validateChallengeSettings({ anchors: [] }, "testing.json"), /Anchors quote a task's brief/)
  assert.throws(() => validateChallengeSettings({ limits: { sideMs: 10000000 } }, "testing.json"), /at most 300000/)
  assert.throws(() => validateChallengeSettings({ interpreters: { ".ts": "node; rm -rf ~" } }, "testing.json"), /no shell operators/)
})

test("a task without a challenge keeps the snapshot, identities and settings it always had; one with a challenge freezes it beside godot, outside team.testing", async (t) => {
  const registry = teamRegistry()
  const plain = freezeTask(registry, "glm-coder")
  assert.equal(JSON.stringify(freezeTask(registry, "glm-coder", { challenge: undefined })), JSON.stringify(plain))
  assert.equal(Object.hasOwn(plain.team, "challenge"), false)
  const challenged = freezeTask(registry, "glm-coder", { challenge: policyOf(), testing: { version: 1, full: "npm test" } })
  assert.deepEqual([challenged.team.challenge.subjects, Object.hasOwn(challenged.team.testing, "challenge")], [["src/api/ways.js#ways"], false])
  const { task, review } = await reviewCheckTask(t)
  const identity = reviewCheckIdentity(task, review, "test")
  assert.equal(Object.hasOwn(identity, "challengePolicy"), false)
  assert.equal(Object.hasOwn(taskTestIdentity(task, { commit: "c", tree: "t" }), "challengePolicy"), false)
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-challenge-settings-")))
  removeLast(t, workspace)
  const before = await resolveTesting(workspace)
  await setTestingKey(workspace, "challenges", { interpreters: { ".ts": "node --experimental-strip-types" } })
  const after = await resolveTesting(workspace)
  assert.deepEqual(after.settings, before.settings, "the frozen test settings never carry the challenge")
  assert.deepEqual([before.challenges, after.challenges], [null, { interpreters: { ".ts": "node --experimental-strip-types" } }])
  await assert.rejects(setTestingKey(workspace, "challenges", { subjects: ["src/a.js#a"] }), /subjects need require/)
})

test("an unchallenged gate and coder run never load the challenge modules", async () => {
  const hooks = `data:text/javascript,${encodeURIComponent("export async function resolve(specifier, context, next) { if (/(?:^|\\/)challenge(?:-run)?\\.js$/.test(specifier)) throw new Error(`loaded ${specifier}`); return next(specifier, context) }")}`
  const script = `
    import { register } from "node:module"
    register(${JSON.stringify(hooks)})
    const root = ${JSON.stringify(fileURLToPath(new URL("..", import.meta.url)))}
    for (const file of ["src/team-review-checks.js", "src/team-task-tests.js", "src/test-tiers.js", "src/team-config.js", "src/team-broker.js", "src/team-plugin.js", "src/setting-proposals.js", "src/team-fixes.js", "src/team-view.js"]) await import(root + file)
    const { reviewCheckTask } = await import(root + "test/fixtures/review-check-task.js")
    const { createReviewChecks } = await import(root + "src/team-review-checks.js")
    const cleanup = []
    const { store, review } = await reviewCheckTask({ after: (callback) => cleanup.push(callback) })
    const result = await createReviewChecks({ store }).execute(review.id, "test")
    for (const callback of cleanup) await callback()
    console.log(result.status)`
  const { stdout } = await execute(process.execPath, ["--input-type=module", "-e", script], { cwd: fileURLToPath(new URL("..", import.meta.url)) })
  assert.equal(stdout.trim(), "passed")
})

test("the small domain is enumerated in size order, its completed prefix stated, a dependent bound followed and a 2^40 domain stopped at its declared count or its generation bound", () => {
  const policy = policyOf({ require: ["small", "boundary"] })
  const pairs = validateManifest(parseExact(JSON.stringify({ subject: "src/api/ways.js#ways", compare: "json", domain: { n: { int: [0, 3] }, k: { int: [0, "n"] } } })), policy).manifest
  const planned = planCases(pairs, policy)
  assert.deepEqual(planned.cases.map((item) => item.args.map((value) => Number(value.$int))), [[0, 0], [1, 0], [1, 1], [2, 0], [2, 1], [2, 2], [3, 0], [3, 1], [3, 2], [3, 3]])
  assert.deepEqual([planned.small.exhausted, planned.small.text], [true, "the whole declared domain (10 inputs)"])
  const huge = validateManifest(parseExact(JSON.stringify({ subject: "src/api/ways.js#ways", compare: "exact", cases: 100, domain: { bits: { array: { of: { bool: true }, length: [0, 40] } } } })), policy).manifest
  const counted = planCases(huge, policy).small
  assert.deepEqual([counted.ids.length, counted.exhausted, counted.stop, counted.prefix], [100, false, undefined, 5])
  assert.match(counted.text, /^all inputs with bits of length up to 5/)
  const bounded = planCases(huge, { ...policy, limits: { ...policy.limits, steps: 300 } }).small
  assert.match(bounded.stop, /truncated: the enumeration reached its bound of 300 generation steps/)
  const wide = validateManifest(parseExact(JSON.stringify({ subject: "src/api/ways.js#ways", compare: "exact", domain: { n: { int: [0, 1000000000] } } })), policy).manifest
  const linear = planCases(wide, policy).small
  assert.deepEqual([linear.ids.length, linear.stop, linear.text], [4096, undefined, "all inputs with n in 0..4095 (4096 inputs)"])
})

// The kernel alone on a manifest written here, judged against a ledger where each side answers every dispatched case with one JSON value.
const kernel = (extra = {}, project = {}, input = {}) => {
  const policy = policyOf(input, project)
  const checked = validateManifest(parseExact(manifest(extra)), policy)
  assert.deepEqual(checked.errors, undefined)
  return { policy, manifest: checked.manifest, plan: planCases(checked.manifest, policy) }
}
const ledger = (prepared, subject, reference, sides = [{}, {}]) => judge({ ...prepared, sides, reach: [null],
  answers: [subject, reference].map((value) => new Map(prepared.plan.cases.map((item) => [item.id, { value: parseExact(value) }]))) })

test("repeated choices count once: the small group counts distinct inputs, enumerates on to exhaustion, and a floor it cannot reach is a gap", () => {
  const repeated = kernel({ cases: 64, domain: { items: { array: { of: { choice: ["x", "x"] }, length: [1, 10] } } } })
  assert.deepEqual(repeated.plan.cases.map((item) => item.args[0].length), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.deepEqual([repeated.plan.small.ids.length, repeated.plan.small.exhausted, repeated.plan.small.text], [10, true, "the whole declared domain (10 inputs)"])
  assert.equal(ledger(repeated, "0", "0").verdict, "agreed", "an exhausted smaller domain meets the floor")
  const unreachable = kernel({ domain: { items: { array: { of: { choice: ["x", "x"] }, length: [1, 100] } } } }, { limits: { steps: 20000 } })
  assert.equal(new Set(unreachable.plan.small.ids).size, unreachable.plan.small.ids.length)
  assert.ok(unreachable.plan.small.ids.length < 64 && !unreachable.plan.small.exhausted)
  const judged = ledger(unreachable, "0", "0")
  assert.equal(judged.verdict, "incomplete")
  assert.match(judged.rows[0].gap, new RegExp(`${unreachable.plan.small.ids.length} distinct cases, below the floor of 64`))
})

test("integral decimal and exponent forms parse exactly, past 2^53 and past the double range; a fraction stays a number", () => {
  assert.deepEqual(["9007199254740993.0", "9007199254740993e0", "1.0000000000000001e16", "90071992547409930e-1", "-12.5e1", "0e999999999", "-0.0"].map((text) => parseExact(text).$int),
    ["9007199254740993", "9007199254740993", "10000000000000001", "9007199254740993", "-125", "0", "0"])
  assert.equal(parseExact("1e400").$int, `1${"0".repeat(400)}`)
  assert.deepEqual([parseExact("2.5"), parseExact("125e-2"), parseExact("-1.5E1")], [2.5, 1.25, { $int: "-15" }])
  assert.throws(() => parseExact("1e999999999"), /too large to hold exactly/)
})

test("a tolerance compares exactly: integers past 2^53 one apart are never within 0.1, and a float within its tolerance agrees", () => {
  const single = { domain: { n: { int: [0, 0] } } }
  const tolerant = kernel({ ...single, compare: { abs: 0.1, rel: 0 } })
  const apart = ledger(tolerant, "9007199254740992", "9007199254740993")
  assert.deepEqual([apart.verdict, apart.rows[0].counterexample], ["disagreed", { input: "[0]", subject: "9007199254740992", oracle: "9007199254740993" }])
  assert.equal(ledger(tolerant, "2.05", "2").verdict, "agreed")
  assert.equal(ledger(tolerant, "2.2", "2").verdict, "disagreed")
  const relative = kernel({ ...single, compare: { rel: 1e-21 } })
  assert.equal(ledger(relative, "10000000000000000000001", "10000000000000000000000").verdict, "agreed")
  assert.equal(ledger(relative, "10000000000000000000100", "10000000000000000000000").verdict, "disagreed")
})

test("the case ceiling holds across every group: main's anchors and requested inputs are kept first, and what is not dispatched stays a named gap", () => {
  const capped = kernel({ domain: { n: { int: [0, 0] } }, boundary: [{ input: [2] }] }, { floor: 1, limits: { cases: 1 } }, { require: ["small", "boundary"] })
  assert.equal(capped.plan.cases.length, 1)
  assert.equal(ledger(capped, "0", "0").verdict, "incomplete")
  const named = kernel({ domain: { n: { int: [0, 0] } }, boundary: [{ input: [5] }] }, { limits: { cases: 2 } }, { require: ["small", "boundary"], anchors: [ANCHOR], boundaries: ["[92]"] })
  assert.deepEqual(named.plan.cases.map((item) => item.args[0].$int), ["92", "3"])
  // Both sides answer 3, as the anchor says, so only the undispatched cases keep it short.
  const judged = ledger(named, "3", "3")
  assert.equal(judged.verdict, "incomplete")
  assert.match(judged.rows.filter((row) => row.group === "boundary").map((row) => row.gap).join(" "), /1 case was not dispatched: the 2-case ceiling was reached \(\[5\]\)/)
  // A large domain leaves room for its boundary case under the default ceiling.
  const wide = kernel({ domain: { n: { int: [0, 1000000000] } }, boundary: [{ input: [2000000] }] }, {}, { require: ["small", "boundary"] })
  assert.deepEqual([wide.plan.cases.length, wide.plan.small.ids.length, wide.plan.boundary[0].id], [4096, 4095, 4096])
})

test("a long sequence enumerates without deep recursion: a 5000-long bool array plans a bounded, incomplete prefix instead of throwing", () => {
  const long = { domain: { bits: { array: { of: { bool: true }, length: [5000, 5000] } } } }
  const one = kernel(long, { floor: 1, limits: { cases: 1 } })
  assert.deepEqual([one.plan.cases.length, one.plan.small.exhausted], [1, false])
  const bounded = kernel(long)
  assert.ok(bounded.plan.cases.length > 1 && bounded.plan.cases.length < 4096)
  assert.match(bounded.plan.small.stop, /^truncated: /)
  assert.equal(ledger(bounded, "0", "0").verdict, "incomplete")
})

test("a side that did not finish cleanly leaves its rows incomplete even when every answer it gave agrees", () => {
  const single = kernel({ domain: { n: { int: [0, 0] } } }, {}, { anchors: [{ ...ANCHOR, input: "[0]", output: "0" }] })
  const exhausted = ledger(single, "0", "0", [{ detail: "stopped: its answers passed the 16777216-byte output ceiling" }, {}])
  assert.equal(exhausted.verdict, "incomplete")
  // Every row the subject answers in; the reference's own anchor row does not involve it.
  assert.deepEqual(exhausted.rows.map((row) => [row.group, row.side ?? "subject"]), [["small", "subject"], ["anchor", "subject"], ["anchor", `ref:${REF}`]])
  assert.ok(exhausted.rows.filter((row) => !row.side).every((row) => /the subject did not finish cleanly: stopped: its answers passed the 16777216-byte output ceiling/.test(row.gap)))
  const reference = ledger(single, "0", "0", [{}, { detail: "stopped at its 30 s ceiling with 1 of 1 cases answered" }])
  assert.equal(reference.verdict, "incomplete")
  assert.match(reference.rows[0].gap, /the reference did not finish cleanly: stopped at its 30 s ceiling/)
})

test("a manifest is refused with what to fix: a disabled comparator, an unknown key, a field name the anchors do not use, a reference that is the subject", () => {
  const policy = policyOf({ anchors: [ANCHOR] })
  const errors = (extra) => validateManifest(parseExact(manifest(extra)), policy).errors ?? []
  for (const compare of ["none", undefined, { abs: 1e400 }, { rel: 1 }, { abs: 0, rel: 0 }, true]) assert.match(errors({ compare }).join(" "), /compare must be/, JSON.stringify(compare))
  assert.match(errors({ limit: 5 }).join(" "), /unknown key limit/)
  assert.deepEqual(errors({ domain: { steps: { int: [0, 9] } } }), [], "a positional anchor fits any single parameter")
  const named = policyOf({ anchors: [{ ...ANCHOR, input: "{\"n\": 3}" }] })
  assert.deepEqual(validateManifest(parseExact(manifest({ domain: { steps: { int: [0, 9] } } })), named).errors, ["anchors: {n: 3} names n; the domain's parameters are steps"])
  assert.match(errors({ domain: { n: { int: [0, 9] }, k: { int: [0, 2] } } }).join(" "), /anchors: \[3\] gives 1 arguments; the domain has 2 \(n, k\)/)
  assert.match(validateManifest(parseExact(manifest({ references: [{ ref: "src/api/ways.js#ways", formulation: "enumeration" }] })), policy).errors.join(" "), /is the subject itself/)
  assert.match(errors({ floor: 10 }).join(" "), /never lower it/)
  assert.match(errors({ domain: { n: { int: [0, "m"] } } }).join(" "), /earlier parameter/)
})

test("a correct subject against an independent enumeration agrees on every row, its anchors on both sides, and the gate reuses nothing it cannot", async (t) => {
  const { result, runs } = await gate(t, { challenge: policyOf({ anchors: [ANCHOR], boundaries: ["[92]"], require: ["small", "boundary"] }),
    spec: manifest({ references: [{ ref: REF, formulation: "enumeration", reach: { n: [0, 20] } }, { ref: `${FOLDER}/closed.js#ways`, formulation: "closed-form" }],
      boundary: [{ input: { n: 0 } }, { input: { n: 92 }, expected: "BIG" }] }).replace("\"BIG\"", "12200160415121876738"),
    more: { [`${FOLDER}/closed.js`]: "export function ways(n) { const r = (k) => k < 2 ? [1n, 1n] : (([a, b]) => [b, a + b])(r(k - 1)); return r(n)[1] }\n" } })
  assert.equal(result.status, "passed")
  assert.deepEqual([result.challenge.verdict, result.challenge.driver, runs.command, runs.sides], ["agreed", 1, 1, 3])
  assert.deepEqual(rowsOf(result, "small").map((row) => [row.oracle.replace(/@\w+$/, ""), row.planned, row.compared, row.agreed, row.prefix]),
    [[`ref:${REF}`, 13, 13, 13, "the whole declared domain (13 inputs)"], [`ref:${FOLDER}/closed.js#ways`, 13, 13, 13, "the whole declared domain (13 inputs)"]])
  assert.match(rowsOf(result, "requested").at(-1).answer, /\[92\] -> 12200160415121876738/)
  assert.deepEqual(rowsOf(result, "anchor").map((row) => [row.side?.replace(/@\w+$/, "") ?? "subject", row.agreed, row.compared]),
    [["subject", 1, 1], [`ref:${REF}`, 1, 1], [`ref:${FOLDER}/closed.js#ways`, 1, 1]])
  assert.deepEqual(result.challenge.independence.map((entry) => entry.found), [null, null])
  assert.deepEqual(gateGaps(result), [])
})

test("constant-zero and singleton domains are legitimate: constant output is no gap, an exhausted one-input domain meets the floor", async (t) => {
  const zero = "export function ways(n) { return 0 }\n"
  const constant = await gate(t, { subject: zero, reference: zero })
  assert.deepEqual([constant.result.status, constant.result.challenge.verdict], ["passed", "agreed"])
  const single = await gate(t, { spec: manifest({ domain: { n: { int: [5, 5] } } }) })
  assert.deepEqual([single.result.status, rowsOf(single.result, "small")[0].planned, rowsOf(single.result, "small")[0].prefix], ["passed", 1, "the whole declared domain (1 input)"])
})

test("the ordered-versus-unordered pair: subject and reference sharing the unordered reading agree without the anchor, and its anchor turns that into a formulation conflict", async (t) => {
  const shared = await gate(t, { subject: UNORDERED, reference: UNORDERED })
  assert.deepEqual([shared.result.status, shared.result.challenge.verdict], ["passed", "agreed"], "a misreading shared by every formulation is never caught without an anchor")
  const anchored = await gate(t, { subject: UNORDERED, reference: UNORDERED, challenge: policyOf({ anchors: [ANCHOR] }) })
  assert.deepEqual([anchored.result.status, anchored.result.failureKind, anchored.result.challenge.verdict], ["failed", "challenge", "formulation-conflict"])
  assert.match(anchored.result.challenge.witness, /both answer 2 for \[3\], but the brief says 3 \("1\+1\+1, 1\+2 or 2\+1"\)/)
  assert.equal(anchored.runs.command, 1, "a deterministic challenge failure is never retried as flaky")
  assert.equal(observedFailure(anchored.result), true)
  // An ordered subject against the unordered reference: sizes 0 to 2 agree; size 3 tells them apart.
  const split = await gate(t, { reference: UNORDERED })
  assert.deepEqual(rowsOf(split.result, "small")[0].counterexample, { input: "[3]", subject: "3", oracle: "2" })
})

test("a task with frozen assets and a challenge keeps both gates: the asset check first, without a command, then the challenge after the command", async (t) => {
  // One frozen crate (src/assets.js Target) at src/api/models/crate.glb: 100 triangles fit its ceiling, 400 do not.
  const assets = { manifestSha: "c".repeat(64), targets: { crate: assetTarget({ id: "crate", role: "prop", size_m: 1, tris: 150, prims: 1, decodedMB: 0.3,
    ceiling: { tris: 300, prims: 2, decodedMB: 0.7 }, movers: [] }) }, files: { crate: "src/api/models/crate.glb" } }
  const crate = (triangles) => ({ "src/api/models/crate.glb": partsModel([{ name: "Crate", triangles, size: [1, 1, 1] }]) })
  const passed = await gate(t, { assets, more: crate(100) })
  assert.deepEqual([passed.result.status, passed.result.asset.verdict, passed.result.challenge.verdict, passed.runs.command], ["passed", "passed", "agreed", 1])
  assert.deepEqual([typeof passed.result.assetGate, typeof passed.result.challengePolicy], ["string", "string"], "the identity holds both")
  const heavy = await gate(t, { assets, more: crate(400) })
  assert.deepEqual([heavy.result.status, heavy.result.failureKind, heavy.result.challenge, heavy.runs.command, heavy.runs.sides], ["failed", "asset", undefined, 0, 0],
    "a model over its ceiling fails before the command and the challenge run")
  assert.equal(observedFailure(heavy.result), true)
  assert.equal((await heavy.checks.execute(heavy.review.id, "test")).id, heavy.result.id, "asked again, the asset failure stands")
  const conflict = await gate(t, { assets, more: crate(100), subject: UNORDERED, reference: UNORDERED, challenge: policyOf({ anchors: [ANCHOR] }) })
  assert.deepEqual([conflict.result.status, conflict.result.failureKind, conflict.result.asset.verdict, conflict.result.challenge.verdict, conflict.runs.command],
    ["failed", "challenge", "passed", "formulation-conflict", 1], "the challenge fails on a measured model, never retried")
  assert.equal(observedFailure(conflict.result), true)
})

test("a wrong known answer fails: subject and reference agree with each other but not with main's anchor", async (t) => {
  const { result } = await gate(t, { challenge: policyOf({ anchors: [{ input: "[4]", output: "4", quote: "1+1+1, 1+2 or 2+1" }] }) })
  assert.deepEqual([result.status, result.challenge.verdict], ["failed", "formulation-conflict"])
})

test("a large-only precision defect agrees on the whole small domain and is caught at the boundary", async (t) => {
  const floating = "export function ways(n) { let a = 1, b = 1; for (let i = 1; i < n; i++) [a, b] = [b, a + b]; return n === 0 ? 1 : b }\n"
  const { result } = await gate(t, { subject: floating, challenge: policyOf({ require: ["small", "boundary"], boundaries: ["[92]"] }),
    spec: manifest({ references: [{ ref: REF, formulation: "enumeration", reach: { n: [0, 20] } }, { ref: `${FOLDER}/closed.js#ways`, formulation: "closed-form" }] }),
    more: { [`${FOLDER}/closed.js`]: WAYS } })
  assert.deepEqual([result.status, rowsOf(result, "small").every((row) => row.agreed === row.compared && row.compared === 13)], ["failed", true])
  assert.deepEqual(rowsOf(result, "requested")[0].counterexample, { input: "[92]", subject: "12200160415121876992", oracle: "12200160415121876738" })
})

test("a reference that re-exports the subject statically reaches it: the required group fails until main waives it for that candidate, recorded as waived, never agreed", async (t) => {
  const fixture = await gate(t, { reference: "export { ways } from \"../ways.js\"\n" })
  const row = rowsOf(fixture.result, "small")[0]
  assert.deepEqual([fixture.result.status, fixture.result.failureKind, fixture.result.challenge.verdict, row.agreed, row.compared], ["failed", "challenge", "incomplete", 13, 13])
  assert.match(row.gap, /statically reaches the subject \(src\/api\/challenges\/ways\.ref\.js -> src\/api\/ways\.js\), so it is no independent reference/)
  assert.deepEqual(fixture.result.challenge.independence.map((entry) => entry.found), ["src/api/challenges/ways.ref.js -> src/api/ways.js"])
  // main waives this candidate's shortfall; the gate's next check of the same candidate applies it.
  const coordinator = { sessionID: "ses_main", directory: fixture.workspace }
  const waived = await waiveChallenge(fixture.store, coordinator, fixture.task.id, "the reference is the vendor's published table")
  assert.equal(waived.challengeWaived, fixture.review.candidate.tree.slice(0, 10))
  const again = await runChallenge({ store: fixture.store, task: fixture.task, directory: fixture.review.directory, tree: fixture.review.candidate.tree, base: fixture.review.base })
  assert.deepEqual([again.verdict, again.waived.map((entry) => [entry.row, entry.by, entry.candidate])], ["incomplete", [[0, "main", fixture.review.candidate.tree]]])
  assert.match(gateGaps({ challenge: again }).join(" "), /waived by main: the reference is the vendor's published table/)
  // A waiver never covers a disagreement.
  const wrong = await gate(t, { reference: UNORDERED })
  await waiveChallenge(wrong.store, { sessionID: "ses_main", directory: wrong.workspace }, wrong.task.id, "ship it")
  const disagreed = await runChallenge({ store: wrong.store, task: wrong.task, directory: wrong.review.directory, tree: wrong.review.candidate.tree, base: wrong.review.base })
  assert.deepEqual([disagreed.verdict, disagreed.waived], ["disagreed", undefined])
})

// Without a machine's runner (which names the registry itself), a side's process kept the key
// variables the registry names: runBoundedCommand strips only those it is told of.
test("each side of a challenge runs with the registry named, so its key variables never reach the side", async (t) => {
  const fixture = await gate(t)
  const registry = path.join(fixture.workspace, "registry.json")
  const named = []
  await runChallenge({ store: fixture.store, task: fixture.task, directory: fixture.review.directory, tree: fixture.review.candidate.tree, base: fixture.review.base, registry,
    run: (options, observers) => { named.push(options.registry); return runBoundedCommand(options, observers) } })
  assert.ok(named.length >= 2, "the subject's side and a reference's")
  assert.deepEqual([...new Set(named)], [registry])
})

test("zero cases, no reference and a missing manifest all fail a required group, never pass vacuously", async (t) => {
  const boundary = await gate(t, { challenge: policyOf({ require: ["boundary"] }) })
  assert.deepEqual([boundary.result.status, rowsOf(boundary.result, "boundary")[0].gap], ["failed", "no boundary cases: list thresholds and their neighbours, maxima and the requested input"])
  const lonely = await gate(t, { spec: manifest({ references: [] }) })
  assert.deepEqual([lonely.result.status, rowsOf(lonely.result, "small")[0].gap], ["failed", "no reference to compare the small domain against"])
  const missing = await gate(t, { spec: manifest({ subject: "src/api/other.js#other" }) })
  assert.deepEqual([missing.result.status, missing.result.challenge.verdict], ["failed", "missing"])
  assert.match(missing.result.challenge.subjects[0].detail, /no manifest in src\/api\/challenges\/ names src\/api\/ways\.js#ways/)
  const disabled = await gate(t, { spec: manifest({ compare: "none" }) })
  assert.deepEqual([disabled.result.status, disabled.result.challenge.verdict], ["failed", "invalid"])
  assert.match(disabled.result.challenge.subjects[0].detail, /compare must be/)
})

test("duplicate, stale and missing answer ids never count, and a dead side or two crashing sides never agree", async (t) => {
  // A reference that forges a second answer for case 1 and one from another run, then answers only the first five cases.
  const forging = `import { appendFileSync } from "node:fs"
const [, , , , , answers, , nonce] = process.argv
appendFileSync(answers, JSON.stringify({ nonce, id: 1, value: { $int: "1" } }) + "\\n" + JSON.stringify({ nonce: "stale", id: 2, value: { $int: "2" } }) + "\\n")
let calls = 0
export function ways(n) { if (++calls > 5) process.exit(0); const walk = (left) => left === 0 ? 1n : left < 0 ? 0n : walk(left - 1) + walk(left - 2); return walk(n) }
`
  const { result } = await gate(t, { reference: forging })
  const row = rowsOf(result, "small")[0]
  assert.deepEqual([result.status, row.compared, row.agreed], ["failed", 4, 4])
  assert.match(row.gap, /9 of 13 cases have no comparable answer/)
  assert.match(row.gap, /1 case was answered more than once, so neither answer counts; 1 answer from another run ignored/)
  const dead = await gate(t, { reference: "throw new Error(\"reference failed to load\")\n" })
  assert.deepEqual([dead.result.status, rowsOf(dead.result, "small")[0].compared], ["failed", 0])
  assert.match(rowsOf(dead.result, "small")[0].gap, /ended with exit 1: .*reference failed to load/)
  const both = await gate(t, { subject: "throw new Error(\"subject failed\")\n", reference: "throw new Error(\"reference failed\")\n" })
  assert.deepEqual([both.result.status, both.result.challenge.verdict, rowsOf(both.result, "small")[0].agreed], ["failed", "incomplete", 0])
  // A subject error against an answering reference is a witness, not a gap.
  const throwing = await gate(t, { subject: "export function ways(n) { if (n === 7) throw new RangeError(\"seven\"); let a = 1n, b = 1n; for (let i = 1; i < n; i++) [a, b] = [b, a + b]; return n === 0 ? 1n : b }\n" })
  assert.deepEqual(rowsOf(throwing.result, "small")[0].counterexample, { input: "[7]", subject: "error: seven", oracle: "21" })
})

test("an enormous single case, a 2^40 enumeration inside one case and an oversized answer end incomplete within the ceilings, their process groups stopped", async (t) => {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-challenge-pids-")))
  removeLast(t, scratch)
  const limits = { sideMs: 1500, challengeMs: 6000, outputBytes: 256 * 1024 }
  // Each slow side leaves a child in its process group, whose pid it writes down first.
  const slow = (name, body) => `import { spawn } from "node:child_process"
import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(path.join(scratch, name))}, String(spawn("sleep", ["300"], { stdio: "ignore" }).pid))
export function ways(n) { ${body} }
`
  const started = Date.now()
  const enormous = await gate(t, { challenge: policyOf({ require: ["small", "boundary"] }, { limits }), spec: manifest({ boundary: [{ input: { n: 3 } }, { input: { n: 70 } }],
    references: [{ ref: REF, formulation: "enumeration", reach: { n: [0, 70] } }] }), reference: slow("enormous", "const walk = (left) => left === 0 ? 1n : left < 0 ? 0n : walk(left - 1) + walk(left - 2); return walk(n)") })
  const counting = await gate(t, { challenge: policyOf({}, { limits }), reference: slow("counting", "let count = 0; for (let i = 0; i < 2 ** 40; i++) count++; return BigInt(count)") })
  const oversized = await gate(t, { challenge: policyOf({}, { limits }), subject: "export function ways(n) { return \"x\".repeat(1024 * 1024) }\n" })
  const flooding = await gate(t, { challenge: policyOf({}, { limits }), reference: slow("flooding", "return 1n") + `import { appendFileSync } from "node:fs"
for (let i = 0; i < 64; i++) appendFileSync(process.argv[5], "x".repeat(64 * 1024))
await new Promise((resolve) => setTimeout(resolve, 60000))
` })
  assert.ok(Date.now() - started < 4 * 6000 + 15000, "every side stopped at its ceilings")
  for (const [name, fixture, pattern] of [["enormous", enormous, /stopped at its 1.5 s ceiling with 13 of 14 cases answered/], ["counting", counting, /stopped at its 1.5 s ceiling with 0 of 13 cases answered/],
    ["oversized", oversized, /13 of 13 cases have no comparable answer/], ["flooding", flooding, /stopped: its answers passed the 262144-byte output ceiling/]]) {
    assert.deepEqual([fixture.result.status, fixture.result.challenge.verdict], ["failed", "incomplete"], name)
    assert.match(fixture.result.challenge.rows.map((row) => row.gap).join(" "), pattern, name)
  }
  assert.match(rowsOf(oversized.result, "small")[0].gap, /the subject gave an answer of \d+ bytes, over the ceiling/)
  for (const name of ["enormous", "counting", "flooding"]) {
    const pid = Number(await readFile(path.join(scratch, name), "utf8"))
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, `${name}: the side's process group is gone`)
  }
  // An input past the case ceiling is never dispatched; the boundary group says so.
  const big = await gate(t, { challenge: policyOf({ require: ["boundary"] }), spec: manifest({ domain: { word: { string: { alphabet: "ab", length: [0, 3] } } },
    references: [{ ref: REF, formulation: "enumeration" }], boundary: [{ input: ["a".repeat(70000)], expected: 1 }] }) })
  assert.match(rowsOf(big.result, "boundary").map((row) => row.gap).join(" "), /1 case was not dispatched: input of 70\d+ bytes is over the 65536-byte case ceiling/)
})

test("a missing interpreter prefix fails a required group; a project prefix runs TypeScript, and Python subjects run through their own adapter", async (t) => {
  const typed = { "src/api/ways.ts": "export function ways(n: number): bigint { let a = 1n, b = 1n; for (let i = 1; i < n; i++) [a, b] = [b, a + b]; return n === 0 ? 1n : b }\n" }
  const spec = manifest({ subject: "src/api/ways.ts#ways" })
  const unset = await gate(t, { challenge: policyOf({ subjects: ["src/api/ways.ts#ways"] }), spec, more: typed })
  assert.equal(unset.result.status, "failed")
  assert.match(rowsOf(unset.result, "small")[0].gap, /no interpreter prefix for \.ts files/)
  const set = await gate(t, { challenge: policyOf({ subjects: ["src/api/ways.ts#ways"] }, { interpreters: { ".ts": `${process.execPath} --experimental-strip-types --no-warnings` } }), spec, more: typed })
  assert.deepEqual([set.result.status, rowsOf(set.result, "small")[0].agreed], ["passed", 13])
  const python = { "src/api/ways.py": "def ways(n):\n    a, b = 1, 1\n    for _ in range(1, n):\n        a, b = b, a + b\n    return 1 if n == 0 else b\n",
    [`${FOLDER}/ways_ref.py`]: "def ways(n):\n    return 1 if n == 0 else 0 if n < 0 else ways(n - 1) + ways(n - 2)\n" }
  const mixed = await gate(t, { challenge: policyOf({ subjects: ["src/api/ways.py#ways"], require: ["small", "boundary"], boundaries: ["[92]"], anchors: [ANCHOR] }),
    spec: manifest({ subject: "src/api/ways.py#ways", references: [{ ref: `${FOLDER}/ways_ref.py#ways`, formulation: "enumeration", reach: { n: [0, 20] } }, { ref: `${FOLDER}/closed.js#ways`, formulation: "closed-form" }] }),
    more: { ...python, [`${FOLDER}/closed.js`]: WAYS } })
  assert.deepEqual([mixed.result.status, mixed.result.challenge.verdict], ["passed", "agreed"], JSON.stringify(mixed.result.challenge))
  assert.match(rowsOf(mixed.result, "requested")[0].answer, /\[92\] -> 12200160415121876738/)
})

test("fixed references must match the base's blob; the coder's note and the reviewer's table carry the anchors verbatim", async (t) => {
  const challenge = policyOf({ fixed: true, anchors: [ANCHOR] })
  const moved = await gate(t, { challenge })
  assert.deepEqual([moved.result.status, moved.result.challenge.verdict], ["failed", "invalid"])
  assert.match(moved.result.challenge.subjects[0].detail, /fixed at the base, but src\/api\/challenges\/ways\.ref\.js differs from the base or is new there/)
  const note = assignmentNote(challenge)
  assert.match(note, /- \[3\] -> 3: "1\+1\+1, 1\+2 or 2\+1"/)
  assert.equal(note.split("\n").filter((line) => /^\{ "subject"|^ {2}"(?:domain|references|boundary)"/.test(line)).length, 4, "a four-line manifest example")
  assert.match(note, /It must already exist unchanged in the base \(fixed\)/)
  // Ordered 1/2-step sequences: ways(92) = Fib(93); 7540113804746346429 is Fib(92) = ways(91).
  assert.match(note, /\{ "input": \{ "n": 92 \}, "expected": 12200160415121876738 \}/)
  assert.doesNotMatch(note, /7540113804746346429/)
})

// A running challenged coder task with a real worktree, its candidate files committed.
async function coderTask(t, { command = "true", challenge = policyOf(), candidate = files() } = {}) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-challenge-task-")))
  removeLast(t, workspace)
  const git = async (args) => (await runGit(workspace, args)).toString().trim()
  await git(["init", "-q"])
  await git(["config", "user.name", "Fixture"])
  await git(["config", "user.email", "fixture@nurel.invalid"])
  await mkdir(path.join(workspace, "src/api"), { recursive: true })
  await writeFile(path.join(workspace, "src/api/app.js"), "base\n")
  await git(["add", "."])
  await git(["commit", "-qm", "base"])
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const frozen = snapshot(`coder-${randomUUID().slice(0, 8)}`)
  Object.assign(frozen.team, { test: command, setup: null, artifacts: [], challenge })
  const created = await store.createTask({ coordinator, snapshot: frozen, title: "Ways", prompt: BRIEF, baseCommit: await git(["rev-parse", "HEAD"]), baseTree: await git(["rev-parse", "HEAD^{tree}"]) })
  await createTaskWorktree(workspace, created)
  const bound = await store.bindSession(created.id, { revision: created.revision, sessionID: `ses_coder_${created.id}` })
  const task = await store.transition(created.id, { revision: bound.revision, state: "running" })
  for (const [name, content] of Object.entries(candidate)) {
    await mkdir(path.dirname(path.join(task.worktree, name)), { recursive: true })
    await writeFile(path.join(task.worktree, name), content)
  }
  await commitTask(workspace, await store.task(task.id), "feat: ways")
  const approve = async () => {
    const current = await store.task(task.id)
    const prepared = await prepareTaskCandidate(workspace, current)
    const id = `review-${randomUUID().replaceAll("-", "")}`
    const review = { version: 1, id, taskID: task.id, coordinator, directory: path.join(workspace, ".nurel/reviews", id), candidate: prepared,
      base: { commit: current.baseCommit, tree: current.baseTree }, artifacts: [], createdAt: Date.now() }
    await createReviewWorktree(workspace, review)
    await store.records("reviews").publish(`${id}.json`, review)
    let next = current
    for (const state of ["waiting-review", "reviewing", "approved"]) next = await store.transition(task.id, { revision: next.revision, state, candidate: prepared, reviewID: id })
    return review
  }
  return { workspace, store, task, approve, claim: { taskID: task.id, writeEpoch: 0 }, runs: store.records(`task-tests/${task.id}`) }
}

test("workflow_task_test runs the same challenge, reports every row and the counterexample, and the gate reuses a complete record on the exact candidate but never a stale one", async (t) => {
  const fixture = await coderTask(t, { challenge: policyOf({ anchors: [ANCHOR] }) })
  const reported = await createTaskTests({ store: fixture.store })(fixture.claim)
  assert.deepEqual([reported.status, reported.challenge.verdict, reported.challenge.note], ["passed", "agreed", "Every challenge row agreed."])
  assert.match(reported.challenge.rows[0], /small: subject vs ref:src\/api\/challenges\/ways\.ref\.js#ways@\w+: 13\/13 agree of 13, the whole declared domain/)
  const [name] = await fixture.runs.list({ namesOnly: true })
  const record = await fixture.runs.read(name)
  assert.deepEqual(record.challengePolicy.driver, 1)
  const review = await fixture.approve()
  const table = await reviewChallenge(fixture.store, review)
  assert.match(table, /Anchors quoted from the brief[^\n]*\n- \[3\] -> 3: "1\+1\+1, 1\+2 or 2\+1"/)
  assert.match(table, /Newest challenge run on this candidate: agreed/)
  assert.match(table, /no static dependency found \(not proof of independence\)/)
  const sides = { count: 0 }
  const checks = createReviewChecks({ store: fixture.store, run: (input) => { if (input.command.includes("challenge-adapter")) sides.count++; return runBoundedCommand(input) } })
  const gated = await checks.execute(review.id, "test")
  assert.deepEqual([gated.status, gated.reused?.runID, gated.challenge.verdict, sides.count], ["passed", record.id, "agreed", 0], "the coder's complete run on this exact candidate stands in")
  // A record bound to another policy is stale: the gate runs the sides itself.
  await fixture.runs.write(name, { ...record, challenge: { ...record.challenge, policy: "0".repeat(64) } })
  const stale = await coderTask(t, { challenge: policyOf({ anchors: [ANCHOR] }) })
  await createTaskTests({ store: stale.store })(stale.claim)
  const [staleName] = await stale.runs.list({ namesOnly: true })
  const staleRecord = await stale.runs.read(staleName)
  await stale.runs.write(staleName, { ...staleRecord, challenge: { ...staleRecord.challenge, policy: "0".repeat(64) } })
  const staleReview = await stale.approve()
  const counted = { sides: 0 }
  const fresh = await createReviewChecks({ store: stale.store, run: (input) => { if (input.command.includes("challenge-adapter")) counted.sides++; return runBoundedCommand(input) } }).execute(staleReview.id, "test")
  assert.deepEqual([fresh.status, fresh.reused, counted.sides], ["passed", undefined, 2])
})

test("a challenged task without a test command runs its challenge alone, in workflow_task_test and at the gate, and a failure there is repairable", async (t) => {
  const fixture = await coderTask(t, { command: null, candidate: files({ reference: UNORDERED }) })
  const reported = await createTaskTests({ store: fixture.store })(fixture.claim)
  assert.deepEqual([reported.status, reported.challenge.verdict, reported.seconds.test], ["failed", "disagreed", null])
  assert.match(reported.challenge.counterexample, /at \[3\]: subject 3, ref:src\/api\/challenges\/ways\.ref\.js#ways@\w+ 2/)
  assert.match(reported.note, /The tests passed, but the challenge found disagreed/)
  const review = await fixture.approve()
  const gated = await createReviewChecks({ store: fixture.store }).execute(review.id, "test")
  assert.deepEqual([gated.status, gated.failureKind, gated.result, observedFailure(gated)], ["failed", "challenge", undefined, true])
  const good = await coderTask(t, { command: null })
  const goodReview = await good.approve()
  const passed = await createReviewChecks({ store: good.store }).execute(goodReview.id, "test")
  assert.deepEqual([passed.status, passed.result, passed.challenge.verdict], ["passed", undefined, "agreed"])
})
