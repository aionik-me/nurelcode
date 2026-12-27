import { SHELL_TOOL } from "./engine/index.js"
import { recordDigest } from "./record-digest.js"
import { randomUUID } from "node:crypto"
import { runBoundedCommand, runSetup, validCommandResult } from "./team-command.js"
import { runGit, verifyTaskWorktree } from "./team-worktree.js"
import { clearIgnoredOutput, described, matchesArtifact, verifyArtifactPaths } from "./team-artifacts.js"
import { checkoutMatchesTree } from "./team-content-proof.js"
import { logTeam } from "./team-log.js"
import { processMark, HOST } from "./lock.js"
import { readTaskBase } from "./team-base-record.js"
import { candidatePlan, effectiveTesting } from "./team-test-tiers.js"
import { noteSetupRun } from "./team-warm.js"
import { motionPointer, readSettings, TIERS, validPlan } from "./test-tiers.js"

const text = (bytes) => bytes.toString("utf8").replace(/\r?\n$/, "")
const fields = (bytes) => bytes.toString("utf8").split("\0").filter(Boolean)
const STATUSES = ["running", "passed", "failed", "unknown", "invalidated"]
// The challenge driver's version (src/challenge-run.js, src/challenge.js): part of an obligated task's
// run identity, so evidence from another driver is never reused. Bump it with their semantics.
export const CHALLENGE_DRIVER = 1
const CHALLENGE_VERDICTS = ["agreed", "disagreed", "formulation-conflict", "incomplete", "invalid", "missing"]
const CHALLENGE_GROUPS = ["small", "boundary", "anchor", "requested"]
// A slot outlives the task deadline by this much: process-group cleanup, then release.
const HOLD_GRACE_MS = 60000

