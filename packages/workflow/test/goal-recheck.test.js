import { test } from "node:test"
import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { applyCriterionChange, assessGoal, goalSnapshot, goalSummary, loadGoal, recordEvidence, setUserGoal } from "../src/goal.js"
import { focusLine, goalFocus, goalLink, taskGoalRefusal } from "../src/goal-focus.js"
import { recheckGoal, recheckNotice } from "../src/goal-recheck.js"
import { notifyRecheck } from "../src/team-reminders.js"
import { readInbox } from "../src/team-mail.js"
import { teamStore } from "../src/team-store.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { removeLast } from "./fixtures/remove-last.js"

// The shape of a site project that never finished: every main criterion had passing evidence, each
// merged task changed files those passes had read, so they went stale, and a stale criterion took a
// new task, whose merge made more of them stale. Here a stale criterion takes no task: NurelCode re-runs
// its recorded checks itself, a pass makes it met, a failure failing, and the goal is done once the
// re-checks settle. The real goal ledger, team store and shell; no mocks.

const node = JSON.stringify(process.execPath)
// A check that passes unless the file it reads says "broken".
const CHECK = "const fs = require('fs'); process.exit(fs.readFileSync(process.argv[2], 'utf8').includes('broken') ? 1 : 0)\n"

async function siteProject(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-recheck-")))
  removeLast(t, workspace)
  await mkdir(path.join(workspace, "src", "pages"), { recursive: true })
  await mkdir(path.join(workspace, "tools"), { recursive: true })
  await writeFile(path.join(workspace, "tools", "check.cjs"), CHECK)
  await writeFile(path.join(workspace, "src", "pages", "index.html"), "<h1>Home</h1>\n")
  await writeFile(path.join(workspace, "src", "pages", "work.html"), "<h1>Work</h1>\n")
  await writeFile(path.join(workspace, "src", "pages", "contact.html"), "<h1>Contact</h1>\n")
  await setUserGoal(workspace, "A personal site that builds, serves and deploys")
  for (const text of ["Home page builds", "Work archive filters", "Contact page has real facts"])
    await applyCriterionChange(workspace, { action: "add", payload: { text }, reason: "Plan", by: "nurel" })
  await applyCriterionChange(workspace, { action: "add", payload: { text: "Corpus contract is enforced", priority: "secondary" }, reason: "Plan", by: "nurel" })
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const commands = {
    home: `${node} tools/check.cjs src/pages/index.html`,
    work: `${node} tools/check.cjs src/pages/work.html`,
  }
  // Every main criterion passes: a check, a test, and a manual check that also named a command.
  await recordEvidence(workspace, { criterion: "C1", kind: "check", outcome: "pass", command: commands.home, summary: "builds", files: ["src/pages/index.html", "tools/check.cjs"], source: "attested", by: "nurel" })
  await recordEvidence(workspace, { criterion: "C2", kind: "test", outcome: "pass", command: commands.work, summary: "filters", files: ["src/pages/work.html"], source: "attested", by: "nurel" })
  await recordEvidence(workspace, { criterion: "C3", kind: "manual", outcome: "pass", command: "npm run build", summary: "read the contact page", files: ["src/pages/contact.html"], source: "attested", by: "nurel" })
  return { workspace, store, coordinator, commands }
}

const states = async (workspace) => Object.fromEntries((await assessGoal(workspace, await loadGoal(workspace))).criteria.map((item) => [item.id, item.state]))
// A merged task rewrites what the passes read, as integration does in the main checkout.
const merge = (workspace, files) => Promise.all(Object.entries(files).map(([file, text]) => writeFile(path.join(workspace, file), text)))

