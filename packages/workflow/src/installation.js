import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { lstat, mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { confirmed, unconfirmed } from "./confirm.js"
import { nurelFolders } from "./folders.js"
import { gitBinary, gitEnvironment } from "./git-binary.js"
import { withLock } from "./lock.js"
import { findLaunchers, launcherScript } from "./shortcut.js"
import { publicBase, releaseOnMain, updateRoot } from "./update.js"

const run = promisify(execFile)
const repository = "https://github.com/aionik-me/nurelcode.git"
export const previousBase = "b7eeb078f0fb4fccb5121402230101bc185f8b12"
const entry = (root) => path.join(root, "packages/workflow/src/entry.js")

export async function installation(command, options, { root = updateRoot({}), home = homedir(), searchPath, source = repository, ancestor = previousBase } = {}) {
  const launchers = await findLaunchers(entry(root), { home, searchPath })
  if (!launchers.length) return "No managed launchers for this installation on PATH or in the default bin folders.\n"
  const migrate = command === "migrate"
  if (migrate && (await contains(root, publicBase) || await contains(root, ancestor)))
    return "This installation uses nurelcode update. Run nurelcode update --check to preview the next release.\n"
  const plan = [migrate ? `Switch to a fresh tagged installation from ${source}` : "Remove these managed commands",
    ...launchers.map((item) => `  ${item.file}`), "Keep the current checkout, runtime, settings, credentials, sessions and projects."].join("\n")
  if (options.check) return plan + "\n"
  const answer = await confirmed(plan + "\nContinue?", options)
  if (!answer.agreed) throw new Error(unconfirmed("Nothing changed", answer.asked))
  await mkdir(path.join(root, ".nurel"), { recursive: true })
  return withLock(path.join(root, ".nurel/update.lock"), async () => {
    if (!migrate) {
      await switchCommands(launchers, [])
      return "Removed managed commands. Run ./install in the checkout to restore them.\n"
    }
    const prepared = await installRelease({ root, home, source, ancestor, launchers })
    return `Installed ${prepared.tag} at ${prepared.target}. Restart NurelCode. Future releases use nurelcode update.\n`
  }, { timeoutMs: 2000, operation: "nurelcode " + command })
}

function contains(root, commit) {
  return git(root, ["merge-base", "--is-ancestor", commit, "HEAD"]).then(() => true, () => false)
}

// The caller holds the old checkout's update lock through verification and the launcher switch.
export async function installRelease({ root, home = homedir(), source, ancestor, launchers, expected }) {
  const parent = path.join(nurelFolders({ HOME: home }).data, "installs")
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const target = await mkdtemp(path.join(parent, "release-"))
  const prepared = await prepare(root, target, source, ancestor, launchers, expected).catch(async (error) => {
    await rm(target, { recursive: true, force: true })
    throw error
  })
  await switchCommands(launchers, prepared.scripts)
  return { tag: prepared.tag, target }
}

async function git(cwd, args) {
  return run(gitBinary(), ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: gitEnvironment(), timeout: 120000 })
}

// Only check out a release on the new main lineage. The old checkout may have
// edits, worktrees and local tags that must never be reset or pushed upstream.
async function prepare(root, target, source, ancestor, launchers, expected) {
  await git(target, ["clone", "--no-local", "--no-checkout", "--single-branch", "--branch", "main", source, "."])
  const release = await releaseOnMain(target, "origin/main")
  if (release.state) throw new Error(release.reason)
  if (expected && (release.tag !== expected.tag || release.commit !== expected.commit))
    throw new Error("The release changed during installation. Check for updates again.")
  await git(target, ["merge-base", "--is-ancestor", ancestor, release.commit])
  await git(target, ["checkout", "-B", "main", release.commit])
  const version = JSON.parse(await readFile(path.join(target, "package.json"), "utf8")).version
  if (release.tag !== "nurelcode-v" + version) throw new Error("Release tag and package version disagree")
  const folder = path.join(target, ".nurel")
  await mkdir(folder, { mode: 0o700 })
  const registry = path.join(root, ".nurel/workflow.json")
  const copied = path.join(folder, "workflow.json")
  if (launchers.some((item) => item.registry === registry))
    await writeFile(copied, await readFile(registry), { flag: "wx", mode: 0o600 })
  const managed = (item) => item.runtime.startsWith(path.join(root, ".nurel/runtime") + path.sep)
  const env = { ...process.env }
  for (const key of ["NURELCODE_UPDATE_CHECKOUT", "NURELCODE_REGISTRY", "NURELCODE_RUNTIME", "NURELCODE_OPENCODE"]) delete env[key]
  const execute = (args, extra) => run(process.execPath, args, { cwd: target, env: { ...env, ...extra }, timeout: 300000 })
  const pinned = launchers.some(managed) && (await execute(["--input-type=module", "-e",
    'import { pinRuntime, privateBinary } from "./packages/workflow/src/runtime.js"; await pinRuntime(); console.log(privateBinary())'])).stdout.trim().split("\n").at(-1)
  const scripts = []
  const checked = new Set()
  for (const item of launchers) {
    const settings = { ...item, entry: entry(target), node: process.execPath, runtime: managed(item) ? pinned : item.runtime,
      registry: item.registry === registry ? copied : item.registry }
    const key = JSON.stringify([settings.runtime, settings.registry])
    if (!checked.has(key)) {
      const vars = { NURELCODE_RUNTIME: settings.runtime, NURELCODE_REGISTRY: settings.registry }
      const result = await execute([settings.entry, "--version"], vars)
      if (!result.stdout.startsWith("NurelCode " + version + " (runtime ") || result.stdout.includes("runtime unknown"))
        throw new Error("The new installation failed its version check")
      await execute([settings.entry, "list"], vars)
      checked.add(key)
    }
    scripts.push(launcherScript(settings))
  }
  return { scripts, tag: release.tag }
}

async function switchCommands(launchers, scripts) {
  const changed = []
  try {
    for (const [index, item] of launchers.entries()) {
      const info = await lstat(item.file)
      if (!info.isFile() || await readFile(item.file, "utf8") !== item.text)
        throw new Error(`Launcher changed or is a link. Check ${item.file}`)
      const script = scripts[index]
      if (script) {
        const temp = item.file + "." + randomUUID()
        await writeFile(temp, script, { flag: "wx", mode: info.mode & 0o777 })
        await rename(temp, item.file).catch(async (error) => { await unlink(temp); throw error })
      } else await unlink(item.file)
      changed.push({ item, script, mode: info.mode & 0o777 })
    }
  } catch (error) {
    for (const change of changed.reverse()) {
      const current = await readFile(change.item.file, "utf8").catch((cause) => { if (cause.code !== "ENOENT") throw cause })
      if (current === change.script) await writeFile(change.item.file, change.item.text, { flag: current === undefined ? "wx" : "w", mode: change.mode })
    }
    throw error
  }
}
