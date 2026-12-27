import { lstat, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { nurelFolders } from "./folders.js"
import { withLock } from "./lock.js"
import { recordDigest } from "./record-digest.js"
import { readTaskApproval } from "./team-approval.js"
import { runBoundedCommand, runSetup } from "./team-command.js"
import { runGit, taskCandidate, verifyPinnedCandidate } from "./team-worktree.js"
import { resolveTesting } from "./test-tiers.js"

const git = async (directory, args) => (await runGit(directory, args, { timeoutMs: 60000 })).toString().trim()

// No queue entry, checkout of the target branch, or approval writes. The
// preview has its own Git index, refs and objects. Alternates avoid copying
// repository history or registering another worktree in the user's repo.
export async function previewTasks(store, identity, { tasks, check }, { machine, signal, env = process.env, deadline = Infinity } = {}) {
  const actor = await store.actor(identity)
  if (actor.role !== "coordinator") throw new Error("Only Main can preview an integration")
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > 8 || new Set(tasks).size !== tasks.length ||
    !tasks.every((id) => /^task-[a-f0-9]{32}$/.test(id)) || !["combine", "test", "play", "draft"].includes(check))
    throw new Error("Select 1–8 distinct task IDs in merge order and choose draft, combine, test or play")
  const draft = check === "draft"
  if (deadline <= Date.now()) throw new Error("No time left for a preview. Report pending work.")
  const workspace = store.workspace
  const cache = path.join(nurelFolders(env).cache, "integration-previews", recordDigest(workspace))
  await mkdir(cache, { recursive: true, mode: 0o700 })
  if ((await lstat(cache)).isSymbolicLink()) throw new Error("Preview folder is a link")
  const folder = await realpath(cache)
  return withLock(path.join(folder, "session"), async () => {
    await retire(folder)
    signal?.throwIfAborted()
    const target = await git(workspace, ["symbolic-ref", "--quiet", "HEAD"])
    if (!target.startsWith("refs/heads/")) throw new Error("Check out the integration target before previewing")
    const base = await git(workspace, ["rev-parse", "--verify", target])
    const selected = []
    for (const id of tasks) {
      signal?.throwIfAborted()
      const task = await store.task(id)
      if (task.coordinator.sessionID !== actor.sessionID || (draft
        ? !["running", "fixing", "waiting-review", "reviewing", "approved", "testing", "ready"].includes(task.state)
        : task.state !== "ready" || !task.candidate))
        throw new Error(`${id} must be a ${draft ? "committed active" : "reviewed, tested ready"} task owned by this Main session`)
      if (task.snapshot.team.target && target !== "refs/heads/" + task.snapshot.team.target)
        throw new Error(`${id} has a different integration target`)
      if (!draft) await readTaskApproval(store, task, { deadline: false })
      if (task.candidate) {
        await verifyPinnedCandidate(workspace, task, task.candidate)
        selected.push(task)
        continue
      }
      // A writer may still be working. Never serve its uncommitted files,
      // pin a submission, or approve a draft on the writer's behalf.
      const candidate = await taskCandidate(workspace, task)
      if (!candidate.files.length) throw new Error(`${id} has no committed changes yet.`)
      selected.push({ ...task, candidate, draftBranch: true })
    }
    const preview = { preview: true, target, base, check, candidates: selected.map((task) => ({ id: task.id, commit: task.candidate.commit })) }
    const directory = await mkdtemp(path.join(folder, "run-"))
    const info = await lstat(directory)
    const owner = { name: path.basename(directory), dev: info.dev, ino: info.ino }
    await writeFile(path.join(folder, "owner.json"), JSON.stringify(owner), { flag: "wx", mode: 0o600 }).catch(async (error) => {
      await rm(directory, { recursive: true })
      throw error
    })
    try {
      const result = await combine(workspace, directory, preview, selected, { machine, signal, env, deadline })
      signal?.throwIfAborted()
      if (result.passed && check !== "combine" && await git(directory, ["diff", "--no-ext-diff", "--name-only", preview.tree, "--"]))
        return { ...preview, passed: false, stale: true, summary: "The check modified tracked files. Discard this preview." }
      const latest = await Promise.all(selected.map(async (item) => {
        const task = await store.task(item.id)
        const commit = item.draftBranch ? await git(workspace, ["rev-parse", "--verify", "refs/heads/" + item.branch])
          .catch(() => undefined) : task.candidate?.commit
        return { task, commit }
      }))
      if (await git(workspace, ["rev-parse", "HEAD"]) !== base || await git(workspace, ["symbolic-ref", "--quiet", "HEAD"]) !== target ||
        latest.some(({ task, commit }, i) => task.state !== selected[i].state || task.coordinator.sessionID !== actor.sessionID || commit !== preview.candidates[i].commit))
        return { ...preview, passed: false, stale: true, summary: "The target or tasks moved. Discard this preview and refresh workflow_task_status." }
      if (draft) {
        const { passed, ...report } = result
        return { ...preview, ...report, draft: true, reachedEnd: passed, summary: "Draft only. Review and integration are still required. " + report.summary }
      }
      return { ...preview, ...result }
    } finally {
      await retire(folder, owner)
    }
  }, { timeoutMs: 0 })
}

