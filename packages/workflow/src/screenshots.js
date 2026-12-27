import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { access, copyFile, link, mkdir, open, readdir, realpath, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { MODEL, publishAssetFacts } from "./asset-index.js"
import { imageLine, indexShot, renderedModel } from "./image-library.js"
import { teamStore } from "./team-store.js"

// The app view's screenshots (src/app-view.js; main's src/view-plugin.js, a reviewer's
// src/team-review-view.js) and what is known about each:
// one shot is one view call, its frames saved as .nurel/screenshots/<id>.png, <id>-2.png … <id>-8.png
// and its record as <id>.json beside them: who took it (agent, session, call), for which team task
// and review round, the page (URL, title, viewport), the question, the vision model's description,
// what the page reported (console errors, exceptions, failed requests) and the frames' timing; a
// reviewer's shot (source "review") also names the candidate commit and the command that served it.
// A view that looked at the scene alone names those frames in scene (the app's overlays hidden).
// Only the newest shots are kept, except those an unfinished task still needs. The gallery
// (/screens, src/ui/screens.jsx) and its web page (src/gallery-server.js) read them. Each frame is
// also an image of the image library (src/image-library.js), linked to the shot by a hard link, so
// its bytes stay while the library keeps it.

const KEEP = 20
// The newest made results kept beside them (each video with its clip).
const KEEP_MADE = 40
const MADE = new Set(["video", "image", "render"])
// How long a shot's frames may wait for their record (a generated result waits on its description in
// between) before pruning counts them; until then they are neither counted nor removed.
const UNRECORDED_GRACE_MS = 60 * 60 * 1000
const SHOT = /^view-\d+-[0-9a-f]{8}$/
const FRAME = /^(view-\d+-[0-9a-f]{8})(?:-([2-8]))?\.png$/
const TASK = /^task-[a-f0-9]{32}$/
const RECORD_LIMIT = 256 * 1024
const SIDECAR_LIMIT = 2 * 1024 * 1024
// A video shot's clip (<id>.mp4), the video itself as a browser plays it, for the gallery.
const CLIP = /^(view-\d+-[0-9a-f]{8})\.mp4$/
const CLIP_LIMIT = 512 * 1024 * 1024
// What an app view's pictures show when it also looked at the scene alone.
export const AS_SEEN = "as the user sees it, with overlays"
export const SCENE_ONLY = "scene only, overlays hidden"

/**
 * .nurel/screenshots inside the workspace, by its real path: created when `create`, else
 * undefined while it does not exist. A folder or link that leads out of the workspace is refused.
 */
export async function screenshotsFolder(workspace, { create = true } = {}) {
  const root = await realpath(workspace)
  const folders = [".nurel", "screenshots"]
  const found = await folders.reduce(async (previous, part) => {
    const current = await previous
    if (!current) return undefined
    const next = path.join(current, part)
    if (create) await mkdir(next, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error })
    const real = await realpath(next).catch((error) => { if (error.code === "ENOENT" && !create) return undefined; throw error })
    if (real && !inside(root, real)) throw new Error("Screenshots must stay inside the workspace")
    return real
  }, Promise.resolve(root))
  return found
}

/**
 * Saves one shot's frames (PNG buffers, 1-8) under a new unpredictable id, each file created
 * exclusively so an existing file or link is never written through. Resolves { id, folder, files }.
 */
export async function saveFrames(workspace, frames) {
  const shot = newShot(frames)
  const folder = await screenshotsFolder(workspace)
  const files = shot.frames.map((name) => path.join(folder, name))
  await Promise.all(frames.map((png, index) => publishFile(files[index], png)))
  return { id: shot.id, folder, files }
}

function newShot(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 8) throw new Error("A shot has 1-8 frames")
  const id = `view-${Date.now()}-${randomUUID().slice(0, 8)}`
  return { id, frames: items.map((_, i) => `${id}${i ? `-${i + 1}` : ""}.png`) }
}

