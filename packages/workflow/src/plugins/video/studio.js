import { createHash } from "node:crypto"
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { withLock } from "../../lock.js"
import { clipFile, shotFile, shotTask } from "../../screenshots.js"
import { stagingKey, storyShot, updateStoryboard } from "../../storyboard.js"
import { fileHash } from "../../video-use.js"
import { ffmpeg, ffmpegFrames, probe, withSlot } from "../ffmpeg/run.js"
import { recordMedia } from "../media.js"
import { invokeStudio, snapshot, STAGES, studioFolder, studioProject, studioRunner } from "./studio-project.js"

const REVIEWS = { preview: "poses", paint: "guide and reference", track: "tracked mask" }

export async function runStudio(options) {
  const { workspace, board, shot, args, env, context, machine, deadline } = options
  const through = args.action === "preview" ? "preview" : args.through ?? "preview"
  if (!STAGES.includes(through)) throw new Error("Unknown Studio stage")
  const project = await studioProject(workspace, shot)
  const stages = await currentStages(project, shot)
  if (args.action === "prepare") {
    const runner = await studioRunner(project.root, env).catch(() => undefined)
    return { installed: Boolean(runner), project: shot.studio, lane: project.lane, frames: project.scene.frames, fps: 24, stages, next: nextStage(project, stages) }
  }
  if (stages[through]) return { ...stages[through], reused: true, next: nextStage(project, stages) }
  const runner = await studioRunner(project.root, env)
  const found = await options.ffmpeg({ env })
  if (!found) throw new Error("Studio previews and take review need the FFmpeg plugin")
  if (through !== "preview" && !stages.preview?.approvedAt) throw new Error("Approve the current Studio poses in /screens before rendering or painting")
  if (["produce", "track", "finish"].includes(through) && !stages.paint?.approvedAt) throw new Error("Approve the current guide and painted reference in /screens before producing")
  if (["track", "finish"].includes(through) && !stages.produce) throw new Error("Produce and inspect the current take first")
  if (through === "paint" && project.lane === "vace" && (project.scene.size.join("x") !== "640x352" || project.scene.frames < 17 || project.scene.frames > 81 || (project.scene.frames - 1) % 4))
    throw new Error("VACE requires a 640×352 guide of 17–81 frames in steps of four. Adjust the scene before painting.")
  if (through === "track" && !project.box) throw new Error("Select the target on the first frame and set box in the Studio project")
  if (through === "finish" && !project.layers.length) throw new Error("Add at least one layer to the Studio project")
  if (through === "finish" && needsMask(project) && !stages.track?.approvedAt) throw new Error("Track and approve the current mask in /screens before finishing")
  const work = await studioFolder(project.root, board.plan, shot.number)
  const task = { ...options, project, through, work, stages, found, runner }
  return withLock(path.join(work, "shot"), () => withSlot({ workspace, machine, context, deadline, label: `Studio · ${through} shot ${shot.number}`, timeoutMs: 3600000 }, async (scratch) => {
    await stillCurrent(task)
    context.metadata?.({ title: `Studio · ${through} shot ${shot.number}` })
    const output = await executeStage(task, scratch)
    await stillCurrent(task)
    const result = await publishStage(task, output)
    const stage = { ...output.fields, id: result.shot, cite: result.cite, key: project.keys[through], clip: await fileHash(output.clip) }
    if (stage.file && !stage.sha256) stage.sha256 = stage.clip
    if (await clipFile(workspace, `${stage.id}.mp4`) instanceof Error) throw new Error("The gallery could not keep this Studio clip")
    await updateStoryboard(workspace, board.plan, (latest) => {
      const target = latest?.shots.find((item) => item.number === shot.number)
      if (!matches(shot, target)) throw new Error("The shot changed during review. Open the current storyboard.")
      target.stages = { ...stages, [through]: stage }
      if (through === "preview" && target.frames.start === shot.stages?.paint?.still) delete target.frames.start
      if (through === "paint") target.frames.start = stage.still
      if (through === "preview" || through === "paint") delete target.review
      return latest
    })
    return { ...stage, review: result, cached: output.cached, next: nextStage(project, { ...stages, [through]: stage }) }
  }), { timeoutMs: 1000, operation: "Studio shot" })
}

function matches(shot, latest) {
  return latest && stagingKey(shot) === stagingKey(latest) && JSON.stringify(shot.stages) === JSON.stringify(latest.stages)
}

async function stillCurrent({ workspace, board, shot, through, project, stages }) {
  const current = await storyShot(workspace, board.plan, shot.number)
  if (!matches(shot, current?.shot) || (await studioProject(workspace, shot)).keys[through] !== project.keys[through]
    || JSON.stringify(await currentStages(project, shot)) !== JSON.stringify(stages))
    throw new Error("Studio inputs or approvals changed. Check this shot again.")
}

