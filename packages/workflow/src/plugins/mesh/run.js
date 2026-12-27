import { PROJECT_FILE } from "../godot/index.js"
import { randomUUID } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import { findGodot } from "../godot/install.js"
import { fileHash } from "../../video-use.js"
import { glbStats } from "../../glb-stats.js"
import { loadRegistry } from "../../registry.js"
import { checkMeshFindGate } from "../../asset-find-gate.js"
import { shotTask } from "../../screenshots.js"
import { checkModel, LIMITS } from "../blender/run.js"
import { connectRole, runJob, status } from "../connect.js"
import { readImage, resultPath, writeResult } from "../media.js"
import { verifyGodot } from "./verify.js"

// workflow_mesh: a 3D model (glTF binary) made from an image or description by the model Nurel
// Connect serves as @mesh, on this contract:
//   POST /v1/meshes { model, image (base64), prompt?, texture: true, format: "glb" } -> { id, status }
//   POST /v1/meshes { model: engine, prompt OR image, form?, largest_dimension_mm?, format: "glb" }
//   GET /v1/meshes/{id} -> its status and progress; GET /v1/meshes/{id}/content -> the .glb
// The .glb goes where the caller asks in its project or task worktree (else its .nurel/artifacts).
// With a Blender there (the Blender plugin), workflow_blender's own code then cleans it up for a web
// scene and checks it: stats, warnings and turntable renders recorded under its task, for /screens and
// that task's reviewer (src/plugins/blender/run.js checkModel).

const LIMIT = { seconds: 900, bytes: 256 * 1024 * 1024 }

// A cached hint only. runMesh checks the live engine list before dispatch.
export function meshNotes(capabilities) {
  const engines = Array.isArray(capabilities?.engines) ? capabilities.engines : [capabilities]
  const advertised = engines.filter((engine) => engine?.model && Array.isArray(engine.tasks))
  if (!advertised.length) return ""
  const text = advertised.find((engine) => engine.tasks.includes("text-to-3d"))
  if (!text && advertised.length === engines.length) return " The last Connect listing offered no text-to-3D route. For a description without a reference, prefer Blender when available."
  if (!text) return ""
  if (text.texture === false) return " The default text route produces procedural materials. Use an isolated image for surface detail. For precise silhouettes, modular repeats, moving parts or explicit material control use Blender when available."
  return " Connect advertises text-to-3D. Call directly with prompt, output and constraints. Omit engine for automatic selection. No reference image or capability probe needed."
}

export function meshTool(z, { taskID = false, capabilities, canDraw = false } = {}) {
  return {
    description: "Make a game prop or other 3D model (.glb) through Nurel Connect. Give prompt alone for text-to-3D when offered. Give image for a textured mesh from a PNG, JPEG or WebP. For procedural reconstruction give a single image and a supported form. Treat the result as a static draft. Check the geometry and dimensions. Use this tool instead of writing custom generation scripts or calling external APIs. It waits while the model works (minutes, with progress shown), up to timeout_seconds. Give output, a .glb path in your project, to put it where the project uses it; otherwise it goes to .nurel/artifacts. When NurelCode has Blender, the model is then cleaned up for three.js (transforms applied, doubled vertices merged, origin at the center of its base, scaled to size_m meters when given, decimated to max_triangles) and comes back with stats, warnings and turntable renders described by the vision model, which show under its task in /screens and go to its reviewer: check them before using the model." + meshNotes(capabilities),
    args: {
      ...canDraw ? { textured: z.boolean().describe("For a detailed static prop without a reference, set true with prompt to draw one isolated concept and reconstruct a textured GLB. Reuse a matching image instead when available. For precise repeated geometry or moving parts prefer Blender.").optional() } : {},
      image: z.string().max(1000).describe("One object in a project image. Omit for text-to-3D.").optional(),
      engine: z.string().min(1).max(200).describe("Optional engine advertised by Connect. Omit to follow gateway order for the requested task.").optional(),
      form: z.enum(["parts", "flat"]).describe("When offered, use parts for a prop or flat for a single solid.").optional(),
      prompt: z.string().max(4000).describe("What the object is, to guide the model").optional(),
      output: z.string().max(1000).describe("Where to save it in the project: a .glb path").optional(),
      size_m: z.number().positive().max(1000).describe("Scale uniformly in meters, using the longest side unless size_axis is given").optional(),
      verify_godot: z.boolean().describe("Before saving, load this GLB in an isolated headless Godot instance and count the imported geometry. Use for Godot game props. Automatic when Godot is installed and project.godot exists at the root.").optional(),
      size_axis: z.enum(["width", "height", "depth"]).describe("Dimension measured for size_m after import, in glTF axes. Use height for tall. Check orientation visually.").optional(),
      max_triangles: z.number().int().min(0).max(5000000).describe(`Decimate it to at most this many triangles, default its asset target's aim when the output has one, else ${LIMITS.triangles}; 0 keeps every one`).optional(),
      timeout_seconds: z.number().int().min(30).max(3600).describe("How long to wait for the model, default 900").optional(),
      ...(taskID ? { task_id: z.string().describe("The team task this model is for (task-…), if any").optional() } : {}),
    },
  }
}

