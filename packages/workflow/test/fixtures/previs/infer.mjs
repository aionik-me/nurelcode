// Opt in to one real generation in an isolated directory containing the synthetic shot.
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { parseArgs } from "node:util"
import { continuityByShot, settled } from "../../../src/continuity.js"
import { loadKeys } from "../../../src/keys.js"
import { connectModels, readConnect } from "../../../src/nurel-connect.js"
import { connectRole, refreshGatewayMedia } from "../../../src/plugins/connect.js"
import { runImage } from "../../../src/plugins/image/run.js"
import { runVideoEdit } from "../../../src/plugins/video-edit/run.js"
import { runVideo } from "../../../src/plugins/video/run.js"
import { loadRegistry, saveRegistry } from "../../../src/registry.js"
import { gatewayRole } from "../../../src/vision.js"

const { values } = parseArgs({ options: {
  registry: { type: "string" }, workspace: { type: "string" }, generate: { type: "string" }, painted: { type: "boolean" }, seed: { type: "string", default: "7349" },
} })
const seed = Number(values.seed)
if (!values.registry || !values.workspace || !["guided", "baseline", "still"].includes(values.generate) || !Number.isSafeInteger(seed) || seed < 0)
  throw new Error("Give --registry FILE --workspace SCRATCH --generate guided|baseline|still [--painted] [--seed INTEGER]")
const workspace = path.resolve(values.workspace)
const current = await loadRegistry(values.registry)
const id = current.main?.split("/")[0]
const provider = current.providers[id]
if (provider?.kind !== "nurel") throw new Error("Select a Nurel Connect gateway as the primary provider")
if (provider.apiKeyEnv) await loadKeys([provider.apiKeyEnv])
const { doc } = await readConnect(provider, process.env, fetch, { timeoutMs: 6000 })
const models = Object.fromEntries(connectModels(doc).map((entry) => [entry.name, entry.model]))
const registry = { version: 1, providers: { [id]: { ...provider, models } }, main: null, specialists: {} }
await refreshGatewayMedia(registry)
registry.main = gatewayRole(registry, "main")
const guided = values.generate === "guided"
const still = values.generate === "still"
const role = await connectRole(registry, still ? "image" : guided ? "video-edit" : "video", { cached: true })
if (!["up", "ready"].includes(role.state)) throw new Error(`Waiting for an available engine (${role.state})`)
const name = `${values.generate}-${seed}${values.painted ? "-painted" : ""}`
const reference = values.painted ? "painted.png" : "look.png"
const scratch = await mkdtemp(path.join(tmpdir(), "nurel-previs-registry-"))
const options = { workspace, directory: workspace, registry: path.join(scratch, "workflow.json"), native: true, deadline: Date.now() + 1200000,
  context: { metadata: ({ title }) => console.log(title?.split(" (")[0]) } }
await generate().finally(() => rm(scratch, { recursive: true, force: true }))

async function generate() {
  await saveRegistry(options.registry, registry)
  if (still) {
    const start = Date.now()
    const image = await runImage({ ...options, args: {
      prompt: "Create a cinematic science-fiction film still of the scene in Picture 1. Precisely match its framing, perspective and positions. One glossy tangerine-orange metallic orb with a thin black equatorial band hovering at the lower left, three small glowing orange rectangular lights on the upper right wall. Moody cobalt steel maintenance bay with a cyan rim-lit central doorway, twin vertical light bars, gunmetal wall panels, subtle haze, realistic reflections and brilliant specular highlights on the orb. Wide landscape composition.",
      references: ["look.png"], size: "1280x704", output: "painted.png",
    } })
    console.log(image.file, role.serves, (Date.now() - start) / 1000, image.bytes)
    return
  }
  const args = {
    seed, size: "640x352", output: `${name}.mp4`,
    prompt: "One polished tangerine-orange hovering sphere with a thin dark equatorial band in an icy blue industrial chamber. It glides from the left to the center, briefly pauses midair at center, then moves right and settles in the right third. The camera slowly dollies forward. Three amber indicator lights fixed high on the right wall. Cinematic metallic surfaces, cyan light strips and subtle reflections.",
    shot: { plan: name, camera: "slow push-in", ends_on: "The sphere hovers in the right third, with the three amber lights above it." },
  }
  console.log(name, role.serves)
  const start = Date.now()
  const video = guided
    ? await runVideoEdit({ ...options, args: { ...args, mode: "edit", previs: true, source_video: "draft.mp4", references: [{ image: reference, frame_index: 0 }] } })
    : await runVideo({ ...options, args: { ...args, input_reference: reference, seconds: 3, sound: "silence" } })
  const seconds = (Date.now() - start) / 1000
  console.log(video.file, seconds, video.bytes)
  const shot = video.frames?.shot
  if (shot) await settled([shot])
  const review = (await continuityByShot(workspace)).get(shot)
  const report = { name, reference, seed, model: role.serves, seconds, jobSeconds: video.job?.seconds, totalSeconds: (Date.now() - start) / 1000, previs: video.previs, motion: video.motion,
    checked: review?.checked, analysis: review?.analysis, findings: review?.findings }
  await writeFile(path.join(workspace, `${name}.json`), JSON.stringify(report, null, 2) + "\n", { flag: "wx" })
  console.log(report.checked, report.analysis, report.findings?.length)
}