// workflow_task_test: a coder runs the team's frozen setup and test commands on its committed
// worktree the way the merge gate runs them on a fresh checkout of the candidate (bounded
// commands, one machine heavy-command slot, lower priority). With test tiers, the test command is
// the one the gate would choose for the task's tier on this diff (src/test-tiers.js). Each run is
// journalled under task-tests/<task id>, keyed by the exact commit and tree, the frozen commands
// and the artifact allowance, so the gate can reuse a pass on that same candidate instead of
// running it again.
export function createTaskTests({ store, machine, run = machine?.run ?? runBoundedCommand, env = process.env, allowEnv = [], registry, drain, check }) {
  const busy = new Set()
  // The tests, then the advisory motion check, one call per task at a time: the check serves the
  // same worktree the tests ran in.
  return async (claim, { signal, preview, context } = {}) => {
    const initial = writable(await store.task(claim.taskID), claim)
    if (preview?.actions !== undefined) {
      const { checkActions } = await import("./app-view.js")
      checkActions(preview.actions)
    }
    // A tiered task needs only the command its plan runs (checked below); a challenged one runs its challenge without any.
    if (!preview && !initial.snapshot.team.testing && !initial.snapshot.team.challenge && (typeof initial.snapshot.team.test !== "string" || !initial.snapshot.team.test.trim()))
      throw new Error("Not run: this team has no test command (team.test); run the tests you need with Bash")
    if (busy.has(initial.id)) throw new Error("Not run: workflow_task_test is already running for this task")
    busy.add(initial.id)
    try {
      if (drain) await drain(claim, { signal })
      signal?.throwIfAborted()
      const task = writable(await store.task(claim.taskID), claim)
      if (preview) return await previewTask({ store, task, claim, check, machine, env, registry, signal, args: preview, context })
      return await withMotion(store, claim, await tests(claim, task, signal), { machine, env, signal })
    } finally {
      busy.delete(initial.id)
    }
  }

  async function tests(claim, task, signal) {
    const held = { slot: undefined }
    try {
      const head = await committedHead(store.workspace, task)
      const effective = task.snapshot.team.testing ? await effectiveTesting(store, task) : undefined
      const planned = effective ? await candidatePlan(store, task, { base: await readTaskBase(store, task), head, directory: task.worktree, testing: effective.settings }) : undefined
      // A challenged task's obligation survives a T0 skip and a missing test command: its challenge runs alone.
      const [challenge, kernel] = task.snapshot.team.challenge ? await Promise.all([import("./challenge-run.js"), import("./challenge.js")]) : []
      const reply = (record, options) => report(record, { ...options, describe: kernel?.challengeReport })
      if (planned?.plan.run === "skip" && !challenge) return { status: "skipped", passed: true, commit: head.commit.slice(0, 10), ...tierReport(planned),
        note: `Nothing to run for ${planned.plan.tier} on this diff (${planned.plan.reason}); the merge gate runs nothing either. Submit it now.` }
      const identity = taskTestIdentity(task, head, planned?.plan)
      const commandless = typeof identity.command !== "string" || !identity.command.trim()
      if (commandless && !challenge)
        throw new Error(effective?.refusal ? `Not run: ${effective.refusal} Run the tests you need with Bash, and tell main.`
          : `Not run: this team has no ${planned.plan.run} test command (.nurel/testing.json or team.test); run the tests you need with Bash`)
      const folder = store.records(`task-tests/${task.id}`)
      const passed = (await readRuns(folder, identity)).find((record) => record.status === "passed")
      if (passed) return reply(passed, { repeated: true, planned })
      // The slot comes before the running record, as in the gate: a restart while waiting
      // leaves no run whose outcome is unconfirmed.
      // Slots that stay full (other runs of half an hour or more) are no reason to retry: the coder
      // submits instead, and the merge gate runs the tests in its turn. A refusal here made coders
      // wait fifteen minutes, fail, and try again, turn after turn.
      if (machine) held.slot = await machine.acquire({ command: commandless ? "challenge" : identity.command, project: store.workspace, signal, long: !planned?.plan || planned.plan.run === "full",
        until: Math.min(task.deadlineAt, Date.now() + (await machine.settings()).waitMs), holdMs: task.deadlineAt - Date.now() + HOLD_GRACE_MS })
        .catch((error) => { if (error.code !== "NUREL_HEAVY_SLOTS_FULL") throw error; return { full: error.message.replace(/; try again or ask main$/, "") } })
      if (held.slot?.full) {
        const busyNote = held.slot.full
        held.slot = undefined
        return { status: "not-run", passed: false, commit: head.commit.slice(0, 10), ...(planned ? tierReport(planned) : {}),
          note: `${busyNote}. Do not run it again now: submit with workflow_review_request (or workflow_task_done). The merge gate runs these tests in its turn, so nothing is skipped.` }
      }
      const started = await store.withStoreLock(async () => {
        writable(await store.task(task.id), claim)
        const record = { ...identity, identityHash: recordDigest(identity), id: randomUUID().replaceAll("-", ""), status: "running", ...(planned ? { plan: planned.plan } : {}),
          writeEpoch: task.writeEpoch, ownerPID: process.pid, host: HOST, ...processMark(), startedAt: Date.now(), deadlineAt: task.deadlineAt }
        await folder.publish(`${record.id}.json`, record)
        return record
      })
      const finish = (status, data) => store.withStoreLock(async () => {
        const record = { ...started, status, ...data, finishedAt: Date.now() }
        await folder.write(`${started.id}.json`, record)
        await logTeam(store.directory, { type: "note", task: task.id, from: task.agent,
          detail: `workflow_task_test ${status} on ${head.commit.slice(0, 10)}${record.result ? ` in ${seconds(record.result)} s` : ""}` })
        return record
      })
      // A command that may still be running is journalled as unknown, never as a result.
      // The setup runs as it applies in this checkout (src/team-command.js runSetup).
      const launch = (line, deadline, data, command = run) => command({ directory: task.worktree, command: line, deadline, signal, env, allowEnv }).then(async (result) => {
        if (validCommandResult(result)) return result
        await finish("unknown", { ...data, detail: "Command runner returned no trustworthy completion evidence" })
        throw new Error("Not confirmed: the command's completion could not be verified")
      }, async (error) => {
        const missing = error.code === "NUREL_COMMAND_NOT_STARTED"
        await finish(missing ? "failed" : "unknown", { ...data, ...(missing ? { failureKind: "not-started", code: error.code } : {}),
          detail: error.message.slice(0, 2000), processGroupPID: error.processGroupPID ?? null })
        throw error
      })
      const setup = task.snapshot.team.setup
      const setupResult = setup === null ? null : await launch(setup, Math.min(task.deadlineAt, Date.now() + task.snapshot.bounds.setupTimeoutMs), {}, (input) => runSetup(run, input))
      if (setupResult && !setupResult.passed) return reply(await finish("failed", { setupResult }), { planned })
      // The coder's next task may reuse this checkout's cache as this setup left it (src/team-warm.js).
      if (setupResult) await noteSetupRun(store, task).catch(() => undefined)
      const result = commandless ? undefined : await launch(identity.command, task.deadlineAt, { setupResult })
      // The challenge runs once the tests passed (or there were none), on the same committed worktree.
      const checked = challenge && (result?.passed ?? true) ? await challenge.runChallenge({ store, task, directory: task.worktree, tree: head.tree, base: await readTaskBase(store, task),
        run, deadline: task.deadlineAt, signal, env, allowEnv, registry }).catch(async (error) => {
        await finish("unknown", { setupResult, ...result ? { result } : {}, detail: `the challenge could not finish: ${error.message}`.slice(0, 2000) })
        throw error
      }) : undefined
      const evidence = { setupResult, ...result ? { result } : {}, ...checked ? { challenge: checked } : {} }
      // Setup or tests that changed the checkout ran on something other than the commit. Ignored
      // output they left (a build folder, coverage, a cache) leaves the commit as it was: it is
      // removed, so the worktree is again its commit and artifacts, and the result counts.
      const after = await committedHead(store.workspace, task, { ran: true }).then((current) => ({ current }), (error) => ({ error }))
      if (after.error || after.current.commit !== head.commit || after.current.tree !== head.tree)
        return reply(await finish("invalidated", { ...evidence, detail: (after.error?.message ?? "the worktree moved to another commit while the command ran; call workflow_task_test again on the commit you submit.").slice(0, 2000) }), { planned })
      const failedChallenge = checked && challengeFailed(checked)
      return reply(await finish((result?.passed ?? true) && !failedChallenge ? "passed" : "failed", { ...evidence, ...failedChallenge && (result?.passed ?? true) ? { failureKind: "challenge" } : {}, verifiedAfter: true }), { planned })
    } finally {
      await held.slot?.release().catch(() => undefined)
    }
  }
}

