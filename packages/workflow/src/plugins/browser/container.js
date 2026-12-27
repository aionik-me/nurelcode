import { randomUUID } from "node:crypto"
import net from "node:net"
import path from "node:path"
import { alive } from "../../lock.js"
import { listServices } from "../../services.js"
import { runTool } from "../libraries.js"

// NurelCode's browser in a container, for Linux systems that lack its libraries: the official
// Playwright image supplies them, and the browser itself is NurelCode's pinned build, mounted
// read-only. A container runtime is detected (rootless podman first, then docker), never installed.
// The interface is a launch like any other browser's (command, arguments, stop), so later tools that
// need system packages can run the same way.
export const CONTAINER_IMAGE = "mcr.microsoft.com/playwright:v1.64.1-noble@sha256:7852dc5a7d72f5fe458a597d690f6c42fbc8e9e26ddfa95f8e6ef552558d9bbf"

// The first runtime that answers: { runtime, rootless, network }. Rootless podman with pasta lets the
// container reach only this machine's local servers' ports; otherwise the container shares this
// machine's network.
export async function findContainerRuntime({ env = process.env, run = runTool } = {}) {
  for (const runtime of ["podman", "docker"]) {
    const info = await run(runtime, ["info", "--format", "{{json .}}"], { env, timeoutMs: 15000 }).then((result) => JSON.parse(result.stdout), () => undefined)
    if (!info) continue
    if (runtime === "docker") return { runtime, rootless: (info.SecurityOptions ?? []).some((option) => /rootless/.test(option)), network: "host" }
    const rootless = info.host?.security?.rootless === true
    return { runtime, rootless, network: rootless && info.host?.pasta?.executable ? "pasta" : "host" }
  }
}

export async function pullImage(runtime, { env, signal, run = runTool, image = CONTAINER_IMAGE } = {}) {
  await run(runtime.runtime, ["pull", image], { env, signal, timeoutMs: 30 * 60000 })
  return image
}

// The container command for one view: the browser's profile lives inside the container, which is
// removed when the view ends. With pasta, the container's localhost:PORT reaches this machine's port
// (-T) for the app's port and every port this user's servers listen on now, so a front end on one
// port reaches its API on another; DevTools is published on this machine's loopback only (-t).
export async function containerLaunch(record, flags, { url, run = runTool, listeners = () => listServices({ described: false }) } = {}) {
  // A view's container is removed when the view ends; one whose NurelCode was killed outright is
  // removed here, at the next view: its name carries the process that started it.
  const names = await run(record.container.runtime, ["ps", "-a", "--filter", "name=nurel-browser-", "--format", "{{.Names}}"], { timeoutMs: 30000 }).then((result) => String(result.stdout ?? "").split("\n"), () => [])
  const stale = names.map((item) => /^nurel-browser-(\d+)-[0-9a-f]+$/.exec(item.trim())).filter((match) => match && !alive(Number(match[1]))).map((match) => match[0])
  if (stale.length) await run(record.container.runtime, ["rm", "-f", ...stale], { timeoutMs: 30000 }).catch(() => undefined)
  const name = `nurel-browser-${process.pid}-${randomUUID().replaceAll("-", "").slice(0, 12)}`
  const pasta = record.container.network === "pasta"
  const target = url ? new URL(url) : undefined
  const app = target && Number(target.port || (target.protocol === "https:" ? 443 : 80))
  const debug = pasta ? await freePort() : 0
  const listening = pasta ? (await listeners().catch(() => [])).map((service) => service.port) : []
  const ports = [...new Set([app, ...listening])].filter((port) => Number.isSafeInteger(port) && port > 0 && port !== debug)
  const args = containerArgs({ name, image: record.container.image, browser: path.dirname(record.executable), pasta, ports, debug, flags })
  return { command: record.container.runtime, args, stop: () => run(record.container.runtime, ["rm", "-f", name], { timeoutMs: 30000 }).catch(() => undefined) }
}

// podman splits pasta's options at commas, so each port is an -T of its own.
export function containerArgs({ name, image, browser, pasta, ports = [], debug, flags }) {
  const network = pasta ? [`--network=pasta:${ports.map((port) => `-T,${port},`).join("")}-t,127.0.0.1/${debug}`] : ["--network=host"]
  const own = flags.map((flag) => flag.startsWith("--user-data-dir=") ? "--user-data-dir=/tmp/nurel-profile"
    : flag === "--remote-debugging-port=0" && pasta ? `--remote-debugging-port=${debug}` : flag)
  return ["run", "--rm", "-i", "--init", "--name", name, ...network, "-v", `${browser}:/opt/nurel-browser:ro,z`, image,
    "/opt/nurel-browser/chrome-headless-shell", "--no-sandbox", "--disable-dev-shm-usage", ...(pasta ? ["--remote-debugging-address=0.0.0.0"] : []), ...own]
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}
