import { findBrowser, localURL } from "./app-view.js"
import { judgeTrace, planMotion } from "./motion.js"
import { runMotion } from "./motion-run.js"
import { serveCheckout } from "./serve-checkout.js"
import { logTeam } from "./team-log.js"
import { MOTION_SPEC_BYTES, readMotionSpec, resolveServe } from "./test-tiers.js"

// The coder's advisory motion check (design/motion-evidence.md §13): after workflow_task_test's own
// tests, the project's motion spec (.nurel/testing.json motion, read from the coder's commit) runs
// scenario by scenario on the coder's exact worktree, served by the project's serve command as a
// reviewer's view serves a candidate. Numbers only: the collector (src/motion-run.js) takes no
// screenshot and nothing here calls a model. The kernel (src/motion.js) judges each trace. It is
// advisory in slice 1: it blocks no merge, and an unknown never satisfies a required criterion.

// The whole check's time after the serve command listens, within the task's deadline.
const MOTION_MS = 180000
const ADVISORY = "Advisory: the motion check does not block the merge yet."
const CODER_ADVICE = "and run the motion check again with workflow_task_test"
// What to do about each reason an expectation stayed unknown.
const FIXES = {
  precision: "its samples were further apart than its maxGap: expose the owned clock (pause, step(ms), render, resume) so every tick is sampled",
  gap: "the page stalled between samples",
  truncated: "the run ended before its window closed: check that the page keeps running, or shorten the scenario",
  budget: "the run ran out of its time or sample budget before its window closed: shorten the scenario",
  "not-applied": "its step never applied: set(name, value) is missing or threw, or the step's echo never showed",
  missing: "state() did not report this signal",
  null: "state() reported null (unknown) for this signal",
  type: "state() reported the wrong type for this signal (a number for a number signal, true or false for a boolean one)",
  "non-finite": "state() reported NaN or Infinity for this signal",
  threw: "state() threw",
  "too-large": "state() returned more than 4 KB of JSON",
  clock: "the sample times did not move forward",
  empty: "no sample fell in its window",
  unobserved: "record enough consecutive samples to establish the baseline or rate",
  "ambiguous-wrap": "a half-turn has no unique signed direction. Reduce stepMs or report an unwrapped angle",
  perturbed: "the run was perturbed: run it again",
}

/**
 * Runs the check on task's worktree, whose commit the caller verified: pointer is the repo path of
 * the motion spec; verify() resolves undefined while the worktree still holds that commit, else why
 * not, once the serve command has stopped. Resolves the motion section of the workflow_task_test
 * result: { advisory, spec, status, ... } where status is pass, fail, unknown, observed (a scenario
 * without expectations), setup-gap (no browser, serve command, subject or spec file), invalid-spec
 * or invalidated (the serve command changed the commit's files). Aborts with signal.
 */
export async function taskMotion({ store, task, pointer, machine, env = process.env, signal, verify }) {
  const read = forCoder(await readMotionSpec(pointer, { checkout: task.worktree }))
  if (read.gap) return gap(pointer, read.gap, read.fix)
  if (read.errors) return { advisory: ADVISORY, spec: pointer, status: "invalid-spec", errors: read.errors,
    note: `The motion spec ${pointer} is invalid, so no scenario ran. Fix each error, commit, then call workflow_task_test again.` }
  const serve = await resolveServe(store.workspace, { checkout: task.worktree, env })
  if (serve.refusal) return gap(pointer, serve.refusal, "Tell main, which asks the user to allow them.")
  if (!serve.command && !serve.staticIndex) return gap(pointer, `this project has no serve command${serve.source ? ` (it is turned off in ${serve.source})` : ""}`,
    "Ask main to set serve in .nurel/testing.json to a command that serves the app on $PORT.")
  const browser = await findBrowser(env)
  if (!browser) return gap(pointer, "no Chrome or Chromium on this machine", "Tell main; the user can run nurelcode plugin add browser.")
  const spec = read.spec
  const plans = Object.keys(spec.scenarios).map((name) => ({ name, planned: planMotion(spec, { scenario: name }) }))
  const deadline = Math.min(task.deadlineAt, Date.now() + MOTION_MS + 90000)
  const served = await serveCheckout({ machine, workspace: store.workspace, directory: task.worktree, serve, deadline, signal, env, advice: CODER_ADVICE }, async (origin) => {
    const until = Math.min(deadline, Date.now() + MOTION_MS)
    const runs = []
    // One page, one scenario, one browser at a time: each scenario is its own fresh page load.
    for (const item of plans) {
      signal?.throwIfAborted()
      const late = Date.now() >= until - 5000
      runs.push(!item.planned.ok ? { name: item.name, errors: item.planned.errors }
        : late ? { name: item.name, skipped: `the motion check's ${MOTION_MS / 60000}-minute budget ran out before this scenario` }
          : { name: item.name, plan: item.planned.plan, run: await runMotion({ url: localURL(new URL("/", origin).href), plan: item.planned.plan, web: spec.web, browser, deadline: until, signal }) })
    }
    return runs
  })
  signal?.throwIfAborted()
  const moved = await verify()
  if (moved) return { advisory: ADVISORY, spec: pointer, status: "invalidated", detail: moved.slice(0, 2000),
    note: "Not counted: the serve command changed what your commit holds while the motion check ran. Make the app write only ignored files when it is served, commit, then call workflow_task_test again." }
  if (served.error) return gap(pointer, served.error.message.slice(0, 1500), "Fix how the app is served or loads, commit, then call workflow_task_test again.")
  const section = judged(pointer, spec, served.value, served.warning)
  await logTeam(store.directory, { type: "note", task: task.id, from: task.agent,
    detail: `workflow_task_test motion check (advisory) ${section.status}${section.failing?.length ? `: failing ${section.failing.join(", ")}` : ""}` }).catch(() => undefined)
  return section
}

