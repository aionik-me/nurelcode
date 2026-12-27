import { appendFile, mkdir, readFile, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { commitIdentity } from "./git-identity.js"
import { DEPENDENCY_FOLDERS } from "./team-artifacts.js"
import { runGit } from "./team-worktree.js"
import { RUNTIME, runtimeOwned } from "./engine/index.js"

// Making a project folder a Git repository for the coding team, which needs one: each coder works
// on a private branch in its own worktree. Main calls workflow_git_init, and the runtime asks the user
// (permission git_init) before anything changes. Never inside another repository
// (its subfolder belongs to that project) or for a home folder (or a folder above one).

const text = (bytes) => bytes.toString("utf8").replace(/\r?\n$/, "")
const names = (bytes) => bytes.toString("utf8").split("\0").filter(Boolean)
// More untracked files than a project's source usually has: build output or a dependency folder.
const MAX_INITIAL_FILES = 20000
// Files that usually hold credentials: once committed, every coder's worktree and branch has them.
// In any case: on a disk that ignores case (macOS's) .ENV is .env.
export const SECRET = /^(?:\.env(?:\.(?!example$|sample$|template$|dist$)[^/]+)?|\.envrc|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:pem|key|p12|pfx|keystore))$/i

// What workflow_git_init would do here: { init, commit }, or { done, text } when nothing is left
// to do. Throws the reason it may not.
export async function gitInitPlan(workspace, { commit }) {
  const home = await realpath(homedir()).catch(() => homedir())
  if (workspace === path.parse(workspace).root || workspace === home || home.startsWith(`${workspace}${path.sep}`))
    throw new Error(`${workspace} is ${workspace === home ? "your home folder" : "a folder that holds home folders or the whole disk"}, not a project. NurelCode does not make it a Git repository: open NurelCode in the project's own folder instead.`)
  const top = await runGit(workspace, ["rev-parse", "--show-toplevel"]).then(text, (error) => {
    if (/not a git repository/i.test(String(error.stderr ?? error.message))) return null
    throw new Error(`Git cannot tell whether ${workspace} is in a repository, so nothing was changed: ${String(error.stderr ?? error.message).trim().slice(0, 500)}`)
  })
  if (top !== null && await realpath(top) !== workspace)
    throw new Error(`${workspace} is inside the Git repository at ${top}. NurelCode does not create a repository inside another one: open NurelCode at ${top}, where coders can already work.`)
  const committed = top !== null && await runGit(workspace, ["rev-parse", "--verify", "--quiet", "HEAD"]).then(() => true, () => false)
  if (committed) return { done: true, text: `${workspace} is already a Git repository with commits; coders can start tasks. Nothing was changed.` }
  if (top !== null && !commit) return { done: true, text: `${workspace} is already a Git repository but has no commit yet, so coders cannot start. Call workflow_git_init with commit: true to commit the current files (the user allows it in a permission prompt), or the user commits them.` }
  return { init: top === null, commit }
}