async function combine(workspace, directory, preview, selected, options) {
  const objects = await git(workspace, ["rev-parse", "--path-format=absolute", "--git-path", "objects"])
  if (!path.isAbsolute(objects) || /[\r\n]/.test(objects)) throw new Error("Invalid Git object directory")
  await git(directory, ["init", "--quiet", "--template=", "--object-format=" + (preview.base.length === 64 ? "sha256" : "sha1")])
  await writeFile(path.join(directory, ".git/objects/info/alternates"), objects + "\n", { flag: "wx" })
  await git(directory, ["checkout", "--quiet", "--detach", preview.base])
  for (const item of preview.candidates) {
    options.signal?.throwIfAborted()
    const conflict = await git(directory, ["-c", "user.name=NurelCode", "-c", "user.email=preview@localhost", "-c", "rerere.enabled=false",
      "merge", "--no-ff", "--no-edit", "--no-gpg-sign", "-m", "Integration preview", item.commit]).then(() => undefined, async (error) => {
      const files = await git(directory, ["diff", "--name-only", "--diff-filter=U", "-z"])
      if (!files) throw error
      return { passed: false, task: item.id, conflicts: files.split("\0").filter(Boolean).slice(0, 40),
        summary: "Preview conflict. Assign a repair to the owner. No branch was changed." }
    })
    if (conflict) return conflict
  }
  preview.tree = await git(directory, ["rev-parse", "HEAD^{tree}"])
  if (preview.check === "combine") return { passed: true, summary: "Combined cleanly. No tests or approvals ran." }
  const deadline = Math.min(options.deadline, Date.now() + 600000)
  if (preview.check === "draft") {
    // No project setup, build, command or custom listener may run on a
    // provisional combination. Only the bounded static browser is available.
    const { playJourney } = await import("./play-journey.js")
    const result = await playJourney({ directory, workspace, ...options, deadline, staticOnly: true,
      context: { title: "Unreviewed draft", integrationPreview: preview } })
    return { passed: result.passed, summary: result.summary, cite: result.cite, warning: result.warning }
  }
  const team = selected[0].snapshot.team
  if (selected.some((task) => task.snapshot.team.setup !== team.setup || preview.check === "test" && task.snapshot.team.test !== team.test))
    throw new Error("Selected tasks have different setup or test commands. Align their testing settings first.")
  const testing = await resolveTesting(workspace, { registryTest: team.test, registrySetup: team.setup,
    run: { keys: ["setup", preview.check === "test" ? "full" : "serve"], env: options.env } })
  if (testing.refusal) throw new Error(testing.refusal)
  const command = testing.settings.full
  if (preview.check === "test" && !command) throw new Error("No project test configured. See nurelcode testing show.")
  if (testing.setup.command) {
    const setup = await execute(workspace, directory, testing.setup.command, "setup", Math.min(deadline, Date.now() + selected[0].snapshot.bounds.setupTimeoutMs), options)
    if (!setup.passed) return setup
    if (await git(directory, ["diff", "--no-ext-diff", "--name-only", preview.tree, "--"]))
      throw new Error("Setup changed tracked files. Cannot verify this integration preview.")
  }
  if (preview.check === "test") return execute(workspace, directory, command, "test", deadline, options)
  const { playJourney } = await import("./play-journey.js")
  const result = await playJourney({ directory, workspace, ...options, deadline,
    context: { title: "Integration preview", integrationPreview: preview } })
  return { passed: result.passed, summary: result.summary, cite: result.cite, warning: result.warning }
}

async function execute(workspace, directory, command, phase, deadline, { machine, signal, env }) {
  signal?.throwIfAborted()
  const slot = await machine?.acquire({ command, project: workspace, signal, long: true,
    until: Math.min(deadline, Date.now() + (await machine.settings()).waitMs), holdMs: deadline - Date.now() + 30000 })
  try {
    const run = machine?.run ?? runBoundedCommand
    const input = { directory, command, signal, deadline, env, maxOutputBytes: 4096 }
    const result = phase === "setup" ? await runSetup(run, input) : await run(input)
    return { phase, passed: result.passed, code: result.code, timedOut: result.timedOut, output: (result.stdout + "\n" + result.stderr).trim().slice(-4096) }
  } finally {
    await slot?.release()
  }
}

// Only the private run recorded under this project's exclusive lock. A
// replacement or unexpected folder is left for inspection, never swept.
async function retire(folder, expected) {
  const file = path.join(folder, "owner.json")
  const owner = await readFile(file, "utf8").then(JSON.parse).catch((error) => { if (error.code !== "ENOENT") throw error })
  if (expected && JSON.stringify(owner) !== JSON.stringify(expected)) throw new Error("Preview ownership changed. Cleanup refused.")
  if (owner === undefined) return
  if (!/^run-[a-zA-Z0-9]{6}$/.test(owner?.name)) throw new Error("Invalid integration preview owner")
  const directory = path.join(folder, owner.name)
  const info = await lstat(directory).catch((error) => { if (error.code !== "ENOENT") throw error })
  if (info) {
    if (!info.isDirectory() || info.dev !== owner.dev || info.ino !== owner.ino) throw new Error("Preview directory was replaced. Cleanup refused.")
    await rm(directory, { recursive: true, maxRetries: 3 })
  }
  await unlink(file)
}