// The advisory motion check (src/team-task-motion.js, design/motion-evidence.md §13) follows a run
// whose tests ran on the verified commit, or that had nothing to run or had already passed there,
// when the project names a motion spec (.nurel/testing.json motion). It reports beside the tests and
// decides nothing: the run's record and the gate's reuse of a pass stay as they were. A check that
// cannot run says why in its section; the tests' result always comes back.
async function withMotion(store, claim, result, { machine, env, signal }) {
  const ran = result.status === "passed" || result.status === "skipped" || (result.status === "failed" && typeof result.seconds?.test === "number")
  if (!ran) return result
  const named = { pointer: undefined }
  const check = async () => {
    const task = writable(await store.task(claim.taskID), claim)
    // The task's own testing.json names its spec, as a review's candidate does (src/test-tiers.js motionPointer).
    const found = await motionPointer(store.workspace, { checkout: task.worktree })
    if (found.error) return { advisory: "Advisory: the motion check does not block the merge yet.", spec: null, status: "invalid-spec", errors: [found.error],
      note: "Advisory: .nurel/testing.json in your commit cannot be read, so no motion scenario ran. Fix it, commit, then call workflow_task_test again." }
    named.pointer = found.pointer
    if (!found.pointer) return undefined
    const head = await committedHead(store.workspace, task)
    const { taskMotion } = await import("./team-task-motion.js")
    return taskMotion({ store, task, pointer: found.pointer, machine, env, signal,
      verify: () => committedHead(store.workspace, task, { ran: true }).then((after) => after.commit === head.commit && after.tree === head.tree ? undefined
        : "the worktree moved to another commit while the motion check ran", (error) => error.message) })
  }
  const motion = await check().catch(async (error) => {
    if (signal?.aborted) throw error
    // A failure before the pointer was known reports only for a project that names a spec.
    const pointer = named.pointer === undefined ? (await readSettings(store.workspace).catch(() => undefined))?.motion : named.pointer
    if (!pointer) return undefined
    const why = `the motion check could not run: ${error.message.replace(/^Not run: /, "").slice(0, 1000)}`
    return { advisory: "Advisory: the motion check does not block the merge yet.", spec: pointer, status: "unknown", gap: why,
      note: `Advisory: ${why}. Fix that, then call workflow_task_test again for the motion verdicts.` }
  })
  return motion ? { ...result, motion } : result
}