// The scenarios' verdicts for the coder: each expectation's result with its reason and fix, each
// criterion met only when every expectation of the spec citing it passed, and what to do next. An
// expectation whose scenario never ran has no verdict: it is unknown (setup-gap, or not-run when its
// scenario was not planned or ran out of time), never left out of its criterion.
function judged(pointer, spec, runs, warning) {
  const scenarios = runs.map((item) => {
    if (item.errors) return { name: item.name, status: "unknown", gap: `not planned: ${item.errors.join("; ").slice(0, 500)}`, verdicts: [] }
    if (item.skipped) return { name: item.name, status: "unknown", gap: item.skipped, verdicts: [] }
    const run = item.run
    if (run.gap) return { name: item.name, status: "setup-gap", gap: run.gap, verdicts: [], ...pageReport(run.report) }
    const judgement = judgeTrace(item.plan, run.attempts[0].trace)
    const verdicts = judgement.ok ? judgement.verdicts.map((verdict) => shown(verdict, item.name)) : []
    return { name: item.name, mode: run.mode, samples: judgement.ok ? judgement.samples : 0, status: overall(verdicts, judgement.ok),
      verdicts, ...(run.problems.length || !judgement.ok ? { problems: [...judgement.ok ? [] : [judgement.reason], ...run.problems].slice(0, 6) } : {}), ...pageReport(run.report) }
  })
  const returned = scenarios.flatMap((scenario) => scenario.verdicts)
  const unrun = spec.expectations.filter((expectation) => !returned.some((verdict) => verdict.id === expectation.id)).map((expectation) => {
    const reason = scenarios.find((scenario) => scenario.name === expectation.scenario)?.status === "setup-gap" ? "setup-gap" : "not-run"
    return { id: expectation.id, scenario: expectation.scenario, kind: expectation.kind, result: "unknown", reason, ...expectation.criterion ? { criterion: expectation.criterion } : {},
      line: `${expectation.id} (${expectation.kind}) unknown (${reason}): its scenario ${expectation.scenario} did not run` }
  })
  const verdicts = [...returned, ...unrun]
  const gaps = scenarios.filter((scenario) => scenario.gap)
  const failing = verdicts.filter((verdict) => verdict.result === "fail").map((verdict) => verdict.id)
  const unknown = verdicts.filter((verdict) => verdict.result === "unknown").map((verdict) => verdict.id)
  const status = failing.length ? "fail" : gaps.some((scenario) => scenario.status === "setup-gap") ? "setup-gap" : unknown.length || gaps.length ? "unknown" : verdicts.length ? "pass" : "observed"
  const criteria = [...new Set(verdicts.flatMap((verdict) => verdict.criterion ? [verdict.criterion] : []))].map((id) => {
    const own = verdicts.filter((verdict) => verdict.criterion === id)
    const open = own.filter((verdict) => verdict.result !== "pass")
    return { id, met: !open.length, ...open.length ? { open: open.map((verdict) => `${verdict.id} ${verdict.result}${verdict.reason ? ` (${verdict.reason})` : ""}`) } : {} }
  })
  return { advisory: ADVISORY, spec: pointer, status, scenarios, ...failing.length ? { failing } : {}, ...unknown.length ? { unknown } : {}, ...criteria.length ? { criteria } : {},
    ...warning ? { warning } : {}, note: next(status, { failing, unknown, gaps }) }
}

