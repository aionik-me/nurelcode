import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { runTool } from "../libraries.js"
import { findFFmpeg } from "./install.js"
import { ffmpeg, probe } from "./run.js"

// How a video moves, for its review: a sheet of many frames, each stamped with its time, that a
// vision model reads as one picture to judge motion and physics (which way things face and move,
// jumps, things changing shape); and the camera's own motion (pan, tilt, push-in or pull-back),
// measured on each side of every cut, so a cut whose motion reverses or jumps is caught even when
// the frames on either side of it match. Video models restart motion from a still at every take,
// so matching frames at a cut do not make it smooth.

// The sheet's frames, and how wide it is.
const SHEET = { count: 16, columns: 4, width: 1600 }
// The small grey frames camera motion is measured on. A timeline measures at most pairs of them,
// spread over the video: block matching runs on the runtime's thread, and a 600 s video has 7,200.
const PROBE = { width: 192, height: 108, fps: 12, gap: 3, block: 16, search: { x: 12, y: 8 }, pairs: 240 }

/**
 * A sheet of count frames evenly spaced over the video (or from-to), each stamped with its time, in a
 * grid columns wide, as one PNG: { picture, times, seconds, by }, undefined without an FFmpeg, { error } when
 * FFmpeg cannot read it. Without NurelCode's font the stamps are left off.
 */