// plan: the tier plan the run follows, whose command replaces the team test command. A challenged
// task's runs are also bound to its frozen challenge (policy digest) and the driver's version.
export function taskTestIdentity(task, head, plan) {
  const setup = task.snapshot.team.setup
  const command = plan ? plan.command : task.snapshot.team.test
  const challenge = task.snapshot.team.challenge
  return { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest, directory: task.worktree, commit: head.commit, tree: head.tree,
    artifacts: task.snapshot.team.artifacts ?? [], setup, setupHash: recordDigest(setup), command, commandHash: recordDigest(command),
    ...challenge ? { challengePolicy: { digest: recordDigest(challenge), driver: CHALLENGE_DRIVER } } : {} }
}

/**
 * Whether a challenge record blocks: a disagreement, a formulation conflict, an invalid or missing
 * manifest, or a required row left short that main did not waive for this candidate.
 */
export function challengeFailed(challenge) {
  return ["disagreed", "formulation-conflict", "invalid", "missing"].includes(challenge.verdict)
    || challenge.rows.some((row, index) => row.required && row.gap && !challenge.waived?.some((waiver) => waiver.row === index))
}

/** Whether a challenge record is complete evidence another run may reuse: agreed, with no row left short. */
export function challengeComplete(challenge) {
  return Boolean(challenge) && challenge.verdict === "agreed" && !challenge.rows.some((row) => row.gap) && !challenge.waived
}

/** A stored challenge record's shape, bound to the task's frozen policy digest. */
export function validChallenge(challenge, digest) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0
  return Boolean(challenge) && typeof challenge === "object" && challenge.policy === digest && Number.isSafeInteger(challenge.driver)
    && CHALLENGE_VERDICTS.includes(challenge.verdict) && Array.isArray(challenge.rows) && challenge.rows.length <= 512
    && challenge.rows.every((row) => row && typeof row.subject === "string" && CHALLENGE_GROUPS.includes(row.group) && typeof row.oracle === "string" && typeof row.required === "boolean"
      && count(row.planned) && count(row.compared) && count(row.agreed) && row.agreed <= row.compared && (row.gap === undefined || typeof row.gap === "string"))
    && Array.isArray(challenge.subjects) && challenge.subjects.every((entry) => typeof entry?.subject === "string" && CHALLENGE_VERDICTS.includes(entry.verdict))
    && (challenge.waived === undefined || challenge.verdict === "incomplete" && Array.isArray(challenge.waived) && challenge.waived.every((waiver) => waiver?.by === "main"
      && typeof waiver.reason === "string" && Boolean(waiver.reason.trim()) && typeof waiver.candidate === "string" && challenge.rows[waiver.row]?.required === true && Boolean(challenge.rows[waiver.row].gap)))
}

