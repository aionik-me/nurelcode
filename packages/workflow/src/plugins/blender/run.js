import { createHash } from "node:crypto"
import { verifyGodot } from "../mesh/verify.js"
import { constants } from "node:fs"
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describeFrames } from "../../app-shot.js"
import { readLibrary, versionChain } from "../../image-library.js"
import { prepareConfirmation, recordConfirmation } from "../../asset-confirm.js"
import { checkBlenderFindGate } from "../../asset-find-gate.js"
import { listShots, recordShot, saveFrames, shotTask } from "../../screenshots.js"
import { runBoundedCommand } from "../../team-command.js"
import { keepFile } from "../../spill.js"
import { BLENDER, findBlender, OWN_BLENDER } from "./install.js"
import { escapeRegExp } from "../../escape-regexp.js"
import { reservedName } from "../../reserved-folder.js"

// workflow_blender: one Blender Python script run headless in the caller's folder (main's project,
// a coder's task worktree) with NurelCode's own Blender (./install.js), as
//   blender -b --factory-startup --python-exit-code 1 -P SCRIPT -P audit.py -- ARGS
// in its own process group at the machine's lower priority and in a heavy-command slot, stopped
// with that whole group at its time limit. audit.py reads the scene the script leaves for materials
// glTF cannot carry, and with physics for floating, sunk and crossing meshes. The files it was asked to write are then reported, and each .glb or .gltf among
// them is imported by Blender again into an empty scene (src/plugins/blender/inspect.py) for its stats
// and six labelled renders (four turntable views, a material close-up and a wireframe). The renders
// are saved as one screenshot of kind "render" (src/screenshots.js) with the model's task, described
// by the vision model, shown in /screens under the task, and named in the review input of that
// task's reviewer. A run for a task with frozen asset targets (NURELCODE_ASSET in its env, { [file]:
// Target }, src/assets.js assetEnv) passes them to the script for nurel_bpy, holds each model to its
// own target and renders it a seventh time, at its viewing distance in its viewport, at its scale.

export const LIMITS = { timeoutSeconds: 300, triangles: 200000, texture: 4096, bytes: 25 * 1024 * 1024 }
export const VIEWS = ["front", "right", "back", "left", "material", "wireframe"]
// The seventh view of a model with a target: at its viewing distance in the app's viewport, at the
// target's pixels per meter, as the app shows it.
export const DISTANCE_VIEW = "distance"
// The vertical field of view the distance view uses when the target names none, as three.js's
// default viewport does.
const VIEWPORT_FOV = 50
// How far the distance render's measured pixels per meter may be from its target's, which is rounded
// to 0.001: further, it is not the scale the target was planned at, and says so.
const PPM_ROUNDING = 0.001
const OUTPUT_TYPES = [".glb", ".gltf", ".blend", ".png"]
const MODEL_TYPES = [".glb", ".gltf"]
// At most this many models of one call are inspected and rendered, each in its own Blender run.
const RENDERED = 4
const KILL_GRACE_MS = 2000
const OUTPUT_BYTES = 1024 * 1024
const TAIL = 3000
// The ends of a run's output a result keeps when its whole output is kept in a log file (logs):
// the last measurements the script printed, and Blender's last warnings, or more of them when it failed.
const KEPT = { stdout: 1500, stderr: 600, failed: 2000 }
const INSPECT = fileURLToPath(new URL("./inspect.py", import.meta.url))
const AUDIT = fileURLToPath(new URL("./audit.py", import.meta.url))
const CLEANUP = fileURLToPath(new URL("./cleanup.py", import.meta.url))
const ADAPT = fileURLToPath(new URL("./adapt.py", import.meta.url))
const FRAMES = fileURLToPath(new URL("./frames.py", import.meta.url))
const CONVERT = fileURLToPath(new URL("./convert.py", import.meta.url))
// The folder of nurel_bpy (modules/nurel_bpy.py), the helpers any run's script may import.
const MODULES = fileURLToPath(new URL("./modules", import.meta.url))
const UNSEEN = "No vision model is configured, so nobody described these renders. Judge the model from its stats and warnings, and say that its look was not checked."

// Inline Python source a call may carry in script, instead of naming a .py file (writeInlineScript).
const SCRIPT_CHARS = 200000
// The arguments workflow_blender takes (main's also task_id), and those renders takes: any other
// key is refused by name before anything runs, never dropped, so no question or setting goes unused.
// Kept as strings: a quoted runtime tool name (question is one) counts against the engine boundary.
const ARGUMENTS = "script path args outputs question renders physics verify_godot timeout_seconds".split(" ")
const RENDER_ARGUMENTS = "enabled engine samples width height question mode times".split(" ")
const DRAFT = ["draft-front", "draft-back"]

// The progress lines a result drops (clean): the glTF exporter's timestamped INFO progress, an INFO pair
// per part and its library notes, and the baker's note per baked map. In the logged runs the
// exporter's flooded 228 of 826 kept outputs.
const PROGRESS = /^(\d\d:\d\d:\d\d \| INFO: |INFO \w+ is available, use library at |Info: Baking map saved to internal image|NURELCODE_GLTF_EXPORT )/
// What modules/nurel_watch.py prints for each glTF export: the file and the up axis Python passed.
const GLTF_EXPORT = /^NURELCODE_GLTF_EXPORT (\{.*\})$/gm
// The exporter's validate() found a mesh broken (faces naming missing or repeated vertices) and fixed what it could.
const INVALID_MESH = /^\d\d:\d\d:\d\d \| WARNING: Mesh (.+) is not valid, and may be exported wrongly$/
const DEPRECATED = /DeprecationWarning: '([\w.]+)' is expected to be removed in (Blender [\d.]+)/g
// The Principled BSDF's Blender 3 input names, as Blender 4.0 renamed them.
const PRINCIPLED = { Subsurface: "Subsurface Weight", "Subsurface Color": "Base Color", Specular: "Specular IOR Level", Sheen: "Sheen Weight", Clearcoat: "Coat Weight",
  "Clearcoat Roughness": "Coat Roughness", "Clearcoat Normal": "Coat Normal", Transmission: "Transmission Weight", "Transmission Roughness": "Roughness", Emission: "Emission Color" }