// A long playthrough fills one ordinary gallery shot at a time. Its immutable
// preview describes the planned labels, but readers see only published PNGs.
// The final record alone indexes the frames and makes the shot count for pruning.
export async function startShot(workspace, fields, io) {
  const { id, frames } = newShot(fields.labels)
  const folder = await screenshotsFolder(workspace)
  const pending = path.join(folder, `${id}.pending.json`)
  await publishFile(pending, JSON.stringify({ ...fields, version: 1, id, frames }), io)
  const files = []
  let closed = false
  return {
    id, files,
    async append(bytes) {
      if (closed || files.length >= frames.length) throw new Error("No more frames expected")
      if (await screenshotsFolder(workspace, { create: false }) !== folder) throw new Error("Screenshot folder changed during capture")
      const file = path.join(folder, frames[files.length])
      await publishFile(file, bytes, io)
      files.push(file)
    },
    async finish(record) {
      if (closed) throw new Error("Shot already finalized")
      closed = true
      if (await screenshotsFolder(workspace, { create: false }) !== folder) throw new Error("Screenshot folder changed during capture")
      try {
        if (files.length) await recordShot(workspace, id, { ...fields, ...record, labels: fields.labels.slice(0, files.length) }, frames.slice(0, files.length))
      } finally {
        await rm(pending, { force: true })
      }
    },
  }
}

// Readers can open a file the instant its name appears. Link the complete
// bytes into place exclusively so a collision never replaces another capture.
async function publishFile(file, bytes, io = {}) {
  const temp = path.join(path.dirname(file), `.${randomUUID()}.tmp`)
  const handle = await open(temp, "wx", 0o600)
  try {
    await handle.writeFile(bytes).finally(() => handle.close())
    await (io.link ?? link)(temp, file).catch(async (error) => {
      if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV"].includes(error.code)) throw error
      // An exclusive copy can expose its destination before the last byte.
      // Keep it hidden from other processes until the copy has closed.
      const marker = file + ".copying"
      await writeFile(marker, "", { flag: "wx", mode: 0o600 })
      await (io.copyFile ?? copyFile)(temp, file, constants.COPYFILE_EXCL).finally(() => rm(marker, { force: true }))
    })
  } finally {
    await rm(temp, { force: true })
  }
}

function publishedNames(entries) {
  const names = new Set(entries)
  for (const name of names) {
    if (!name.endsWith(".copying")) continue
    names.delete(name.slice(0, -".copying".length))
    names.delete(name)
  }
  return names
}

/**
 * Saves a motion shot's raw-trace sidecar (src/motion.js buildMotionRecord's) as <id>.trace.json beside
 * its frames, created exclusively; its record names it with its sha256, and pruning removes it with the shot.
 */
export async function saveSidecar(workspace, id, text) {
  if (!SHOT.test(id)) throw new Error(`Not a shot id: ${id}`)
  if (typeof text !== "string" || Buffer.byteLength(text) > SIDECAR_LIMIT) throw new Error(`A raw trace is text of at most ${SIDECAR_LIMIT / 1048576} MB`)
  const file = path.join(await screenshotsFolder(workspace), `${id}.trace.json`)
  await writeFile(file, text, { mode: 0o600, flag: "wx" })
  return file
}

/**
 * Keeps a video shot's clip (file, an MP4 a browser plays, at most 512 MB) as <id>.mp4 beside its
 * frames, copied and created exclusively, for the gallery to play; pruning removes it with the shot.
 * Resolves the clip's name, or undefined when the file is too large to keep.
 */
export async function saveClip(workspace, id, file) {
  if (!SHOT.test(id)) throw new Error(`Not a shot id: ${id}`)
  const info = await stat(file)
  if (!info.isFile() || info.size > CLIP_LIMIT) return undefined
  const name = `${id}.mp4`
  await copyFile(file, path.join(await screenshotsFolder(workspace), name), constants.COPYFILE_EXCL)
  return name
}

/** A shot's clip by its name (<id>.mp4) in the workspace's screenshots, or an Error. */
export async function clipFile(workspace, name) {
  if (typeof name !== "string" || !CLIP.test(name)) return new Error("Not a clip name")
  const folder = await screenshotsFolder(workspace, { create: false })
  if (!folder) return new Error("No screenshots")
  const file = await realpath(path.join(folder, name)).catch(() => undefined)
  if (!file || path.dirname(file) !== folder) return new Error("No such clip")
  return file
}

/**
 * Writes a saved shot's record (created exclusively) and indexes its frames in the image library,
 * then keeps the newest 20 screenshots and views, the newest 40 videos, images and renders (a take
 * another was chosen over the first to go), every shot an unfinished task still needs (protectedShots)
 * and each film's chosen and newest take of each shot and its newest final cut (filmPicks),
 * removing the rest. Resolves the record with images, the frames' reference lines (src/image-library.js
 * imageLine) for what the tool that took it returns; none when the library could not keep them. A
 * shot that names scene frames labels each line with what its picture shows (AS_SEEN, SCENE_ONLY).
 */