// One verdict as the coder reads it: the result, why, when and the fix for an unknown.
function shown(verdict, scenario) {
  const at = typeof verdict.atMs === "number" ? ` at ${Math.round(verdict.atMs)} ms` : ""
  const value = typeof verdict.value === "number" || typeof verdict.value === "boolean" ? `, value ${verdict.value}` : ""
  const pair = verdict.witness?.pair
  const timing = pair ? ` per second from ${pair.from.value} at ${pair.from.atMs} ms to ${pair.to.value} at ${pair.to.atMs} ms`
    : verdict.kind === "sequence" && verdict.detail ? `, first true samples (ms) ${verdict.detail.first}=${verdict.detail.firstMs ?? "absent"}, ${verdict.detail.signal}=${verdict.detail.signalMs ?? "absent"}` : ""
  const precision = verdict.precision.achievedMaxGapMs === null ? "" : `; samples at most ${Math.round(verdict.precision.achievedMaxGapMs * 10) / 10} ms apart, ${verdict.precision.requiredMaxGapMs} ms required`
  return { id: verdict.id, scenario, kind: verdict.kind, result: verdict.result, ...verdict.reason ? { reason: verdict.reason } : {}, ...verdict.criterion ? { criterion: verdict.criterion } : {},
    line: `${verdict.id} (${verdict.kind}) ${verdict.result}${verdict.reason ? ` (${verdict.reason})` : ""}${at}${value}${timing}${precision}`,
    ...verdict.result === "unknown" && FIXES[verdict.reason] ? { fix: FIXES[verdict.reason] } : {} }
}

function overall(verdicts, judgedOK) {
  if (verdicts.some((verdict) => verdict.result === "fail")) return "fail"
  if (!judgedOK || verdicts.some((verdict) => verdict.result === "unknown")) return "unknown"
  return verdicts.length ? "pass" : "observed"
}

function next(status, { failing, unknown, gaps }) {
  const pictures = "Numbers come first: ask for screenshots only for what the numbers cannot show, and higher-fidelity captures only when the user asks."
  if (status === "pass") return `${ADVISORY} Every expectation passed on the whole recorded trace. ${pictures}`
  if (status === "observed") return `${ADVISORY} The scenarios ran but the spec has no expectations for them: add expectations written from the task's criteria.`
  if (status === "setup-gap") return `${ADVISORY} A scenario could not run: ${gaps.map((scenario) => `${scenario.name}: ${scenario.gap}`).join("; ").slice(0, 800)}. Expose the subject the spec's web.subject names (window.__motion with state(), a flat object of the declared signals: numbers and booleans, null when unknown; for exact ticks also pause, step(ms), render and resume), commit, then call workflow_task_test again.`
  const open = [...failing.length ? [`failing: ${failing.join(", ")}`] : [], ...unknown.length ? [`unknown: ${unknown.join(", ")}`] : [], ...gaps.length ? [`not run: ${gaps.map((scenario) => scenario.name).join(", ")}`] : []]
  return `${ADVISORY} ${open.join("; ")}. An unknown is no pass; each one's fix says why it stayed unknown. Fix them together in one commit, then call workflow_task_test again. Change an expectation only when the task's criteria say so; the reviewer sees every removed or weakened one.`
}

function gap(pointer, why, fix) {
  return { advisory: ADVISORY, spec: pointer, status: "setup-gap", gap: why, note: `${ADVISORY} The motion check did not run: ${why}. ${fix}` }
}

function pageReport(report) {
  const errors = [...report?.pageErrors ?? [], ...report?.consoleErrors ?? []].slice(0, 3)
  return errors.length ? { pageErrors: errors } : {}
}

// The spec as the commit holds it (src/test-tiers.js readMotionSpec's result for the worktree), as
// the coder reads it: { spec }, { errors } or { gap, fix }.
function forCoder(read) {
  const pointer = read.file
  if (read.status === "ok") return { spec: read.spec }
  if (read.status === "absent") return { gap: `the motion spec ${pointer} (.nurel/testing.json motion) is not in your commit`,
    fix: `Write it from the task's criteria (signals, scenarios and expectations, as you would write tests, never from what the code happens to do), include ${pointer} in your task's paths, commit, then call workflow_task_test again.` }
  if (read.status === "outside") return { gap: `the motion spec ${pointer} leads out of your checkout`, fix: "Make it a regular file in the repository." }
  if (read.status === "not-a-file" || read.status === "too-large") return { gap: `the motion spec ${pointer} is not a regular file of at most ${MOTION_SPEC_BYTES / 1024} KB`, fix: "Make it a small JSON file." }
  if (read.status === "not-json") return { errors: [`${pointer} is not valid JSON: ${read.detail.slice(0, 300)}`] }
  return { errors: read.errors.slice(0, 20) }
}
