import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { rmSync } from "node:fs"
import { appendFile, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { teamStore } from "../../src/team-store.js"
import { REPOSITORY_CONFIG } from "./repository-config.js"
import { removeLast } from "./remove-last.js"

// A workspace on branch main with two commits and a team store. Candidates are built
// through a temporary index, so building one never touches the checkout or its index.
export async function repository(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-integrate-")))
  removeLast(t, directory)
  const git = (args, { env, input } = {}) => execFileSync("git", args, { cwd: directory, env: env ?? process.env, input, encoding: "utf8" }).replace(/\n$/, "")
  git(["init", "-q", "-b", "main"])
  await appendFile(path.join(directory, ".git", "config"), REPOSITORY_CONFIG)
  await mkdir(path.join(directory, "src"))
  await writeFile(path.join(directory, "src/app.js"), "export const app = 1\n")
  await writeFile(path.join(directory, "README.md"), "fixture\n")
  git(["add", "."])
  git(["commit", "-qm", "initial"])
  await writeFile(path.join(directory, "src/app.js"), "export const app = 2\n")
  git(["commit", "-qam", "base"])
  const head = () => {
    const [commit, tree] = git(["rev-parse", "HEAD", "HEAD^{tree}"]).split("\n")
    return { commit, tree }
  }
  // changes: { path: "content" | null (delete) | { symlink: "target" } }
  const commit = (parent, changes, message = "nurel: candidate") => {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(directory, ".git", `fixture-index-${randomUUID()}`) }
    git(["read-tree", parent], { env })
    for (const [name, content] of Object.entries(changes)) {
      if (content === null) git(["update-index", "--force-remove", "--", name], { env })
      if (content === null) continue
      const link = typeof content === "object"
      const blob = git(["hash-object", "-w", "--stdin"], { input: link ? content.symlink : content })
      git(["update-index", "--add", "--cacheinfo", `${link ? "120000" : "100644"},${blob},${name}`], { env })
    }
    const tree = git(["write-tree"], { env })
    rmSync(env.GIT_INDEX_FILE, { force: true })
    return { commit: git(["commit-tree", tree, "-p", parent, "-m", message]), tree }
  }
  // What integration must either advance exactly or leave alone.
  const checkout = () => ({ ref: git(["rev-parse", "refs/heads/main"]), index: git(["write-tree"]), status: git(["status", "--porcelain", "--untracked-files=all"]) })
  return { directory, git, head, commit, checkout, store: await teamStore(directory), taskID: `task-${"a".repeat(32)}` }
}
