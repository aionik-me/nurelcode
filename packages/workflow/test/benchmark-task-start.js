import { execFileSync } from "node:child_process"
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { fileURLToPath, pathToFileURL } from "node:url"
import { teamRegistry } from "./fixtures/team-registry.js"
import { REPOSITORY_CONFIG } from "./fixtures/repository-config.js"

// What a coding task's start and a tiny task's way to merge cost the harness itself, on a
// project whose setup is a real offline `npm ci` that writes node_modules: worktree, setup, the
// coder's first workflow_task_test, the review checkout and its setup, the merge gate and the
// merge with its cleanup. Model turns are replaced by recorded native evidence, so the numbers
// are the harness's own work. --source runs another copy of the package (a baseline export,
// say) on the same fixture, so before and after compare like for like:
//   node test/benchmark-task-start.js --source /tmp/nurel-baseline/packages/workflow --tasks 4 --coders 2
export async function benchmarkTaskStart({ source, tasks = 4, coders = 2, packages = 300, keep = false }) {
  const load = (name) => import(pathToFileURL(path.join(source, "src", name)).href)
  const [{ teamStore }, { createTeamBroker }, { createTaskWorktree, commitTask, prepareTaskCandidate }, { createTaskSetup }, { createTaskTests },
    { createReviewWorktree }, { createReviewAdmissions }, { createReviewChecks }, { createReviewExecution }, { createIntegrationWorker, enqueueIntegration },
    { freezeTask }, { teamStats }] = await Promise.all(["team-store.js", "team-broker.js", "team-worktree.js", "team-setup.js", "team-task-tests.js",
    "team-review-worktree.js", "team-review-admission.js", "team-review-checks.js", "team-review-execution.js", "team-integration-queue.js",
    "team-config.js", "team-stats.js"].map(load))
  // The broker's own way to a task's checkout: warm reuse and seeding where the source has them.
  const warm = await load("team-warm.js").catch(() => undefined)
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-start-bench-")))
  try {
    const fixture = await project(root, packages)
    const workspace = fixture.workspace
    const store = await teamStore(workspace)
    const coordinator = { sessionID: "ses_bench_main", directory: workspace }
    await store.registerCoordinator(coordinator)
    const registry = teamRegistry()
    registry.specialists["glm-coder"].enabled = true
    // Coders take turns, so a task starts fresh, from a seed or from its coder's last worktree.
    const names = Array.from({ length: coders }, (_, index) => index ? `glm-coder-${index + 1}` : "glm-coder")
    for (const name of names.slice(1)) registry.specialists[name] = { ...registry.specialists["glm-coder"] }
    registry.team = { worktreeSetup: fixture.setup, worktreeArtifacts: ["node_modules"], test: "node --test test/app.test.js" }
    const finals = new Map()
    const client = { session: {
      status: async () => ({ data: {} }),
      messages: async (args) => ({ data: finals.has(args.path.id) ? [finals.get(args.path.id)] : [] }),
    } }
    const broker = await createTeamBroker({ workspace, client, readRegistry: async () => registry })
    const prepare = createTaskSetup({ store })
    const checks = createReviewChecks({ store })
    const admissions = createReviewAdmissions({ store, readRegistry: async () => registry })
    const execution = createReviewExecution(store)
    const integrations = createIntegrationWorker(store, { settled: broker.verifySettled, cleanup: (identity, taskID) => broker.cleanup(identity, taskID) })
    const git = (args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim()
    const state = async (id, value, change = {}) => store.transition(id, { revision: (await store.task(id)).revision, state: value, ...change })
    const results = []
    for (let index = 1; index <= tasks; index++) {
      const timed = {}
      const phase = async (name, action) => {
        const started = performance.now()
        const value = await action()
        timed[name] = Math.round(performance.now() - started)
        return value
      }
      const [baseCommit, baseTree] = git(["rev-parse", "HEAD", "HEAD^{tree}"]).split("\n")
      const agent = names[(index - 1) % coders]
      let task = await store.createTask({ coordinator, snapshot: freezeTask(registry, agent), title: `Tiny edit ${index}`, prompt: "Change app.js", baseCommit, baseTree })
      const held = await broker.runner.acquire(task.id)
      await phase("worktree", () => warm ? warm.prepareTaskWorktree(store, task) : createTaskWorktree(workspace, task))
      const setup = await phase("setup", () => prepare(task))
      timed.start = timed.worktree + timed.setup
      const sessionID = `ses_bench_coder_${index}`
      task = await store.bindSession(task.id, { revision: task.revision, sessionID })
      task = await state(task.id, "running")
      const input = await broker.runner.admit(held.ticket, { kind: "task", text: task.prompt, system: "Benchmark system" })
      await broker.runner.bind({ sessionID, directory: task.worktree }, { partID: input.payload.parts[0].id, messageID: `msg_bench_user_${index}` })
      await writeFile(path.join(task.worktree, "src/api/app.js"), `export const app = ${index + 1}\n`)
      await phase("commit", () => commitTask(workspace, task, `feat: tiny edit ${index}`))
      const tested = await phase("firstTest", () => createTaskTests({ store })({ taskID: task.id, writeEpoch: 0 }))
      if (!tested.passed) throw new Error(`The coder's test run failed: ${tested.output}`)
      const candidate = await phase("candidate", () => prepareTaskCandidate(workspace, task))
      finals.set(sessionID, { info: { id: `msg_bench_final_${index}`, parentID: `msg_bench_user_${index}`, role: "assistant", agent: "nurel-writer", sessionID,
        providerID: task.snapshot.model.providerID, modelID: task.snapshot.model.alias, finish: "stop", time: { completed: Date.now() } }, parts: [{ type: "text", text: "Done" }] })
      await broker.runner.complete(held.ticket, input.id, { assistantID: `msg_bench_final_${index}` })
      await broker.runner.release(held.ticket)
      await state(task.id, "waiting-review", { candidate })
      const review = await phase("reviewCheckout", async () => {
        const admitted = await admissions.request(coordinator, { taskID: task.id, reviewer: "code-review" })
        await createReviewWorktree(workspace, admitted)
        return admitted
      })
      await phase("reviewSetup", () => checks.execute(review.id, "setup"))
      // The reviewer's turn, as recorded native evidence: no model runs.
      const reviewSession = `ses_bench_review_${index}`
      finals.set(reviewSession, { info: { id: `msg_bench_review_final_${index}`, parentID: `msg_bench_review_user_${index}`, role: "assistant", agent: review.reviewer.agent,
        sessionID: reviewSession, providerID: review.reviewer.snapshot.model.providerID, modelID: review.reviewer.snapshot.model.alias, finish: "stop", time: { completed: Date.now() } },
        parts: [{ type: "text", text: "Approved" }] })
      await state(task.id, "reviewing")
      const owner = await execution.acquire(review.id)
      await execution.confirmSession(owner.ticket, { id: reviewSession, directory: review.directory, parentID: coordinator.sessionID, title: `Nurel review ${review.id}` })
      await store.registerReviewer({ sessionID: reviewSession, directory: review.directory, agent: review.reviewer.agent, parentSessionID: coordinator.sessionID })
      const reviewInput = await execution.admit(owner.ticket, { text: "Review", system: "Frozen review system", planNotes: false })
      await execution.dispatch(owner.ticket)
      const actor = await store.actor({ sessionID: reviewSession, directory: review.directory })
      await execution.bind(actor, { partID: reviewInput.payload.parts[0].id, messageID: `msg_bench_review_user_${index}` })
      await execution.verdict(actor, { userID: `msg_bench_review_user_${index}`, assistantID: `msg_bench_verdict_${index}` }, { approved: true, findings: "No findings" })
      await execution.complete(owner.ticket, { userID: `msg_bench_review_user_${index}`, assistantID: `msg_bench_review_final_${index}` })
      await execution.release(owner.ticket)
      await state(task.id, "approved")
      await state(task.id, "testing")
      const gate = await phase("gate", () => checks.execute(review.id, "test"))
      await state(task.id, "ready")
      await enqueueIntegration(store, coordinator, task.id)
      const [merged] = await phase("merge", () => integrations.drain())
      if (merged?.status !== "merged") throw new Error(`Task ${index} did not merge: ${merged?.detail ?? merged?.status}`)
      const cleanup = await store.records("cleanup").read(`${task.id}.json`)
      timed.toMerge = ["start", "commit", "firstTest", "candidate", "reviewCheckout", "reviewSetup", "gate", "merge"].reduce((sum, name) => sum + timed[name], 0)
      results.push({ task: index, agent, ...timed, setupRan: !setup?.skipped, gateReused: Boolean(gate.reused), cleanup: cleanup?.status ?? "none",
        cache: await store.records("worktree-cache").read(`${task.id}.json`).catch(() => undefined) })
    }
    const stats = await teamStats(store, { days: 1 })
    return { source, packages, files: fixture.files, setup: fixture.setup, results, setupRuns: stats.totals.setupRuns, setupMinutes: stats.totals.setupMinutes,
      worktrees: stats.totals.worktrees }
  } finally {
    if (!keep) await rm(root, { recursive: true, force: true })
  }
}

// A project of 400 source files with `packages` dependencies, each a local npm tarball of 31
// files, so `npm ci --offline` installs them without a network; npm's cache lives in the fixture.
async function project(root, packages) {
  const registry = path.join(root, "registry")
  const workspace = path.join(root, "project")
  await mkdir(path.join(workspace, "src/api"), { recursive: true })
  await mkdir(path.join(workspace, "test"), { recursive: true })
  const dependencies = {}
  for (let index = 0; index < packages; index++) {
    const name = `fixture-dep-${index}`
    const folder = path.join(registry, name, "package")
    await mkdir(path.join(folder, "lib"), { recursive: true })
    await writeFile(path.join(folder, "package.json"), JSON.stringify({ name, version: "1.0.0", main: "index.js" }))
    await writeFile(path.join(folder, "index.js"), "module.exports = require(\"./lib/m0.js\")\n")
    await Promise.all(Array.from({ length: 28 }, (_, file) => writeFile(path.join(folder, "lib", `m${file}.js`), `module.exports = ${JSON.stringify("x".repeat(1500 + file * 50))}\n`)))
    await writeFile(path.join(folder, "README.md"), `# ${name}\n`.repeat(40))
    execFileSync("tar", ["czf", path.join(registry, `${name}-1.0.0.tgz`), "-C", path.join(registry, name), "package"])
    dependencies[name] = `file:${path.join(registry, `${name}-1.0.0.tgz`)}`
  }
  await Promise.all(Array.from({ length: 400 }, (_, file) => writeFile(path.join(workspace, "src", `module-${file}.js`), `export const value${file} = ${file}\n`.repeat(20))))
  await writeFile(path.join(workspace, "src/api/app.js"), "export const app = 1\n")
  await writeFile(path.join(workspace, "test/app.test.js"), "import { test } from \"node:test\"\nimport assert from \"node:assert\"\nimport { app } from \"../src/api/app.js\"\ntest(\"app\", () => assert.ok(app >= 1))\n")
  await writeFile(path.join(workspace, "package.json"), `${JSON.stringify({ name: "fixture-app", version: "1.0.0", private: true, type: "module", scripts: { test: "node --test test/app.test.js" }, dependencies }, null, 2)}\n`)
  await writeFile(path.join(workspace, ".gitignore"), "node_modules/\n")
  const setup = `npm ci --offline --no-audit --no-fund --loglevel=error --cache ${path.join(root, "npm-cache")}`
  // The main checkout is installed, as a developer's usually is.
  execFileSync("/bin/sh", ["-c", setup.replace("npm ci", "npm install")], { cwd: workspace, stdio: "ignore" })
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workspace })
  await appendFile(path.join(workspace, ".git", "config"), REPOSITORY_CONFIG)
  execFileSync("git", ["add", "."], { cwd: workspace })
  execFileSync("git", ["commit", "-qm", "initial"], { cwd: workspace })
  const files = Number(execFileSync("/bin/sh", ["-c", "find node_modules -type f | wc -l"], { cwd: workspace, encoding: "utf8" }).trim())
  return { workspace, setup, files }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { source: { type: "string" }, tasks: { type: "string" }, coders: { type: "string" }, packages: { type: "string" }, json: { type: "boolean" }, keep: { type: "boolean" } } })
  const report = await benchmarkTaskStart({ source: path.resolve(values.source ?? fileURLToPath(new URL("..", import.meta.url))),
    tasks: Number(values.tasks ?? 4), coders: Number(values.coders ?? 2), packages: Number(values.packages ?? 300), keep: values.keep })
  if (values.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else {
    process.stdout.write(`${report.source}\n${report.packages} dependencies (${report.files} files in node_modules); setup: ${report.setup}\n`)
    for (const row of report.results) process.stdout.write(`task ${row.task} (${row.agent}): start ${row.start} ms (worktree ${row.worktree}, setup ${row.setup}${row.setupRan ? "" : " skipped"}), first test ${row.firstTest} ms, review checkout ${row.reviewCheckout} ms + setup ${row.reviewSetup} ms, gate ${row.gate} ms${row.gateReused ? " (reused)" : ""}, merge ${row.merge} ms; to merge ${row.toMerge} ms${row.cache ? ` [${row.cache.origin}]` : ""}\n`)
    process.stdout.write(`setup runs ${report.setupRuns} (${report.setupMinutes} min)\n`)
  }
}