// The same evidence rules as the gate's own check records (validateReviewCheck): every identity
// field equal and hashed, and a pass only with verified foreground completion of both commands
// and the checkout re-verified afterwards.
// A challenged task's run without a command (a T0 skip, or no test command) ran only its challenge.
export function validTaskTest(record, identity) {
  if (!record || record.identityHash !== recordDigest(identity) || recordDigest(Object.fromEntries(Object.keys(identity).map((key) => [key, record[key]]))) !== recordDigest(identity)
    || !/^[a-f0-9]{32}$/.test(record.id ?? "") || !STATUSES.includes(record.status)
    || !Number.isSafeInteger(record.startedAt) || !Number.isSafeInteger(record.deadlineAt)) return false
  const challenged = identity.challengePolicy !== undefined
  const commandless = challenged && (typeof identity.command !== "string" || !identity.command.trim())
  if (record.challenge !== undefined && (!challenged || !validChallenge(record.challenge, identity.challengePolicy.digest))) return false
  if (record.status === "passed") return (commandless ? record.result === undefined : validCommandResult(record.result) && record.result.passed) && record.verifiedAfter === true
    && Number.isSafeInteger(record.finishedAt) && record.finishedAt >= record.startedAt
    && (identity.setup === null ? record.setupResult === null : validCommandResult(record.setupResult) && record.setupResult.passed)
    && (!challenged || record.challenge !== undefined && !challengeFailed(record.challenge))
  if (record.status === "failed") return validCommandResult(record.result) && !record.result.passed && record.verifiedAfter === true
    || record.failureKind === "challenge" && record.challenge !== undefined && challengeFailed(record.challenge) && record.verifiedAfter === true
      && (commandless ? record.result === undefined : validCommandResult(record.result) && record.result.passed)
    || record.result === undefined && (validCommandResult(record.setupResult) && !record.setupResult.passed
      || record.failureKind === "not-started" && record.code === "NUREL_COMMAND_NOT_STARTED")
  return true
}

// Advisory only. A review sees what actually ran on the submitted tree,
// never command output or a replacement for the gate's own reuse decision.
export async function reviewTestNote(store, task, candidate) {
  if (!candidate?.writerCommit || !candidate.tree) return
  const folder = store.records(`task-tests/${task.id}`)
  const head = { commit: candidate.writerCommit, tree: candidate.tree }
  const testing = task.snapshot.team.testing
  const runs = await Promise.all((await folder.list({ namesOnly: true })).map(async name => {
    const run = await folder.read(name)
    if (run?.commit !== head.commit || run.tree !== head.tree || name !== `${run.id}.json` || !run.verifiedAfter || !run.result
      || !["passed", "failed"].includes(run.status) || !(testing ? validPlan(testing, run.plan) : !run.plan)) return
    if (validTaskTest(run, taskTestIdentity(task, head, run.plan))) return run
  }))
  const matched = runs.filter(Boolean).sort((a, b) => b.startedAt - a.startedAt)
  if (!matched.length) return
  const latest = matched[0]
  const status = latest.failureKind === "challenge" ? "passed but challenge failed" : latest.result.timedOut ? "timed out" : latest.result.aborted ? "aborted" : latest.status
  const mixed = matched.some(run => run.commandHash === latest.commandHash && run.status !== latest.status)
  return `Recorded workflow_task_test on this exact tree (${head.commit.slice(0, 10)}): ${latest.plan?.run ?? "configured command"} ${status}.${mixed ? " Outcomes varied across runs." : ""} Check what it covers. This is not merge approval.`
}

// The newest passing coder run on this candidate's exact writer commit and tree, under the
// task's frozen setup and test commands and artifact allowance. A run on another tree (after a
// rebase, say), a failure or a damaged record is never reused, and neither is a pass with a failed
// run of its test on the same identity: run again until it passed, it may be flaky, which the gate's
// own run and its retry-and-notice rule find out.
export async function reusableTaskTest(store, task, candidate, plan) {
  if (typeof (plan ? plan.command : task.snapshot.team.test) !== "string") return
  const runs = await readRuns(store.records(`task-tests/${task.id}`), taskTestIdentity(task, { commit: candidate?.writerCommit, tree: candidate?.tree }, plan))
  if (runs.some((record) => record.status === "failed" && (record.result !== undefined || record.failureKind === "challenge"))) return
  const passed = runs.find((record) => record.status === "passed")
  // The candidate's writer commit must really have that tree in Git.
  if (!passed || await runGit(store.workspace, ["rev-parse", "--verify", "--quiet", `${candidate.writerCommit}^{tree}`]).then(text, () => undefined) !== candidate.tree) return
  return passed
}

