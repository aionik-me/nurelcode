import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { TUI_EXPECTATIONS, TUI_PROFILES } from "../src/engine/ui.js"
import { FILES_PROJECT, apiMembers, filesContract, observeFiles } from "../src/runtime-verify.js"
import { removeLast } from "./fixtures/remove-last.js"

test("the runtime-upgrade TUI contract names the Files and Changes SDK calls", () => {
  // These views run on the attached machine too: their API dependencies must be checked before
  // admitting a candidate, even when the local-git path hides them on the runtime's own machine.
  const members = TUI_EXPECTATIONS.members(TUI_PROFILES["1.19"])
  assert.deepEqual(["client.file.list", "client.file.read", "client.find.files", "client.path.get", "client.vcs.get", "client.vcs.status", "client.vcs.diff"]
    .filter((member) => !members.includes(member)), [], "runtime verify leaves Files/Changes SDK calls unprobed")
})

// A candidate's TUI API holding every member the 1.19 profile names except `without`.
function candidateAPI(without = []) {
  const api = {}
  TUI_EXPECTATIONS.members(TUI_PROFILES["1.19"]).filter((member) => !without.includes(member)).forEach((member) => {
    const keys = member.split(".")
    keys.slice(0, -1).reduce((value, key) => value[key] ??= {}, api)[keys.at(-1)] = () => {}
  })
  return api
}

test("C14 fails a candidate lacking any one Files or Changes SDK call, and names it", () => {
  const profile = TUI_PROFILES["1.19"]
  const measured = (api) => apiMembers({ trace: [{ type: "api", profile: "1.19", version: "1.99.0", missing: TUI_EXPECTATIONS.missing(api, profile) }] })
  assert.equal(measured(candidateAPI()).ok, true, "a candidate with every member passes")
  ;["client.path.get", "client.vcs.get", "client.vcs.status", "client.vcs.diff", "client.file.list", "client.find.files"].forEach((member) =>
    assert.deepEqual(measured(candidateAPI([member])), { ok: false, detail: `the 1.19 profile's TUI API lacks ${member}` }))
  const api = candidateAPI()
  delete api.client.vcs
  assert.deepEqual(TUI_EXPECTATIONS.missing(api, profile), ["client.vcs.get", "client.vcs.status", "client.vcs.diff"], "a client without its vcs namespace lacks each of its calls")
})

// C25's private repository on this machine (the folder a TUI on the runtime's machine would read
// with local git), and the places observeFiles reads.
async function filesProject(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-files-contract-")))
  removeLast(t, directory)
  const repository = path.join(directory, "repository")
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repository, env, encoding: "utf8" })
  const write = (files) => Promise.all(Object.entries(files).map(async ([file, text]) => {
    await mkdir(path.dirname(path.join(repository, file)), { recursive: true })
    await writeFile(path.join(repository, file), text)
  }))
  await write(FILES_PROJECT.committed)
  git("init", "-q", "-b", "main")
  git("add", "-A")
  git("commit", "-q", "-m", "start")
  await write(FILES_PROJECT.edited)
  await mkdir(path.join(directory, "plain"))
  return { git, places: { repository, project: path.join(repository, FILES_PROJECT.folder), plain: path.join(directory, "plain"), elsewhere: path.join(directory, "elsewhere") } }
}

// The runtime as 1.19.4's server answers the Files panel and Changes view (measured): its VCS status
// and git-mode diff name the project's changes alone from the repository's top, git's own patches,
// and an untracked file of a subfolder project has an empty patch; its file status lists nothing;
// outside git its worktree is the filesystem's root. `change` replaces any of its answers.
function runtime119(project, change = {}) {
  const reply = (data) => Promise.resolve({ data })
  const places = project.places
  const inProject = (directory) => directory === places.project
  const status = [{ file: "app/a/notes.txt", additions: 1, deletions: 0, status: "modified" }, { file: "app/new.txt", additions: 1, deletions: 0, status: "added" },
    { file: "app/notes.txt", additions: 1, deletions: 0, status: "modified" }]
  const diff = [{ file: "app/a/notes.txt", patch: project.git("diff", "--", "app/a/notes.txt"), additions: 1, deletions: 0, status: "modified" },
    { file: "app/new.txt", patch: "Index: app/new.txt\n===================================================================\n--- app/new.txt\t\n+++ app/new.txt\t\n", additions: 0, deletions: 0, status: "added" },
    { file: "app/notes.txt", patch: project.git("diff", "--", "app/notes.txt"), additions: 1, deletions: 0, status: "modified" }]
  const answers = { worktree: (directory) => inProject(directory) ? places.repository : "/", status, diff, fileStatus: () => reply([]), ...change }
  return {
    file: { list: () => reply([{ name: "a" }, { name: "new.txt" }, { name: "notes.txt" }]), ...answers.fileStatus ? { status: answers.fileStatus } : {} },
    path: { get: (options) => reply({ worktree: answers.worktree(options.directory), directory: options.directory }) },
    vcs: { get: () => reply({ branch: "main", default_branch: "main" }), status: (options) => reply(inProject(options.directory) ? answers.status : []),
      diff: (options) => reply(inProject(options.directory) ? answers.diff : []) },
  }
}