export async function recordShot(workspace, id, fields, expected) {
  if (!SHOT.test(id)) throw new Error(`Not a shot id: ${id}`)
  const folder = await screenshotsFolder(workspace)
  const names = publishedNames(await readdir(folder))
  const frames = [...names].filter((name) => FRAME.exec(name)?.[1] === id).sort(frameOrder)
  if (!frames.length) throw new Error(`Shot ${id} has no saved frames`)
  if (expected && (expected.length !== frames.length || frames.some((name, i) => expected[i] !== name))) throw new Error("Screenshot frames changed during capture")
  const record = { ...fields, version: 1, id, at: Number(id.split("-")[1]), frames }
  const publish = () => publishFile(path.join(folder, `${id}.json`), JSON.stringify(record, null, 2))
  const facts = shotFacts(record)
  const store = facts && await teamStore(workspace, { initialize: false }).catch(() => undefined)
  // A team project's render or Godot shot is a fact of its asset index (src/asset-index.js) once its
  // record is published, in the same turn of the store lock: a record that is not published never is.
  await (store ? store.withStoreLock(() => publishAssetFacts(store.records("assets"), facts, publish)) : publish())
  const images = await indexShot(workspace, folder, record).catch(() => [])
  await pruneShots(workspace, folder)
  const label = (index) => record.scene?.length ? ` ${record.scene.includes(frames[index]) ? SCENE_ONLY : AS_SEEN}` : ""
  return { ...record, images: [...new Set(images.map((image, index) => `${imageLine(image)}${label(index)}`))] }
}

// What a shot tells the asset index, or undefined: a render or Godot export shot's task is 3D or game
// work, and a render's model file is one the project has.
function shotFacts(record) {
  const task = record.task?.id
  const domain = task && (record.kind === "render" ? "3d" : record.source === "godot" ? "game" : undefined)
  const file = record.kind === "render" ? renderedModel(record) : null
  const model = MODEL.test(file ?? "") ? file : undefined
  if (!domain && !model) return
  return { models: model ? { [model]: task ? [task] : [] } : {}, rendered: domain ? { [task]: domain } : {} }
}

/**
 * Every shot, newest first (newestFirst): its record's fields with the frames that exist ({ name,
 * file }), or for a screenshot saved without a record (before records, or one being saved now) only
 * its id, time and frames. A damaged record reads as a shot without one. at is always the capture
 * time its id carries (saveFrames names a shot when its frames are saved), never a file's time.
 */
export async function listShots(workspace, { only } = {}) {
  const folder = await screenshotsFolder(workspace, { create: false })
  if (!folder) return []
  const names = publishedNames(await readdir(folder))
  const frames = Map.groupBy([...names].filter((name) => FRAME.test(name)), (name) => FRAME.exec(name)[1])
  // An active production can retain hundreds of shots. Opening all records at
  // once can exhaust file descriptors and make valid shots appear unrecorded.
  const ids = [...frames.keys()].filter((id) => !only || only.has(id))
  const shots = []
  for (let i = 0; i < ids.length; i += 64) {
    const batch = await Promise.all(ids.slice(i, i + 64).map((id) => assembleShot(folder, id, frames.get(id), names)))
    shots.push(...batch.filter(Boolean))
  }
  return shots.sort(newestFirst)
}

// The theater and region editor need one up-to-date record, including any
// pruned frames, without opening all the unrelated reviews and motion logs.
export async function readShot(workspace, id) {
  if (typeof id !== "string" || !SHOT.test(id)) return
  const folder = await screenshotsFolder(workspace, { create: false })
  if (!folder) return
  const names = publishedNames(await readdir(folder))
  const present = [...names].filter((name) => name.startsWith(id) && FRAME.exec(name)?.[1] === id)
  if (present.length) return assembleShot(folder, id, present, names)
}