function needsMask(project) {
  return project.layers.some((layer) => layer.mask || layer.exclude)
}

function nextStage(project, stages) {
  for (const name of ["preview", "paint", "produce", ...(needsMask(project) ? ["track"] : []), ...(project.layers.length ? ["finish"] : [])]) {
    if (!stages[name]) return `Use workflow_storyboard action studio through ${name} for this shot.`
    if (REVIEWS[name] && !stages[name].approvedAt) return `Ask the user to approve the ${REVIEWS[name]} in /screens (${stages[name].id}).`
  }
  return "Compare the takes in /screens, review continuity and choose a take before composing."
}

// Preserve takes in the gallery even when the project's active lane, seed,
// box or layers change. Only current decisions can advance a shot.
async function currentStages(project, shot) {
  const stages = {}
  for (const name of STAGES) {
    const stage = shot.stages?.[name]
    if (!stage || stage.key !== project.keys[name]) continue
    if (name !== "preview" && !stages.preview) continue
    if (name === "produce" && !stages.paint || ["track", "finish"].includes(name) && !stages.produce) continue
    if (name === "finish" && needsMask(project) && !stages.track) continue
    const saved = await clipFile(project.root, `${stage.id}.mp4`)
    if (saved instanceof Error || await fileHash(saved).catch(() => null) !== stage.clip) continue
    if (stage.file && !await intact(project.root, stage.file, stage.sha256)) continue
    if (stage.still) {
      const picture = await shotFile(project.root, `${stage.id}.png`)
      if (picture instanceof Error || await fileHash(picture) !== stage.paint || !await intact(project.root, stage.still, stage.paint)) continue
    }
    if (stage.depth && await depthKey(path.join(project.root, stage.file), project.scene.frames).catch(() => null) !== stage.depth) continue
    if (stage.mask && !await intact(project.root, stage.mask, stage.manifest)) continue
    stages[name] = stage
  }
  return stages
}

async function intact(root, relative, digest) {
  const file = path.resolve(root, relative)
  return file.startsWith(root + path.sep) && await realpath(file).catch(() => null) === file && await fileHash(file).catch(() => null) === digest
}

export async function studioDecision(workspace, shot, record) {
  const name = record.studioStage
  if (!Object.hasOwn(REVIEWS, name)) return undefined
  const project = await studioProject(workspace, shot)
  const stage = (await currentStages(project, shot))[name]
  return stage?.id === record.id ? { label: REVIEWS[name], status: stage.approvedAt ? "approved" : "pending" } : undefined
}

async function depthKey(guide, count) {
  const dir = path.join(path.dirname(guide), "depth")
  if (await realpath(dir) !== dir) throw new Error("Use the authored depth pass")
  const names = (await readdir(dir)).filter((name) => name.endsWith(".png")).sort()
  if (names.length !== count) throw new Error("The depth sequence is incomplete")
  const digest = createHash("sha256")
  for (const [index, name] of names.entries()) {
    const file = path.join(dir, name)
    if (name !== `${String(index).padStart(4, "0")}.png` || await realpath(file) !== file) throw new Error("Unexpected depth frame")
    digest.update(await fileHash(file))
  }
  return digest.digest("hex")
}

