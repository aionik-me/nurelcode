// Probe one account from the actual runner. Only --generate submits work, using
// synthetic input and a temporary registry so no user project or settings change.
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { loadKeys } from "../src/keys.js"
import { connectModels, readConnect } from "../src/nurel-connect.js"
import { connectRole, refreshGatewayMedia } from "../src/plugins/connect.js"
import { loadRegistry, saveRegistry } from "../src/registry.js"
import { gatewayRole, gatewayVision } from "../src/vision.js"

const { values } = parseArgs({ options: {
  registry: { type: "string", default: process.env.NURELCODE_REGISTRY ?? fileURLToPath(new URL("../../../.nurel/workflow.json", import.meta.url)) },
  provider: { type: "string" }, generate: { type: "boolean" },
} })

async function probe() {
  const current = await loadRegistry(values.registry)
  const primary = current.main?.split("/")[0]
  const id = values.provider ?? (current.providers[primary]?.kind === "nurel" ? primary : Object.keys(current.providers).find((key) => current.providers[key].kind === "nurel"))
  const provider = current.providers[id]
  if (provider?.kind !== "nurel") throw new Error("Choose a configured Nurel Connect gateway with --provider NAME")
  if (provider.apiKeyEnv) await loadKeys([provider.apiKeyEnv])
  const members = Object.values(current.council?.members ?? {}).filter((member) => member.enabled)
  console.log(`Gateway ${id}. Council members enabled here: ${members.length}.`)
  const { doc } = await readConnect(provider, process.env, fetch, { timeoutMs: 6000 })
  const models = Object.fromEntries(connectModels(doc).map((entry) => [entry.name, entry.model]))
  const registry = { version: 1, providers: { [id]: { ...provider, models } }, main: null, specialists: {} }
  await refreshGatewayMedia(registry)
  const routes = {}
  for (const role of ["main", "coder", "vision", "reviewer"]) {
    routes[role] = role === "vision" ? gatewayVision(registry) : gatewayRole(registry, role)
    const model = routes[role] && models[routes[role].slice(id.length + 1)]
    console.log(`${role}  ${model ? model.gateway.state + " " + (model.gateway.serves ?? model.id) : "unavailable"}`)
    if (!model) process.exitCode = 1
  }
  const media = {}
  for (const role of ["image", "mesh", "video", "video-edit"]) {
    const offer = await connectRole(registry, role, { cached: true })
    media[role] = offer.capabilities
    console.log(`${role}  ${offer.missing ? "unavailable" : [offer.state, offer.serves, offer.capabilities?.status].filter(Boolean).join(" ")}`)
    if (offer.missing || !["up", "ready", "busy", "listed"].includes(offer.state)) process.exitCode = 1
  }
  if (!values.generate || process.exitCode) {
    console.log("Discovery only. Generation, motion analysis and review were not exercised.")
    return
  }
  registry.main = routes.main
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-qualification-"))
  await generate(workspace, registry, routes, media).finally(() => rm(workspace, { recursive: true, force: true }))
}

async function generate(workspace, registry, routes, media) {
  const { askModelAt } = await import("../src/endpoints.js")
  const { runImage } = await import("../src/plugins/image/run.js")
  const { runMesh } = await import("../src/plugins/mesh/run.js")
  const { runVideo } = await import("../src/plugins/video/run.js")
  const { runVideoEdit } = await import("../src/plugins/video-edit/run.js")
  const { continuityByShot, settled } = await import("../src/continuity.js")
  const options = { workspace, directory: workspace, registry: path.join(workspace, "workflow.json"), native: true, deadline: Date.now() + 1200000 }
  await saveRegistry(options.registry, registry)
  for (const role of ["main", "coder"]) {
    const answer = await askModelAt(registry, routes[role], "What does 6 * 7 evaluate to in JavaScript? Reply with the digits alone.", [], workspace, process.env, fetch, AbortSignal.timeout(60000), { effort: "low", maxTokens: 2048 })
    if (answer.trim() !== "42") throw new Error(`${role} did not return the expected answer`)
    console.log(`${role} answered correctly`)
  }
  const image = await runImage({ ...options, args: { prompt: "One blue rubber ball with a single white stripe on a plain matte floor, side view.", output: "ball.png" } })
  console.log(`Image received (${image.bytes} bytes)`)
  const mesh = await runMesh({ ...options, findGate: false, args: { image: image.file, output: "ball.glb" } }).catch(() => undefined)
  const inspected = mesh?.model && !mesh.model.error && !mesh.model.inspectError
  console.log(inspected ? "Mesh inspected" : "Mesh generation or inspection incomplete")
  if (!inspected) process.exitCode = 1
  const verify = async (role, video) => {
    const id = video.frames?.shot
    if (!id) throw new Error(`${role} returned no frames`)
    await settled([id])
    const review = (await continuityByShot(workspace)).get(id)
    const major = review?.findings.filter((item) => item.status === "open" && item.severity === "major").length
    console.log(`${role}  ${review?.checked ?? "missing review"}  ${review?.by ?? "no reader"}  analysis ${review?.analysis ?? "missing"}  major findings ${major ?? "unknown"}`)
    if (review?.checked !== "checked" || review.analysis !== "received" || !video.motion || major || !review.by?.startsWith(routes.vision + ",") || review.judge !== routes.reviewer) process.exitCode = 1
  }
  const video = await runVideo({ ...options, args: { output: "roll.mp4", shot: { plan: "roll", camera: "static" },
    prompt: "A red rubber ball with one white stripe rolls left to right on a plain matte floor without slipping or bouncing. Fixed side view." } })
  await verify("video", video)
  const editor = media["video-edit"]
  const seconds = editor?.fps > 0 && editor.frames?.max > 0 ? Math.floor(editor.frames.max / editor.fps) : undefined
  const edit = await runVideoEdit({ ...options, args: { output: "edit.mp4", shot: { plan: "recolor", camera: "static" },
    source_video: video.file, ...(seconds && (video.seconds ?? Infinity) > seconds ? { seconds } : {}), mode: "edit", references: [{ image: image.file }], prompt: "Change the red ball to blue. Preserve its stripe, rotation, ground contact and trajectory." } })
  await verify("video-edit", edit)
}

await probe().catch((error) => {
  console.error("Qualification incomplete.", error.cause?.code ?? error.code ?? error.message.slice(0, 240))
  process.exitCode = 1
})