async function assembleShot(folder, id, present, names) {
  const record = names.has(`${id}.json`) ? await readRecord(path.join(folder, `${id}.json`), id) : undefined
  const pending = !record && names.has(`${id}.pending.json`) ? await readRecord(path.join(folder, `${id}.pending.json`), id) : undefined
  const listed = (record ?? pending)?.frames.filter((name) => present.includes(name)) ?? present.sort(frameOrder)
  if (!listed.length) return
  const preview = pending && Array.isArray(pending.labels) && pending.labels.every((name) => typeof name === "string") ? { ...pending, pending: true, labels: pending.labels.slice(0, listed.length),
    description: `Unverified preview · ${listed.length}/${pending.frames.length} frames captured · ${pending.labels[listed.length - 1]}` } : undefined
  return { ...record ?? preview ?? { id }, at: Number(id.split("-")[1]), recorded: Boolean(record), frames: listed.map((name) => ({ name, file: path.join(folder, name) })) }
}

/**
 * The gallery's one order of shots: newest capture first, shots taken in the same millisecond by
 * id, highest first, so the order never depends on how they were read. Its reverse is oldest first.
 */
export function newestFirst(a, b) {
  return b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
}

/**
 * The shots in the folder from its names alone, no record read: { ids, tag }, the ids newest first
 * and tag a hash of every name there (frames, records, raw traces), which changes whenever a shot is
 * saved, recorded or pruned. What a reader polls to learn of new shots cheaply (src/gallery-server.js).
 */
export async function shotIndex(workspace, { names } = {}) {
  const entries = names ?? await screenshotsFolder(workspace, { create: false }).then((folder) => folder ? readdir(folder) : [])
  const listed = [...publishedNames(entries)].sort()
  const ids = [...new Set(listed.flatMap((name) => FRAME.exec(name)?.[1] ?? []))].sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]) || (a < b ? 1 : -1))
  return { ids, tag: createHash("sha256").update(listed.join("\n")).digest("base64url").slice(0, 27) }
}

/**
 * A shot's motion evidence checked on read (src/motion.js readMotionRecord), as every reader shows it:
 * its record's trace field and, verified by its sha256 and re-judged, its raw-trace sidecar
 * <id>.trace.json. Resolves { ok: true, overall, verdicts, rejudged } or { ok: false, reason, line }
 * with line "motion: unknown (malformed: reason)"; undefined for a shot without motion. A missing or
 * oversized sidecar is malformed too: the record cannot be re-judged.
 */
export async function readShotMotion(workspace, shot) {
  if (shot?.trace === undefined || !SHOT.test(shot.id ?? "")) return undefined
  const { MOTION_LIMITS, readMotionRecord } = await import("./motion.js")
  const field = readMotionRecord(shot.trace)
  if (!field.ok) return field
  const folder = await screenshotsFolder(workspace, { create: false })
  const handle = folder ? await open(path.join(folder, `${shot.id}.trace.json`), "r").catch(() => undefined) : undefined
  const text = handle ? await handle.stat().then((info) => info.isFile() && info.size <= MOTION_LIMITS.sidecarBytes ? handle.readFile("utf8") : undefined).finally(() => handle.close()) : undefined
  if (text === undefined) {
    const reason = `its raw trace ${shot.id}.trace.json is missing or past ${MOTION_LIMITS.sidecarBytes} bytes`
    return { ok: false, reason, line: `motion: unknown (malformed: ${reason})` }
  }
  return readMotionRecord(shot.trace, text)
}

/**
 * The real path of one frame of a shot, by its file name, or an Error: only a frame name
 * (view-<time>-<id>[-n].png) directly in the screenshots folder, never a link out of it.
 */
export async function shotFile(workspace, name) {
  if (typeof name !== "string" || !FRAME.test(name)) return new Error("Not a screenshot name")
  const folder = await screenshotsFolder(workspace, { create: false })
  if (!folder) return new Error("No screenshots")
  const file = await realpath(path.join(folder, name)).catch(() => undefined)
  if (!file || path.dirname(file) !== folder) return new Error("No such screenshot")
  if (await access(file + ".copying").then(() => true, (error) => error.code !== "ENOENT")) return new Error("No such screenshot")
  return file
}

/**
 * Which team task, and which of its review rounds, a screenshot belongs to: a coder's session to
 * its task, a reviewer's to its review and that review's task; anyone else to the task it names
 * (taskID), refused when there is no such task. A task's shot joins its review running now or else
 * its latest one. Resolves { role, task?, review? }.
 */
