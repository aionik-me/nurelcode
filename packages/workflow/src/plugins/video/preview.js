import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import { clipFile, shotTask } from "../../screenshots.js"
import { stagingKey, storyShot, updateStoryboard } from "../../storyboard.js"
import { fileHash, VIDEO_FILES } from "../../video-use.js"
import { reservedName } from "../../reserved-folder.js"
import { ENCODE, ffmpeg, ffmpegFrames, probe, withSlot } from "../ffmpeg/run.js"
import { recordMedia } from "../media.js"

// Approval is a decision about the numbered shot and the exact motion the user
// saw. Scene files are provenance only. A preview never runs a scene script.
async function inputs(directory, motion) {
  const root = await realpath(directory)
  async function projectFile(name) {
    const file = await realpath(path.resolve(root, name)).catch(() => undefined)
    if (!file?.startsWith(root + path.sep) || reservedName(path.relative(root, file).split(path.sep)[0], [".git"]))
      throw new Error(`Choose an existing project file for ${name}`)
    const info = await stat(file)
    if (!info.isFile() || info.size > 1024 ** 3) throw new Error("Choose a regular project file up to 1 GiB")
    return file
  }
  const file = await projectFile(motion.file)
  if (!VIDEO_FILES.test(file)) throw new Error("The motion guide must be a video")
  return { file, source: await fileHash(file), scene: motion.scene ? await fileHash(await projectFile(motion.scene)) : undefined }
}

export async function previewState(workspace, shot) {
  const preview = shot.preview
  if (!preview) return { status: "missing", next: "Make the rough cut with workflow_storyboard action preview." }
  const current = await inputs(workspace, shot.motion).catch(() => undefined)
  const stored = await clipFile(workspace, `${preview.id}.mp4`)
  if (!current || current.source !== preview.source || current.scene !== preview.scene || stored instanceof Error || await fileHash(stored) !== preview.clip)
    return { status: "stale", next: "The guide, scene or saved preview changed. Render and preview this shot again." }
  return { id: preview.id, status: preview.approvedAt ? "approved" : "pending", cite: `screens: ${preview.id}`,
    next: preview.approvedAt ? "Use action prepare for this shot." : "Ask the user to open this clip in the /screens gallery and choose Approve motion." }
}

export async function renderPreview({ workspace, board, shot, context, machine, env, ffmpeg: find, deadline, agent }) {
  const existing = await previewState(workspace, shot)
  if (existing.id) return { ...existing, reused: true }
  const found = await find({ env })
  if (!found) throw new Error("A local rough preview needs the FFmpeg plugin")
  const input = await inputs(workspace, shot.motion)
  if (shot.preview && shot.preview.scene !== input.scene && shot.preview.source === input.source)
    throw new Error("The editable scene changed. Render the updated motion guide before requesting another preview.")
  const read = await probe(found, input.file, { signal: context.abort })
  const duration = read.video?.seconds ?? read.seconds
  const start = shot.motion.start_seconds ?? 0
  const margin = 1 / (read.video?.fps || 24) + 0.001
  if (!read.video || !(duration > 0) || start + shot.seconds > duration + margin
    || shot.motion.start_seconds === undefined && Math.abs(duration - shot.seconds) > margin)
    throw new Error("The rough clip and shot duration differ. For an excerpt set motion.start_seconds and the shot length.")
  const plan = { plan: board.plan, number: shot.number, camera: shot.camera }
  return withSlot({ workspace, machine, deadline, context, label: `Preview shot ${shot.number}`, timeoutMs: 120000 }, async (scratch) => {
    const file = path.join(scratch, "preview.mp4")
    const range = shot.motion.start_seconds === undefined ? [] : ["-ss", String(start), "-t", String(shot.seconds)]
    await ffmpeg(found, [...range, "-i", input.file, "-map", "0:v:0", "-map", "0:a:0?", "-vf",
      "scale='min(iw,960)':'min(ih,540)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1", ...ENCODE.web.video, ...ENCODE.web.audio, ...ENCODE.web.format, "-y", file],
    { cwd: scratch, signal: context.abort, timeoutMs: 120000 })
    const frames = await ffmpegFrames({ file, count: 4, context, env, ffmpeg: async () => found })
    if (!frames?.frames?.length) throw new Error(frames?.error ?? "The preview has no frames")
    const current = await inputs(workspace, shot.motion)
    if (current.source !== input.source || current.scene !== input.scene) throw new Error("The scene or guide changed during preview. Preview the new version.")
    const clip = await fileHash(file)
    const result = await recordMedia({ workspace, frames: frames.frames, clip: file, kind: "video", context, agent, deadline, native: true,
      owner: await shotTask(workspace, { sessionID: context.sessionID, directory: workspace }), question: "Review the staging, timing and camera movement before generating.",
      fields: { title: `${board.plan} · shot ${shot.number} · rough preview`, plan, purpose: "draft", motionPreview: true,
        prompt: shot.motion.beats.map((beat) => `${beat.at}s — ${beat.action}`).join("\n"), fps: read.video.fps, seconds: frames.seconds,
        times: frames.times, madeBy: "workflow_storyboard" } })
    const preview = { id: result.shot, source: input.source, ...(input.scene ? { scene: input.scene } : {}), clip }
    if (await clipFile(workspace, `${preview.id}.mp4`) instanceof Error) throw new Error("The gallery could not keep the rough clip. Try a smaller guide.")
    const saved = await updateStoryboard(workspace, board.plan, (latest) => {
      const target = latest?.shots.find((item) => item.number === shot.number)
      if (!target || stagingKey(target) !== stagingKey(shot) || target.preview?.id !== shot.preview?.id)
        throw new Error("The shot changed while previewing. Open the latest storyboard.")
      target.preview = preview
      return latest
    })
    return { ...await previewState(workspace, saved.shots.find((item) => item.number === shot.number)), frames: result }
  })
}

export async function approvalFor(workspace, record) {
  if (!record.motionPreview || record.purpose !== "draft" || !record.plan?.number) return undefined
  const current = await storyShot(workspace, record.plan.plan, record.plan.number)
  if (!current) return undefined
  if (record.studioStage && current.shot.studio) {
    const { studioDecision } = await import("./studio.js")
    return studioDecision(workspace, current.shot, record)
  }
  const state = await previewState(workspace, current.shot)
  return state.id === record.id ? { status: state.status, label: "motion" } : undefined
}

// The local gallery calls this for the clip on screen. No model-facing action
// can grant approval, and a stale tab cannot approve a replacement.
export async function decidePreview(workspace, record, approved) {
  const approval = await approvalFor(workspace, record)
  if (!approval) throw new Error("This preview is out of date. Open the current rough cut.")
  await updateStoryboard(workspace, record.plan.plan, (board) => {
    const shot = board?.shots.find((item) => item.number === record.plan.number)
    const preview = record.studioStage ? shot?.stages?.[record.studioStage] : shot?.preview
    if (preview?.id !== record.id) throw new Error("This preview was replaced")
    if (approved) preview.approvedAt = Date.now()
    if (!approved) delete preview.approvedAt
    return board
  })
  return { message: approved ? "Approved. No generation started." : "Approval withdrawn." }
}