// Runs the plan the user confirmed: git init, then (when agreed) a first commit of every file a
// .gitignore does not exclude, never the runtime's own folder. A dependency folder that is not
// ignored, or a very large first commit, stops before the commit with what to fix; the repository
// then stays as git init left it, with the runtime's folder excluded.
export async function initRepository(workspace, plan) {
  if (plan.init) await runGit(workspace, ["init", "-q"])
  const branch = await runGit(workspace, ["symbolic-ref", "--short", "HEAD"]).then(text, () => "the default branch")
  // The runtime's own folder (RUNTIME.projectFolder) is its state, never the project's: the
  // repository's own exclude list, which is never committed, keeps it out of every commit and status.
  const exclude = path.resolve(workspace, text(await runGit(workspace, ["rev-parse", "--git-path", "info/exclude"])))
  const rules = await readFile(exclude, "utf8").catch(() => "")
  if (!rules.split(/\r?\n/).includes(`${RUNTIME.projectFolder}/`)) {
    await mkdir(path.dirname(exclude), { recursive: true })
    await appendFile(exclude, `${rules && !rules.endsWith("\n") ? "\n" : ""}${RUNTIME.projectFolder}/\n`)
  }
  const made = plan.init ? `Made ${workspace} a Git repository (branch ${branch}).` : `${workspace} was already a Git repository.`
  if (!plan.commit) return `${made} It has no commit yet, so coders still cannot start: commit the starting files first (workflow_git_init with commit: true does it once the user allows it in its prompt).`
  // An unborn repository can already have staged files, even files now ignored. Gitlinks in
  // that index need the same refusal as an untracked folder holding its own repository.
  const listed = await Promise.all([
    runGit(workspace, ["ls-files", "--others", "--exclude-standard", "-z"]),
    runGit(workspace, ["ls-files", "--stage", "-z"]),
  ])
  const files = [...new Set([...names(listed[0]), ...names(listed[1]).map((entry) => entry.slice(entry.indexOf("\t") + 1)
    + (entry.startsWith("160000 ") ? "/" : ""))])].sort()
  // A dependency folder at any depth (packages/web/node_modules), even as a link. One in the runtime's
  // folder is there only when it was staged already; the runtime's folder is named as such.
  const exposed = [...new Set(files.flatMap((file) => {
    const parts = file.split("/")
    const at = parts.findIndex((part) => DEPENDENCY_FOLDERS.includes(part))
    return at < 0 ? [] : [parts.slice(0, at + 1).join("/")]
  }))]
  const named = exposed.find((folder) => !runtimeOwned(folder))
  if (exposed.length) return `${made} Nothing was committed: ${exposed.map((folder) => runtimeOwned(folder) ? `the runtime's folder (its ${folder.split("/").at(-1)})` : folder).join(", ")} ${exposed.length === 1 ? "is" : "are"} not ignored, and a dependency folder does not belong in the repository. `
    + `${named ? `Add it to .gitignore (for example: echo ${named}/ >> .gitignore)` : "Unstage the runtime's folder"}, then call workflow_git_init with commit: true again.`
  // Git lists a folder holding its own repository with a trailing slash; committed, it becomes a bare link.
  const nested = files.filter((file) => file.endsWith("/"))
  if (nested.length) return `${made} Nothing was committed: ${nested.slice(0, 5).join(", ")} ${nested.length === 1 ? "holds its own Git repository" : "hold their own Git repositories"}, which would be committed as an empty link. Move it out, or add it to .gitignore, then call workflow_git_init with commit: true again.`
  const secrets = files.filter((file) => SECRET.test(path.posix.basename(file)))
  if (secrets.length) return `${made} Nothing was committed: ${secrets.slice(0, 5).join(", ")}${secrets.length > 5 ? ` and ${secrets.length - 5} more` : ""} may hold credentials, which every coder's worktree would then carry. Add them to .gitignore (or ask the user to commit them knowingly), then call workflow_git_init with commit: true again.`
  if (files.length > MAX_INITIAL_FILES) return `${made} Nothing was committed: ${files.length} files would go into the first commit, more than a project's source usually has. Add a .gitignore for generated output first, then call workflow_git_init with commit: true again.`
  await runGit(workspace, ["add", "--all"])
  await runGit(workspace, [...await commitIdentity(workspace), "commit", "-q", "--allow-empty", "-m", "Initial commit"]).catch((error) => {
    throw new Error(`${made} The first commit failed, so nothing was committed: ${String(error.stderr ?? error.message).trim().slice(0, 800)}`)
  })
  const commit = text(await runGit(workspace, ["rev-parse", "--short", "HEAD"]))
  return `${made} Committed ${files.length} file${files.length === 1 ? "" : "s"} as "Initial commit" (${commit}). Coders can start tasks now.`
}