// What a failed run's exception line most often means on this Blender: in the logged runs, API
// names from Blender 2.x and 3.x, invented ones, and bake prerequisites. The first pattern that
// matches names the fix (runAdvice); an exception none matches gets no guess.
const FIXES = [
  [new RegExp(`key "(${Object.keys(PRINCIPLED).map(escapeRegExp).join("|")})" not found`), (match) => `The Principled BSDF's "${match[1]}" is "${PRINCIPLED[match[1]]}" since Blender 4.0; its inputs: Base Color, Metallic, Roughness, IOR, Alpha, Normal, Subsurface Weight, Specular IOR Level, Specular Tint, Coat Weight, Coat Roughness, Sheen Weight, Sheen Tint, Transmission Weight, Emission Color, Emission Strength.`],
  [/key "(Color1|Color2|Fac)" not found|MixRGB/, "Mix colors with ShaderNodeMix with data_type='RGBA': its color inputs are inputs[6] and inputs[7], its result outputs[2]."],
  [/bpy_prop_collection\[key\]: key "(.+)" not found/, (match) => `There is no "${match[1]}" there: print the collection's names ([s.name for s in node.inputs], bpy.data.objects.keys()) and use one of them.`],
  [/keyword "export_selected" unrecognized/, "The glTF exporter's export_selected is use_selection=True."],
  [/keyword "export_hidden" unrecognized/, "The glTF exporter has no export_hidden: it exports hidden objects unless use_visible=True."],
  [/keyword "export_colors" unrecognized/, "The glTF exporter's export_colors is export_vertex_color ('MATERIAL', 'ACTIVE', 'NAME' or 'NONE')."],
  [/keyword "(\w+)" unrecognized/, (match) => `The operator has no ${match[1]}: print its keywords with [p.identifier for p in bpy.ops.MODULE.NAME.get_rna_type().properties].`],
  [/enum "PNG" not found in \('AUTO'/, "export_image_format 'AUTO' keeps PNG images as PNG."],
  [/enum "NISHITA" not found/, "The Nishita sky is sky_type 'MULTIPLE_SCATTERING' (or the faster 'SINGLE_SCATTERING')."],
  [/enum "BLENDER_EEVEE_NEXT" not found/, "EEVEE is 'BLENDER_EEVEE'; the engines are 'CYCLES', 'BLENDER_EEVEE' and 'BLENDER_WORKBENCH'."],
  [/has no attribute '(use_auto_smooth|auto_smooth_angle)'/, "Auto smooth is gone since Blender 4.1: mesh.shade_smooth(), then mesh.set_sharp_from_angle(angle=math.radians(30))."],
  [/has no attribute 'calc_normals(_split)?'/, "Normals are always up to date since Blender 4.1: drop the call and read mesh.corner_normals (or vertex and polygon normals)."],
  [/operator "bpy\.ops\.wm\.gltf_export"/, "The glTF exporter is bpy.ops.export_scene.gltf(filepath=..., export_format='GLB')."],
  [/operator "(bpy\.ops\.\w+)\.\w+" error, could not be found/, (match) => `There is no such operator: print dir(${match[1]}) to see what it has.`],
  [/NodeLinks\.new\(\).*expected a NodeSocket/, "links.new takes an output socket and an input socket: links.new(a.outputs['BSDF'], b.inputs['Surface'])."],
  [/Scene\.camera expected a Object type/, "Scene.camera takes the camera's object (bpy.data.objects.new(name, camera_data)), not its data."],
  [/'MeshPolygon' object has no attribute 'smooth'/, "A face's smooth flag is polygon.use_smooth (or mesh.shade_smooth() for all)."],
  [/'Object' object has no attribute 'materials'/, "An object's materials are obj.data.materials (append to it) or obj.material_slots."],
  [/1-2 args execution context is supported/, "Operators take no context dict: with bpy.context.temp_override(object=obj, active_object=obj, selected_objects=[obj]): call the operator."],
  [/Current render engine does not support baking/, "Baking needs Cycles: scene.render.engine = 'CYCLES'."],
  [/No active image found/, "Each baked material needs an Image Texture node holding the target image, selected and active: node.select = True; nodes.active = node."],
  [/No valid selected objects/, "Select the object to bake and make it active: obj.select_set(True); bpy.context.view_layer.objects.active = obj."],
  // Any other attribute of a Blender type (Python's own types are lowercase, and None is a bug of the script's).
  [/'(?!NoneType')([A-Z]\w*)' object has no attribute '(\w+)'/, (match) => `${match[1]} has no ${match[2]}: print dir() of it (for a node, [s.name for s in node.inputs]) instead of guessing.`],
]

/**
 * Whether script is Python source to run rather than the name of a file in the project: it spans
 * lines, or reads as code (spaces, brackets, quotes, = or ;) without naming a .py file.
 */
export function inlineScript(script) {
  return typeof script === "string" && (/[\r\n]/.test(script) || !/\.py$/i.test(script.trim()) && /[\s()=;'"]/.test(script.trim()))
}

/**
 * The project file a call's script is: path for inline source, or for no source at all (a blank
 * or missing script, which models sent with path to run that file), else script itself.
 */
export function scriptFile(args) {
  return typeof args?.script !== "string" || !args.script.trim() || inlineScript(args.script) ? args?.path : args.script
}

/**
 * The call's arguments with an inline script that names a path saved to that .py file in root, so
 * the run takes the file as any other and the script is part of the caller's work. An inline
 * script without a path is run from the call's own scratch folder (runBlender) and leaves nothing
 * in the project: a coder's checkout holds only its task's files. Either way a caller never needs a
 * separate write to run Blender. Other arguments come back naming their file in script (scriptFile),
 * so blank source with a path runs that file and never overwrites it.
 */
export async function writeInlineScript(root, args) {
  if (!inlineScript(args?.script) || !args.script.trim()) return { ...args, script: scriptFile(args) }
  if (args.path === undefined) return args
  if (typeof args.path !== "string" || !args.path.endsWith(".py")) throw new Error("path names the .py file inside the project the inline script is saved to")
  const file = path.resolve(root, args.path)
  if (!inside(root, file)) throw new Error(`The script path ${args.path} is outside the project (${root})`)
  await mkdir(path.dirname(file), { recursive: true })
  if (!inside(root, path.join(await realpath(path.dirname(file)), path.basename(file)))) throw new Error(`The script path ${args.path} is outside the project (${root})`)
  // Never through a link: a .py in the project that links elsewhere would have that file overwritten.
  await writeFile(file, args.script.endsWith("\n") ? args.script : `${args.script}\n`, { flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW })
    .catch((error) => { throw error.code === "ELOOP" ? new Error(`The script path ${args.path} is a link; give a plain file in the project`) : error })
  return { ...args, script: args.path }
}

export const BLENDER_LOOKUP = "workflow_blender provides nurel_bpy directly. Skip source searches. Batch signature checks once. Use nb.target(id='asset_id') for limits, nb.tube(p1,p2,radius), nb.cone(p1,p2,radius1,radius2=0), nb.wing(span,root_chord,tip_chord,mirrored=True), nb.join(objs), nb.export_glb(path,objects=None)."

// workflow_blender's whole description: how to call it and NurelCode's 3D manual (frame, export,
// materials, the nurel_bpy helpers, the renders and this Blender's names). Who builds 3D work reads
// it with the tool (coders, and main without coders); main with coders, who hands that work to them,
// reads BLENDER_CONTRACT and gets the manual with its first run's result (src/blender-plugin.js).
export const BLENDER_MANUAL = `Run Blender Python headless (never blender in Bash). nb.target(id='asset_id') gives limits. Skip source searches. Keep one .py file edited in parts between runs, never copied to a _v2. Start with import bpy, nurel_bpy as nb and bpy.ops.wm.read_factory_settings(use_empty=True). Work in meters, Blender Z up, the model's front toward -Y and its width along X: export_yup makes that three.js's Y up with the front toward +Z. Build in this frame, never fix orientation by rotating finished parts. Set pivots for moving parts and apply transforms.
Use nb shapes (sized to the task's asset target) or bpy.ops.mesh.primitive_* with modifiers, not hand-written vertex lists (mesh.validate()). Every script can import nurel_bpy as nb, tested helpers in this frame: tube, cone, box (bevel), sphere, lathe, loft, wing (airfoil), pbr_material, assign, smooth_by_angle, apply_transforms, set_origin, join, mirror_x, text, decal, bake_pbr, export_glb, report() (part sizes, what touches, target use) and api(name) (sockets and keywords).
Use center=(x,y,z) on box(size), sphere(radius), lathe([(radius,z),...]). For curves use nb.sweep(points, radius, steps=4) through 3D points, one radius or one per point. nb.assign(obj, nb.pbr_material('Enamel','#087a85',roughness=0.22)). For recessed repeats use nb.panel_grid((w,depth,h),columns,rows,frame,recess,rim,panels,center,angle=0) facing -Y, degrees about Z, recess<depth. Supply rim and panel materials. Bevel visible edges and vary roughness. Paint before join. Paint text and decals, never model them: nb.text(obj, 'G-EBKY', at=(x, y, z), height=0.3), nb.decal(obj, '#c8102e', at, size=0.6, disc=True). glTF drops procedural detail: bake procedural nodes (noise, voronoi, bevel, ambient occlusion) to images with nurel_bpy's bake_pbr. Use nb.export_glb('models/prop.glb') (no export_selected, export_hidden or export_colors; export_image_format 'AUTO', 'JPEG', 'WEBP' or 'NONE').
Export main shapes, call nb.report(), list outputs. Iterate with renders.mode draft. For animation set fps and frame range, keyframe parts, nb.export_glb('models/prop.glb', clip='Lift'), use motion mode to check travel and deformation. Finish with full renders for silhouette, bevels, materials, axes and wireframe. Ask what is visible, never whether it looks right. Example: {script:'tools/plane.py', outputs:['models/plane.glb'], question: 'How many spokes does each wheel show?'}. Apply known fixes together, then render once to verify the batch. Keep models within the task's asset target, else light for the web (under 200k triangles, 2048 px textures, a few MB). `
  // Models mostly know Blender 2.x and 3.x scripts: these are the pinned version's names the logged
  // runs guessed wrong (old Principled BSDF inputs, auto smooth, EEVEE Next, dict context overrides).
  + `This is Blender ${BLENDER.version}: Principled BSDF inputs have their 4.0+ names (Subsurface Weight, Specular IOR Level, Coat Weight, Sheen Weight, Transmission Weight, Emission Color, Emission Strength), output BSDF; new materials already have a node tree (never set use_nodes); mix colors in ShaderNodeMix, data_type 'RGBA'; links.new(output socket, input socket); call nb.api(node) when unsure. Smooth with nb.smooth_by_angle (no use_auto_smooth); engines 'CYCLES', 'BLENDER_EEVEE', 'BLENDER_WORKBENCH'; operator context with bpy.context.temp_override(...).`
const BLENDER_CONTRACT = "Run Blender Python headless (never blender in Bash). Use import nurel_bpy as nb. List outputs to re-import glTF for stats, warnings and labelled renders. First result includes the 3D manual."

/**
 * The tool's description and arguments, shared by main's plugin and the coder's task tools. manual:
 * the description holds the whole 3D manual (BLENDER_MANUAL), else only the call contract.
 */
export function blenderTool(z, { taskID = false, manual = true } = {}) {
  return {
    description: manual ? BLENDER_MANUAL : BLENDER_CONTRACT,
    args: {
      script: z.string().max(SCRIPT_CHARS).describe("Project .py file or inline Python source").optional(),
      path: z.string().max(1000).describe("Save inline script to this project .py file. Without script, run this file.").optional(),
      args: z.array(z.string().max(1000)).max(32).describe("Arguments for the script: sys.argv after '--'").optional(),
      outputs: z.array(z.string().max(1000)).max(16).describe("Files the script writes, inside the project: .glb, .gltf, .blend or .png").optional(),
      question: z.string().max(1000).describe("What to check in the renders of each model, for the describer to answer").optional(),
      renders: z.object({
        enabled: z.boolean().describe("Render each .glb or .gltf output, default true").optional(),
        engine: z.enum(["cycles", "workbench"]).describe("cycles (default) renders materials and light on the CPU; workbench is solid shading and needs a display or GPU").optional(),
        samples: z.number().int().min(1).max(512).describe("Cycles samples, default 32 or 4 for previews").optional(),
        width: z.number().int().min(160).max(2048).optional(), height: z.number().int().min(120).max(2048).optional(),
        question: z.string().max(1000).describe("The same as the top-level question").optional(),
        mode: z.enum(["full", "draft", "motion"]).describe("full (default), draft for two angles, motion for one clip").optional(),
        times: z.array(z.number().min(0)).min(2).max(7).describe("Motion poses in increasing seconds from clip start (default five evenly spaced)").optional(),
      }).describe("How the models are rendered").optional(),
      physics: z.boolean().describe("Also audit the built scene, without a render: each mesh's size and lowest point against the ground, floating or sunk meshes, and crossing pairs").optional(),
      verify_godot: z.boolean().describe("Check exported GLBs in isolated Godot without a web build.").optional(),
      timeout_seconds: z.number().int().min(10).max(1800).describe("Time limit for each Blender run, default 300").optional(),
      ...(taskID ? { task_id: z.string().describe("The team task whose model this builds or checks (task-…), if any").optional() } : {}),
    },
  }
}

/**
 * Why workflow_blender's arguments as the model sent them are refused, or undefined: a key it does
 * not take, at the top (task_id only with taskID) or in renders. The runtime drops unknown keys
 * before a tool runs, so the tool hooks ask this of the raw arguments (src/blender-plugin.js,
 * src/team-tool-hooks.js), and planRun asks it again.
 */
export function blenderArgsRefusal(args, { taskID = false } = {}) {
  const known = [...ARGUMENTS, ...(taskID ? ["task_id"] : [])]
  const unknown = Object.keys(args ?? {}).filter((key) => !known.includes(key))
  const inner = args?.renders && typeof args.renders === "object" ? Object.keys(args.renders).filter((key) => !RENDER_ARGUMENTS.includes(key)) : []
  if (unknown.length) return `workflow_blender has no argument ${unknown.join(", ")}: it takes ${known.join(", ")}, and renders takes ${RENDER_ARGUMENTS.join(", ")}. Nothing ran; call it again with those.`
  if (inner.length) return `renders has no ${inner.join(", ")}: it takes ${RENDER_ARGUMENTS.join(", ")} (question may also be given at the top level). Nothing ran; call it again with those.`
}

/**
 * One workflow_blender call in `directory` (main's workspace or a coder's worktree), with renders
 * recorded in `workspace`'s screenshots. args are the tool's; requester ("main" or "coder") words
 * the answer when Blender is missing; agent is who the renders are recorded for; native says the
 * caller's own model reads images, so it reads the renders instead of the vision model. brief is
 * what the model's task asks (a coder's task title and prompt), which the warnings hold the model
 * to. deadline bounds everything (a coder's task deadline); ready() is asked once a heavy-command
 * slot is held, and refuses when the caller may no longer run it. logs is a folder the caller can read:
 * an output longer than the result keeps goes there whole, and the result names the file. Resolves
 * what the tool returns.
 */
export async function runBlender({ workspace, directory, args, context = {}, registry, machine, requester = "main", agent = context.agent ?? null, native = false, findGate = true, brief, deadline = Infinity,
  ready = async () => {}, env = process.env, find = findBlender, logs }) {
  const root = await realpath(directory)
  // Checked whole before an inline script is saved at its path: a refused call writes nothing.
  const planned = await planRun(root, { ...args, script: inlineScript(args?.script) && args.script.trim() ? args.script : scriptFile(args) })
  // Before Blender starts, so a wrong task id costs nothing, and the task title feeds the unplanned-asset check.
  const owner = await shotTask(workspace, { sessionID: context.sessionID, directory, taskID: args.task_id })
  const spec = brief ?? owner.task?.title ?? ""
  const gate = findGate !== false ? await checkBlenderFindGate({ workspace, root, plan: planned, env, requester, brief: spec }) : undefined
  const blender = await find({ env })
  if (!blender) throw new Error(notInstalled(requester))
  const plan = await planRun(root, await writeInlineScript(root, args))
  // What the model is held to: the warnings check the file against it and the describer the renders.
  const targets = await fileTargets(root, env)
  const done = await withBlender({ machine, plan, workspace, deadline, context }, async (scratch) => {
    await ready()
    const before = await Promise.all(plan.outputs.map((file) => outputVersion(root, file)))
    const run = (script, extra, audit) => runInBlender({ blender, root, scratch, script, extra, audit, physics: plan.physics, deadline: Math.min(deadline, Date.now() + plan.timeoutMs), signal: context.abort, env, machine })
    context.metadata?.({ title: `Blender: ${plan.script}` })
    const audited = path.join(scratch, "audit.json")
    const ran = await run(plan.inline === undefined ? plan.path : await scratchScript(scratch, plan.inline), plan.args, audited)
    const audit = await readFile(audited, "utf8").then(parseAudit, () => undefined)
    const physics = plan.physics ? audit?.physics ?? { error: "The physics audit wrote no report: the script's scene could not be read, or the script failed." } : undefined
    const outputs = await readOutputs(root, plan.outputs, before)
    const models = ran.passed ? outputs.filter((output) => output.written && MODEL_TYPES.includes(path.extname(output.path).toLowerCase())).slice(0, RENDERED) : []
    const rendered = []
    // The up axis each glTF export really used, as the script's Python passed it (modules/nurel_watch.py).
    const exports = [...ran.stdout.matchAll(GLTF_EXPORT)].flatMap((match) => { try { return [JSON.parse(match[1])] } catch { return [] } })
    // A later successful export can replace the same file using another axis. Promise.all keeps
    // call order even when resolving two aliases finishes in the opposite order.
    const upAxes = new Map(await Promise.all(exports.filter((item) => typeof item?.file === "string" && typeof item.yup === "boolean").map(async (item) => {
      const file = path.resolve(root, item.file)
      return [await realpath(file).catch(() => file), item.yup]
    })))
    for (const output of models) {
      context.metadata?.({ title: `Blender: ${plan.renders.enabled ? "rendering" : "inspecting"} ${output.path}` })
      const inspected = await inspectModel({ output, run, scratch, plan, root, workspace, audit, invalid: invalidMeshes(ran.stdout), asked: `${spec}\n${plan.renders.question ?? ""}`, zUp: upAxes.get(output.file) === false,
        target: targets.get(output.file) })
      Object.assign(output, inspected.shown)
      if (inspected.saved) rendered.push({ output, ...inspected.saved })
    }
    return { ran, outputs, rendered, physics }
  })
  // Release Blender's slot before Godot acquires one, including on a single-slot host.
  if (args.verify_godot && done.ran.passed) {
    for (const output of done.outputs.filter((item) => item.written && /\.glb$/i.test(item.path))) {
      await ready()
      context.metadata?.({ title: `Godot: checking ${output.path}` })
      output.godot = await verifyGodot(output.file, { workspace, machine, context, env, deadline })
    }
  }
  // Blender is done and its heavy-command slot free: the describer may be a slow remote model.
  for (const item of done.rendered)
    item.output.renders = await describeModel({ ...item, plan, spec, workspace, registry, owner, context, agent, native, blender, deadline, routeKind: "blender" })
  const ran = done.ran
  const kept = logs ? { stdout: KEPT.stdout, stderr: ran.passed ? KEPT.stderr : KEPT.failed } : { stdout: TAIL, stderr: TAIL }
  const stdout = excerpt(ran.stdout, kept.stdout, !ran.passed)
  const stderr = excerpt(ran.stderr, kept.stderr, !ran.passed)
  const log = logs && (clean(ran.stdout).length > kept.stdout || clean(ran.stderr).length > kept.stderr)
    ? await keepFile(logs, `${String(context.callID ?? `${Date.now()}-${process.pid}`).replace(/[^\w-]/g, "_")}.log`, `stdout:\n${ran.stdout}\n\nstderr:\n${ran.stderr}\n`) : undefined
  const failed = !ran.passed || done.outputs.some((output) => !output.written || !output.bytes || output.inspectError)
  return { status: failed ? "failed" : "completed", blender: blender.label, script: plan.script, ...(plan.args.length ? { args: plan.args } : {}), exitCode: ran.code,
    ...(ran.killedBy ? { killedBy: ran.killedBy } : {}), timedOut: ran.timedOut, ...(ran.aborted ? { aborted: true } : {}), seconds: Math.round(ran.elapsedMs / 100) / 10,
    stdout, stderr, ...(log ? { log: `The whole output is in ${path.relative(root, log)}; read it with read or grep for anything cut here.` } : {}),
    ...(ran.truncated ? { truncated: `Output past ${OUTPUT_BYTES / 1024 / 1024} MB was not kept` } : {}),
    outputs: done.outputs.map(({ file, written, ...shown }) => shown), ...(done.physics ? { physics: done.physics } : {}), note: [resultNote(ran, done.outputs, plan), ran.passed ? gate?.note : "", ...runAdvice(ran), ran.passed ? "" : await helperAdvice(stderr, stdout)].filter(Boolean).join(" ") }
}

// The CLI and diagnostics consume raw results. Runtime tools must signal an unsuccessful call.
export function blenderResponse(result) {
  const body = JSON.stringify(result)
  if (result.status === "failed") throw new Error("Blender failed. Correct the reported issue and rerun before using any export. " + body)
  return body
}

/**
 * A model made elsewhere (workflow_mesh's .glb at file, shown as relative), made ready for a web scene
 * and checked as workflow_blender checks its exports, in one heavy-command slot: cleanup.py bakes its
 * transforms, drops what is not a mesh, puts the origin at the center of its base, scales its largest
 * side to size meters when given and decimates it to maxTriangles when it has more, writing it back
 * in place as glTF binary (Y up); then its stats, warnings and renders are recorded for its task
 * (owner, from shotTask) like any workflow_blender model, so its reviewer sees them, against its
 * target when env has one for it. Resolves { blender, cleanup, stats, warnings, renders }, or
 * { blender, error } with the file as it was sent.
 */
export async function checkModel({ workspace, directory, file, at = file, relative, generation, owner = {}, context = {}, registry, machine, agent = context.agent ?? null, native = false,
  size = 0, sizeAxis, maxTriangles, deadline = Infinity, env = process.env, find = findBlender }) {
  const blender = await find({ env })
  if (!blender) return { error: `Blender is not installed for NurelCode, so the model was not cleaned up or rendered. ${OWN_BLENDER}` }
  // Decimated to what was asked, else to its asset target's aim, else to the web's general bound.
  const done = await importModel({ blender, workspace, directory, file, at, relative, owner, context, registry, machine, agent, native, deadline, env, script: CLEANUP, routeKind: "mesh", generation,
    args: async (cleaned, report, scratch, target) => {
      const inputs = [file, cleaned, report, String(size), String(maxTriangles ?? target?.tris ?? LIMITS.triangles)]
      if (!sizeAxis) return inputs
      const settings = path.join(scratch, "dimensions.json")
      await writeFile(settings, JSON.stringify({ sizeAxis }))
      return [...inputs, settings]
    }, title: `Mesh: cleaning up ${relative} in Blender`, failed: (ran) => `clean it up${ran.timedOut ? " in time" : ""}` })
  if (done.error) return done
  return { blender: done.blender, cleanup: done.report, ...done.shown, ...(done.renders ? { renders: done.renders } : {}) }
}

/**
 * A catalogue model (workflow_asset_use, src/asset-use.js) unpacked at source in a scratch folder
 * outside the project, adapted into file (its project path relative) in one heavy-command slot by
 * the path its bytes chose (route): "static" runs cleanup.py with options (movers kept apart and
 * re-pivoted, static parts joined by material, a palette), "articulated" runs adapt.py, which only
 * adds a normalization Root. ready() is asked before file is written. Then it is inspected and
 * rendered for its task like any workflow_blender model, described once the slot is free. options
 * is { size_m, maxTriangles, movers, palette, pieces }. Resolves { blender, report, stats, warnings,
 * renders }, or { error } with nothing written.
 */
export async function adaptModel({ workspace, directory, source, file, at = file, relative, route, candidate, options, owner = {}, context = {}, registry, machine, agent = context.agent ?? null, native = false,
  deadline = Infinity, env = process.env, find = findBlender, ready = async () => {} }) {
  const blender = await find({ env })
  if (!blender) return { error: notInstalled("coder") }
  const done = await importModel({ blender, workspace, directory, file, at, relative, owner, context, registry, machine, agent, native, deadline, env, ready, routeKind: "use", candidate, root: route === "articulated" ? "Root" : undefined,
    script: route === "articulated" ? ADAPT : CLEANUP, title: `Asset: adapting ${relative} in Blender (${route})`, failed: (ran) => `adapt it${ran.timedOut ? " in time" : ""}`,
    args: async (adapted, report, scratch) => {
      const settings = path.join(scratch, "options.json")
      await writeFile(settings, JSON.stringify(options))
      return route === "articulated" ? [source, adapted, report, settings] : [source, adapted, report, String(options.size_m ?? 0), String(options.maxTriangles ?? 0), settings]
    } })
  if (done.error) return done
  return { blender: done.blender, report: done.report, ...done.shown, ...(done.renders ? { renders: done.renders } : {}) }
}

// One script (cleanup.py or adapt.py) turning a model into file inside one heavy-command slot, then
// file inspected and rendered there; its renders described once the slot is free. at is where the
// model ends up in the project, by which its asset target is found (file, unless file is a scratch copy
// put there after). args(output, report, scratch, target) names the script's arguments. Resolves
// { blender, report, shown, renders } or { blender, error }.
async function importModel({ blender, workspace, directory, file, at = file, relative, owner, context, registry, machine, agent, native, deadline, env, script, args, title, failed, root, routeKind, candidate, generation, ready = async () => {} }) {
  const plan = { script: relative, timeoutMs: LIMITS.timeoutSeconds * 1000, models: 1, renders: { enabled: true, engine: "cycles", samples: 32, width: 1024, height: 768 } }
  const spec = owner.task?.title ?? ""
  const done = await withBlender({ machine, plan, workspace, deadline, context }, async (scratch) => {
    const folder = await realpath(directory)
    const run = (python, extra) => runInBlender({ blender, root: folder, scratch, script: python, extra, deadline: Math.min(deadline, Date.now() + plan.timeoutMs), signal: context.abort, env, machine })
    context.metadata?.({ title })
    const made = path.join(scratch, "made.glb")
    const reported = path.join(scratch, "report.json")
    // By real path, as fileTargets keys them; a final path not written yet by its folder's.
    const target = (await fileTargets(folder, env)).get(await realpath(at).catch(() => realpath(path.dirname(at)).then((parent) => path.join(parent, path.basename(at)), () => at)))
    const ran = await run(script, await args(made, reported, scratch, target))
    if (!ran.passed) return { blender: blender.label, error: `Blender could not ${failed(ran)}: ${excerpt(`${ran.stdout}\n${ran.stderr}`, 800, true)}` }
    const report = JSON.parse(await readFile(reported, "utf8"))
    await ready()
    // Copied beside the file, then renamed over it: the scratch folder can be on another disk.
    await mkdir(path.dirname(file), { recursive: true })
    const beside = `${file}.${path.basename(scratch)}.part`
    await copyFile(made, beside)
    await rename(beside, file)
    context.metadata?.({ title: `Rendering ${relative}` })
    const output = { path: relative, file, bytes: (await stat(file)).size }
    return { blender: blender.label, report, output, ...await inspectModel({ output, run, scratch, plan, root: folder, workspace, asked: spec, target, scaledRoot: root && (report.root ?? root) }) }
  })
  if (done.error) return done
  // As for workflow_blender, the renders are described once Blender's slot is free.
  const renders = done.saved && await describeModel({ output: done.output, ...done.saved, plan, spec, workspace, registry, owner, context, agent, native, blender, deadline, routeKind, candidate, generation })
  return { blender: done.blender, report: done.report, shown: done.shown, ...(renders ? { renders } : {}) }
}

/**
 * A few evenly spaced frames of a video (workflow_video's .mp4), read by Blender's own FFmpeg
 * (frames.py): { frames (PNG buffers), times (seconds), width, height, seconds, by }, undefined without
 * a Blender, or { error } when Blender could not read it.
 */
export async function videoFrames({ workspace, file, count = 4, context = {}, machine, deadline = Infinity, env = process.env, find = findBlender }) {
  const blender = await find({ env })
  if (!blender) return undefined
  const plan = { script: path.basename(file), timeoutMs: 120000, models: 0 }
  return withBlender({ machine, plan, workspace, deadline, context }, async (scratch) => {
    const report = path.join(scratch, "frames.json")
    const ran = await runInBlender({ blender, root: await realpath(path.dirname(file)), scratch, script: FRAMES, extra: [file, scratch, report, String(count)],
      deadline: Math.min(deadline, Date.now() + plan.timeoutMs), signal: context.abort, env, machine })
    if (!ran.passed) return { error: `Blender could not read the video: ${excerpt(`${ran.stdout}\n${ran.stderr}`, 600, true)}` }
    const read = JSON.parse(await readFile(report, "utf8"))
    return { frames: await Promise.all(read.shots.map((shot) => readFile(shot.file))), times: read.shots.map((shot) => shot.time), width: read.width, height: read.height,
      seconds: read.seconds, by: blender.label }
  })
}

/**
 * A video made ready for where a project uses it, by Blender's own FFmpeg (./convert.py): target "web"
 * an H.264 MP4 with AAC sound, "godot" an Ogg Theora file with Vorbis sound, its size, frame rate and
 * sound kept. The result is copied to output, and its first frame as a PNG to poster when given.
 * Resolves { seconds, frames, sound, by }, or { error } when Blender could not, or undefined without
 * Blender. target "poster" writes only poster (no output). Converting takes a while for a long video:
 * it may run up to timeoutMs.
 */
export async function videoConvert({ workspace, file, target, output, poster, context = {}, machine, deadline = Infinity, env = process.env, find = findBlender, timeoutMs = 600000 }) {
  const blender = await find({ env })
  if (!blender) return undefined
  const plan = { script: path.basename(file), timeoutMs, models: 0 }
  return withBlender({ machine, plan, workspace, deadline, context }, async (scratch) => {
    const report = path.join(scratch, "convert.json")
    const folder = path.join(scratch, "out")
    await mkdir(folder)
    const picture = poster ? path.join(scratch, "poster.png") : "-"
    const ran = await runInBlender({ blender, root: await realpath(path.dirname(file)), scratch, script: CONVERT, extra: [file, target, folder, picture, report],
      deadline: Math.min(deadline, Date.now() + plan.timeoutMs), signal: context.abort, env, machine })
    if (!ran.passed) return { error: `Blender could not convert the video: ${excerpt(`${ran.stdout}\n${ran.stderr}`, 600, true)}` }
    const read = JSON.parse(await readFile(report, "utf8"))
    if (output) await copyFile(read.file, output)
    if (poster) await copyFile(picture, poster)
    return { seconds: read.seconds, frames: read.frames, sound: read.sound, by: blender.label }
  })
}

// The frozen asset targets a run's env carries (NURELCODE_ASSET: { [file]: Target }, files inside
// root), by each file's real path.
async function fileTargets(root, env) {
  const targets = Object.entries(env.NURELCODE_ASSET ? JSON.parse(env.NURELCODE_ASSET) : {})
  return new Map(await Promise.all(targets.map(async ([file, target]) => [await realpath(path.resolve(root, file)).catch(() => path.resolve(root, file)), target])))
}

// Work in Blender holding one of the machine's heavy-command slots and a scratch folder, both let go after.
// An inline script without a path, written into the run's scratch folder.
async function scratchScript(scratch, source) {
  const file = path.join(scratch, "inline-script.py")
  await writeFile(file, source.endsWith("\n") ? source : `${source}\n`)
  return file
}

async function withBlender({ machine, plan, workspace, deadline, context }, work) {
  const held = await heavySlot(machine, { plan, workspace, deadline, context })
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-blender-")).catch(async (error) => {
    await held?.release().catch(() => undefined)
    throw error
  })
  return work(scratch).finally(async () => {
    await held?.release().catch(() => undefined)
    await rm(scratch, { recursive: true, force: true })
  })
}

/**
 * The checked run: script (an existing .py file inside root, by its real path, or inline Python
 * source, kept as inline), outputs (inside root, outside .git and .nurel, with a known type), args,
 * the time limit and the render settings, whose question is the top-level question and
 * renders.question together. Refuses before Blender starts, keys it does not take too.
 */
export async function planRun(root, args) {
  const refusal = blenderArgsRefusal(args, { taskID: true })
  if (refusal) throw new Error(refusal)
  const inline = inlineScript(args?.script) ? args.script : undefined
  if (inline !== undefined && !inline.trim()) throw new Error("script is empty: give the .py file to run, or the Python source itself")
  if (inline === undefined && (typeof args?.script !== "string" || !args.script.endsWith(".py"))) throw new Error("script names a Blender Python (.py) file in the project, or holds the Python source itself")
  const script = inline === undefined ? await realpath(path.resolve(root, args.script)).catch(() => { throw new Error(`There is no script ${args.script} in ${root}`) }) : undefined
  if (script !== undefined && !inside(root, script)) throw new Error(`The script ${args.script} is outside the project (${root})`)
  const extra = args.args ?? []
  if (!Array.isArray(extra) || extra.length > 32 || extra.some((item) => typeof item !== "string" || item.length > 1000 || item.includes("\0")))
    throw new Error("args are up to 32 strings of at most 1000 characters each")
  const outputs = [...new Set(args.outputs ?? [])].map((file) => requireOutput(root, file))
  if (args.verify_godot !== undefined && typeof args.verify_godot !== "boolean") throw new Error("verify_godot is true or false")
  if (args.verify_godot && !outputs.some((file) => /\.glb$/i.test(file))) throw new Error("verify_godot requires a .glb in outputs")
  if (outputs.length > 16) throw new Error("outputs names at most 16 files")
  const seconds = args.timeout_seconds ?? LIMITS.timeoutSeconds
  if (!Number.isSafeInteger(seconds) || seconds < 10 || seconds > 1800) throw new Error("timeout_seconds is 10-1800")
  const asked = [...new Set([args.question, args.renders?.question].map((text) => typeof text === "string" ? text.trim() : "").filter(Boolean))]
  const mode = args.renders?.mode ?? "full"
  if (!["full", "draft", "motion"].includes(mode)) throw new Error("renders.mode is full, draft or motion")
  const times = args.renders?.times
  if (times !== undefined && (mode !== "motion" || !Array.isArray(times) || times.length < 2 || times.length > 7
    || !times.every((time, index) => Number.isFinite(time) && time >= 0 && (!index || time > times[index - 1]))))
    throw new Error("renders.times requires motion mode and 2-7 increasing times in seconds from clip start")
  const preview = mode !== "full"
  if (preview && args.renders.enabled === false) throw new Error("A preview requires renders.enabled")
  const renders = { enabled: args.renders?.enabled ?? true, engine: args.renders?.engine ?? "cycles", samples: args.renders?.samples ?? (preview ? 4 : 32),
    width: args.renders?.width ?? (preview ? 512 : 1024), height: args.renders?.height ?? (preview ? 384 : 768), ...(preview ? { mode, ...(times ? { times } : {}) } : {}), question: asked.length ? asked.join(" ") : undefined }
  if (!["cycles", "workbench"].includes(renders.engine)) throw new Error("renders.engine is cycles or workbench")
  if (![[renders.samples, 1, 512], [renders.width, 160, 2048], [renders.height, 120, 2048]].every(([value, low, high]) => Number.isSafeInteger(value) && value >= low && value <= high))
    throw new Error("renders takes samples 1-512, width 160-2048 and height 120-2048")
  if (args.physics !== undefined && typeof args.physics !== "boolean") throw new Error("physics is true or false")
  return { path: script, physics: args.physics === true, script: script === undefined ? "inline script" : path.relative(root, script), ...inline === undefined ? {} : { inline }, args: extra, outputs, timeoutMs: seconds * 1000, renders,
    models: Math.min(RENDERED, outputs.filter((file) => MODEL_TYPES.includes(path.extname(file).toLowerCase())).length) }
}

/** Facts from the inspection helper's report, checked; a report that does not read as one throws. */
export function parseInspection(text, times) {
  const report = JSON.parse(text)
  const count = (value) => Number.isSafeInteger(value) && value >= 0
  const triple = (value) => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)
  const counted = ["objects", "meshes", "meshData", "triangles", "vertices", "materials", "textureCount", "animations", "fileBytes", "externalBytes"]
  if (!["glb", "gltf"].includes(report?.format) || !counted.every((key) => count(report[key])) || !["min", "max", "size", "center"].every((key) => triple(report.bounds?.[key]))
    || !Array.isArray(report.textures) || !report.textures.every((texture) => typeof texture?.name === "string" && count(texture.width) && count(texture.height))
    || typeof report.gltf !== "object" || !Array.isArray(report.gltf?.extensionsRequired) || !count(report.gltf?.scaledNodeCount)
    || report.gltf.primitives !== undefined && !count(report.gltf.primitives)
    || report.gltf.rotatedNodeCount !== undefined && !count(report.gltf.rotatedNodeCount)
    || report.materialMaps !== undefined && !(Array.isArray(report.materialMaps) && report.materialMaps.every((material) => typeof material?.name === "string"
      && material.maps && typeof material.maps === "object" && Object.values(material.maps).every((image) => typeof image === "string")))
    || report.parts !== undefined && !(Array.isArray(report.parts) && report.parts.every((part) => typeof part?.name === "string" && triple(part.size) && triple(part.origin)))
    || report.apart !== undefined && !(count(report.apart?.count) && Array.isArray(report.apart.names) && report.apart.names.every((name) => typeof name === "string")
      && (report.apart.unchecked === undefined || Array.isArray(report.apart.unchecked) && report.apart.unchecked.every((name) => typeof name === "string"))))
    throw new Error("Blender's report on the model is incomplete")
  const views = report.renders?.views
  const mode = report.renders?.mode
  const layouts = mode === undefined ? [VIEWS, [...VIEWS, DISTANCE_VIEW]] : mode === "draft" ? [DRAFT]
    : mode === "motion" ? [Array.from({ length: times?.length ?? 5 }, (_, index) => `pose-${index}`)] : []
  if (report.renders && (!Array.isArray(views) || !layouts.some((layout) => layout.length === views.length && layout.every((name, index) => views[index]?.view === name))
    || !views.every((view) => typeof view.file === "string" && typeof view.label === "string")
    || mode === "motion" && !views.every((view, index) => Number.isFinite(view.pose?.seconds) && (!times || view.pose.seconds === times[index])
      && triple(view.pose.min) && triple(view.pose.max))))
    throw new Error("Blender's report has the wrong labelled views or distance view")
  const distance = report.renders?.distance
  if (report.renders && (mode === undefined && views.length > VIEWS.length) !== (distance !== undefined) || distance !== undefined && !(["distance_m", "fov", "ppm"].every((key) => Number.isFinite(distance[key]))
    && count(distance.width) && count(distance.height) && Array.isArray(distance.crop) && distance.crop.length === 2 && distance.crop.every(count)))
    throw new Error("Blender's report on the distance view does not name its viewport and measured pixels per meter")
  return report
}

