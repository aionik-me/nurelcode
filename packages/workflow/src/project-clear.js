import { randomUUID } from "node:crypto"
import { lstat, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"
import { createInterface } from "node:readline/promises"
import path from "node:path"
import { parseArgs } from "node:util"
import { fileURLToPath } from "node:url"
import { nurelFolders } from "./folders.js"
import { hostFiles } from "./host.js"
import { loadKeys } from "./keys.js"
import { withLock } from "./lock.js"
import { prepareConnectErasure } from "./nurel-connect.js"
import { workspaceRuntimes } from "./processes.js"
import { projectCache, projectScope } from "./project-scope.js"
import { recordDigest } from "./record-digest.js"
import { forgetProject, loadRegistry } from "./registry.js"
import { projectRuntimeLogs } from "./runtime-log.js"
import { markedProcesses, projectKey } from "./services.js"
import { projectSessions } from "./sessions.js"

const usage = `nurelcode project clear [--everything] [--local-only] [--apply]
nurelcode project clear --check
Run from the exact project root. Preview by default. Stop all NurelCode clients and hosts on this account before applying.
--check only asks Connect whether it supports deletion for this project. Sends no deletion requests.
Clear local sessions, project prompts, drafts, settings, trust records, tagged runtime logs, Connect discovery cache and .nurel.
--everything also erases all files in this folder including source and local Git history.
--local-only leaves Connect history untouched. Otherwise every Connect gateway must verify zero exchanges, caches and logs.
--apply requires a typed confirmation. There is no unattended confirmation.\n`

const absent = (error) => {
  if (error.code !== "ENOENT") throw error
}

export async function clearCommand(args, { workspace, registry, env = process.env, write = (text) => process.stdout.write(text), ask, transport }) {
  const { values } = parseArgs({ args, options: { check: { type: "boolean" }, everything: { type: "boolean" }, apply: { type: "boolean" },
    "local-only": { type: "boolean" }, help: { type: "boolean", short: "h" } } })
  if (values.help) return write(usage)
  if (values.check && (values.apply || values.everything || values["local-only"]))
    throw new Error("Use --check on its own. It cannot be combined with --apply, --everything or --local-only.")
  const root = await realpath(workspace)
  const home = await realpath(env.HOME)
  const folders = nurelFolders(env)
  const local = path.join(root, ".nurel")
  const inside = (location) => location === root || location.startsWith(root + path.sep)
  const info = await lstat(root)
  const marker = await lstat(local).catch(absent)
  if (!marker?.isDirectory() || marker.dev !== info.dev || /[\x00-\x1f\x7f]/.test(root) || root === path.parse(root).root || path.dirname(root) === path.parse(root).root
    || root.split(path.sep).includes(".nurel") || [home, path.resolve(registry), fileURLToPath(import.meta.url), ...Object.values(folders)].some(inside))
    throw new Error("Choose the exact NurelCode project root with its own .nurel directory, outside your installation and home root.")
  const scope = await projectScope(root, env)
  const readSettings = async () => await lstat(registry).catch(absent) ? loadRegistry(registry) : undefined
  const settings = await readSettings()
  const gateways = (providers) => Object.entries(providers ?? {}).filter(([, item]) => item.kind === "nurel")
  const enabled = gateways(settings?.providers)
  const disabled = gateways(settings?.disabledProviders).map(([name]) => name)
  const preflight = async () => {
    const results = await Promise.allSettled(enabled.map(([name, provider]) => prepareConnectErasure(provider, scope.id, env, transport, (status) => {
      if (values.check && status === "pending") write(`${name} reports deletion still pending. Worker cleanup is unverified.\n`)
      if (values.check && status === "deleted") write(`${name} reports a previous deletion. Retry --apply to verify its receipt and finish local cleanup.\n`)
    })))
    const failures = results.flatMap((result, index) => {
      if (result.status === "fulfilled") return []
      if (["NUREL_ERASURE_LEGACY", "NUREL_ERASURE_BLOCKED"].includes(result.reason?.code))
        return [`${enabled[index][0]} cannot verify deletion. ${result.reason.message}\nConnect project ID ${scope.id}`]
      const status = result.reason?.status
      const hint = status === 404 ? historyHint(result.reason.gatewayCode)
        : status === 403 || status === 401 ? "Check account access."
        : "Check connectivity, credentials and support for verified project deletion."
      return [`Cannot verify project deletion support on ${enabled[index][0]}${Number.isInteger(status) ? " (HTTP " + status + ")" : ""}. ${hint}`]
    })
    if (failures.length) throw new Error([...failures, "No deletion started."].join("\n"))
    return results.map((result, index) => ({ name: enabled[index][0], erase: result.value }))
  }
  const unlock = () => loadKeys(enabled.map(([, provider]) => provider.apiKeyEnv).filter(Boolean), env)
  if (values.check) {
    write(`Project ${root}\nChecking Connect support only. Nothing will be deleted.\n`)
    if (!scope.id) throw new Error("No saved project identity. Start NurelCode in this project to tag future requests. Older untagged history cannot be verified.")
    if (disabled.length) throw new Error(`Re-enable disabled Connect gateways to check deletion support (${disabled.join(", ")}).`)
    if (!enabled.length) throw new Error("No Connect gateway configured.")
    await unlock()
    await preflight()
    return write(`Connect accepted the deletion preflight on ${enabled.map(([name]) => name).join(", ")}. Worker cleanup still requires verified deletion receipts.\n`)
  }
  const destinations = (config) => JSON.stringify([config?.providers, config?.disabledProviders].map((providers) =>
    gateways(providers).map(([name, item]) => [name, item.baseURL, item.apiKeyEnv, item.gateway?.id])))
  const logs = await projectRuntimeLogs(env, scope.key)
  const sessions = await projectSessions(root, env)
  const target = values.everything ? root : local
  const names = (await readdir(target)).sort()
  const localOnly = values["local-only"]
  write(`Project ${root}\nClear ${sessions.length} sessions, ${logs.length} tagged runtime logs, prompts, editor drafts, trust, project preferences, previews, Connect discovery cache and ${target} contents (${names.length} entries).\n`)
  write("This includes generated assets, agent worktrees and any uncommitted work in .nurel.\n")
  write(values.everything ? "Includes source, hidden files, uncommitted work and local Git history.\n" : "Keeps files outside .nurel including source and Git history.\n")
  write(localOnly ? "Connect skipped. Remote history will remain.\n" : `Connect gateways ${enabled.map(([name]) => name).join(", ") || "none configured"}. ${scope.id ? "Each gateway must verify zero remaining exchanges, caches and logs." : "No project identity for legacy history."}\n`)
  if (!localOnly && disabled.length) write(`Re-enable disabled Connect gateways to verify deletion (${disabled.join(", ")}).\n`)
  write("Separate copies, external exchanges, removed providers, remote Git repositories, backups, shared databases and untagged history are outside this operation.\n")
  if (!values.apply) return write("Preview only. Add --apply to confirm.\n")
  if (!localOnly && (!scope.id || !enabled.length || disabled.length)) throw new Error("Cannot verify Connect deletion. Use --local-only only if you intend to keep remote history.")
  if (!ask && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error("Use an interactive terminal for project deletion.")
  const phrase = `${values.everything ? "ERASE EVERYTHING" : "CLEAR"} ${root}${localOnly ? " LOCAL ONLY" : ""}`
  const terminal = ask ? undefined : createInterface({ input: process.stdin, output: process.stdout })
  const prompt = `Type this line to continue, or press Enter to cancel\n${phrase}\n> `
  const answer = ask ? await ask(prompt) : await terminal.question(prompt).finally(() => terminal.close())
  if (!answer) return write("Cancelled. Nothing deleted.\n")
  // Accept horizontal padding from terminal selections around CLEAR only.
  // A folder whose name ends in a space still needs that space verbatim.
  const line = values.everything ? answer : answer.replace(/^[\p{Zs}\t]+/u, "")
  const confirmation = values.everything || /\p{Zs}$/u.test(phrase) ? line : line.replace(/[\p{Zs}\t]+$/u, "")
  if (confirmation !== phrase) {
    const hint = confirmation.startsWith(">") ? "Omit the > prompt." : "Copy the whole confirmation line, including the exact project path."
    return write(`Confirmation did not match. Nothing deleted. Run again. ${hint}\n`)
  }
  // Keychain lookups may prompt. Only unlock keys after confirmation and
  // before taking the database lock, never for a preview or local cleanup.
  if (!localOnly) await unlock()
  const verify = async () => {
    const now = await lstat(root)
    const folder = await lstat(local)
    if (now.ino !== info.ino || now.dev !== info.dev || folder.ino !== marker.ino || folder.dev !== marker.dev || await realpath(root) !== root)
      throw new Error("Project changed since preview. Preview again.")
    if (JSON.stringify((await readdir(target)).sort()) !== JSON.stringify(names)) throw new Error("Folder contents changed. Preview again.")
    if ((await projectScope(root, env)).id !== scope.id || !localOnly && destinations(await readSettings()) !== destinations(settings))
      throw new Error("Project identity or Connect gateways changed. Preview again.")
    if ((await workspaceRuntimes(root)).length || (await markedProcesses(projectKey(root))).length)
      throw new Error("Close the project and stop its services before clearing.")
    await checkRemovalBoundary(target)
    if (values.everything) {
      const git = path.join(root, ".git")
      const metadata = await lstat(git).catch(absent)
      if (metadata && !metadata.isDirectory()) throw new Error("This is a linked checkout. Remove it through its owning repository.")
      const folder = path.join(git, "worktrees")
      for (const name of await readdir(folder).catch(absent) ?? []) {
        const pointer = path.join(folder, name, "gitdir")
        if (await realpath(pointer) !== pointer) throw new Error("Refusing redirected Git worktree metadata.")
        const destination = (await readFile(pointer, "utf8")).trimEnd()
        if (!inside(await realpath(path.resolve(folder, name, destination)))) throw new Error("Another worktree depends on this project. Detach it before clearing.")
      }
    }
  }
  await projectSessions(root, env, { clear: {
    async before(rows) {
      await verify()
      if (JSON.stringify(rows) !== JSON.stringify(sessions) || JSON.stringify(await projectRuntimeLogs(env, scope.key)) !== JSON.stringify(logs))
        throw new Error("Project changed. Preview again.")
      if (!localOnly) {
        const plans = await preflight()
        await verify()
        for (const plan of plans) {
          await plan.erase(() => write(`${plan.name} accepted deletion. Waiting for worker verification…\n`)).catch((error) => {
            if (["NUREL_ERASURE_LEGACY", "NUREL_ERASURE_BLOCKED"].includes(error.code))
              throw new Error(`Deletion on ${plan.name} is unverified. Some remote data may already be deleted. Local data and project identity were kept. ${error.message}\nConnect project ID ${scope.id}`, { cause: error })
            if (error.code === "NUREL_ERASURE_PENDING")
              throw new Error(`Deletion on ${plan.name} is still pending and unverified. Local data and project identity were kept. Check with nurelcode project clear --check and retry --apply with the same account.\nConnect project ID ${scope.id}`, { cause: error })
            throw new Error(`Deletion on ${plan.name} is unverified. Some remote data may already be deleted. Local data and project identity were kept. Retry with the same account.`, { cause: error })
          })
          write(`${plan.name} verified deletion. The receipt and independent read-back agree on 0 remaining exchanges, caches and logs.\n`)
        }
        await verify()
      }
    },
    async after() {
      await verify()
      if (settings) await forgetProject(registry, root)
      for (const name of ["permissions.json", "lessons-trust.json", "testing-trust.json"]) {
        const file = path.join(folders.state, name)
        if (await lstat(file).catch(absent)) await withLock(file + ".lock", async () => {
          const entries = JSON.parse(await readFile(file, "utf8"))
          if (!Object.hasOwn(entries, root)) return
          delete entries[root]
          const tmp = file + "." + randomUUID()
          await writeFile(tmp, JSON.stringify(entries), { flag: "wx", mode: 0o600 })
          await rename(tmp, file)
        })
      }
      const host = hostFiles(root, env)
      for (const log of logs) {
        if (await realpath(log) !== log || !(await lstat(log)).isFile()) throw new Error("Refusing to remove redirected runtime logs.")
        await rm(log)
      }
      for (const file of [host.log, host.record, host.screen, path.join(folders.state, "project-prompts", scope.key),
        ...(scope.id ? [projectCache(env, scope.id)] : []),
        path.join(folders.state, "unsaved-edits", scope.key.slice(0, 24) + ".json"),
        path.join(folders.cache, "integration-previews", recordDigest(root))]) {
        if (await lstat(file).catch(absent)) {
          if (await realpath(file) !== file) throw new Error("Refusing to follow redirected project state.")
          await rm(file, { recursive: true })
        }
      }
      await verify()
      if (values.everything) {
        for (const name of names) if (name !== ".nurel") await rm(path.join(root, name), { recursive: true })
      }
      await rm(local, { recursive: true })
      if (!localOnly) await rm(scope.file, { force: true })
    },
  } })
  write("Local project cleared.\n")
}

// Recursive removal follows mounted directories, even when the mount is a
// bind mount reporting the same device as its parent.
async function checkRemovalBoundary(target) {
  const mounts = async () => {
    if (process.platform === "linux")
      return (await readFile("/proc/self/mountinfo", "utf8")).trim().split("\n").map((line) => line.split(" ")[4].replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))))
    if (process.platform === "darwin") {
      const { execFile } = await import("node:child_process")
      const { promisify } = await import("node:util")
      const { stdout } = await promisify(execFile)("/sbin/mount")
      return stdout.split("\n").flatMap((line) => line.match(/ on (.+) \(/)?.[1] ?? [])
    }
    return []
  }
  if ((await mounts()).some((folder) => folder === target || folder.startsWith(target + path.sep)))
    throw new Error("Unmount filesystems inside the deletion target before clearing.")
}

// A gateway may include sensitive request details in its message. Show only known diagnostics.
function historyHint(code) {
  if (code === "project_unknown") return "This account has no matching project history. Check the original account and project identity."
  if (code === "not_found") return "The project history route may be missing. Check the running gateway version on each replica."
  return "Check the project history route and project ownership."
}