/**
 * One workflow_mesh call in directory (main's project, a coder's task worktree), its renders recorded
 * in workspace's screenshots. agent is who they are recorded for; native says the caller's own model
 * reads images, so it reads the renders itself. The model is cleaned up and rendered before it is put
 * in place, and ready() is asked right before that, refusing when the caller may no longer write there
 * (a coder's task that stopped accepting edits meanwhile): nothing is written then. find stands in
 * for Blender in tests. Resolves what the tool returns.
 */
export async function runMesh({ workspace, directory, args, context = {}, registry, requester, canDraw = false, findGate = true, brief, agent = context.agent ?? null, native = false, machine, deadline = Infinity,
  ready = async () => {}, env = process.env, transport = fetch, find, delayMs, maxDelayMs }) {
  if (args?.image !== undefined && (typeof args.image !== "string" || !args.image)) throw new Error("image names the picture in the project to make the model from")
  if (!args?.image && !args?.prompt) throw new Error("Give an image or a description in prompt for a 3D model")
  if (args.prompt !== undefined && (typeof args.prompt !== "string" || args.prompt.length > 4000)) throw new Error("prompt is at most 4000 characters")
  if (args.textured !== undefined && typeof args.textured !== "boolean") throw new Error("textured must be true or false")
  const concept = args.textured === true && !args.image
  if (concept && !canDraw) throw new Error("Drawing a mesh reference requires the image plugin. Supply an existing image instead.")
  if (args.textured && (args.engine !== undefined || args.form !== undefined)) throw new Error("For textured reconstruction omit engine and form.")
  const select = !concept && (!args.image || args.engine !== undefined || args.form !== undefined)
  if (args.engine !== undefined && (typeof args.engine !== "string" || !args.engine.trim())) throw new Error("Give a mesh engine advertised by Connect")
  if (args.form !== undefined && !["parts", "flat"].includes(args.form)) throw new Error("form is parts or flat")
  if (select && args.image && args.prompt !== undefined) throw new Error("Explicit reconstruction takes image or prompt, not both")
  if (!args.image && !args.prompt.trim()) throw new Error("Describe the object in prompt")
  const limit = args.timeout_seconds ?? LIMIT.seconds
  const size = args.size_m
  const axis = ["width", "height", "depth"].indexOf(args.size_axis)
  if (args.size_axis !== undefined && (axis < 0 || size === undefined)) throw new Error("Give size_m with size_axis width, height or depth")
  if (!Number.isSafeInteger(limit) || limit < 30 || limit > 3600) throw new Error("timeout_seconds is 30-3600")
  if (size !== undefined && (!Number.isFinite(size) || size <= 0 || size > 1000)) throw new Error("size_m is a positive number of meters, at most 1000")
  if (args.max_triangles !== undefined && (!Number.isSafeInteger(args.max_triangles) || args.max_triangles < 0 || args.max_triangles > 5000000)) throw new Error("max_triangles is a whole number, 0 to keep every triangle")
  // Before the model is asked, so a wrong task id, output or image costs nothing.
  const owner = await shotTask(workspace, { sessionID: context.sessionID, directory, taskID: args.task_id })
  const asked = await resultPath(directory, args.output, { extensions: [".glb"], name: `mesh-${Date.now()}-${randomUUID().slice(0, 8)}.glb` })
  const gate = findGate !== false ? await checkMeshFindGate({ workspace, directory, output: asked, args, env, requester, brief: brief ?? owner.task?.title ?? "" }) : undefined
  if (args.verify_godot !== undefined && typeof args.verify_godot !== "boolean") throw new Error("verify_godot must be true or false")
  const project = args.verify_godot ?? await stat(path.join(directory, PROJECT_FILE)).then((info) => info.isFile(), () => false)
  const runtime = project ? await findGodot({ env }) : undefined
  if (args.verify_godot && !runtime) throw new Error("Godot is required for verify_godot. No mesh job started.")
  let picture = args.image ? await readImage(directory, args.image) : undefined
  const role = await connectRole(await loadRegistry(registry, workspace), "mesh", { env, transport, signal: context.abort, recheck: select || concept })
  if (role.missing) throw new Error(`Nothing makes 3D models from ${picture ? "images" : "text"} now. ${role.missing} Tell the user; NurelCode uses @mesh as soon as the gateway lists it.`)
  if (concept) {
    const engines = role.capabilities?.engines ?? [role.capabilities]
    if (engines.every((entry) => entry?.texture === false || Array.isArray(entry?.tasks) && !entry.tasks.includes("image-to-3d")))
      throw new Error("This gateway offers no textured image reconstruction. No reference was drawn.")
    deadline = Math.min(deadline, Date.now() + limit * 1000)
    const { runImage } = await import("../image/run.js")
    const prompt = args.prompt + "\nOne complete object, unobstructed three-quarter view. Show the silhouette, base, distinct materials and surface details. Center tightly with a small clear margin on a plain neutral background. Soft even lighting, no ground shadow, labels or props."
    const reference = await runImage({ workspace, directory, registry, context, env, transport, deadline, ready, agent, native: true,
      referenceFor: asked.relative, args: { prompt, task_id: args.task_id } })
    await ready()
    picture = await readImage(directory, reference.file)
    context.metadata?.({ title: `Mesh: reconstructing ${reference.file}` })
  }
  const dimension = size === undefined || axis >= 0 ? undefined : Math.round(size * 1000)
  const match = select ? selectEngine(role, args, dimension) : undefined
  const engine = match?.model
  const serves = engine ?? role.serves
  const label = `Nurel Connect's @mesh on ${role.name}${serves ? ` (answers with ${serves})` : ""}`
  const body = { model: engine ?? "@mesh", format: "glb",
    ...(picture ? { image: picture.bytes.toString("base64") } : {}),
    ...(args.prompt && !concept ? { prompt: args.prompt } : {}),
    ...(engine ? {} : { texture: true }),
    ...(args.form ? { form: args.form } : {}),
    ...(dimension !== undefined && match?.largest_dimension_mm ? { largest_dimension_mm: dimension } : {}) }
  // A coder's task deadline bounds the wait too.
  const limitMs = Math.min(limit * 1000, deadline - Date.now())
  if (limitMs < 1000) throw new Error("Not asked: the task's time is up")
  context.metadata?.({ title: `Mesh: asking ${label}` })
  const made = await writeResult(asked.file, async (temporary) => {
    const job = await runJob({ provider: role.provider, route: "meshes", file: temporary, env, transport, agent: "mesh", signal: context.abort, workspace,
      body,
      limitMs, maxBytes: LIMIT.bytes, what: "mesh job", ...(delayMs ? { delayMs } : {}), ...(maxDelayMs ? { maxDelayMs } : {}),
      progress: (current) => context.metadata?.({ title: `Mesh: ${status(current)} (${current.id})` }) })
    // Asked before Blender spends minutes on it, and again before it is put in place.
    const refused = (error) => { throw new Error(`${error.message}; the mesh job ${job.id} finished but nothing was written`) }
    await ready().catch(refused)
    const source = await readFile(temporary)
    const raw = glbStats(source)
    if (source.toString("latin1", 0, 4) !== "glTF" || !raw.ok || raw.triangles === 0)
      throw new Error("Connect returned an invalid or empty GLB. The destination was left unchanged.")
    const checked = await checkModel({ workspace, directory, file: temporary, at: asked.file, relative: asked.relative, owner, context, registry, machine, agent, native,
      generation: { job: job.id, generator: job.job?.model === "@mesh" ? serves : job.job?.model ?? serves, madeBy: label, ...(picture ? { inputReference: picture.relative } : {}), ...(args.prompt ? { prompt: args.prompt } : {}) }, size, sizeAxis: args.size_axis, maxTriangles: args.max_triangles, deadline, env, ...(find ? { find } : {}) })
    const godot = runtime ? await verifyGodot(temporary, { workspace, machine, context, env, deadline, runtime }) : undefined
    const stats = checked.stats
    const issues = []
    if (args.textured && !stats?.textures?.length) issues.push("No verified texture maps survived reconstruction")
    if (project && !godot) issues.push("Godot import not verified")
    if (godot && args.max_triangles && godot.triangles > args.max_triangles) issues.push("Godot import exceeds the triangle budget")
    if (!stats || checked.error || checked.inspectError) issues.push("Blender inspection incomplete")
    if (args.max_triangles && !(stats?.triangles > 0 && stats.triangles <= args.max_triangles)) issues.push("Triangle budget not verified")
    const measured = axis < 0 ? Math.max(...(stats?.bounds?.size ?? [])) : stats?.bounds?.size?.[axis]
    if (size && !(measured > 0 && Math.abs(measured - size) <= Math.max(0.0001, size * 0.001)))
      issues.push(`Check ${args.size_axis ?? "longest dimension"} against ${size} m before use`)
    if (issues.length && await stat(asked.file).then(() => true, (error) => {
      if (error.code !== "ENOENT") throw error
      return false
    })) throw new Error(`Kept the existing ${asked.relative}. New model unverified: ${issues.join(". ")}. Use a separate draft path for inspection.`)
    const sha256 = await fileHash(temporary)
    const bytes = (await stat(temporary)).size
    await ready().catch(refused)
    return { job, checked, godot, sha256, bytes, issues }
  })
  const result = { file: asked.relative, bytes: made.bytes, sha256: made.sha256, ...(picture ? { from: picture.relative } : { prompt: args.prompt }),
    ...(engine ? { engine, metrics: made.job.job?.metrics, warnings: made.job.job?.warnings ?? [] } : {}), madeBy: label, job: { id: made.job.id, seconds: made.job.seconds } }
  const issues = made.issues
  return { ...result, status: issues.length ? "unverified" : "inspected", issues, ...(made.godot ? { godot: made.godot } : {}), model: made.checked,
    note: [made.checked.error ? "The model is as the gateway sent it: not cleaned up, measured or rendered."
      : made.checked.inspectError ? "Blender cleaned it up but could not inspect or render it; check the model before using it."
        : "Look at the renders' description and the warnings before using it: the renders show under its task in /screens and go to its reviewer.", gate?.note].filter(Boolean).join(" ") }
}

// Connect orders enabled engines for this key. Keep ordinary textured images
// on the gateway alias, including older gateways without a task list.
function selectEngine(role, args, dimension) {
  const task = args.image ? "image-to-3d" : "text-to-3d"
  const offered = Array.isArray(role.capabilities?.engines) ? role.capabilities.engines : [role.capabilities]
  const candidates = offered.filter((item) => item?.model && (!args.engine || item.model === args.engine)
    && Array.isArray(item.tasks) && item.tasks.includes(task))
  if (!candidates.length) throw new Error(`${role.name} does not offer ${task}${args.engine ? " with " + args.engine : ""} for this key.`)
  const compatible = candidates.filter((item) => !args.form || Array.isArray(item.forms) && item.forms.includes(args.form))
  if (!compatible.length) throw new Error(`No selected ${task} engine offers form ${args.form}`)
  const match = compatible.find((item) => {
    const range = item.largest_dimension_mm
    if (dimension === undefined || range == null) return true
    return Array.isArray(range) && range.length === 2 && range.every(Number.isFinite)
      && dimension > 0 && range[0] <= dimension && dimension <= range[1]
  })
  if (!match) throw new Error(`Requested size_m (${dimension} mm) is outside the advertised dimension limits for ${task}`)
  return match
}