/**
 * The scene audit's report (audit.py), checked; undefined when it does not read as one. Its physics,
 * when asked for, is kept as audit.py wrote it when it reads as one ({ error } or ground, checked,
 * objects and overlaps), and else replaced by an error.
 */
export function parseAudit(text) {
  const report = JSON.parse(text)
  if (!(Array.isArray(report?.materials) && report.materials.every((material) => typeof material?.name === "string" && Array.isArray(material.procedural)
    && material.procedural.every((node) => typeof node === "string")))) return undefined
  if (report.physics === undefined || typeof report.physics?.error === "string") return report
  const physics = report.physics
  const triple = (value) => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)
  const whole = Number.isFinite(physics?.ground?.z) && typeof physics.ground.from === "string" && physics.checked && typeof physics.checked === "object"
    && Array.isArray(physics.objects) && physics.objects.every((item) => typeof item?.name === "string" && triple(item.size) && Number.isFinite(item.minZ) && Number.isFinite(item.aboveGround))
    && Array.isArray(physics.overlaps) && physics.overlaps.every((pair) => typeof pair?.a === "string" && typeof pair.b === "string" && Number.isSafeInteger(pair.faces))
  return whole ? report : { ...report, physics: { error: "The physics audit's report is incomplete" } }
}

/**
 * What a scene should hear about a model before its app loads it (app: three.js, the web apps'
 * loader, or Godot for a model in a Godot project, modelApp): too many triangles, a
 * texture over 4096 px, a file over 25 MB, a glTF other than 2.0, an origin off the model, a size
 * that suggests the wrong units, node scales or rotations left unapplied, Draco compression it
 * requires, and parts (or loose pieces of a mesh) that touch nothing joined to the model's main body.
 * audit (audit.py's report on the scene that made it) adds its materials that get their look from
 * procedural nodes glTF drops; asked (what the task and the call ask of it) adds a file with no
 * textures where texture is asked for; invalid (the meshes the script's glTF export found not valid,
 * invalidMeshes) adds those; zUp (its export ran with export_yup=False, as modules/nurel_watch.py saw
  * it) adds that three.js expects Y-up. target (the asset's frozen Target) holds it to the asset's
  * ceilings, within limits, naming the fix; over its aims alone is a finding (modelFindings).
  * scaledRoot names the normalization root an adapted catalogue model carries (src/asset-use.js),
  * whose scale is meant: it is not warned about. Material and texture names the file declares
  * (Blender's after import without materialMaps) that end in Blender's copy suffix .001 are named,
  * since an app finds them by name.
  */
 export function modelWarnings(stats, { limits = LIMITS, audit, asked = "", app = "three.js", invalid = [], zUp = false, target, scaledRoot } = {}) {
  const largest = Math.max(...stats.bounds.size)
  const margin = largest * 0.05
  const offModel = [0, 1, 2].some((axis) => stats.bounds.min[axis] - margin > 0 || stats.bounds.max[axis] + margin < 0)
  const bytes = stats.fileBytes + stats.externalBytes
  const rootScaled = scaledRoot !== undefined && (stats.gltf.scaledNodes ?? []).some((node) => node.name === scaledRoot)
  const scaled = (stats.gltf.scaledNodes ?? []).find((node) => node.name !== scaledRoot)
  const scaledCount = stats.gltf.scaledNodeCount - (rootScaled ? 1 : 0)
  const rotated = stats.gltf.rotatedNodes ?? []
  const apart = stats.apart?.count ?? 0
  const exported = new Set([...stats.materialNames ?? [], ...(stats.materialMaps ?? []).map((material) => material.name)])
  const copies = [...new Set(stats.materialMaps ? stats.materialMaps.flatMap((material) => [material.name, ...Object.values(material.maps)])
    : [...stats.materialNames ?? [], ...stats.textures.map((texture) => texture.name)])].filter((name) => /\.\d{3}$/.test(name))
  const triangles = Math.min(limits.triangles, target?.ceiling?.tris ?? Infinity)
  const decoded = decodedMB(stats)
  return [
    !stats.meshes && `It has no meshes: ${app} would show nothing.`,
    stats.triangles > triangles && (target
      ? `${number(stats.triangles)} triangles: over this asset's ceiling of ${number(triangles)} (aim ${number(target.tris)}): leave segments to the nb helpers, drop parts under ${meters(target.feature_m)} and paint small detail with nb.text or nb.decal.`
      : `${number(stats.triangles)} triangles: over ${number(limits.triangles)} is heavy for a web scene; simplify or decimate it.`),
    target && stats.gltf.primitives > target.ceiling.prims && `${number(stats.gltf.primitives)} primitives: over this asset's ceiling of ${number(target.ceiling.prims)} (aim ${number(target.prims)}): export with nb.export_glb, which joins static parts by material, and name only the target's movers as moving parts.`,
    target && decoded > target.ceiling.decodedMB && `${decoded.toFixed(1)} MB of decoded texture: over this asset's ceiling of ${target.ceiling.decodedMB} MB (aim ${target.decodedMB} MB): bake one ${target.atlas} px atlas with nb.bake_pbr(), which bakes only the channels that vary.`,
    ...stats.textures.filter((texture) => Math.max(texture.width, texture.height) > limits.texture)
      .map((texture) => `Texture ${texture.name} is ${texture.width}×${texture.height}: over ${limits.texture} px; resize it to 2048 or less.`),
    bytes > limits.bytes && `${megabytes(bytes)}: over ${megabytes(limits.bytes)} loads slowly on the web; shrink its textures, simplify its meshes or compress it.`,
    stats.gltf.version !== "2.0" && `It declares glTF ${stats.gltf.version ?? "without a version"}, not 2.0, which ${app === "Godot" ? "Godot imports" : "three.js's GLTFLoader reads"}.`,
    stats.meshes && offModel && `Its origin (0, 0, 0) lies outside the model (bounds ${vector(stats.bounds.min)} to ${vector(stats.bounds.max)} m): ${app} places, turns and scales it around that point; move the origin to the model's center or base before export.`,
    stats.meshes && (largest < 0.01 || largest > 1000) && `It is ${meters(largest)} across: check the units (1 Blender unit = 1 meter) and the object scale.`,
    scaledCount > 0 && `${scaledCount} node${scaledCount === 1 ? "" : "s"} keep a scale (${scaled?.name} ${vector(scaled?.scale ?? [])}): apply transforms (bpy.ops.object.transform_apply) before export.`,
    stats.gltf.rotatedNodeCount > 0 && `${stats.gltf.rotatedNodeCount} node${stats.gltf.rotatedNodeCount === 1 ? " keeps" : "s keep"} a rotation (${rotated.slice(0, 4).map((node) => node.name).join(", ")}): ${app} turns a node about its own axes, so a moving part's spin axis is not the model's; apply rotation before export, or give its axis in those local terms.`,
    stats.gltf.extensionsRequired.includes("KHR_draco_mesh_compression") && (app === "Godot" ? "It requires Draco decompression, which Godot's glTF import does not do: export it without Draco compression."
      : "It requires Draco decompression: three.js then needs a DRACOLoader on its GLTFLoader."),
    apart > 0 && `${apart} part${apart === 1 ? " touches" : "s touch"} nothing joined to the model's main body (${named(stats.apart.names)}): an assembled model's parts meet; check their positions.`,
    // qwen36-hfold believed Blender Y-up and three.js Z-up, built its biplane lying down and exported
    // with export_yup=False.
    zUp && `export_yup=False keeps Blender's Z-up in the glTF, where ${app} expects Y-up: build in Blender's frame (Z up, front toward -Y, width along X) and export with export_yup=True.`,
    invalid.length > 0 && `The glTF exporter found ${invalid.length} mesh${invalid.length === 1 ? "" : "es"} not valid (${named(invalid)}): their faces name vertices that don't exist or repeat; build them from primitives and modifiers, or check the vertex and face lists (mesh.validate(verbose=True) prints what is wrong).`,
    ...(audit?.materials ?? []).filter((material) => exported.has(material.name)).map((material) =>
      `Material ${material.name} uses procedural nodes that glTF doesn't export (${material.procedural.join(", ")}), so ${app} shows it flat: bake them to image textures (base color, normal, roughness) before export.`),
    copies.length > 0 && `Material or texture name${copies.length === 1 ? "" : "s"} ${named(copies)} end${copies.length === 1 ? "s" : ""} in Blender's copy suffix (.001), so ${app} code that looks a material or texture up by its own name finds nothing: export with nb.export_glb, which gives each copy its own name back and merges copies that look alike; where two by one name differ it keeps both and says so, so rename one of them.`,
    stats.meshes && !stats.textureCount && /\btextur|\bnormal maps?\b/i.test(asked) && `The task asks for texture, but the file has no textures (no images in the glTF), so ${app} shows flat colors: bake or paint image textures and export them with the model.`,
  ].filter(Boolean)
}

