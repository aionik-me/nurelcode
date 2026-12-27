import { constants } from "node:fs"
import { mkdir, lstat, open, realpath, rename, rm, writeFile } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import path from "node:path"
import { withLock } from "./lock.js"

export const REA_VERSION = "6.4.0"
export const REA_DEFAULT_TIMEOUT_MS = 15 * 60 * 1000
const IMAGE = /^(?:sha256:[a-f0-9]{64}|[a-zA-Z0-9./:_-]+@sha256:[a-f0-9]{64})$/
const KEYS = ["version", "enabled", "agent", "image", "timeoutMs", "memoryMiB", "cpus"]

// Local opt-in state. Neither a missing file nor an explicit disable needs
// Docker, REA, a different host Node, or any change to the normal agent registry.
export function validateReaSettings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !KEYS.includes(key))) throw new Error("Invalid REA project settings")
  if (value.version !== 1 || typeof value.enabled !== "boolean") throw new Error("REA settings need version 1 and a boolean enabled flag")
  if (value.agent !== undefined && (typeof value.agent !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value.agent))) throw new Error("Invalid REA source agent")
  if (value.image !== undefined && (typeof value.image !== "string" || !IMAGE.test(value.image))) throw new Error("REA image must be a local sha256 image ID or a repository digest")
  if (value.enabled && (!value.agent || !value.image)) throw new Error("Enable REA with an explicit agent and pinned image")
  for (const [key, minimum, maximum] of [["timeoutMs", 1000, 3600000], ["memoryMiB", 512, 65536], ["cpus", 1, 64]]) {
    if (value[key] !== undefined && (!Number.isSafeInteger(value[key]) || value[key] < minimum || value[key] > maximum)) throw new Error(`Invalid REA ${key}; use ${minimum}-${maximum}`)
  }
  return value
}

export async function loadReaSettings(workspace) {
  const root = await realpath(workspace)
  const folder = path.join(root, ".nurel")
  try {
    if (!(await lstat(folder)).isDirectory()) throw new Error("REA project state must use a real .nurel directory")
    const handle = await open(path.join(folder, "rea.json"), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > 16384) throw new Error("REA project settings must be a regular file no larger than 16 KiB")
      const buffer = Buffer.alloc(info.size + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      if (bytesRead !== info.size) throw new Error("REA project settings changed while reading")
      return validateReaSettings(JSON.parse(buffer.toString("utf8", 0, bytesRead)))
    } finally { await handle.close() }
  } catch (error) {
    if (error.code === "ENOENT") return undefined
    throw error
  }
}

export async function saveReaSettings(workspace, settings) {
  validateReaSettings(settings)
  const root = await realpath(workspace)
  const folder = path.join(root, ".nurel")
  await mkdir(folder, { recursive: true, mode: 0o700 })
  if (!(await lstat(folder)).isDirectory()) throw new Error("REA project state must use a real .nurel directory")
  await writeFile(path.join(folder, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 }).catch((error) => { if (error.code !== "EEXIST") throw error })
  const temporary = path.join(folder, `rea.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(settings, null, 2) + "\n", { flag: "wx", mode: 0o600 })
    await rename(temporary, path.join(folder, "rea.json"))
  } finally { await rm(temporary, { force: true }).catch(() => {}) }
}

export async function updateReaSettings(workspace, change, { recoverInvalid = false } = {}) {
  const folder = path.join(await realpath(workspace), ".nurel")
  await mkdir(folder, { recursive: true, mode: 0o700 })
  if (!(await lstat(folder)).isDirectory()) throw new Error("REA project state must use a real .nurel directory")
  await writeFile(path.join(folder, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 }).catch((error) => { if (error.code !== "EEXIST") throw error })
  return withLock(path.join(folder, "rea.lock"), async () => {
    const current = await loadReaSettings(workspace).catch((error) => { if (recoverInvalid) return; throw error })
    const settings = validateReaSettings(await change(current))
    await saveReaSettings(workspace, settings)
    return settings
  })
}

// Build only an argument vector. No process starts here; caller admission and
// feature enablement precede any Docker use. The per-job writable mount keeps
// another investigation's evidence outside this container's write scope.
export async function reaDockerCommand(workspace, evidenceDirectory, settings, options = {}) {
  validateReaSettings(settings)
  if (!settings.enabled) throw new Error("REA is disabled for this project")
  const root = await realpath(workspace)
  if (!(await lstat(evidenceDirectory)).isDirectory()) throw new Error("REA evidence path must be a real investigation directory")
  const evidence = await realpath(evidenceDirectory)
  const expected = path.join(root, ".nurel", "rea")
  if (path.dirname(evidence) !== expected || !/^job-[a-f0-9]{32}$/.test(path.basename(evidence))) throw new Error("REA evidence directory must belong to one project investigation")
  for (const directory of [path.join(root, ".nurel"), expected, evidence]) if (!(await lstat(directory)).isDirectory()) throw new Error("REA evidence path must use real directories")
  // Docker's mount parser uses commas, and --mount accepts no escaping for an
  // arbitrary comma in the host source. Refuse it rather than mount another path.
  if ([root, evidence].some((value) => /[,\n\r\0]/.test(value))) throw new Error("REA Docker paths cannot contain commas or line separators")
  const uid = options.uid ?? process.getuid?.()
  const gid = options.gid ?? process.getgid?.()
  if (![uid, gid].every((value) => Number.isSafeInteger(value) && value >= 0)) throw new Error("REA Docker requires an explicit local uid and gid")
  if (options.owner !== undefined && !/^[a-f0-9]{32}$/.test(options.owner)) throw new Error("Invalid REA container owner")
  return [options.docker ?? "docker", "run", "--interactive", "--rm", "--pull", "never", "--network", "none", "--read-only", "--cap-drop", "ALL",
    "--init", ...(options.owner ? ["--name", `nurel-rea-${options.owner}`, "--label", "io.nurelcode.feature=rea",
      "--label", `io.nurelcode.rea.owner=${options.owner}`, "--label", `io.nurelcode.rea.workspace=${createHash("sha256").update(root).digest("hex")}`,
      "--label", `io.nurelcode.rea.job=${path.basename(evidence)}`] : []),
    "--security-opt", "no-new-privileges", "--pids-limit", "128", "--memory", `${settings.memoryMiB ?? 4096}m`, "--cpus", String(settings.cpus ?? 2),
    "--user", `${uid}:${gid}`, "--workdir", root,
    "--mount", `type=bind,source=${root},target=${root},readonly`, "--mount", `type=bind,source=${evidence},target=/nurel-evidence`,
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=1073741824", "--env", "HOME=/tmp", "--env", "REA_MCP_INPUT_SCHEMA_PROFILE=compact",
    "--env", "REA_MCP_MAX_RESPONSE_BYTES=10485760",
    settings.image, "mcp"]
}
