import { appendFile, mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { teamStore } from "../../src/team-store.js"
import { snapshot } from "./team-snapshot.js"
import { createTaskWorktree, commitTask, prepareTaskCandidate, runGit } from "../../src/team-worktree.js"
import { createReviewWorktree } from "../../src/team-review-worktree.js"
import { REPOSITORY_CONFIG } from "./repository-config.js"

// files: more files the candidate commits ({ path: content }); baseFiles: more the base commits; godot: the task started while the Godot plugin was ready;
// assets: the task's frozen 3D assets (snapshot.assets, as workflow_task_start freezes them);
// challenge: the task's frozen challenge (src/challenge.js resolveObligation); prompt: its brief.
export async function reviewCheckTask(t, { artifacts = [], command = "test -f src/api/app.js", workspace: shared, testConcurrency, files = {}, godot = false, assetPolicy = false, baseFiles = {}, assets, challenge, title = "Review", prompt = "Work" } = {}) {
  const workspace = shared ?? await realpath(await mkdtemp(path.join(tmpdir(), "nurel-review-check-")))
  if (!shared) t.after(() => rm(workspace, { recursive: true, force: true }))
  const git = async (args, directory = workspace) => (await runGit(directory, args)).toString().trim()
  if (!shared) {
    await git(["init", "-q"])
    await appendFile(path.join(workspace, ".git", "config"), REPOSITORY_CONFIG)
    await mkdir(path.join(workspace, "src/api"), { recursive: true })
    await writeFile(path.join(workspace, "src/api/app.js"), "base\n")
    for (const [file, content] of Object.entries(baseFiles)) {
      await mkdir(path.dirname(path.join(workspace, file)), { recursive: true })
      await writeFile(path.join(workspace, file), content)
    }
    await git(["add", "."])
    await git(["commit", "-qm", "base"])
  }
  const store = await teamStore(workspace)
  const coordinator = { sessionID: "ses_main", directory: workspace }
  await store.registerCoordinator(coordinator)
  const frozen = snapshot(`coder-${randomUUID().slice(0, 8)}`)
  if (testConcurrency !== undefined) frozen.team.testConcurrency = testConcurrency
  frozen.team.test = command
  frozen.team.artifacts = artifacts
  if (godot) frozen.team.godot = true
  if (assetPolicy) frozen.team.assetPolicy = true
  if (assets) frozen.assets = assets
  if (challenge) frozen.team.challenge = challenge
  const [baseCommit, baseTree] = (await git(["rev-parse", "HEAD", "HEAD^{tree}"])).split("\n")
  const task = await store.createTask({ coordinator, snapshot: frozen, title, prompt, baseCommit, baseTree })
  await createTaskWorktree(workspace, task)
  await writeFile(path.join(task.worktree, "src/api/app.js"), "candidate\n")
  for (const [file, content] of Object.entries(files)) {
    if (content === null) { await rm(path.join(task.worktree, file), { force: true }); continue }
    await mkdir(path.dirname(path.join(task.worktree, file)), { recursive: true })
    await writeFile(path.join(task.worktree, file), content)
  }
  await commitTask(workspace, task, "feat: candidate")
  const candidate = await prepareTaskCandidate(workspace, task)
  const id = `review-${randomUUID().replaceAll("-", "")}`
  const review = { version: 1, id, taskID: task.id, coordinator, directory: path.join(workspace, ".nurel/reviews", id), candidate,
    base: { commit: task.baseCommit, tree: task.baseTree }, artifacts: [...artifacts] }
  await createReviewWorktree(workspace, review)
  await store.records("reviews").publish(`${id}.json`, review)
  let current = await store.bindSession(task.id, { revision: task.revision, sessionID: `ses_coder_${task.id}` })
  for (const state of ["running", "waiting-review", "reviewing", "approved"])
    current = await store.transition(task.id, { revision: current.revision, state, candidate, reviewID: id })
  return { workspace, store, task: current, review, git, folder: store.records(`review-checks/${id}`) }
}