/**
 * What a model with a target (its frozen Target) does over the asset's aims while within its
 * ceilings (modelWarnings names those): triangles, primitives and decoded texture over their aim,
 * and textures larger than its atlas. Shown, never failed.
 */
export function modelFindings(stats, target) {
  if (!target) return []
  const decoded = decodedMB(stats)
  return [
    stats.triangles > target.tris && stats.triangles <= target.ceiling.tris && `${number(stats.triangles)} triangles: over this asset's aim of ${number(target.tris)} (ceiling ${number(target.ceiling.tris)}).`,
    stats.gltf.primitives > target.prims && stats.gltf.primitives <= target.ceiling.prims && `${number(stats.gltf.primitives)} primitives: over this asset's aim of ${number(target.prims)} (ceiling ${number(target.ceiling.prims)}).`,
    decoded > target.decodedMB && decoded <= target.ceiling.decodedMB && `${decoded.toFixed(1)} MB of decoded texture: over this asset's aim of ${target.decodedMB} MB (ceiling ${target.ceiling.decodedMB} MB).`,
    ...stats.textures.filter((texture) => Math.max(texture.width, texture.height) > target.atlas).map((texture) => `Texture ${texture.name} is ${texture.width}×${texture.height}: larger than this asset's ${target.atlas} px atlas.`),
  ].filter(Boolean)
}

