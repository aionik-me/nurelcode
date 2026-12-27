import { appendFile, mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamStore } from "../../src/team-store.js"
import { createTaskWorktree, commitTask, prepareTaskCandidate, runGit } from "../../src/team-worktree.js"
import { createReviewWorktree } from "../../src/team-review-worktree.js"
import { createReviewAdmissions } from "../../src/team-review-admission.js"
import { assignTier } from "../../src/team-test-tiers.js"
import { snapshot } from "./team-snapshot.js"
import { teamRegistry } from "./team-registry.js"
import { REPOSITORY_CONFIG } from "./repository-config.js"

// baseFiles: more files the base commits (paths in the repository); candidateFiles: files the candidate
// writes in src/api. godot: the task started while the Godot plugin was ready; testing and tier: its
// frozen test tiers and assigned tier. items: the task's frozen brief items; scope: the manifest its
// candidate is submitted with (src/team-submission.js). assets: its frozen 3D assets (snapshot.assets).
export async function reviewTask(t, { baseFiles = {}, godot = false, assetPolicy = false, title = "API", prompt = "Implement API", testing, tier, reviewTimeoutMs, taskTimeoutMs, reviewRounds, merge, baseText = "base\n", candidateText = "candidate\n", candidateFiles = {}, candidateMessage = "feat: candidate", candidateCommits = [], setupCommand = null, testCommand = "node --version", permission, request = true, shared, agent, sessionID = "ses_coder", rebaseReview, items, scope, assets, batch, goal } = {}) {
  const workspace = shared?.workspace ?? await realpath(await mkdtemp(path.join(tmpdir(), "nurel-review-runner-")))
  if (!shared) t.after(() => rm(workspace, { recursive: true, force: true }))
  const git = async (args) => (await runGit(workspace, args)).toString().trim()
  if (!shared) {
    await git(["init", "-q", "-b", "main"])
    await appendFile(path.join(workspace, ".git", "config"), REPOSITORY_CONFIG)
    await mkdir(path.join(workspace, "src/api"), { recursive: true })
    await writeFile(path.join(workspace, "src/api/app.js"), baseText)
    for (const [name, content] of Object.entries(baseFiles)) {
      await mkdir(path.dirname(path.join(workspace, name)), { recursive: true })
      await writeFile(path.join(workspace, name), content)
    }
    await git(["add", "."])
    await git(["commit", "-qm", "base"])
  }
  const store = shared?.store ?? await teamStore(workspace)
  const coordinator = shared?.coordinator ?? { sessionID: "ses_coord", directory: workspace }
  await store.registerCoordinator(coordinator)
  const frozen = snapshot(agent)
  if (batch) frozen.request = batch
  if (goal) frozen.goal = goal
  if (permission) Object.assign(frozen.permission, permission)
  if (taskTimeoutMs !== undefined) frozen.bounds.timeoutMs = taskTimeoutMs
  if (reviewRounds !== undefined) frozen.team.reviewRounds = reviewRounds
  if (merge !== undefined) frozen.team.merge = merge
  if (rebaseReview !== undefined) frozen.team.rebaseReview = rebaseReview
  frozen.team.test = testing ? testing.full : testCommand
  frozen.team.setup = setupCommand
  if (testing) frozen.team.testing = testing
  if (godot) frozen.team.godot = true
  if (assetPolicy) frozen.team.assetPolicy = true
  if (items) frozen.items = items
  if (assets) frozen.assets = assets
  const [baseCommit, baseTree] = (await git(["rev-parse", "HEAD", "HEAD^{tree}"])).split("\n")
  let task = await store.createTask({ coordinator, snapshot: frozen, title, prompt, baseCommit, baseTree })
  if (tier) await assignTier(store, task, tier)
  await createTaskWorktree(workspace, task)
  await writeFile(path.join(task.worktree, "src/api/app.js"), candidateText)
  for (const [name, content] of Object.entries(candidateFiles)) {
    await mkdir(path.dirname(path.join(task.worktree, "src/api", name)), { recursive: true })
    await writeFile(path.join(task.worktree, "src/api", name), content)
  }
  await commitTask(workspace, task, candidateMessage)
  for (const [index, files] of candidateCommits.entries()) {
    for (const [name, content] of Object.entries(files)) await writeFile(path.join(task.worktree, "src/api", name), content)
    await commitTask(workspace, task, `feat: candidate follow-up ${index + 1}`)
  }
  const candidate = await prepareTaskCandidate(workspace, task, { scope })
  task = await store.bindSession(task.id, { revision: task.revision, sessionID })
  task = await store.transition(task.id, { revision: task.revision, state: "running" })
  task = await store.transition(task.id, { revision: task.revision, state: "waiting-review", candidate })
  const registry = shared?.registry ?? teamRegistry()
  if (merge !== undefined) registry.team = { ...registry.team, merge }
  if (reviewTimeoutMs !== undefined) registry.specialists["code-review"].timeoutMs = reviewTimeoutMs
  const admissions = createReviewAdmissions({ store, readRegistry: async () => registry })
  const state = async (value) => {
    const latest = await store.task(task.id)
    return store.transition(task.id, { revision: latest.revision, state: value })
  }
  // A coder that submitted with workflow_task_done: waiting-review and no review yet.
  if (!request) return { workspace, store, coordinator, task, registry, admissions, state, git }
  const review = await admissions.request(coordinator, { taskID: task.id, reviewer: "code-review" })
  await createReviewWorktree(workspace, review)
  return { workspace, store, coordinator, task, registry, admissions, review, state, git }
}
