import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import { createReaClient } from "./rea-client.js"
import { reaDockerCommand, REA_VERSION, REA_DEFAULT_TIMEOUT_MS } from "./rea-settings.js"

// The Docker CLI exiting does not prove its container stopped. Track one exact
// container and verify its owner label before removing it; never sweep Docker.
export async function openReaRuntime(workspace, evidenceDirectory, settings, options = {}) {
  const owner = options.owner ?? randomUUID().replaceAll("-", "")
  const command = await reaDockerCommand(workspace, evidenceDirectory, settings, { ...options, owner })
  const docker = command[0]
  const name = `nurel-rea-${owner}`
  let closing
  const cleanup = () => cleanupReaContainer(workspace, owner, { docker })
  try {
    const client = await createReaClient({ command, cwd: workspace, timeoutMs: settings.timeoutMs ?? REA_DEFAULT_TIMEOUT_MS,
      startupTimeoutMs: options.startupTimeoutMs ?? 15000, closeTimeoutMs: options.closeTimeoutMs ?? 5000, onProgress: options.onProgress })
    if (client.identity.version !== REA_VERSION) {
      const error = new Error(`REA image must run version ${REA_VERSION}; observed ${client.identity.version ?? "unknown"}`)
      error.cleanup = await client.close()
      throw error
    }
    return {
      client, owner, container: name,
      close: () => closing ??= (async () => ({ owner, container: name, ...await client.close(), ...await cleanup() }))(),
    }
  } catch (error) {
    error.cleanup = { owner, container: name, ...error.cleanup, ...await cleanup() }
    throw error
  }
}

export async function cleanupReaContainer(workspace, owner, { docker = "docker" } = {}) {
  try {
    if (!/^[a-f0-9]{32}$/.test(owner)) throw new Error("REA container owner is unknown; retained")
    const name = `nurel-rea-${owner}`
    const workspaceID = createHash("sha256").update(await realpath(workspace)).digest("hex")
    const listed = await dockerCommand(docker, ["container", "ls", "--all", "--no-trunc", "--filter", `name=^/${name}$`, "--format", "{{.ID}}"])
    if (listed.code !== 0) throw new Error(listed.stderr || "Cannot verify REA container state")
    const ids = listed.stdout.trim().split(/\s+/).filter(Boolean)
    if (!ids.length) return { containerStopped: "verified" }
    if (ids.length !== 1 || !/^[a-f0-9]{64}$/.test(ids[0])) throw new Error("Unexpected REA container identity")
    const inspected = await dockerCommand(docker, ["container", "inspect", ids[0]])
    if (inspected.code !== 0) throw new Error(inspected.stderr || "Cannot verify REA container ownership")
    const records = JSON.parse(inspected.stdout)
    if (records.length !== 1 || records[0].Id !== ids[0] || records[0].Name !== `/${name}`
      || records[0].Config?.Labels?.["io.nurelcode.rea.owner"] !== owner
      || records[0].Config?.Labels?.["io.nurelcode.rea.workspace"] !== workspaceID
      || records[0].Config?.Labels?.["io.nurelcode.feature"] !== "rea")
      throw new Error("REA container ownership does not match; retained")
    const removed = await dockerCommand(docker, ["container", "rm", "--force", ids[0]])
    if (removed.code !== 0) throw new Error(removed.stderr || "Cannot stop owned REA container")
    return { containerStopped: "verified" }
  } catch (error) { return { containerStopped: "unknown", containerError: error.message } }
}

function dockerCommand(executable, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"], shell: false })
    const stdout = [], stderr = []
    let bytes = 0
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("REA container cleanup command timed out; settlement unverified")) }, 5000)
    const collect = (target, chunk) => {
      bytes += chunk.length
      if (bytes > 65536) { child.kill("SIGKILL"); reject(new Error("REA container cleanup response exceeds its bound")); return }
      target.push(chunk)
    }
    child.stdout.on("data", (chunk) => collect(stdout, chunk))
    child.stderr.on("data", (chunk) => collect(stderr, chunk))
    child.once("error", (error) => { clearTimeout(timer); reject(error) })
    child.once("close", (code) => {
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") })
    })
  })
}