/** One line about a model: triangles, meshes, materials, textures, file size and its size, named as the front view sees it. */
export function modelSummary(model) {
  return `${number(model.triangles)} triangles, ${model.meshes} mesh${model.meshes === 1 ? "" : "es"}, ${model.materials} material${model.materials === 1 ? "" : "s"}, `
    + `${model.textures} texture${model.textures === 1 ? "" : "s"}, ${megabytes(model.bytes)}, ${modelSize(model.size)}`
}

/**
 * What the reviewer of `review` reads about its task's renders: for each model file, its newest
 * render shot, with the model's summary, warnings and what the vision model saw, whether the
 * candidate still holds the file that was rendered, and its close-up and front view in the image
 * library beside the newest of each from before this task, to compare. Undefined when the task has none.
 */
export async function reviewRenders(workspace, review) {
  if (!review?.taskID) return
  const shots = (await listShots(workspace)).filter((shot) => shot.kind === "render" && shot.task?.id === review.taskID && renderedModel(shot.model))
  const preview = (shot) => shot.views?.some((view) => /^(draft-|pose-)/.test(view))
  const newest = [...Map.groupBy(shots, (shot) => shot.model.file).values()].map((group) =>
    group.find((shot) => shot.model.sha256 && shot.model.sha256 === group[0].model.sha256 && !preview(shot)) ?? group[0]).slice(0, 6)
  if (!newest.length) return
  const library = await readLibrary(workspace).catch(() => undefined)
  const lines = await Promise.all(newest.map(async (shot) => {
    const candidate = path.resolve(review.directory, shot.model.file)
    const current = inside(review.directory, candidate) ? await fileDigest(candidate) : undefined
    const state = !current ? "The candidate has no such file." : current === shot.model.sha256 ? "The candidate's file is the one rendered."
      : "The candidate's file differs from the rendered one: these renders may be stale."
    const seen = String(shot.description ?? "").slice(0, 1500)
    return `- ${shot.model.file}${preview(shot) ? " [preview]" : ""} (screens: ${shot.id}, rendered ${new Date(shot.at).toISOString()}): ${modelSummary(shot.model)}. ${state}`
      + `${shot.warnings?.length ? ` Warnings: ${shot.warnings.join(" ")}` : ""}${distanceLine(shot.distance)}${seen ? ` The describer saw: ${seen}` : ""}${versionsLine(library, shot, review.taskID)}`
  }))
  // A model held to a frozen asset target has a seventh view, from that target's viewing distance.
  const distance = newest.some((shot) => shot.views?.includes(DISTANCE_VIEW))
  const godot = newest.some((shot) => shot.app === "Godot")
  const game = godot ? "For integrated Godot work, use workflow_review_view on this candidate and cite its screens ID. Frame the model at gameplay distance. Check scale, reflections and lighting in the running scene. Isolated renders and import checks cannot certify these." : ""
  if (newest.some(preview))
    return [game, "These model renders include previews. Draft angles check silhouette, timed poses check motion. A preview lacks final material, wireframe and distance checks. Cite findings with screens IDs.", ...lines].filter(Boolean).join("\n")
  return [`Blender renders of this task's models as ${godot ? "Godot" : "three.js"} gets them (the exported file imported into an empty scene), the newest of each file, each view labelled: four turntable views, a material close-up of the largest textured surface and a wireframe${distance ? ", and for a model with an asset target a seventh from its viewing distance as the app shows it" : ""}; the user sees them under this task in /screens. Judge the models from them and the scripts: shape and proportions from the turntable, texture, small parts and bevels from the close-up, topology and density from the wireframe, ${distance ? "economy at the intended view from the distance view, " : ""}and the warnings. Where a version from before this task is named, look at both with workflow_image_view (id, compare) and judge whether the change moved the model toward the task's criteria. Cite a render a finding rests on as screens: <id>.`,
    game, ...lines].filter(Boolean).join("\n")
}