test("a stale criterion takes no new task; NurelCode re-runs its checks, records the passes, and the goal is done once its review is repeated", { timeout: 60000 }, async (t) => {
  const site = await siteProject(t)
  assert.deepEqual(await states(site.workspace), { C1: "met", C2: "met", C3: "met", C4: "open" })
  assert.match(taskGoalRefusal(await goalFocus(site.store), { serves: "C4" }), /^Not started: goal G1 is met/, "the secondary criterion never holds the goal open")
  await merge(site.workspace, { "src/pages/index.html": "<h1>Home v2</h1>\n", "src/pages/work.html": "<h1>Work v2</h1>\n", "src/pages/contact.html": "<h1>Contact v2</h1>\n" })
  assert.deepEqual(await states(site.workspace), { C1: "stale", C2: "stale", C3: "stale", C4: "open" })

  // No task starts for a stale criterion, nor, while every main one passes or is re-checked, any other.
  const focus = await goalFocus(site.store)
  assert.equal(taskGoalRefusal(focus, { serves: "C1" }), "Not started: C1's evidence is stale (it passed, and its files changed since), so it takes no new task: NurelCode is re-running its check (E1) on the current tree and records the result. A failing result reopens it, and this start is then allowed.")
  assert.match(taskGoalRefusal(focus, { serves: "C3" }), /^Not started: C3's evidence is stale .*: repeat the review in E3 once yourself \(read its files or start a background review\) and record it with workflow_goal_record naming the same files\./)
  for (const ask of [{ serves: "C4" }, { serves: "side", sideReason: "Refresh docs/PERF-BUDGET.md on the current head" }])
    assert.match(taskGoalRefusal(focus, ask), /^Not started: every main criterion of goal G1 passes or is being re-checked, so no new task starts until the re-checks settle: C1: NurelCode is re-running/)
  assert.equal(focusLine(focus), "Goal focus: secondary C4 open, no task · re-checking, closed to new tasks: C1 (re-run E1), C2 (re-run E2), C3 (re-review E3). NurelCode re-runs those checks itself and records each result. Repeat each listed review once yourself (read its files or start a background review) and record it with workflow_goal_record naming the same files. No new task starts until the re-checks settle: if they pass the goal is met, and a failing result reopens its criterion.")

  // NurelCode re-runs both recorded commands on the current tree; the manual check is main's to repeat.
  const pass = await recheckGoal(site.workspace)
  assert.deepEqual(pass.results.map((item) => [item.criterion, item.id, item.outcome]), [["C1", "E1", "pass"], ["C2", "E2", "pass"]])
  assert.equal(pass.waiting, false)
  assert.deepEqual(await states(site.workspace), { C1: "met", C2: "met", C3: "stale", C4: "open" })
  const ledger = await loadGoal(site.workspace)
  const rerun = ledger.criteria[0].evidence.at(-1)
  assert.deepEqual([rerun.id, rerun.kind, rerun.source, rerun.observed, rerun.command, rerun.files.map((file) => [file.path, file.provenance])],
    ["E4", "check", "observed", { tool: "nurelcode-recheck", exit: 0 }, site.commands.home, [["src/pages/index.html", "run-bracketed"], ["tools/check.cjs", "run-bracketed"]]])
  assert.deepEqual((await recheckGoal(site.workspace)).results, [], "nothing is run twice")
  const notice = recheckNotice(await assessGoal(site.workspace, ledger), pass.results)
  assert.match(notice, /^Automatic goal notice: NurelCode re-ran the goal's checks whose files changed, on the current tree: C1 E1 `.+` passed; C2 E2 `.+` passed\. Repeat the review or manual check in C3 E3 once yourself/)

  // Main repeats the manual check once, on the same files: the goal is met and reported done.
  await recordEvidence(site.workspace, { criterion: "C3", kind: "manual", outcome: "pass", summary: "re-read the contact page", files: ["src/pages/contact.html"], source: "attested", by: "nurel" })
  assert.deepEqual(await states(site.workspace), { C1: "met", C2: "met", C3: "met", C4: "open" })
  const done = await assessGoal(site.workspace, await loadGoal(site.workspace))
  assert.equal(goalSummary(done).done, true)
  assert.match(goalSnapshot(done), /\nGoal met: every main criterion passes \(C1 E4 check; C2 E5 test; C3 E6 manual\)\. Check workflow_goal_status for active work/)
  assert.match(taskGoalRefusal(await goalFocus(site.store), { serves: "C4" }), /^Not started: goal G1 is met/)
})

test("a passing re-run leaves the goal open while a task is queued", { timeout: 60000 }, async (t) => {
  const site = await siteProject(t)
  // A task served C1 and merged: its coordinator manages the goal's newest task, so it hears the result.
  await site.store.createTask({ snapshot: { ...snapshot("coder"), goal: goalLink(await goalFocus(site.store), { serves: "C1" }) }, coordinator: site.coordinator,
    title: "Fit the print stylesheet to the CSS budget", prompt: "Do it", baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  await merge(site.workspace, { "src/pages/index.html": "<h1>Home v2</h1>\n", "src/pages/work.html": "<h1>Work v2</h1>\n" })
  assert.deepEqual(await states(site.workspace), { C1: "stale", C2: "stale", C3: "met", C4: "open" })
  const pass = await recheckGoal(site.workspace)
  assert.deepEqual(await states(site.workspace), { C1: "met", C2: "met", C3: "met", C4: "open" })
  await notifyRecheck(site.store, pass.results)
  await notifyRecheck(site.store, pass.results)
  const mail = (await readInbox(site.store, await site.store.actor(site.coordinator))).messages
  assert.equal(mail.length, 1, "one notice, however often its delivery is retried")
  assert.equal(mail[0].urgent, true)
  assert.match(mail[0].body, /: C1 E1 `.+` passed; C2 E2 `.+` passed\. Check workflow_task_status and settle active work \(task-\w+ queued\)/)
})

test("a re-run that fails records the failure, which reopens its criterion for a task", { timeout: 60000 }, async (t) => {
  const site = await siteProject(t)
  await merge(site.workspace, { "src/pages/work.html": "<h1>Work broken</h1>\n" })
  assert.match(taskGoalRefusal(await goalFocus(site.store), { serves: "C2" }), /^Not started: C2's evidence is stale/)
  const pass = await recheckGoal(site.workspace)
  assert.deepEqual(pass.results.map((item) => [item.id, item.outcome, item.exit]), [["E2", "fail", 1]])
  assert.deepEqual(await states(site.workspace), { C1: "met", C2: "failing", C3: "met", C4: "open" })
  assert.equal(taskGoalRefusal(await goalFocus(site.store), { serves: "C2" }), undefined, "failing work starts")
  assert.match(recheckNotice(await assessGoal(site.workspace, await loadGoal(site.workspace)), pass.results), /C2 E2 `.+` failed \(exit 1\)\. C2 is failing: start work for it; NurelCode re-runs the failing check once that work merges\.$/)
  // The fix merges: NurelCode re-runs the failing check, which now passes.
  assert.deepEqual((await recheckGoal(site.workspace)).results, [], "an unchanged failure is not run again")
  await merge(site.workspace, { "src/pages/work.html": "<h1>Work fixed</h1>\n" })
  assert.deepEqual((await recheckGoal(site.workspace)).results.map((item) => [item.id, item.outcome]), [["E4", "pass"]])
  assert.equal((await states(site.workspace)).C2, "met")
})

test("a recorded pipeline is re-run with pipefail, so a failing check is not passed by the stage after it", { timeout: 60000 }, async (t) => {
  const site = await siteProject(t)
  const piped = `${site.commands.work} 2>&1 | cat`
  await recordEvidence(site.workspace, { criterion: "C2", kind: "test", outcome: "pass", command: piped, summary: "filters", files: ["src/pages/work.html"], source: "attested", by: "nurel" })
  await merge(site.workspace, { "src/pages/work.html": "<h1>Work broken</h1>\n" })
  const pass = await recheckGoal(site.workspace)
  assert.deepEqual(pass.results.filter((item) => item.command === piped).map((item) => [item.outcome, item.exit]), [["fail", 1]])
  assert.equal((await states(site.workspace)).C2, "failing")
})

test("a re-run the shell cannot run is blocked on those file versions, shown to the user, and runs again once they change", { timeout: 60000 }, async (t) => {
  const site = await siteProject(t)
  await recordEvidence(site.workspace, { criterion: "C1", kind: "check", outcome: "pass", command: "nurel-missing-tool --check", summary: "audit", files: ["src/pages/index.html"], source: "attested", by: "nurel" })
  await merge(site.workspace, { "src/pages/index.html": "<h1>Home v2</h1>\n" })
  const pass = await recheckGoal(site.workspace)
  assert.deepEqual(pass.results.map((item) => [item.id, item.outcome ?? item.blocked]), [["E1", "pass"], ["E4", "the shell could not run it (exit 127: a command was not found)"]])
  const assessed = await assessGoal(site.workspace, await loadGoal(site.workspace))
  assert.equal(assessed.criteria[0].state, "stale", "nothing concluded: it stays stale, and takes no task")
  assert.deepEqual(goalSummary(assessed).blocked, [{ criterion: "C1", id: "E4", reason: "the shell could not run it (exit 127: a command was not found)" }])
  assert.match(goalSnapshot(assessed), /C1 stale \(E4 re-run blocked: the shell could not run it \(exit 127: a command was not found\)\)/)
  assert.match(taskGoalRefusal(await goalFocus(site.store), { serves: "C1" }), /: NurelCode could not re-run E4 \(the shell could not run it \(exit 127: a command was not found\)\): run it yourself with bash and record it with workflow_goal_record\./)
  assert.match(recheckNotice(assessed, pass.results), /C1 E4 `nurel-missing-tool --check` could not be re-run: the shell could not run it .*C1 E4 could not be re-run: fix what it needs, or run it yourself with bash, and record the result with workflow_goal_record\.$/)
  assert.deepEqual((await recheckGoal(site.workspace)).results, [], "never retried on the same files: no loop")
  // Main runs it another way and records the result: that settles it, and the block leaves the record.
  await recordEvidence(site.workspace, { criterion: "C1", kind: "check", outcome: "pass", command: "nurel-missing-tool --check", summary: "ran it with the tool installed", files: ["src/pages/index.html"], source: "observed", observed: { tool: "bash", exit: 0 }, by: "nurel" })
  assert.equal((await states(site.workspace)).C1, "met")
  await merge(site.workspace, { "src/pages/index.html": "<h1>Home v3</h1>\n" })
  assert.deepEqual((await recheckGoal(site.workspace)).results.map((item) => [item.id, item.outcome ?? item.blocked]), [["E5", "pass"], ["E6", "the shell could not run it (exit 127: a command was not found)"]])
  assert.deepEqual(Object.keys(JSON.parse(await readFile(path.join(site.workspace, ".nurel", "goal-recheck.json"), "utf8")).blocked), ["E6"], "E4's block left with E4")
})

test("a recorded command that may reach production is never re-run unattended: it is blocked for main to run", async (t) => {
  const site = await siteProject(t)
  await recordEvidence(site.workspace, { criterion: "C2", kind: "check", outcome: "pass", command: "npm run deploy", summary: "deployed and checked", files: ["src/pages/work.html"], source: "attested", by: "nurel" })
  await merge(site.workspace, { "src/pages/work.html": "<h1>Work v2</h1>\n" })
  const pass = await recheckGoal(site.workspace)
  assert.deepEqual(pass.results.map((item) => [item.id, item.outcome ?? item.blocked]), [["E2", "pass"], ["E4", "it may reach beyond this checkout (npm runs the deploy script, a deploy), and NurelCode re-runs only local checks"]])
  assert.equal((await states(site.workspace)).C2, "stale")
})

// A real site's cold-checkout proof, `rm -rf dist .astro && npm test`, was refused after every merge
// because .astro (Astro's generated cache) read as project work: its criterion stayed stale until
// main re-ran it by hand each time.
test("a recorded command that first deletes the build output and caches is re-run like any local check", { timeout: 60000 }, async (t) => {
  const site = await siteProject(t)
  for (const folder of ["dist", ".astro"]) {
    await mkdir(path.join(site.workspace, folder), { recursive: true })
    await writeFile(path.join(site.workspace, folder, "stale.txt"), "from an earlier build\n")
  }
  const command = `rm -rf dist .astro && ${site.commands.home}`
  await recordEvidence(site.workspace, { criterion: "C1", kind: "test", outcome: "pass", command, summary: "cold run", files: ["src/pages/index.html"], source: "attested", by: "nurel" })
  await merge(site.workspace, { "src/pages/index.html": "<h1>Home v2</h1>\n" })
  const pass = await recheckGoal(site.workspace)
  assert.deepEqual(pass.results.map((item) => [item.id, item.outcome ?? item.blocked]), [["E1", "pass"], ["E4", "pass"]])
  assert.equal((await states(site.workspace)).C1, "met")
  await assert.rejects(readFile(path.join(site.workspace, ".astro", "stale.txt")), { code: "ENOENT" }, "it ran as recorded, cache deletion included")
})

test("every unresolved re-run stays blocked even when more than fifty checks cannot run", { timeout: 60000 }, async (t) => {
  const site = await siteProject(t)
  for (let index = 0; index < 51; index++)
    await recordEvidence(site.workspace, { criterion: "C1", kind: "check", outcome: "pass", command: `nurel-recheck-missing-${index} --check`,
      summary: `Page check ${index}`, files: ["src/pages/index.html"], source: "attested", by: "nurel" })
  await merge(site.workspace, { "src/pages/index.html": "<h1>Home v2</h1>\n" })
  // Each pass runs at most24checks. All51missing commands must settle without evicting an earlier block.
  const results = []
  for (let pass = 0; pass < 3; pass++) results.push(...(await recheckGoal(site.workspace)).results)
  const blocked = results.filter((item) => item.command.startsWith("nurel-recheck-missing-"))
  assert.equal(blocked.length, 51, "no unchanged source is tried twice")
  assert.equal(new Set(blocked.map((item) => item.id)).size, 51)
  assert.ok(blocked.every((item) => /the shell could not run it \(exit 127:/.test(item.blocked)))
  const assessed = await assessGoal(site.workspace, await loadGoal(site.workspace))
  assert.equal(assessed.criteria[0].state, "stale", "blocked checks do not establish completion")
  assert.equal(assessed.criteria[0].recheck.blocked.length, 51)
  assert.equal(assessed.criteria[0].recheck.rerun.length, 0)
  assert.deepEqual(await recheckGoal(site.workspace), { results: [], waiting: false }, "a later sweep starts nothing on the same files")
})

test("a run whose files change while it runs proves nothing: it runs again, and a command that keeps changing them is blocked", { timeout: 60000 }, async (t) => {
  const site = await siteProject(t)
  // Each run rewrites the page it checks, as a generator would: a script of the project's, since
  // code given on the command line is never re-run (the guard cannot read it).
  await writeFile(path.join(site.workspace, "tools", "rewrite.cjs"), "require('fs').writeFileSync('src/pages/index.html', String(Date.now()) + process.hrtime.bigint())\n")
  const rewrites = `${node} tools/rewrite.cjs`
  await recordEvidence(site.workspace, { criterion: "C1", kind: "check", outcome: "pass", command: rewrites, summary: "generates", files: ["src/pages/index.html"], source: "attested", by: "nurel" })
  await merge(site.workspace, { "src/pages/index.html": "<h1>Home v2</h1>\n" })
  const pass = await recheckGoal(site.workspace)
  const own = pass.results.filter((item) => item.id === "E4").map((item) => item.discarded ? "discarded" : item.blocked)
  assert.deepEqual(own, ["discarded", "its files changed while it ran, twice"])
  assert.equal((await states(site.workspace)).C1, "stale")
})

test("a check given as code on the command line is not run again: the guard cannot read what it would do", { timeout: 60000 }, async (t) => {
  const site = await siteProject(t)
  const inline = `${node} -e "require('fs').readFileSync('src/pages/index.html')"`
  await recordEvidence(site.workspace, { criterion: "C1", kind: "check", outcome: "pass", command: inline, summary: "reads", files: ["src/pages/index.html"], source: "attested", by: "nurel" })
  await merge(site.workspace, { "src/pages/index.html": "<h1>Home v2</h1>\n" })
  const own = (await recheckGoal(site.workspace)).results.filter((item) => item.id === "E4")
  assert.equal(own.length, 1)
  assert.match(own[0].blocked, /code given on its command line/)
})

test("a test and a check of one command are one source: the newer result settles the older", async (t) => {
  const site = await siteProject(t)
  await merge(site.workspace, { "src/pages/work.html": "<h1>Work v2</h1>\n" })
  assert.equal((await states(site.workspace)).C2, "stale")
  // The same command recorded as a check, on the current files.
  await recordEvidence(site.workspace, { criterion: "C2", kind: "check", outcome: "pass", command: site.commands.work, summary: "filters", files: ["src/pages/work.html"], source: "attested", by: "nurel" })
  assert.equal((await states(site.workspace)).C2, "met")
})

test("a carried check from earlier criterion wording cannot complete the revised requirement", { timeout: 60000 }, async (t) => {
  const site = await siteProject(t)
  await merge(site.workspace, { "src/pages/index.html": "<h1>Home v2</h1>\n" })
  await applyCriterionChange(site.workspace, { action: "revise", payload: { criterion: "C1", text: "Home page includes a Pricing link" }, reason: "The user changed the requirement", by: "user" })
  const before = await assessGoal(site.workspace, await loadGoal(site.workspace))
  assert.equal(before.criteria[0].rev, 2)
  assert.equal(before.criteria[0].sources[0].rev, 1)
  const pass = await recheckGoal(site.workspace)
  const assessed = await assessGoal(site.workspace, await loadGoal(site.workspace))
  assert.notEqual(assessed.criteria[0].state, "met", "the old build check does not prove the new Pricing requirement")
  assert.equal(goalSummary(assessed).done, false)
  assert.match(recheckNotice(assessed, pass.results), /earlier criterion wording/)
  assert.deepEqual(await recheckGoal(site.workspace), { results: [], waiting: false }, "the old command is not retried unchanged")

  // Main can assess the new wording and record a real check of it: the hold is not a dead end.
  await merge(site.workspace, { "src/pages/index.html": "<h1>Home</h1><a>Pricing</a>\n" })
  await writeFile(path.join(site.workspace, "tools/check.cjs"), "const fs = require('fs'); process.exit(fs.readFileSync(process.argv[2], 'utf8').includes('Pricing') ? 0 : 1)\n")
  const { runBoundedCommand } = await import("../src/team-command.js")
  const checked = await runBoundedCommand({ directory: site.workspace, command: site.commands.home, deadline: Date.now() + 5000 })
  assert.equal(checked.passed, true)
  await recordEvidence(site.workspace, { criterion: "C1", rev: 2, kind: "check", outcome: "pass", command: site.commands.home,
    summary: "Checked the Pricing link under the new wording", files: ["src/pages/index.html", "tools/check.cjs"], source: "observed", observed: { tool: "bash", exit: checked.code }, by: "nurel" })
  assert.equal(goalSummary(await assessGoal(site.workspace, await loadGoal(site.workspace))).done, true)
})

test("a criterion revised while its check runs is not completed by the old check", { timeout: 60000 }, async (t) => {
  const { setTimeout: delay } = await import("node:timers/promises")
  const site = await siteProject(t)
  await writeFile(path.join(site.workspace, "tools/check.cjs"), `const fs = require('fs');
fs.writeFileSync('check-started', 'started');
const deadline = Date.now() + 10000;
const timer = setInterval(() => {
  if (Date.now() > deadline) process.exit(2);
  if (!fs.existsSync('check-release')) return;
  clearInterval(timer);
  process.exit(fs.readFileSync(process.argv[2], 'utf8').includes('broken') ? 1 : 0);
}, 20);
`)
  await merge(site.workspace, { "src/pages/index.html": "<h1>Home v2</h1>\n" })
  const pending = recheckGoal(site.workspace).then((result) => ({ result }), (error) => ({ error }))
  try {
    const deadline = Date.now() + 5000
    while (!await readFile(path.join(site.workspace, "check-started"), "utf8").then(() => true, () => false)) {
      assert.ok(Date.now() < deadline, "the real child check starts before the criterion is revised")
      await delay(20)
    }
    await applyCriterionChange(site.workspace, { action: "revise", payload: { criterion: "C1", text: "Home page includes a Pricing link" }, reason: "The user changed the requirement during its old check", by: "user" })
  } finally {
    await writeFile(path.join(site.workspace, "check-release"), "release")
  }
  const settled = await pending
  assert.equal(settled.error, undefined)
  const ledger = await loadGoal(site.workspace)
  const assessed = await assessGoal(site.workspace, ledger)
  assert.notEqual(assessed.criteria[0].state, "met", "the completed old command must not certify the changed wording")
  assert.equal(goalSummary(assessed).done, false)
  assert.ok(ledger.criteria[0].evidence.every((item) => item.rev === 1), "no old result is promoted into revision2")
  assert.deepEqual(await recheckGoal(site.workspace), { results: [], waiting: false })
})

test("the team's own sweep re-runs a stale criterion's check, records the pass and wakes main to settle running work", { timeout: 90000 }, async (t) => {
  const { setTimeout: delay } = await import("node:timers/promises")
  const { team } = await import("./fixtures/team-mail.js")
  const { teamEventPlugin } = await import("./fixtures/session-events.js")
  const { teamRegistry } = await import("./fixtures/team-registry.js")
  const { buildConfig } = await import("../src/config.js")
  const { attachSession } = await import("../src/team-attach.js")
  const setup = await team(t)
  const workspace = await realpath(setup.workspace)
  await mkdir(path.join(workspace, "tools"), { recursive: true })
  await writeFile(path.join(workspace, "tools", "check.cjs"), CHECK)
  await writeFile(path.join(workspace, "index.html"), "<h1>Home</h1>\n")
  await setUserGoal(workspace, "A site that builds")
  await applyCriterionChange(workspace, { action: "add", payload: { text: "Home page builds" }, reason: "Plan", by: "nurel" })
  await recordEvidence(workspace, { criterion: "C1", kind: "check", outcome: "pass", command: `${node} tools/check.cjs index.html`, summary: "builds", files: ["index.html"], source: "attested", by: "nurel" })
  await merge(workspace, { "index.html": "<h1>Home v2</h1>\n" })
  assert.equal((await states(workspace)).C1, "stale")
  const prompts = []
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async (input) => { prompts.push(input); return { data: {} } }, prompt: async () => ({ data: {} }) } }
  const options = buildConfig(teamRegistry(), "/tmp/registry.json", setup.workspace).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, options)
  t.after(() => hooks.dispose?.())
  await attachSession(setup.store, setup.coordinator.sessionID)
  const idle = () => hooks.event({ event: { type: "session.idle", properties: { sessionID: setup.coordinator.sessionID } } })
  const woken = () => prompts.filter((prompt) => prompt.path.id === setup.coordinator.sessionID)
  for (let step = 0; step < 150 && !woken().length; step++) {
    await idle()
    await delay(100)
  }
  assert.equal((await states(workspace)).C1, "met", "the sweep re-ran the check and recorded its pass")
  assert.equal(woken().length, 1, "and woke main once")
  assert.match(woken()[0].body.parts[0].text, /^\[Team\] An urgent NurelCode notice\. .*Goal focus: goal G1 remains open.*settle active work/)
  const mail = (await readInbox(setup.store, setup.coordinator)).messages.filter((message) => /^Automatic goal notice/.test(message.body))
  assert.equal(mail.length, 1)
  assert.match(mail[0].body, /: C1 E1 `.+` passed\. Check workflow_task_status and settle active work \(task-\w+ running\)/)
})

test("L74 Item 9: recorded pipelines run under a verified pipefail shell or block cleanly when only dash/no-pipefail shells exist", { timeout: 60000 }, async (t) => {
  const binDir = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-shells-")))
  removeLast(t, binDir)
  // Emulates Debian/Ubuntu dash: exits 2 on `set -o pipefail`, runs pipelines without pipefail.
  const dashAdapter = path.join(binDir, "dash-adapter")
  await writeFile(dashAdapter, `#!${process.execPath}
const { spawnSync } = require("node:child_process")
const script = process.argv[2] ?? ""
if (/set\\s+-[a-z]*o\\s+pipefail\\b/.test(script)) {
  process.stderr.write("dash: 1: set: Illegal option -o pipefail\\n")
  process.exit(2)
}
const res = spawnSync("/bin/sh", ["-c", script], { stdio: "inherit" })
process.exit(res.status ?? 1)
`)
  await chmod(dashAdapter, 0o755)
  // Emulates a shell that silently ignores pipefail so `false | true` exits 0.
  const silentAdapter = path.join(binDir, "silent-no-pipefail")
  await writeFile(silentAdapter, `#!${process.execPath}
const { spawnSync } = require("node:child_process")
const script = (process.argv[2] ?? "").replace(/set\\s+-[a-z]*o\\s+pipefail\\b/g, ":")
const res = spawnSync("/bin/sh", ["-c", script], { stdio: "inherit" })
process.exit(res.status ?? 1)
`)
  await chmod(silentAdapter, 0o755)

  // 1. Explicit `set -o pipefail` benign pipeline under dash-only -> MUST block (never false exit-2 fail).
  const site1 = await siteProject(t)
  const explicitCmd = `set -o pipefail && ${site1.commands.work} 2>&1 | cat`
  await recordEvidence(site1.workspace, { criterion: "C2", kind: "check", outcome: "pass", command: explicitCmd, summary: "explicit pipefail pass", files: ["src/pages/work.html"], source: "observed", observed: { tool: "bash", exit: 0 }, by: "nurel" })
  await merge(site1.workspace, { "src/pages/work.html": "<h1>Work v2</h1>\n" })
  const pass1 = await recheckGoal(site1.workspace, { shells: [dashAdapter] })
  const r1 = pass1.results.find((item) => item.command === explicitCmd)
  assert.equal(r1?.outcome, undefined, "missing pipefail support must never be classified as a test outcome")
  assert.match(r1?.blocked ?? "", /pipefail/i)
  assert.equal((await states(site1.workspace)).C2, "stale", "blocked re-run keeps criterion stale, not failing")
  // Non-pipeline E2 on the same criterion still ran and passed cleanly!
  assert.equal(pass1.results.find((item) => item.command === site1.commands.work)?.outcome, "pass")

  // 2. Failing pipeline under silent no-pipefail shell -> MUST block (never false exit-0 pass).
  const site2 = await siteProject(t)
  const failingPipe = `${site2.commands.work} 2>&1 | cat`
  await recordEvidence(site2.workspace, { criterion: "C2", kind: "check", outcome: "pass", command: failingPipe, summary: "piped check", files: ["src/pages/work.html"], source: "attested", by: "nurel" })
  await merge(site2.workspace, { "src/pages/work.html": "<h1>Work broken</h1>\n" })
  const pass2 = await recheckGoal(site2.workspace, { shells: [silentAdapter] })
  const r2 = pass2.results.find((item) => item.command === failingPipe)
  assert.equal(r2?.outcome, undefined, "silent no-pipefail shell must not classify failing pipeline as pass or fail")
  assert.match(r2?.blocked ?? "", /pipefail/i)

  // 3. When dash is followed by verified /bin/bash, explicit pipefail runs under bash and succeeds,
  //    and failing pipeline under bash exits 1 (fail).
  const pass3 = await recheckGoal(site1.workspace, { shells: [dashAdapter, "/bin/bash"] })
  // File changed again to clear previous block fingerprint and re-run under verified bash.
  await merge(site1.workspace, { "src/pages/work.html": "<h1>Work v3</h1>\n" })
  const pass3b = await recheckGoal(site1.workspace, { shells: [dashAdapter, "/bin/bash"] })
  assert.equal(pass3b.results.find((item) => item.command === explicitCmd)?.outcome, "pass")
  assert.equal((await states(site1.workspace)).C2, "met")
  assert.ok(pass3)

  await merge(site2.workspace, { "src/pages/work.html": "<h1>Work broken v2</h1>\n" })
  const pass4 = await recheckGoal(site2.workspace, { shells: [dashAdapter, "/bin/bash"] })
  assert.deepEqual(pass4.results.filter((item) => item.command === failingPipe).map((item) => [item.outcome, item.exit]), [["fail", 1]])

  // 4. S333: Bash-specific syntax with NO pipeline (Bash array check) must block under dash-only
  //    (never false syntax exit-2 failure) and pass under verified /bin/bash.
  const dashSyntaxAdapter = path.join(binDir, "dash-syntax-adapter")
  await writeFile(dashSyntaxAdapter, `#!${process.execPath}
const { spawnSync } = require("node:child_process")
const script = process.argv[2] ?? ""
if (/set\\s+-[a-z]*o\\s+pipefail\\b|[A-Za-z_]\\w*=\\(|\\[\\[/.test(script)) {
  process.stderr.write("dash: 1: Syntax error: \\"(\\" unexpected\\n")
  process.exit(2)
}
const res = spawnSync("/bin/sh", ["-c", script], { stdio: "inherit" })
process.exit(res.status ?? 1)
`)
  await chmod(dashSyntaxAdapter, 0o755)
  const site3 = await siteProject(t)
  const bashArrayCmd = `items=(work home); [ "\${#items[@]}" -eq 2 ] && ${site3.commands.work}`
  await recordEvidence(site3.workspace, { criterion: "C2", kind: "check", outcome: "pass", command: bashArrayCmd, summary: "bash array check", files: ["src/pages/work.html"], source: "observed", observed: { tool: "bash", exit: 0 }, by: "nurel" })
  await merge(site3.workspace, { "src/pages/work.html": "<h1>Work v2</h1>\n" })
  const pass5 = await recheckGoal(site3.workspace, { shells: [dashSyntaxAdapter] })
  const r5 = pass5.results.find((item) => item.command === bashArrayCmd)
  assert.equal(r5?.outcome, undefined, "dash-only replay must not misclassify Bash array syntax error as check failure")
  assert.match(r5?.blocked ?? "", /bash/i)
  assert.equal((await states(site3.workspace)).C2, "stale")
  await merge(site3.workspace, { "src/pages/work.html": "<h1>Work v3</h1>\n" })
  const pass6 = await recheckGoal(site3.workspace, { shells: [dashSyntaxAdapter, "/bin/bash"] })
  assert.equal(pass6.results.find((item) => item.command === bashArrayCmd)?.outcome, "pass")
  assert.equal((await states(site3.workspace)).C2, "met")
})