// A gate pass that reused a coder run must still name that exact passing run and its result.
export async function verifyReusedTest(store, task, check) {
  const run = await store.records(`task-tests/${task.id}`).read(`${check.reused.runID}.json`)
  if (!validTaskTest(run, taskTestIdentity(task, check.reused, check.plan)) || run.status !== "passed" || run.id !== check.reused.runID
    || recordDigest(run) !== check.reused.runHash || recordDigest(run.result) !== recordDigest(check.result) || recordDigest(run.challenge ?? null) !== recordDigest(check.challenge ?? null)) throw new Error("Reused test evidence no longer matches its coder run")
}

// An unreadable folder or record is never evidence: the gate then runs the tests itself.
async function readRuns(folder, identity) {
  const records = await Promise.all((await folder.list({ namesOnly: true }).catch(() => []))
    .map((name) => folder.read(name).then((record) => name === `${record?.id}.json` ? record : undefined, () => undefined)))
  return records.filter((record) => validTaskTest(record, identity)).sort((left, right) => right.startedAt - left.startedAt)
}

function writable(task, claim) {
  if (!["running", "fixing"].includes(task.state) || (claim.writeEpoch ?? 0) !== task.writeEpoch || Date.now() >= task.deadlineAt)
    throw new Error("Not run: the task is no longer accepting work in this write epoch")
  return task
}

const checkoutGit = (directory, args) => runGit(directory, ["-c", "core.checkStat=default", "-c", "core.trustctime=true", "-c", "core.ignoreStat=false",
  "-c", "core.fileMode=true", "-c", "core.excludesFile=/dev/null", ...args])
const STATUS = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"]

// The worktree as the gate's fresh checkout of its commit would be: HEAD's tree in the index and
// on disk, and nothing else except the frozen setup artifacts (team.worktreeArtifacts). Output the
// commit's own .gitignore ignores (a build folder, coverage, a cache) is not in that checkout
// either, but changes nothing the commit holds: it is removed before a run as after one, as cleanup
// removes it (src/team-artifacts.js ignoredOutput), so a build the coder left never refuses a run
// and one the run made never voids it. A tracked change or a new file Git does not ignore would be
// missing from that checkout too: it refuses, named, before anything is removed.
// ran: the commands have run, so such a change is theirs.
async function committedHead(workspace, task, { ran = false, preview = false } = {}) {
  const head = await verifyTaskWorktree(workspace, task)
  const artifacts = task.snapshot.team.artifacts ?? []
  const git = (args) => checkoutGit(task.worktree, args)
  const differs = (entries) => new Error(`Not run: your worktree differs from its last commit (${described(entries)}). The gate tests a fresh checkout of the commit: commit what belongs to the change with workflow_task_commit and delete the rest (only output the commit's own .gitignore ignores is cleared for you), then call workflow_task_test again.`)
  const listed = fields(await git(STATUS))
  const changed = listed.filter((entry) => !["??", "!!"].includes(entry.slice(0, 2)) || entry.startsWith("??") && !matchesArtifact(entry.slice(3), artifacts))
  if (changed.length) throw ran ? new Error(`the command changed what the commit holds (${described(changed)}), so the result does not stand for it. Output the project's .gitignore ignores, such as node_modules, dist, coverage or a cache, never voids a run; a changed tracked file or a new file it does not ignore does, since the gate's fresh checkout of the commit would not have it. Commit what belongs to the change with workflow_task_commit, add generated files to .gitignore or delete them, then call workflow_task_test again.`)
    : differs(changed)
  // Previews are advisory. Keep local dependencies and cached builds intact.
  const status = preview ? listed.filter((entry) => !entry.startsWith("!!")) : (await clearIgnoredOutput(task.worktree, listed, artifacts)).length ? fields(await git(STATUS)) : listed
  const tracked = fields(await git(["ls-files", "-v", "-z"]))
  // What is left beside the artifacts is ignored by a rule the commit does not hold (.git/info/exclude,
  // a .gitignore nobody committed) or has a name Git quotes; either stays for the coder to delete.
  const extra = status.filter((entry) => !["??", "!!"].includes(entry.slice(0, 2)) || !matchesArtifact(entry.slice(3), artifacts))
  if (extra.length) throw differs(extra)
  if (tracked.some((entry) => /^[a-zS] /.test(entry)) || text(await git(["write-tree"])) !== head.tree)
    throw new Error("Not run: Git's index hides or differs from the commit; commit with workflow_task_commit, then call workflow_task_test again.")
  if (tracked.some((entry) => matchesArtifact(entry.slice(2), artifacts))) throw new Error("Not run: the team's worktree artifact allowance overlaps tracked files; ask main to narrow team.worktreeArtifacts")
  await verifyArtifactPaths(task.worktree, status.map((entry) => entry.slice(3)), artifacts,
    { tracked: tracked.map((entry) => entry.slice(2)), deadlineAt: Math.min(Date.now() + 30000, task.deadlineAt) })
  if (!await checkoutMatchesTree(task.worktree, head.tree)) throw new Error("Not run: your files differ from the commit; commit with workflow_task_commit, then call workflow_task_test again.")
  return head
}