// What a reviewer reads of a distance render's scale: at its target's pixels per meter, or not, and
// then no picture of the economy the target planned.
function distanceLine(distance) {
  if (!distance) return ""
  const scale = `${distance.ppm} px per meter in its ${distance.width}×${distance.height} px viewport`
  return distance.matches ? ` The distance view shows it at ${scale}, its target's scale.`
    : ` The distance view shows it at ${scale}, not its target's ${distance.targetPpm}: judge economy at the intended view from the target's numbers, not from that view.`
}

// A render's close-up and front view in the image library, each beside the newest version of the
// same view (src/image-library.js versionChain) from before this task, or "" without a library.
function versionsLine(library, shot, taskID) {
  if (!library?.records.size) return ""
  const records = [...library.records.values()]
  const pairs = ["material", "front"].flatMap((view) => {
    const frame = shot.frames[shot.views?.indexOf(view) ?? -1]?.name
    const current = frame && records.find((record) => record.shots.some((link) => link.id === shot.id && link.frame === frame))
    if (!current) return []
    const chain = versionChain(library, current)
    const before = chain.versions.slice(0, chain.index).filter((record) => !record.tasks.some((task) => task.id === taskID)).at(-1)
    return [`${view} ${current.id}${before ? ` against ${before.id} from before this task` : ""}`]
  })
  return pairs.length ? ` In the image library: ${pairs.join(", ")}.` : ""
}

// A render record's model as inspectModel writes it; anything else is left out of a review.
function renderedModel(model) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0
  return typeof model?.file === "string" && typeof model.sha256 === "string" && ["triangles", "meshes", "materials", "textures", "bytes"].every((key) => count(model[key]))
    && Array.isArray(model.size) && model.size.length === 3 && model.size.every(Number.isFinite)
}

function notInstalled(requester) {
  return requester === "coder"
    ? `Blender is not installed for NurelCode. ${OWN_BLENDER} Send main an urgent workflow_message that this task needs Blender; main asks the user to run nurelcode plugin add blender.`
    : `Blender is not installed for NurelCode. ${OWN_BLENDER} Ask the user to run nurelcode plugin add blender (a download of about 400 MB, no root); its tools come back once NurelCode reloads.`
}

function requireOutput(root, file) {
  if (typeof file !== "string" || !file || file.includes("\0")) throw new Error("outputs are file paths in the project")
  const resolved = path.resolve(root, file)
  if (!inside(root, resolved) || reservedName(path.relative(root, resolved).split(path.sep)[0]))
    throw new Error(`The output ${file} is outside the project, or in its .git or .nurel folder`)
  if (!OUTPUT_TYPES.includes(path.extname(resolved).toLowerCase())) throw new Error(`The output ${file} is not a ${OUTPUT_TYPES.join(", ")} file`)
  return resolved
}

// Blender renders on every core, so a run takes one of the machine's heavy-command slots, waiting
// at most the machine's wait time (and never past the deadline), held for the run's whole budget.
async function heavySlot(machine, { plan, workspace, deadline, context }) {
  if (!machine) return
  const settings = await machine.settings()
  return machine.acquire({ command: `blender ${plan.script}`, project: workspace, until: Math.min(deadline, Date.now() + settings.waitMs),
    holdMs: plan.timeoutMs * (1 + plan.models) + 60000, signal: context.abort,
    onWait: (turn) => context.metadata?.({ title: `Blender: waiting for a heavy-command slot (${turn.ahead} ahead)` }) })
}