export async function shotTask(workspace, { sessionID, directory, taskID }) {
  if (taskID !== undefined && !TASK.test(taskID)) throw new Error(`${taskID} is not a team task id (task- and 32 hex digits)`)
  const team = await access(path.join(workspace, ".nurel", "team", "manifest.json")).then(() => true, () => false)
  if (!team) {
    if (taskID) throw new Error(`There is no team task ${taskID} in this project`)
    return {}
  }
  const store = await teamStore(workspace, { initialize: false })
  const actor = sessionID ? await store.actor({ sessionID, directory }).catch(() => undefined) : undefined
  const reviewing = actor?.role === "reviewer" && actor.reviewID ? await store.records("reviews").read(`${actor.reviewID}.json`).catch(() => undefined) : undefined
  const id = actor?.role === "coder" ? actor.taskID : reviewing?.taskID ?? taskID
  const role = actor?.role ?? null
  if (!id) return { role }
  const task = await store.task(id).catch(() => undefined)
  if (!task) throw new Error(`There is no team task ${id} in this project`)
  const reviewID = reviewing?.id ?? task.reviewID ?? task.reviewHistory.at(-1)
  const review = reviewID ? await store.records("reviews").read(`${reviewID}.json`).catch(() => undefined) : undefined
  return { role, task: { id: task.id, title: task.title, agent: task.agent, state: task.state },
    ...(review ? { review: { id: review.id, round: Number.isSafeInteger(review.round) ? review.round : null, reviewer: review.reviewer?.agent ?? null, active: task.reviewID === review.id } } : {}) }
}

/**
 * Shots grouped by task for the gallery, the task with the latest shot first (shots of no task form
 * the group "other", ordered like any task). Each group's shots are newest first (newestFirst), and
 * its rounds split them, in that order, into runs of consecutive shots of the same review round
 * (roundLabel): a round is a label in time order, never a sort key, so a round can recur when its
 * shots interleave with another's. A run's key is its newest shot's id. `tasks` (the team view's)
 * give each task's current title and state.
 */
export function groupShots(shots, tasks = []) {
  const byTask = Map.groupBy(shots.toSorted(newestFirst), (shot) => shot.task?.id ?? "")
  return [...byTask].map(([id, list]) => {
    const current = tasks.find((task) => task.id === id)
    const rounds = list.reduce((runs, shot) => {
      const label = roundLabel(shot)
      const last = runs.at(-1)
      if (last?.label === label && last.review?.id === shot.review?.id) last.shots.push(shot)
      else runs.push({ key: shot.id, label, review: shot.review, shots: [shot] })
      return runs
    }, [])
    return { key: id || "other", task: id ? { id, title: current?.title ?? list.find((shot) => shot.task?.title)?.task.title ?? id, agent: current?.agent ?? list[0].task.agent ?? null,
      state: current?.state ?? list[0].task.state ?? null } : undefined, at: list[0].at, count: list.length, shots: list, rounds }
  }).sort((a, b) => newestFirst(a.shots[0], b.shots[0]))
}

/**
 * A shot's review round as the gallery names it: "not for a task", "before review", "review N"
 * (taken while that review ran) or "after review N" (taken once it had ended, while the coder
 * fixed what it found: shotTask files such a shot under the latest review), with
 * the reviewer.
 */
export function roundLabel(shot) {
  if (!shot.task?.id) return "not for a task"
  if (!shot.review?.id) return "before review"
  return `${shot.review.active === false ? "after " : ""}review ${shot.review.round ?? "?"}${shot.review.reviewer ? ` · ${shot.review.reviewer}` : ""}`
}

// How many shots each task has, for its row in the Workflow view and its details.
export function shotCounts(shots) {
  return shots.reduce((counts, shot) => shot.task?.id ? { ...counts, [shot.task.id]: (counts[shot.task.id] ?? 0) + 1 } : counts, {})
}

/**
 * The shots no pruning removes: those of an unfinished team task, except shots of a review round
 * older than its latest. Undefined when the team's tasks cannot be read, so nothing is removed.
 */
export async function protectedShots(workspace, shots) {
  const linked = shots.filter((shot) => shot.task?.id)
  if (!linked.length) return new Set()
  const team = await access(path.join(workspace, ".nurel", "team", "manifest.json")).then(() => true, () => false)
  if (!team) return new Set()
  const tasks = await teamStore(workspace, { initialize: false }).then((store) => store.tasks({ activeOnly: true }), () => undefined)
  if (!tasks) return undefined
  const latest = new Map(tasks.map((task) => [task.id, task.reviewID ?? task.reviewHistory.at(-1) ?? null]))
  return new Set(linked.filter((shot) => latest.has(shot.task.id) && (!shot.review?.id || shot.review.id === latest.get(shot.task.id))).map((shot) => shot.id))
}