test("C25 passes the Files and Changes API as 1.19.4 answers it, and reports its stub file status and empty untracked patch without failing", async (t) => {
  const project = await filesProject(t)
  const report = filesContract(await observeFiles(runtime119(project), project.places))
  assert.equal(report.ok, true, report.detail)
  assert.match(report.detail, /^3 changes by repository name, by project name a\/notes\.txt, new\.txt, notes\.txt; notes\.txt and a\/notes\.txt each get their own patch/)
  assert.match(report.detail, /file\.status lists 0 files \(unused; 1\.19\.4's lists none\), new\.txt's patch is empty in a subfolder project$/)
  // Neither observation is required: a file status that lists files or fails, an untracked patch with lines.
  const untracked = { file: "app/new.txt", patch: "diff --git a/app/new.txt b/app/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/app/new.txt\n@@ -0,0 +1 @@\n+not tracked\n", additions: 1, deletions: 0, status: "added" }
  const later = runtime119(project, { fileStatus: () => Promise.resolve({ data: [{ path: "app/notes.txt" }, { path: "app/new.txt" }] }) })
  later.vcs.diff = async () => ({ data: [...(await runtime119(project).vcs.diff({ directory: project.places.project })).data.filter((item) => item.file !== "app/new.txt"), untracked] })
  assert.match(filesContract(await observeFiles(later, project.places)).detail, /file\.status lists 2 files .*new\.txt's patch holds its lines/)
  const removed = filesContract(await observeFiles(runtime119(project, { fileStatus: undefined }), project.places))
  assert.equal(removed.ok, true)
  assert.match(removed.detail, /file\.status failed \(unused\): /)
})

test("C25 detects changed raw status, paths, twin diffs and folders outside Git, and names each", async (t) => {
  const project = await filesProject(t)
  const graded = async (change) => filesContract(await observeFiles(runtime119(project, change), project.places))
  const base = runtime119(project)
  const status = (await base.vcs.status({ directory: project.places.project })).data
  const diff = (await base.vcs.diff({ directory: project.places.project })).data
  // The raw contract changed, but the owned Changes view now filters repository entries outside the
  // project. Keep both checks: report the raw change without claiming the filtered file is shown.
  const wideObserved = await observeFiles(runtime119(project, { status: [...status, { file: "outside.txt", additions: 1, deletions: 1, status: "modified" }] }), project.places)
  const wide = filesContract(wideObserved)
  assert.equal(wide.ok, false)
  assert.equal(wide.detail, "vcs.status named app/a/notes.txt, app/new.txt, app/notes.txt, outside.txt, not app/a/notes.txt, app/new.txt, app/notes.txt")
  assert.deepEqual(wideObserved.changes.files.map((file) => file.path).sort(), FILES_PROJECT.changes.map((file) => file.path))
  // Names from the project folder, not the repository's top.
  assert.match((await graded({ status: status.map((item) => ({ ...item, file: item.file.slice(4) })) })).detail, /^vcs\.status named a\/notes\.txt, new\.txt, notes\.txt, not app\//)
  // The project as its own worktree: repository names are not mapped to project names.
  const flat = await graded({ worktree: (directory) => directory })
  assert.match(flat.detail, /^path\.get placed the project at .*\/repository\/app in .*\/repository\/app, not at .*\/repository\/app in .*\/repository; the Changes view lists app\/a\/notes\.txt/)
  assert.match(flat.detail, /a folder outside git reads as a repository$/)
  // Basenames cannot identify either project-relative twin; neither patch is accepted.
  const twins = await graded({ diff: diff.map((item) => ({ ...item, file: path.basename(item.file) })) })
  assert.equal(twins.ok, false)
  assert.equal(twins.detail, "notes.txt's diff is unavailable: The runtime's diff does not include notes.txt; a/notes.txt's diff is unavailable: The runtime's diff does not include a/notes.txt")
  // A diff that leaves a twin out.
  assert.equal((await graded({ diff: diff.filter((item) => item.file !== "app/a/notes.txt") })).detail, "a/notes.txt's diff is unavailable: The runtime's diff does not include a/notes.txt")
})