export async function ffmpegSheet({ file, count = SHEET.count, columns = SHEET.columns, from = 0, to, relative = false, context = {}, env = process.env, ffmpeg: find = findFFmpeg, run = runTool }) {
  const found = await find({ env })
  if (!found) return undefined
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-ffmpeg-sheet-"))
  try {
    const read = await probe(found, file, { signal: context.abort, run })
    if (!read.video) return { error: `${path.basename(file)} has no video stream` }
    const end = Math.min(to ?? Infinity, read.video.seconds ?? read.seconds ?? to)
    const span = end - from
    if (!(span > 0)) return { error: `nothing to show between ${from} and ${end} s` }
    if (found.fonts?.bold) await copyFile(found.fonts.bold, path.join(scratch, "font.ttf"))
    const cell = Math.floor(SHEET.width / columns)
    // fps=count/span shows in cell k the last frame before the middle of its share of the span, from +
    // (k + 0.5)·span/count, while the frame's own time there is k·span/count: the stamp adds the half.
    // A selected motion guide starts at zero on the edited take's clock.
    const middle = (relative ? 0 : from) + span / count / 2
    const stamp = found.fonts?.bold ? `,drawtext=fontfile=font.ttf:text='%{pts\\:flt\\:${middle}}':x=6:y=6:fontsize=${Math.round(cell / 14)}:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=4` : ""
    const rows = Math.ceil(count / columns)
    // fps picks the frames evenly over the span; tile lays them out, padding a short last row.
    await ffmpeg(found, ["-ss", String(from), "-t", String(span), "-i", file, "-vf", `fps=${count / span},scale=${cell}:-2${stamp},tile=${columns}x${rows}:padding=4:color=black`,
      "-frames:v", "1", "-update", "1", "-y", "sheet.png"], { cwd: scratch, timeoutMs: 120000, signal: context.abort, run })
    const times = Array.from({ length: count }, (_, index) => Math.round((middle + index * span / count) * 100) / 100)
    return { picture: await readFile(path.join(scratch, "sheet.png")), times, seconds: span, by: found.label }
  } catch (error) {
    context.abort?.throwIfAborted()
    return { error: error.message }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

/**
 * The camera's motion over from-to of a video, and the motion of what moves against it, measured on
 * small grey frames a quarter second apart: blocks of each frame are matched in the next (to a
 * fraction of a pixel), the camera's pan, tilt and zoom fitted to the block motions while the blocks
 * that disagree are set aside, and those blocks taken as the subject. Resolves { pan, tilt, zoom,
 * subject? } in percent of the picture per second (pan > 0: the camera turns right; tilt > 0: up;
 * zoom > 0: pushing in; subject { x, y }: how the subject moves in the picture, x > 0 to the right,
 * y > 0 up), or { error }.
 */
export async function cameraMotion({ found, file, from, to, context = {}, run = runTool }) {
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-ffmpeg-motion-"))
  try {
    await ffmpeg(found, ["-ss", String(Math.max(0, from)), "-t", String(Math.max(0.3, to - from)), "-i", file,
      "-vf", `fps=${PROBE.fps},scale=${PROBE.width}:${PROBE.height},format=gray`, "-f", "rawvideo", "-y", "frames.gray"], { cwd: scratch, timeoutMs: 60000, signal: context.abort, run })
    const bytes = await readFile(path.join(scratch, "frames.gray"))
    const size = PROBE.width * PROBE.height
    const frames = Array.from({ length: Math.floor(bytes.length / size) }, (_, index) => bytes.subarray(index * size, (index + 1) * size))
    if (frames.length <= PROBE.gap) return { error: "too few frames to measure motion" }
    const fits = frames.slice(PROBE.gap).map((frame, index) => fitMotion(blockMotions(frames[index], frame))).filter((fit) => fit && !fit.local)
    if (!fits.length) return { error: "the picture has too little detail to measure motion" }
    return summarize(fits)
  } catch (error) {
    context.abort?.throwIfAborted()
    return { error: error.message }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

// Each textured block of prev found in next: { x, y (its centre, from the picture's centre), vx, vy }.
function blockMotions(prev, next) {
  const { width, height, block, search } = PROBE
  const motions = []
  for (let top = search.y; top + block + search.y <= height; top += block * 0.75) for (let left = search.x; left + block + search.x <= width; left += block * 0.75) {
    const [x0, y0] = [Math.round(left), Math.round(top)]
    // A flat block (sky, a plain wall) matches anywhere: it says nothing.
    let sum = 0
    let squares = 0
    for (let y = 0; y < block; y++) for (let x = 0; x < block; x++) { const value = prev[(y0 + y) * width + x0 + x]; sum += value; squares += value * value }
    const count = block * block
    if (squares / count - (sum / count) ** 2 < 40) continue
    // Each shift's cost, by (dy + search.y) * across + dx + search.x.
    const across = 2 * search.x + 1
    const costs = new Float64Array(across * (2 * search.y + 1))
    const best = { cost: Infinity, dx: 0, dy: 0 }
    for (let dy = -search.y; dy <= search.y; dy++) for (let dx = -search.x; dx <= search.x; dx++) {
      let cost = 0
      for (let y = 0; y < block; y += 2) for (let x = 0; x < block; x += 2) cost += Math.abs(prev[(y0 + y) * width + x0 + x] - next[(y0 + y + dy) * width + x0 + x + dx])
      costs[(dy + search.y) * across + dx + search.x] = cost
      // A straight edge can match equally well anywhere along its length.
      // Prefer the smallest such displacement so scan order cannot invent a tilt.
      if (cost < best.cost || cost === best.cost && dx * dx + dy * dy < best.dx * best.dx + best.dy * best.dy)
        Object.assign(best, { cost, dx, dy })
    }
    // A match at the edge of the search may be further: it is not used.
    if (Math.abs(best.dx) === search.x || Math.abs(best.dy) === search.y) continue
    // To a fraction of a pixel: the parabola through the best match and its neighbours.
    const near = (dx, dy) => costs[(best.dy + dy + search.y) * across + best.dx + dx + search.x]
    const fraction = (low, high) => { const bend = low + high - 2 * best.cost; return bend > 0 ? (low - high) / (2 * bend) : 0 }
    motions.push({ x: x0 + block / 2 - width / 2, y: y0 + block / 2 - height / 2, vx: best.dx + fraction(near(-1, 0), near(1, 0)), vy: best.dy + fraction(near(0, -1), near(0, 1)) })
  }
  return motions
}

// The camera's motion between two frames from its blocks' motions: a shift and a zoom about the
// centre (v = shift + zoom * position), fitted three times, each time without the blocks it fits
// worst; those blocks, when there are enough of them moving together, are the subject.
function fitMotion(motions) {
  if (motions.length < 6) return undefined
  const fit = (blocks) => {
    const mean = (pick) => blocks.reduce((sum, block) => sum + pick(block), 0) / blocks.length
    const [mx, my, mvx, mvy] = [mean((b) => b.x), mean((b) => b.y), mean((b) => b.vx), mean((b) => b.vy)]
    const spread = blocks.reduce((sum, b) => sum + (b.x - mx) ** 2 + (b.y - my) ** 2, 0)
    const zoom = spread > 0 ? blocks.reduce((sum, b) => sum + (b.vx - mvx) * (b.x - mx) + (b.vy - mvy) * (b.y - my), 0) / spread : 0
    return { dx: mvx - zoom * mx, dy: mvy - zoom * my, zoom }
  }
  const residual = (model, b) => Math.hypot(b.vx - model.dx - model.zoom * b.x, b.vy - model.dy - model.zoom * b.y)
  const state = { kept: motions, model: fit(motions) }
  for (let round = 0; round < 3; round++) {
    const errors = state.kept.map((b) => residual(state.model, b)).toSorted((a, b) => a - b)
    const limit = Math.max(0.6, 2.5 * errors[Math.floor(errors.length / 2)])
    const kept = state.kept.filter((b) => residual(state.model, b) <= limit)
    if (kept.length < 6 || kept.length === state.kept.length) break
    Object.assign(state, { kept, model: fit(kept) })
  }
  // A moving foreground object on a plain backdrop may supply every match.
  // A tall moving subject can fill the height during a lift. For vertical
  // movement require horizontal support, and conversely for horizontal motion.
  const span = (axis) => Math.max(...state.kept.map((block) => block[axis])) - Math.min(...state.kept.map((block) => block[axis]))
  const wide = span("x") >= PROBE.width * 2 / 3
  const tall = span("y") >= PROBE.height * 2 / 3
  if (!wide && !tall || !wide && Math.abs(state.model.dy) > Math.abs(state.model.dx) ||
    !tall && Math.abs(state.model.dx) > Math.abs(state.model.dy)) return { local: true }
  const outliers = motions.filter((b) => residual(state.model, b) > Math.max(1, 2.5 * median(state.kept.map((b) => residual(state.model, b)))))
  const subject = outliers.length >= 3 ? { x: median(outliers.map((b) => b.vx - state.model.dx - state.model.zoom * b.x)), y: median(outliers.map((b) => b.vy - state.model.dy - state.model.zoom * b.y)) } : undefined
  return { ...state.model, ...(subject && Math.hypot(subject.x, subject.y) >= 1 ? { subject } : {}) }
}

function median(values) {
  const sorted = values.toSorted((a, b) => a - b)
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0
}

/**
 * How a video moves over time, stretch by stretch (half a second, longer for long videos): the
 * camera's pan, tilt and zoom and what moves against it, as cameraMotion measures them, from one
 * pass over the video. Resolves { rows: [{ from, to, pan, tilt, zoom, subject? }], text }, or { error }.
 */
export async function motionTimeline({ file, checkSlowZoom = false, context = {}, env = process.env, ffmpeg: find = findFFmpeg, run = runTool }) {
  const found = await find({ env })
  if (!found) return undefined
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-ffmpeg-timeline-"))
  try {
    await ffmpeg(found, ["-i", file, "-vf", `fps=${PROBE.fps},scale=${PROBE.width}:${PROBE.height},format=gray`, "-f", "rawvideo", "-y", "frames.gray"], { cwd: scratch, timeoutMs: 180000, signal: context.abort, run })
    const bytes = await readFile(path.join(scratch, "frames.gray"))
    const size = PROBE.width * PROBE.height
    const frames = Array.from({ length: Math.floor(bytes.length / size) }, (_, index) => bytes.subarray(index * size, (index + 1) * size))
    if (frames.length <= PROBE.gap) return { error: "too few frames to measure motion" }
    const seconds = frames.length / PROBE.fps
    const step = seconds <= 12 ? 0.5 : seconds <= 40 ? 1 : Math.ceil(seconds / 40)
    // Every pair a quarter second apart, or PROBE.pairs of them evenly spread, the thread let go
    // between them.
    const pairs = frames.length - PROBE.gap
    const fits = []
    for (const index of Array.from({ length: Math.min(pairs, PROBE.pairs) }, (_, taken) => Math.floor(taken * pairs / Math.min(pairs, PROBE.pairs)))) {
      fits.push({ at: (index + PROBE.gap / 2) / PROBE.fps, fit: fitMotion(blockMotions(frames[index], frames[index + PROBE.gap])) })
      await new Promise((resolve) => setImmediate(resolve))
    }
    const rows = []
    for (let from = 0; from < seconds - 0.1; from += step) {
      const within = fits.filter((item) => item.fit && item.at >= from && item.at < from + step).map((item) => item.fit)
      const supported = within.filter((fit) => !fit.local)
      if (within.length) rows.push({ from: round(from), to: round(Math.min(seconds, from + step)),
        ...(supported.length * 2 > within.length ? summarize(supported) : { local: true }) })
    }
    if (checkSlowZoom && rows.length >= 3) await checkScale(rows, frames)
    return { rows, text: rows.map((row) => `${row.from.toFixed(1)}-${row.to.toFixed(1)} s: ${motionWords(row)}`).join("\n") }
  } catch (error) {
    context.abort?.throwIfAborted()
    return { error: error.message }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

// On a slow push, a quarter second may move an edge by less than one pixel.
// For a guided take, check a wider interval centred on each row. Only recover
// a weak reading when adjacent estimates agree. Keep the shorter samples for
// subject movement, fast motion and reversals.
async function checkScale(rows, frames) {
  const gap = PROBE.gap * 3
  if (frames.length <= gap) return
  const samples = []
  for (const row of rows) {
    const middle = (row.from + row.to) * PROBE.fps / 2
    const start = Math.max(0, Math.min(Math.round(middle - gap / 2), frames.length - gap - 1))
    const fit = fitMotion(blockMotions(frames[start], frames[start + gap]))
    samples.push(fit && !fit.local && !row.local && round(fit.zoom * 100 * PROBE.fps / gap))
    await new Promise((resolve) => setImmediate(resolve))
  }
  rows.forEach((row, i) => {
    const zoom = samples[i]
    if (!(Math.abs(zoom) >= MOVING.zoom) || Math.abs(row.zoom) >= MOVING.zoom || zoom * row.zoom < 0) return
    const agrees = (j) => Math.abs(samples[j]) >= MOVING.zoom && samples[j] * zoom > 0
      && (rows[j].from === row.to || rows[j].to === row.from)
    if (agrees(i - 1) || agrees(i + 1)) row.zoom = zoom
  })
}

// Fitted steps as one motion, in percent of the picture per second (as cameraMotion gives it); what
// moves against the camera counts when it does in most of the steps.
function summarize(fits) {
  const seconds = PROBE.gap / PROBE.fps
  const mean = (pick) => fits.reduce((sum, fit) => sum + pick(fit), 0) / fits.length
  const subjects = fits.filter((fit) => fit.subject)
  return { pan: round(-mean((fit) => fit.dx) / PROBE.width * 100 / seconds), tilt: round(mean((fit) => fit.dy) / PROBE.height * 100 / seconds), zoom: round(mean((fit) => fit.zoom) * 100 / seconds),
    ...(subjects.length * 2 >= fits.length ? { subject: { x: round(subjects.reduce((sum, fit) => sum + fit.subject.x, 0) / subjects.length / PROBE.width * 100 / seconds),
      y: round(-subjects.reduce((sum, fit) => sum + fit.subject.y, 0) / subjects.length / PROBE.height * 100 / seconds) } } : {}) }
}

/** A stretch's motion in words: what the camera does and what moves against it. */
export function motionWords(motion) {
  if (motion.local) return "camera motion uncertain (tracked detail confined to one region)"
  const camera = Object.keys(MOVING).filter((axis) => Math.abs(motion[axis]) >= MOVING[axis]).map((axis) => describe(axis, motion[axis])).join(", ")
  const subject = motion.subject && Math.hypot(motion.subject.x, motion.subject.y) >= 3 ? `something moves ${heading(motion.subject)} in the picture against the background` : ""
  return [camera ? `camera ${camera}` : "camera still", subject].filter(Boolean).join("; ")
}

/**
 * Whether motion carries across each cut: for each join ({ label, before: { file, from, to }, after:
 * { file, from, to } }, a second or so either side), the camera's motion before and after, a line
 * that says it, and whether it reverses or jumps. picture: a row per join of the three frames before
 * the cut and the three after, each stamped, for the vision model. Resolves { joins: [{ label, before,
 * after, line, problem }], picture, problems } (problems: how many joins reverse or jump), undefined
 * without an FFmpeg.
 */
export async function continuity({ joins: asked, context = {}, env = process.env, ffmpeg: find = findFFmpeg, run = runTool }) {
  const found = await find({ env })
  if (!found || !asked.length) return undefined
  // A join whose before has no end runs to the end of its file.
  const joins = []
  for (const join of asked) {
    const read = join.before.to === undefined ? await probe(found, join.before.file, { signal: context.abort, run }) : undefined
    const end = join.before.to ?? read.video?.seconds ?? read.seconds
    joins.push({ ...join, before: { ...join.before, to: end, from: join.before.from ?? Math.max(0, end - 1) } })
  }
  const measured = []
  for (const join of joins) {
    const before = await cameraMotion({ found, ...join.before, context, run })
    const after = await cameraMotion({ found, ...join.after, context, run })
    const verdict = before.error || after.error ? { line: `${join.label}: motion could not be measured (${before.error ?? after.error})` } : judgeCut(join.label, before, after)
    measured.push({ label: join.label, before, after, ...verdict })
  }
  const picture = await joinSheet({ found, joins: joins.slice(0, 6), context, run }).catch(() => undefined)
  return { joins: measured, ...(picture ? { picture } : {}), problems: measured.filter((join) => join.problem).length }
}

// The thresholds a camera move is a move at, in percent of the picture per second.
const MOVING = { pan: 3, tilt: 3, zoom: 2 }

/** A cut's verdict from the camera's motion either side: { line, problem? (reverses or jumps) }. */
export function judgeCut(label, before, after) {
  const changes = Object.keys(MOVING).flatMap((axis) => {
    const [a, b] = [before[axis], after[axis]]
    const moving = (value) => Math.abs(value) >= MOVING[axis]
    if (moving(a) && moving(b) && Math.sign(a) !== Math.sign(b)) return [`reverses (${describe(axis, a)} before, ${describe(axis, b)} after)`]
    if ((moving(a) || moving(b)) && Math.abs(a - b) >= MOVING[axis] * 3 && Math.max(Math.abs(a), Math.abs(b)) >= 2.5 * Math.max(0.01, Math.min(Math.abs(a), Math.abs(b))))
      return [`jumps (${describe(axis, a)} before, ${describe(axis, b)} after)`]
    return []
  })
  // What moves against the camera (a plane, a person) should keep its direction across a cut.
  const [a, b] = [before.subject, after.subject]
  if (a && b && Math.hypot(a.x, a.y) >= 3 && Math.hypot(b.x, b.y) >= 3 && a.x * b.x + a.y * b.y < 0)
    changes.push(`turns the moving subject around (it moves ${heading(a)} before, ${heading(b)} after)`)
  const said = (motion) => Object.keys(MOVING).filter((axis) => Math.abs(motion[axis]) >= MOVING[axis]).map((axis) => describe(axis, motion[axis])).join(" and ") || "camera still"
  return changes.length ? { line: `${label}: the camera's motion ${changes.join("; ")}: the cut will jolt`, problem: true }
    : { line: `${label}: motion carries across (${said(before)} before, ${said(after)} after)` }
}

// Which way something moves in the picture, as words.
function heading(motion) {
  const across = Math.abs(motion.x) >= Math.abs(motion.y) * 0.5 ? motion.x > 0 ? "right" : "left" : ""
  const along = Math.abs(motion.y) >= Math.abs(motion.x) * 0.5 ? motion.y > 0 ? "up" : "down" : ""
  return `${[along, across].filter(Boolean).join(" and ")} ${Math.hypot(motion.x, motion.y).toFixed(0)}%/s`
}

function describe(axis, value) {
  const speed = `${Math.abs(value).toFixed(1)}%/s`
  if (axis === "pan") return `${value > 0 ? "panning right" : "panning left"} ${speed}`
  if (axis === "tilt") return `${value > 0 ? "tilting up" : "tilting down"} ${speed}`
  return `${value > 0 ? "pushing in" : "pulling back"} ${speed}`
}

// The best match of next against prev under small shifts and scales about the centre: { dx, dy,
// scale }, by the mean difference over a grid of points inside the borders.
function bestMatch(prev, next) {
  const { width, height } = PROBE
  const [cx, cy] = [width / 2, height / 2]
  const points = []
  for (let y = 8; y < height - 8; y += 3) for (let x = 10; x < width - 10; x += 3) points.push([x, y, next[y * width + x]])
  const best = { cost: Infinity, dx: 0, dy: 0, scale: 1 }
  for (let scale = 0.95; scale <= 1.0501; scale += 0.01) for (let dy = -4; dy <= 4; dy++) for (let dx = -6; dx <= 6; dx++) {
    let cost = 0
    for (const [x, y, value] of points) {
      // Where this point of next came from in prev: undo the shift, then the scale.
      const sx = Math.round(cx + (x - cx - dx) / scale)
      const sy = Math.round(cy + (y - cy - dy) / scale)
      cost += sx >= 0 && sx < width && sy >= 0 && sy < height ? Math.abs(prev[sy * width + sx] - value) : 64
    }
    if (cost < best.cost) Object.assign(best, { cost, dx, dy, scale })
  }
  return best
}

// A row per join: three frames before its cut and three after, stamped with the side and time.
async function joinSheet({ found, joins, context, run }) {
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-ffmpeg-joins-"))
  try {
    if (found.fonts?.bold) await copyFile(found.fonts.bold, path.join(scratch, "font.ttf"))
    const frames = joins.flatMap((join) => [
      ...[0.5, 0.25, 1 / 24].map((back) => ({ file: join.before.file, at: Math.max(0, join.before.to - back), label: `${join.label} before ${(join.before.to - back).toFixed(2)} s` })),
      ...[0, 0.25, 0.5].map((on) => ({ file: join.after.file, at: join.after.from + on, label: `${join.label} after ${(join.after.from + on).toFixed(2)} s` }))])
    for (const [index, frame] of frames.entries()) {
      await writeFile(path.join(scratch, `label-${index}.txt`), frame.label)
      const stamp = found.fonts?.bold ? `,drawtext=fontfile=font.ttf:textfile=label-${index}.txt:expansion=none:x=4:y=4:fontsize=13:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=3` : ""
      await ffmpeg(found, ["-ss", String(frame.at), "-i", frame.file, "-frames:v", "1", "-vf", `scale=260:146:force_original_aspect_ratio=decrease,pad=260:146:(ow-iw)/2:(oh-ih)/2${stamp}`,
        "-update", "1", "-y", `frame-${String(index).padStart(3, "0")}.png`], { cwd: scratch, timeoutMs: 60000, signal: context.abort, run })
    }
    await ffmpeg(found, ["-framerate", "1", "-i", "frame-%03d.png", "-vf", `tile=6x${joins.length}:padding=4:color=black`, "-frames:v", "1", "-update", "1", "-y", "joins.png"],
      { cwd: scratch, timeoutMs: 60000, signal: context.abort, run })
    return await readFile(path.join(scratch, "joins.png"))
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

function round(value) {
  return Math.round(value * 10) / 10
}