async function pruneShots(workspace, folder) {
  const shots = await listShots(workspace)
  const kept = await protectedShots(workspace, shots)
  if (!kept) return
  // What the project made (videos, images, renders) is kept apart from screenshots and views: a
  // burst of agents looking at pages or stills would otherwise push every take out of the gallery.
  const films = await filmPicks(workspace, shots)
  const settled = Date.now() - UNRECORDED_GRACE_MS
  const open = shots.filter((shot) => !kept.has(shot.id) && !films.kept.has(shot.id) && (shot.recorded || shot.at < settled))
  // Once a shot's take is chosen, the takes it was chosen over go first.
  const made = open.filter((shot) => MADE.has(shot.kind))
  const removed = [...open.filter((shot) => !MADE.has(shot.kind)).slice(KEEP), ...[...made.filter((shot) => !films.rejected.has(shot.id)), ...made.filter((shot) => films.rejected.has(shot.id))].slice(KEEP_MADE)]
  // A motion shot's raw-trace sidecar (src/motion.js) and a video shot's clip go with it.
  await Promise.all(removed.flatMap((shot) => [...shot.frames.map((frame) => frame.file), path.join(folder, `${shot.id}.json`), path.join(folder, `${shot.id}.trace.json`), path.join(folder, `${shot.id}.mp4`), path.join(folder, `${shot.id}.pending.json`)]
    .map((file) => rm(file, { force: true }))))
}

/**
 * What pruning keeps of the films (src/gallery-model.js filmStatus) and drops first: kept, each
 * shot's chosen take, its newest take and each film's newest final cut; rejected, the takes another
 * was chosen over.
 */
export async function filmPicks(workspace, shots) {
  const { readChoices } = await import("./storyboard.js")
  const { filmStatus } = await import("./gallery-model.js")
  const plans = [...new Set(shots.map((shot) => shot.plan?.plan).filter((plan) => typeof plan === "string" && plan.trim()).map((plan) => plan.trim()))]
  const status = filmStatus(shots, await Promise.all(plans.map(async (plan) => ({ plan, choices: await readChoices(workspace, plan) })))).byId
  // shots are newest first: the first of each shot's takes, and of each film's cuts, is its newest.
  const newest = [...Map.groupBy(shots.filter((shot) => status.get(shot.id).number || status.get(shot.id).purpose === "final"),
    (shot) => `${status.get(shot.id).film}\n${status.get(shot.id).number ?? "final"}`).values()].map((list) => list[0].id)
  return { kept: new Set([...newest, ...shots.filter((shot) => status.get(shot.id).selection === "chosen").map((shot) => shot.id)]),
    rejected: new Set(shots.filter((shot) => status.get(shot.id).selection === "rejected").map((shot) => shot.id)) }
}

// A record is read only as a regular file of bounded size whose fields match its name.
// Older continuity records only store the take id. Read that record alone.
export async function videoShotHashes(workspace, id) {
  if (!SHOT.test(id)) return []
  const folder = await screenshotsFolder(workspace, { create: false })
  if (!folder) return []
  const shot = await readRecord(path.join(folder, `${id}.json`), id)
  return shot?.kind === "video" ? [shot.sha256, shot.mp4Sha256].filter(Boolean) : []
}

async function readRecord(file, id) {
  const handle = await open(file, "r").catch(() => undefined)
  if (!handle) return undefined
  const text = await handle.stat().then((info) => info.isFile() && info.size <= RECORD_LIMIT ? handle.readFile("utf8") : undefined).finally(() => handle.close())
  const record = text === undefined ? undefined : parsed(text)
  if (record?.version !== 1 || record.id !== id || !Array.isArray(record.frames) || !record.frames.every((name) => FRAME.exec(name)?.[1] === id)) return undefined
  return record
}

function parsed(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// <id>.png first, then <id>-2.png … <id>-8.png.
function frameOrder(a, b) {
  const order = (name) => [FRAME.exec(name)[1], Number(FRAME.exec(name)[2] ?? 1)]
  const left = order(a)
  const right = order(b)
  return left[0] === right[0] ? left[1] - right[1] : left[0] < right[0] ? -1 : 1
}

function inside(root, file) {
  const relative = path.relative(root, file)
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative)
}