async function executeStage(task, scratch) {
  const { project, through, work, found, context, runner, stages } = task
  const { root, scene, lane, seed } = project
  const call = (args) => invokeStudio(runner, args, task)
  const relative = (file) => path.relative(root, file)
  const tools = { cwd: scratch, signal: context.abort, timeoutMs: 120000 }
  if (["preview", "render", "paint"].includes(through)) {
    const spec = await snapshot(project, scratch)
    const { findBlender } = await import("../blender/install.js")
    const blender = await findBlender({ env: task.env })
    const result = await invokeStudio(runner, ["run", spec, "-o", work, "--through", through],
      { ...task, env: { ...task.env, ...blender?.env, BLENDER_USER_RESOURCES: path.join(scratch, "user") } })
    const cached = Object.keys(result).filter((name) => result[name].cached === true)
    const dir = await product(work, result, through === "preview" ? "preview" : "render", "scene")
    const files = { scene: relative(path.join(dir, "shot.blend")), camera: relative(path.join(dir, "camera.json")) }
    if (await realpath(path.join(dir, "hero.glb")).catch(() => null) === path.join(dir, "hero.glb")) files.glb = relative(path.join(dir, "hero.glb"))
    if (through === "preview") {
      const clip = path.join(scratch, "poses.mp4")
      await ffmpeg(found, ["-framerate", "1", "-pattern_type", "glob", "-i", path.join(dir, "frames", "*.png"),
        "-vf", "fps=24", "-frames:v", "72", "-c:v", "libx264", "-crf", "14", "-pix_fmt", "yuv420p", "-y", clip], tools)
      return { clip, cached, fields: { ...files, board: relative(path.join(dir, "board.jpg")) } }
    }
    const clip = path.join(dir, "guide.mp4")
    const fields = { ...files, file: relative(clip) }
    if (through === "paint") {
      if (lane === "vace") fields.depth = await depthKey(clip, scene.frames)
      const still = await product(work, result, "paint", "still.png")
      const stamp = JSON.parse(await readFile(path.join(path.dirname(still), "done.json"), "utf8"))
      Object.assign(fields, { still: relative(still), paint: await fileHash(still), imageJob: stamp.response?.id, lane, seed })
    }
    return { clip, cached, fields }
  }
  // Use single operations after paint. A cache miss while retouching a take
  // must never silently re-render, re-paint, re-track or submit generation.
  if (through === "produce") {
    const guide = path.join(root, stages.paint.file)
    const prompt = path.join(scratch, "action.txt")
    await writeFile(prompt, project.action, { mode: 0o600 })
    // A stopped restyle keeps take.job.json here. Calling the same request
    // again asks the runner to resume the original job.
    const request = createHash("sha256").update(JSON.stringify([project.keys.produce, stages.paint.sha256, stages.paint.paint, stages.paint.depth])).digest("hex")
    const dir = path.join(work, `${lane}-${request.slice(0, 24)}`)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const clip = path.join(dir, "take.mp4")
    const receipt = path.join(dir, "done.json")
    const names = await readdir(dir)
    if (names.includes("done.json")) {
      const saved = JSON.parse(await readFile(receipt, "utf8"))
      if (!await intact(dir, "take.mp4", saved.sha256)) throw new Error("The saved Studio take changed. Restore it or choose a new seed.")
      return { clip, cached: [lane], fields: { file: relative(clip), lane, seed, job: saved.job } }
    }
    if (names.includes("take.mp4")) throw new Error("Incomplete Studio take. Inspect it before retrying with a new seed.")
    const source = lane === "restyle" ? guide : path.join(scratch, "depth.mp4")
    if (lane === "vace") await call(["depth-video", path.join(path.dirname(guide), "depth"), "-o", source])
    const result = await call([lane, source, "--reference", path.join(root, stages.paint.still), "--prompt", prompt, "--seed", String(seed), "-o", clip])
    await writeFile(receipt, JSON.stringify({ sha256: await fileHash(clip), job: result.id }), { flag: "wx", mode: 0o600 })
    return { clip, fields: { file: relative(clip), lane, seed, ...(result.id ? { job: result.id } : {}) } }
  }
  const take = path.join(root, stages.produce.file)
  if (through === "track") {
    const mask = await mkdtemp(path.join(work, "mask-"))
    await call(["track", take, "--box", ...project.box.map(String), "-o", mask])
    const manifest = path.join(mask, "manifest.json")
    const data = await validateMask(manifest, stages.produce.sha256, scene.frames)
    const clip = path.join(scratch, "mask.mp4")
    await ffmpeg(found, ["-i", take, "-framerate", "24", "-i", path.join(mask, "%06d.png"), "-filter_complex",
      "[1:v]format=gray,lut=y=val*0.55,format=gbrp[m];[0:v]format=gbrp,split[a][b];[b]drawbox=color=cyan:t=fill,format=gbrp[c];[a][c][m]maskedmerge,format=yuv420p", "-an", "-c:v", "libx264", "-crf", "14", "-y", clip], tools)
    return { clip, fields: { mask: relative(manifest), manifest: await fileHash(manifest), frames: data.frames.length, box: project.box } }
  }
  const dir = await mkdtemp(path.join(work, "finish-"))
  const clip = path.join(dir, "final.mp4")
  const recipe = path.join(work, path.basename(dir) + ".json")
  const mask = needsMask(project) ? path.join(root, stages.track.mask) : undefined
  if (mask) await validateMask(mask, stages.produce.sha256, scene.frames)
  for (const layer of project.layers) {
    if (layer.image) {
      const art = path.join(dir, layer.image)
      await copyFile(project.assets.get(layer.image), art)
      if (!layer.image.startsWith(await fileHash(art))) throw new Error("The artwork changed")
      layer.image = path.relative(work, art)
    }
    for (const key of ["mask", "exclude"]) if (layer[key]) layer[key] = path.relative(work, path.dirname(mask))
  }
  await writeFile(recipe, JSON.stringify({ layers: project.layers }), { flag: "wx", mode: 0o600 })
  await call(["patch", take, "--layers", recipe, "-o", clip])
  const audit = path.join(dir, "final.audit.json")
  const report = JSON.parse(await readFile(audit, "utf8"))
  if (report.source !== stages.produce.sha256 || report.recipe !== await fileHash(recipe) || report.outside_support !== 0 || report.changed?.length !== scene.frames)
    throw new Error("Studio could not verify the patch against its original take, layers and mask")
  const changedFrames = report.changed.filter((row) => row[1] > 0).length
  if (!changedFrames) throw new Error("The layers changed no pixels. Check the target, hue range and frame interval.")
  return { clip, fields: { file: relative(clip), audit: relative(audit), changedFrames, original: stages.produce.id } }
}