// A preview owns the same exclusive claim as a test but cannot publish a gate result.
async function previewTask({ store, task, claim, check, machine, env, registry, signal, args, context }) {
  const { pagePath, serveCheckout } = await import("./serve-checkout.js")
  const { gameplayFocus } = await import("./review-angles.js")
  const page = pagePath(args.path)
  const { resolveServe } = await import("./test-tiers.js")
  const { judgeCommand } = await import("./production-guard.js")
  const { localURL } = await import("./app-view.js")
  const { shootApp } = await import("./app-shot.js")
  const { recordShot, shotTask } = await import("./screenshots.js")
  const workspace = store.workspace
  const directory = task.worktree
  const head = await committedHead(workspace, task, { preview: true })
  const serve = await resolveServe(workspace, { checkout: directory, env })
  if (serve.refusal) throw new Error(serve.refusal)
  if (!serve.command && !serve.staticIndex || serve.listener === "any") throw new Error("Preview needs a root index.html with inline assets or directly linked sibling scripts, styles and images or a foreground serve command listening on its own port. Ask main to check the project serve setting.")
  const verify = async () => {
    signal?.throwIfAborted()
    writable(await store.task(task.id), claim)
    const after = await committedHead(workspace, task, { preview: true, ran: true })
    if (after.commit !== head.commit || after.tree !== head.tree) throw new Error("The task commit changed during preview. Check the latest commit again.")
  }
  const deadline = Math.min(task.deadlineAt, Date.now() + 180000)
  const ready = async () => {
    await verify()
    const current = await resolveServe(workspace, { checkout: directory, env })
    if (current.refusal || current.staticIndex !== serve.staticIndex || current.command !== serve.command || current.port !== serve.port || current.listener !== serve.listener)
      throw new Error("Serve settings changed while waiting for a preview. Check them again.")
    if (serve.staticIndex) return
    await check(task, SHELL_TOOL, { command: serve.command })
    const judged = await judgeCommand({ workspace, registry, command: serve.command, cwd: directory, worktree: directory })
    if (judged.risk.level === "production") throw new Error(`Preview refused. ${judged.risk.reason}`)
  }
  const focus = args.actions?.some((step) => step.type !== "wait") && gameplayFocus(task)
  const served = await serveCheckout({ machine, workspace, directory, serve, deadline, signal, env, ready, advice: "or report the preview gap to main" },
    (origin) => shootApp({ workspace, registry, checkout: directory, context, url: localURL(new URL(page, origin).href), deadline,
      args: focus ? { ...args, question: [args.question, focus].filter(Boolean).join(" ") } : args }))
  if (served.error) throw served.error
  await verify()
  const shot = served.value
  const owner = await shotTask(workspace, { sessionID: task.sessionID, directory, taskID: task.id })
  const recorded = await recordShot(workspace, shot.id, { source: "preview", ...owner, agent: task.agent, session: task.sessionID, message: context.messageID,
    call: context.callID, candidate: head, serve: served.serve, ...shot.fields, ...served.warning ? { warning: served.warning } : {} })
  const { previewProgress } = await import("./preview-progress.js")
  const guidance = await previewProgress(store, task, args, head, shot).catch(() => ({
    recovery: "Automatic preview tracking unavailable. If this defect recurs, send the shot ID and a measured reproduction to Main.",
  }))
  return { status: "preview", commit: head.commit, shot: shot.id, images: recorded.images, ...guidance, ...shot.result, ...served.warning ? { warning: served.warning } : {} }
}