// One Blender run: its own user folder (no add-ons or preferences of the user's own Blender),
// no credentials or Git variables, output kept up to 1 MB, the process group stopped at deadline.
// MODULES is appended to sys.path first, so every script can import nurel_bpy and its own modules
// and Python's still come first; no import writes a __pycache__ folder, into NurelCode's checkout or
// the project (Blender ignores PYTHONDONTWRITEBYTECODE). With audit (a file in scratch), audit.py follows the script in the
// same Blender and reports there, the scene's physics too with physics.
function runInBlender({ blender, root, scratch, script, extra, audit, physics, deadline, signal, env, machine }) {
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
  const command = ["exec", ...[blender.executable, "-b", "--factory-startup", "--python-exit-code", "1", "--python-expr", `import sys; sys.dont_write_bytecode = True; sys.path.append(${JSON.stringify(MODULES)}); import nurel_watch`,
    "-P", script, ...(audit ? ["-P", AUDIT] : []), "--", ...extra].map(quote)].join(" ")
  return (machine?.run ?? runBoundedCommand)({ directory: root, command, deadline, signal, maxOutputBytes: OUTPUT_BYTES, killDelayMs: KILL_GRACE_MS,
    env: { ...env, ...blender.env, BLENDER_USER_RESOURCES: path.join(scratch, "user"), PYTHONNOUSERSITE: "1", ...(audit ? { NURELCODE_BLENDER_AUDIT: audit, ...physics ? { NURELCODE_BLENDER_PHYSICS: "1" } : {} } : {}) } })
}

