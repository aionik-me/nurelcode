import { spawnSync } from "node:child_process"
import { chmodSync, constants, existsSync, writeFileSync } from "node:fs"
import { access, mkdir, readlink, realpath, stat, symlink } from "node:fs/promises"
import path from "node:path"

// The git NurelCode runs for its own work (worktrees, rebases, merges, reviews). macOS checks every
// launch of a program Apple did not sign, one at a time: a Homebrew git start costs 0.3-2 s on a
// busy machine, Apple's /usr/bin/git about 10 ms. /usr/bin/git is used only when it answers
// --version: without the developer tools it only offers to install them, and after an Xcode update
// whose license nobody accepted yet it refuses every command. NUREL_GIT names another git; it is
// read on each call, so a process can redirect its own git calls.
export function gitBinary() {
  const git = chosenGit()
  return process.env.NUREL_GIT_PROFILE ? profiledGit(git, process.env.NUREL_GIT_PROFILE) : git
}

function chosenGit() {
  if (process.env.NUREL_GIT) return process.env.NUREL_GIT
  apple.git ??= process.platform === "darwin" && existsSync("/usr/bin/git") && answers("/usr/bin/git") ? "/usr/bin/git" : "git"
  return apple.git
}

const apple = { git: undefined }

// The environment of a git that reads the project it runs in: ambient GIT_* routing (a hook's
// GIT_DIR, GIT_INDEX_FILE) dropped, no prompt, no optional locks (a read never holds the index lock
// a commit needs) and plain C messages.
export function gitEnvironment(env = process.env) {
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_"))), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" }
}

const answers = (git) => {
  const run = spawnSync(git, ["--version"], { encoding: "utf8", timeout: 10000 })
  return run.status === 0 && run.stdout.startsWith("git version")
}

// For measuring: NUREL_GIT_PROFILE names a file that gets one record per git start NurelCode
// makes, its arguments separated by \x1f and ended by \x1e. A small sh script beside the file,
// one per process, appends the record in one write and runs the chosen git in its place.
function profiledGit(git, log) {
  const script = `${log}.${process.pid}.sh`
  if (profiled.get(script) === git) return script
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
  writeFileSync(script, `#!/bin/sh\nprintf '%s\\036\\n' "$(printf '%s\\037' "$@")" >> ${quote(log)}\nexec ${quote(git)} "$@"\n`)
  chmodSync(script, 0o755)
  profiled.set(script, git)
  return script
}

const profiled = new Map()

// Each launched runtime keeps its own choice even when another launch selects a
// different Git. The original PATH and workspace resolve names before prepending
// this immutable command folder. The literal git choice keeps the original PATH.
export async function gitPathFolder(folder, options = {}) {
  const git = chosenGit()
  if (git === "git") return undefined
  const binary = await resolveGit(git, options.directory ?? process.cwd(), options.searchPath ?? process.env.PATH)
  const { createHash } = await import("node:crypto")
  const bin = path.join(folder, createHash("sha256").update(binary).digest("hex"))
  await mkdir(bin, { recursive: true })
  const link = path.join(bin, "git")
  await symlink(binary, link).catch(error => { if (error.code !== "EEXIST") throw error })
  // Concurrent callers can create the same link; an unexpected entry is kept.
  if (await readlink(link) !== binary) throw new Error(`Git command folder holds another entry: ${link}`)
  return bin
}

async function resolveGit(git, directory, searchPath) {
  const workspace = await realpath(directory)
  const roots = path.isAbsolute(git) || git.includes("/") || process.platform === "win32" && git.includes("\\") ? [path.resolve(workspace, git)]
    : (searchPath ?? (process.platform === "win32" ? "" : "/usr/bin:/bin")).split(path.delimiter).map(folder => path.resolve(workspace, folder, git))
  const extensions = process.platform === "win32" ? ["", ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)] : [""]
  const found = (await Promise.all(roots.flatMap(file => extensions.map(extension => file + extension)).map(async file => {
    if (!(await stat(file).catch(() => undefined))?.isFile()) return undefined
    return await access(file, constants.X_OK).then(() => true, () => false) ? file : undefined
  }))).find(Boolean)
  if (!found) throw new Error(`Cannot find executable Git choice: ${git}`)
  return found
}