// What the coder reads back: the outcome, how long each command took, the failing tests the
// output names and its last lines.
// describe: the challenge kernel's challengeReport, for a challenged task's record.
function report(record, { repeated = false, planned, describe } = {}) {
  const shown = record.challenge && describe ? describe(record.challenge) : undefined
  const result = record.result ?? record.setupResult
  const output = result ? `${result.stdout}\n${result.stderr}`.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "") : record.detail ?? ""
  const passed = record.status === "passed"
  const commit = record.commit.slice(0, 10)
  const note = passed ? `${repeated ? "Already passed on this exact commit; not run again." : `Passed on ${commit}.`} The merge gate reuses this pass for this exact commit: submit it now without further changes.`
    : record.status === "invalidated" ? `Not counted: ${(record.detail ?? "the worktree changed while the command ran; call workflow_task_test again.").replace(/^Not run: /, "")}`
      : record.result === undefined && record.setupResult ? "The setup command (the project's .nurel/testing.json setup, else team.worktreeSetup) failed in your worktree before the tests ran; see its output."
        : `Failed on ${commit}. Fix it, running only the failing tests while you iterate, then commit and call workflow_task_test again.`
  return { status: record.status, passed, commit, ...(repeated ? { repeated } : {}), ...(planned ? tierReport(planned) : {}),
    seconds: { setup: seconds(record.setupResult), test: seconds(record.result) },
    ...(passed ? {} : { failing: failingTests(output) }),
    output: output.split(/\r?\n/).filter((line) => line.trim()).slice(passed ? -5 : -40).join("\n").slice(-4000), ...shown ? { challenge: shown } : {},
    note: record.failureKind === "challenge" ? `The tests passed, but the challenge ${record.challenge.verdict === "incomplete" ? "left required rows short" : `found ${record.challenge.verdict}`}: see challenge. ${shown.note}` : note }
}

// The tier, what ran and, when the diff looks riskier than the tier, how to push back.
function tierReport(planned) {
  const plan = planned.plan
  const riskier = TIERS.indexOf(planned.diff.tier) > TIERS.indexOf(plan.tier)
  return { tier: plan.tier, level: plan.level, ran: plan.run, ...(plan.command ? { command: plan.command.slice(0, 500) } : {}),
    ...(riskier ? { tierHint: `This diff looks ${planned.diff.tier} (${planned.diff.reasons.join("; ")}) but the task is ${plan.tier}${plan.level !== plan.tier ? `, so the gate runs ${plan.level}` : ""}. If the tier is wrong, ask main with workflow_task_tier_request; main decides.` } : {}) }
}

const seconds = (result) => result ? Math.round(result.elapsedMs / 100) / 10 : null

// Failing test names in common runner output: TAP and node --test, Jest and Vitest, pytest, Go, Cargo.
const FAILURES = [/^\s*not ok \d+ - (.+?)(?:\s+#.*)?$/, /^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/, /^\s*[✕×] (.+?)(?: \(?[\d.]+ ?m?s\)?)?$/,
  /^\s*FAIL\s+(\S.*)$/, /^FAILED (\S+)/, /^\s*--- FAIL: (\S+)/, /^test (\S+) \.\.\. FAILED$/]

function failingTests(output) {
  const names = output.split(/\r?\n/).flatMap((line) => FAILURES.map((pattern) => pattern.exec(line)?.[1]).filter(Boolean).slice(0, 1))
  return [...new Set(names.map((name) => name.trim().slice(0, 200)).filter((name) => !/^failing tests:?$/.test(name)))].slice(0, 20)
}