// A short rerun can finish within the timestamp tolerance of the last one. Compare
// the actual file before and after so a script that skipped export gets no fresh renders.
async function outputVersion(root, file) {
  const real = await realpath(file).catch(() => undefined)
  if (!real) return { missing: true }
  if (!inside(root, real)) return { refused: "It leads outside the project; NurelCode did not read it." }
  const info = await stat(real, { bigint: true })
  if (!info.isFile()) throw new Error(`The output ${path.relative(root, file)} is not a file`)
  return { file: real, version: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/"), bytes: Number(info.size) }
}

async function readOutputs(root, files, before) {
  return Promise.all(files.map(async (file, index) => {
    const shown = path.relative(root, file)
    const now = await outputVersion(root, file)
    if (!now.file) return { path: shown, ...now }
    const written = now.version !== before[index].version
    return { path: shown, file: now.file, written, bytes: now.bytes, size: megabytes(now.bytes), ...(written ? {} : { stale: "This run did not write it." }) }
  }))
}

// Stats and warnings of one model, from Blender's own import of it (shown), and its renders saved
// as the frames of a new shot (saved), which describeModel describes and records once Blender is done.
// With target (its frozen Target) it is held to it, and a seventh view shows it at the target's distance.
async function inspectModel({ output, run, scratch, plan, root, workspace, audit, invalid, asked, zUp, target, scaledRoot }) {
  const folder = await mkdtemp(path.join(scratch, "model-"))
  const report = path.join(folder, "report.json")
  const renders = plan.renders
  const view = target && !renders.mode && distanceView(target, renders)
  const distance = view ? [target.distance_m, view.fov, view.width, view.height].map(String) : []
  const ran = await run(INSPECT, [output.file, report, ...(renders.enabled ? [folder, renders.engine, String(renders.samples), String(renders.width), String(renders.height), ...distance, ...(renders.mode ? [renders.mode] : []), ...(renders.times ? [JSON.stringify(renders.times)] : [])] : [])])
  if (!ran.passed) return { shown: { inspectError: `Blender could not ${ran.timedOut ? "inspect it in time" : "import it"}: ${excerpt(`${ran.stdout}\n${ran.stderr}`, 800, true)}` } }
  const read = await readFile(report, "utf8").then((text) => parseInspection(text, renders.times)).then((stats) => ({ stats }), (error) => ({ error }))
  if (read.error) return { shown: { inspectError: read.error.message } }
  const stats = read.stats
  const app = await modelApp(root, output.file)
  const warnings = modelWarnings(stats, { audit, asked, app, invalid, zUp, target, scaledRoot })
  const findings = modelFindings(stats, target)
  const model = { file: output.path, bytes: output.bytes, sha256: await fileDigest(output.file), triangles: stats.triangles, vertices: stats.vertices, meshes: stats.meshes,
    materials: stats.materials, textures: stats.textureCount, animations: stats.animations, size: stats.bounds.size, center: stats.bounds.center }
  const maps = (material) => Object.entries(material.maps).map(([slot, image]) => `${slot} ${image}`).join(", ")
  const shown = { stats: { triangles: stats.triangles, vertices: stats.vertices, meshes: stats.meshes, materials: stats.materials,
    textures: stats.textures.map((texture) => `${texture.name} ${texture.width}×${texture.height}`),
    ...(stats.materialMaps ? { materialMaps: stats.materialMaps.slice(0, 12).map((material) => `${material.name}: ${maps(material) || "no textures, flat color"}`) } : {}),
    ...(stats.parts ? { parts: stats.parts.slice(0, 12).map((part) => `${part.name} ${extent(part.size)}, origin ${vector(part.origin)}`) } : {}),
    ...(stats.apart?.unchecked ? { unchecked: `Checked whole for parts apart, too big to take apart into loose pieces: ${stats.apart.unchecked.join("; ")}` } : {}),
    animations: stats.animations, ...(stats.clips?.length ? { clips: stats.clips } : {}),
    ...(stats.skins ? { skins: stats.skins } : {}), ...(stats.morphTargets ? { morphTargets: stats.morphTargets } : {}),
    bounds: { size: stats.bounds.size, min: stats.bounds.min, max: stats.bounds.max, units: "meters, y up", extent: modelSize(stats.bounds.size) }, gltf: stats.gltf.version, generator: stats.gltf.generator }, warnings,
    ...(findings.length ? { findings } : {}) }
  if (stats.previewError) return { shown: { ...shown, inspectError: stats.previewError } }
  if (renders.enabled && stats.meshes && (!stats.renders || stats.renders.mode !== renders.mode)) return { shown: { ...shown, inspectError: "Blender did not return the requested render mode." } }
  if (!stats.renders) return { shown: { ...shown, ...(renders.enabled && !stats.meshes ? { renders: "Nothing to render: it has no meshes." } : {}) } }
  const saved = await saveFrames(workspace, await Promise.all(stats.renders.views.map((view) => readFile(view.file))))
  return { shown, saved: { files: saved.files, model, warnings, views: stats.renders.views, samples: stats.renders.samples, app, target,
    ...(stats.renders.distance ? { distance: distanceScale(stats.renders.distance, target) } : {}) } }
}

// The view a target's distance render takes: the viewport its pixels per meter were measured in
// (src/assets.js), one render px per viewport px, so the render shows the model at the target's
// scale. A target frozen before targets carried their viewport has its height recovered from its
// ppm, at the renders' aspect.
function distanceView(target, renders) {
  const fov = target.fov ?? VIEWPORT_FOV
  if (target.viewport) return { fov, width: target.viewport.width, height: target.viewport.height }
  const height = Math.round(target.ppm * 2 * target.distance_m * Math.tan(fov * Math.PI / 360))
  return { fov, width: Math.round(height * renders.width / renders.height), height }
}

// The distance render's scale beside its target's: the pixels per meter inspect.py measured on its
// camera, the target's, and whether they agree; a render that does not is no picture of the economy
// the target planned, and its record and its reviewer say so.
function distanceScale(rendered, target) {
  return { ...rendered, ppm: Math.round(rendered.ppm * 1000) / 1000, targetPpm: target.ppm, matches: Math.abs(rendered.ppm - target.ppm) <= PPM_ROUNDING }
}

// What loads a model: Godot when its folder, or one above it inside root, holds a Godot project (a
// game's res://models), else three.js, the loader of the web apps NurelCode builds. The file name is
// in backticks: a quoted "project.…" reads as one of the runtime's event names to the engine boundary.
async function modelApp(root, file) {
  const relative = path.relative(root, await realpath(path.dirname(file)).catch(() => path.dirname(file)))
  if (relative.startsWith("..") || path.isAbsolute(relative)) return "three.js"
  const folders = relative.split(path.sep).filter(Boolean).reduce((all, name) => [...all, path.join(all.at(-1), name)], [root])
  const godot = await Promise.all(folders.map((folder) => access(path.join(folder, `project.godot`)).then(() => true, () => false)))
  return godot.some(Boolean) ? "Godot" : "three.js"
}

// A model's saved renders described, by the caller's own model when it reads images or else the
// vision model, held to the task's spec, then recorded as one render shot of its task.
async function describeModel({ output, files, model, warnings, views, samples, app, target, distance, plan, spec, workspace, registry, owner, context, agent, native, blender, deadline, routeKind = "blender", candidate = null, generation }) {
  context.abort?.throwIfAborted()
  if (deadline <= Date.now()) throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
  const renders = plan.renders
  const id = path.basename(files[0], ".png")
  const relative = files.map((file) => path.relative(workspace, file))
  const labels = views.map((view) => view.label)
  const shaded = views.filter((view) => view.view !== "wireframe")
  const quality = renders.engine === "cycles" && shaded.every((view) => typeof view.denoised === "boolean")
    ? { denoised: shaded.every((view) => view.denoised), adaptive: samples > 8 } : {}
  const baseQuestion = renderQuestion({ file: output.path, labels, size: model.size, spec, question: renders.question, app, mode: renders.mode, denoised: quality.denoised })
  const prepared = registry && !renders.mode ? await prepareConfirmation({ workspace, target, output, model, files, views, route: routeKind, candidate, question: baseQuestion }).catch(() => null) : null
  const question = [
    baseQuestion,
    ...prepared && !prepared.cached && !prepared.missingReference ? [prepared.promptAppendix] : [],
  ].join("\n\n")
  const description = prepared?.cached ? prepared.description
    : prepared?.missingReference ? `Confirmation unchecked: required style reference ${prepared.missingReference} is missing from the project's image library — add/check existing IMG-… IDs or re-plan style with workflow_asset_plan.`
      : prepared ? await describeFrames({ workspace, registry, files: prepared.requestFiles, question, unseen: UNSEEN, signal: context.abort, deadline })
        .catch((error) => {
          context.abort?.throwIfAborted()
          if (error?.name === "TimeoutError") throw error
          return `The vision model could not describe them: ${error.message}`
        })
        : native ? `${renders.mode ? "Preview only. Check shape or motion. " : ""}Separate sampling noise and filtering from mesh defects. Verify final lighting, reflections and scale in the running ${app} scene. Use workflow_image_view with id ${id} once for all views. Inspect individual IMG ids only where detail is unclear. Use workflow_image_check with ids ["${id}"] for independent review against the original requirements.`
          : registry ? await describeFrames({ workspace, registry, files, question, unseen: UNSEEN, signal: context.abort, deadline })
            .catch((error) => {
              context.abort?.throwIfAborted()
              if (error?.name === "TimeoutError") throw error
              return `The vision model could not describe them: ${error.message}`
            }) : UNSEEN
  const confirmation = prepared?.cached ? prepared.confirmation
    : prepared ? await recordConfirmation({ workspace, prepared, description, route: routeKind, candidate }).catch(() => undefined)
      : undefined
  const seconds = Math.round(views.reduce((sum, view) => sum + view.seconds, 0) * 10) / 10
  const names = views.map((view) => view.view)
  context.abort?.throwIfAborted()
  const recorded = await recordShot(workspace, id, { kind: "render", source: "blender", agent, session: context.sessionID ?? null, message: context.messageID ?? null, call: context.callID ?? null,
    ...owner, ...generation, title: output.path, model, warnings, views: names, labels, engine: renders.engine, samples, ...quality, app, seconds, blender: blender.label,
    viewport: { width: renders.width, height: renders.height }, ...(distance ? { distance } : {}), question: renders.question ?? null, description,
    ...(confirmation ? { confirmation } : {}), ...(warnings.length ? { warning: warnings.join(" ") } : {}) })
  return { shot: id, cite: `screens: ${id}`, views: names, labels, engine: renders.engine, ...quality, seconds,
    ...(renders.mode ? { mode: renders.mode } : {}), ...(renders.mode === "motion" ? { poses: views.map((view) => view.pose) } : {}), ...(distance ? { distance } : {}), ...(native ? { files: relative } : {}), description,
    ...(confirmation ? { confirmation } : {}), ...(recorded.images.length ? { images: recorded.images } : {}) }
}

/**
 * What the describer is asked about a model's renders: what is visible in each labelled view, held
 * to the task's spec when there is one (the spec decides the design, so no advice of its own), and
 * the caller's question; app is what loads the model (modelApp).
 */
export function renderQuestion({ file, labels, size, spec = "", question, app = "three.js", mode, denoised }) {
  const brief = spec.trim()
  return [`These are ${labels.length} renders of the 3D model ${file} as ${app} gets it (the exported file imported into an empty scene), each labelled at its foot: ${labels.join("; ")}. Its bounding box is ${modelSize(size)}.`,
    mode === "motion" ? "These are poses in time order from a fixed camera. Compare silhouette, contacts, joint motion and deformation. Cite times. Frames between samples and loop intent are unknown."
      : mode === "draft" ? "These two draft angles check proportions, silhouette and layout. Reserve fine surface and topology judgments for full renders."
        : "Describe what is visible: its parts and shapes, proportions, materials, colors and textures, judging texture and small parts from the material close-up and topology from the wireframe.",
    `These are isolated Blender views. ${denoised ? "Shaded views are denoised and fine details may soften." : "Sampling grain can appear in shadows and highlights."} Track the same part across camera angles before reporting duplication or misplacement. Locate each defect by part and view. Distinguish lighting, noise and filtering from repeatable asset defects. If uncertain, name the missing evidence. Judge in-game reflections, exposure and readability from the running scene.`,
    mode ? "Report only visible shape, placement or motion problems within this preview's scope. Mark fine details as unverified until a close-up or gameplay view confirms them." : "Point out what looks broken or unfinished: missing or inside-out faces, holes, parts floating apart or crossing each other, blocky placeholder shapes, flat untextured surfaces where texture is expected, stretched textures, or a size that looks wrong.",
    brief ? `The task's spec below decides the design: say where the renders differ from it, and never suggest changes it does not ask for or design preferences of your own.\nSpec: ${brief.length > 1500 ? `${brief.slice(0, 1500)}…` : brief}`
      : "Report what you see; do not suggest design changes or preferences of your own.",
    question ? `Also answer: ${question}` : ""].filter(Boolean).join("\n")
}

// Python stops at the first bad call. Show the installed signatures together so the
// next edit can fix every call, without adding a reference table to every prompt.
async function helperAdvice(stderr, stdout) {
  const failed = /^TypeError: (\w+)\(\) (?:got |missing |takes )|^AttributeError: module 'nurel_bpy' has no attribute/m.exec(`${stderr}\n${stdout}`)
  if (!failed) return ""
  return helperSignatures(failed[1])
}

export async function helperSignatures(name) {
  const source = await readFile(path.join(MODULES, "nurel_bpy.py"), "utf8").catch(() => "")
  const signatures = [...source.matchAll(/^def ([a-z]\w*)(\(.*\)):/gm)]
  if (!signatures.length || name && !signatures.some((match) => match[1] === name)) return ""
  return "Check all helper calls in one edit against nurel_bpy:\n" + signatures.map((match) => `nb.${match[1]}${match[2]}`).join("\n")
}

function resultNote(ran, outputs, plan) {
  if (ran.timedOut) return `Blender was stopped at the ${plan.timeoutMs / 1000} s limit, with its whole process group; nothing was inspected. Make the script faster or raise timeout_seconds.`
  if (ran.aborted) return "The call was cancelled and Blender stopped; nothing was inspected."
  if (ran.background) return "Blender exited but left processes running in its process group, which NurelCode stopped; nothing was inspected. The script must not start background processes."
  if (!ran.passed) return `The script failed${ran.code === null ? "" : ` (exit code ${ran.code})`}: read stderr and stdout. Nothing was inspected or rendered.`
  const missing = outputs.filter((output) => output.missing || output.stale).map((output) => output.path)
  const rendered = outputs.filter((output) => output.renders?.shot)
  const warned = rendered.flatMap((output) => output.warnings ?? []).length
  return [outputs.some((output) => output.inspectError) ? "Inspection incomplete. Check inspectError before relying on this export." : "",
    rendered.length && plan.renders.mode ? "Preview only. Run full renders before final asset review." : "",
    missing.length ? `Not written by this run: ${missing.join(", ")}.` : "",
    rendered.length ? "Check the renders and warnings against your task's spec, and fix what falls short before submitting: the renders show under the task in /screens and go to its reviewer." : "",
    warned > 1 ? `The ${warned} warnings are one fix list: fix them, and what the renders show, in one script edit, then run once to verify.` : "",
    outputs.some((output) => output.written && MODEL_TYPES.includes(path.extname(output.path).toLowerCase())) && !plan.renders.enabled ? "Renders were turned off." : ""].filter(Boolean).join(" ") || "Done."
}

/**
 * What a run's output says to change, one sentence each, for its result's note: when it failed, the
 * fix its exception line (the end of its last Python traceback) names in FIXES, and nothing for an
 * exception none of them matches; and once for each API Blender warned is going away, what to do.
 */
export function runAdvice(ran) {
  const exception = ran.passed ? undefined : [ran.stderr, ran.stdout].map((text) => lastTraceback(clean(text))).find(Boolean)?.split("\n").at(-1)
  const fix = exception && FIXES.find(([pattern]) => pattern.test(exception))
  const deprecated = new Map([...`${ran.stderr ?? ""}\n${ran.stdout ?? ""}`.matchAll(DEPRECATED)].map((match) => [match[1], match[2]]))
  return [...fix ? [`Likely fix: ${typeof fix[1] === "function" ? fix[1](exception.match(fix[0])) : fix[1]}`] : [],
    // A deprecation is no error: a model that read one as "the API changed" rewrote a script that had
    // just exported its model (hfold_flight_test_1, 2026-10-29).
    ...[...deprecated].map(([name, version]) => `${name} still works here and goes only in ${version}, so this is no error: ${name.endsWith(".use_nodes") ? "new materials and worlds already have a node tree; drop use_nodes" : "stop using it"} at your next edit, changing nothing else for it.`)]
}

async function fileDigest(file) {
  const bytes = await readFile(file).catch(() => undefined)
  return bytes && createHash("sha256").update(bytes).digest("hex")
}

// At most length characters of a run's output, cleaned: its end, and when the run failed its last
// Python traceback first and whole (its end, if it alone is longer), then the end of the rest, so
// the exception is where a reader looks and no flood of lines cuts it away. In the logged runs 31
// failures showed no exception.
function excerpt(text, length, failed = false) {
  const plain = clean(text)
  const traceback = failed ? lastTraceback(plain) : undefined
  if (!traceback) return plain.length > length ? `…${plain.slice(-length)}` : plain
  const at = plain.lastIndexOf(traceback)
  const rest = `${plain.slice(0, at)}${plain.slice(at + traceback.length)}`.trim()
  const room = length - traceback.length - 2
  if (rest.length <= room + 1) return [traceback, rest].filter(Boolean).join("\n")
  return room > 0 ? `${traceback}\n…${rest.slice(-room)}` : `…${traceback.slice(-length)}`
}

// A run's output as a result shows it: without terminal codes, the glTF exporter's progress lines
// and runs of blank lines, and with its invalid-mesh warnings as one line at the end.
function clean(text) {
  const invalid = invalidMeshes(text)
  const lines = String(text ?? "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").split("\n").filter((line) => !PROGRESS.test(line) && !INVALID_MESH.test(line))
  return [...lines, ...invalid.length ? [`glTF exporter: ${invalid.length} mesh${invalid.length === 1 ? " is" : "es are"} not valid, and may be exported wrongly (${named(invalid)})`] : []]
    .join("\n").replace(/\n{3,}/g, "\n\n").trim()
}

// The meshes the glTF exporter warned are not valid, each once.
function invalidMeshes(text) {
  return [...new Set(String(text ?? "").split("\n").flatMap((line) => line.match(INVALID_MESH)?.[1] ?? []))]
}

// The last Python traceback in text: its header, its indented frames and its exception line.
function lastTraceback(text) {
  const lines = text.split("\n")
  const start = lines.findLastIndex((line) => line.startsWith("Traceback (most recent call last):"))
  if (start < 0) return undefined
  const end = lines.findIndex((line, index) => index > start && line.trim() && !/^\s/.test(line))
  return lines.slice(start, end < 0 ? undefined : end + 1).join("\n")
}

function inside(root, file) {
  const relative = path.relative(root, file)
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative)
}

const number = (value) => value.toLocaleString("en-US")
// Decoded texture in MB (1024 × 1024 bytes): each image's width × height × 4 bytes, and a third more for its mipmaps.
const decodedMB = (stats) => stats.textures.reduce((sum, texture) => sum + texture.width * texture.height * 4 * 4 / 3, 0) / 1024 / 1024
const megabytes = (bytes) => bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
const meters = (value) => value >= 1 ? `${value.toFixed(1)} m` : `${(value * 100).toFixed(1)} cm`
// A size in glTF axes named as the turntable shows it: its front view looks from +z, so x is the
// width, y (up) the height and z the length.
const extent = (size) => `${size[0].toFixed(2)} m wide, ${size[1].toFixed(2)} m tall, ${size[2].toFixed(2)} m long`
const modelSize = (size) => `${extent(size)} (glTF x, y, z; the front view looks from +z)`
const vector = (values) => `(${values.map((value) => Number(value).toFixed(2)).join(", ")})`
// The first five of some names, and … for more.
const named = (names) => `${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""}`