async function product(work, result, stage, name) {
  const file = result?.[stage]?.output
  if (typeof file !== "string" || path.basename(file) !== name || path.dirname(path.dirname(file)) !== work || await realpath(file) !== file)
    throw new Error(`Invalid Studio ${stage} output`)
  return file
}

async function validateMask(file, digest, count) {
  const data = JSON.parse(await readFile(file, "utf8"))
  if (data.source?.sha256 !== digest || data.frames?.length !== count || data.lost?.length || data.frames.some((item) => item.lost))
    throw new Error("Mask is incomplete, lost its target or belongs to a different take. Split the shot and reseed on a clear frame.")
  for (const [index, item] of data.frames.entries()) {
    if (item.file !== `${String(index).padStart(6, "0")}.png` || Math.abs(item.t - index / 24) > 0.001 || !Number.isFinite(item.t)
      || !await intact(path.dirname(file), item.file, item.sha256)) throw new Error(`Bad mask at frame ${index}`)
  }
  return data
}

async function publishStage(task, { clip, fields }) {
  const { through, project, workspace, board, shot, stages, context, agent, deadline, found, registry, native, env } = task
  const plan = { plan: board.plan, number: shot.number, camera: shot.camera, ...(shot.end ? { ends_on: shot.end } : {}) }
  const owner = await shotTask(workspace, { sessionID: context.sessionID, directory: workspace })
  const info = (await probe(found, clip, { signal: context.abort })).video
  if (!info || !info.seconds || info.fps !== 24 || Math.abs(info.seconds * 24 - (through === "preview" ? 72 : project.scene.frames)) > 0.1)
    throw new Error("Studio returned an incomplete clip or the timing differs from the scene at 24 fps")
  const ffmpeg = async () => found
  const label = `${board.plan} · shot ${shot.number} · ${REVIEWS[through] ?? through}`
  const common = { workspace, owner, context, agent, deadline, clip }
  const details = { plan, title: label, fps: info.fps, seconds: info.seconds, studioStage: through, madeBy: "nurel-studio", prompt: shot.beat }
  if (through === "produce" || through === "finish") {
    const { readVideo, recordVideo } = await import("./run.js")
    const { ffmpegSheet } = await import("../ffmpeg/motion.js")
    const guide = await ffmpegSheet({ file: path.join(project.root, stages.paint.file), count: 16, context, env, ffmpeg })
    if (!guide?.picture) throw new Error("Cannot compare Studio take with the approved guide")
    const read = await readVideo({ workspace, file: clip, count: 4, guide: { ...guide, from: 0, preview: stages.paint.id }, context, deadline, env, ffmpeg })
    if (!read?.sheet) throw new Error("Cannot read the Studio take for continuity review")
    const review = await recordVideo({ ...common, registry, native, env, read, shot: plan, what: project.action.slice(0, 2000), checks: shot.must_see,
      fields: { ...details, ...fields, prompt: project.action.slice(0, 4000), sha256: await fileHash(clip) } })
    return { ...review.frames, continuity: review.continuity, previs: review.previs }
  }
  const read = await ffmpegFrames({ file: clip, count: through === "preview" ? 3 : 4, context, env, ffmpeg })
  if (!read?.frames) throw new Error("Cannot read this Studio preview")
  const painted = fields.still ? [await readFile(path.join(project.root, fields.still))] : []
  const prompt = through === "paint" ? `${project.lane} · seed ${project.seed}\n${project.style}\n${project.action}`.slice(0, 4000)
    : through === "track" ? "Check the cyan overlay through every occlusion." : `${shot.beat}\n${shot.camera}\n${shot.must_see.join("\n")}`
  return recordMedia({ ...common, frames: [...painted, ...read.frames], kind: "video", native: true, question: prompt,
    fields: { ...details, prompt, purpose: "draft", motionPreview: Boolean(REVIEWS[through]), times: read.times,
      ...(through === "track" ? { original: stages.produce.id } : {}) } })
}
