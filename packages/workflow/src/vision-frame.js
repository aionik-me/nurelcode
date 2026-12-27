import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"
import { encodePNG } from "./png.js"
import { reviewSize } from "./image-fit.js"
import { saveArtifact } from "./endpoints.js"
import { nurelFolders } from "./folders.js"
import { withLock } from "./lock.js"

// Where things are, as every describer of a shot is asked (src/app-shot.js shotQuestion). Models
// answer in a frame of their own whatever they are asked (Qwen3-VL a 0-1000 grid, Qwen2.5-VL pixels
// of its resized input, Gemini [y, x]), so the frame each one really answers in is measured
// (measureFrame) and its positions read onto this grid (toGrid).
export const GRID = "Give any position as (x, y) on a 0-1000 grid of the picture: x across from its left edge, y down from its top, (500, 500) its centre."
export const FRAME_QUESTION = `Give the positions of the red disc's centre and the blue square's centre.\n${GRID}`
// The markers' centres on the grid. Red is left of blue and below it, so only the straight reading
// of the axes fits both with a positive scale: a swapped or mirrored answer cannot pass for it.
const MARKERS = { red: { x: 250, y: 700 }, blue: { x: 800, y: 200 } }
const NAMES = { red: ["red", "disc", "circle"], blue: ["blue", "square"] }
// A known frame explains an answer whose markers land, on average, within MISS grid units of where
// they are drawn, and SURE times closer than the next best frame's; a scaled fit's origin may be off
// by ORIGIN of its span.
const MISS = 100
const SURE = 0.5
const ORIGIN = 0.1
const UNKNOWN_FRAME = { frame: "unknown", kx: null, ky: null, cx: null, cy: null, swapped: false }
const DAY = 24 * 60 * 60 * 1000
// A measured frame holds this long; one that could not be measured is tried again after a day.
const KEEP = 30 * DAY
// A position as describers write it: (x, y), ≈x,y or [x, y], whole or decimal, but not two of three
// or more numbers (a colour, a box).
const PAIR = /([([]\s*≈?\s*|≈\s*)(\d{1,4}(?:\.\d+)?)(\s*,\s*)(\d{1,4}(?:\.\d+)?)(?!\d|\.\d|\s*,\s*\d)/g
// One measurement per model and cache file at a time in this process.
const flights = new Map()
const callers = new WeakMap()

/** The position pairs (PAIR) in text, as matches: [whole, opening, first, separator, second]. */
export function positionPairs(text) {
  return [...String(text ?? "").matchAll(PAIR)]
}

/** The file the measured frames are kept in: XDG_STATE_HOME/nurelcode/vision-frames.json. */
export function framesFile(env = process.env) {
  return path.join(nurelFolders(env).state, "vision-frames.json")
}

/**
 * The frame the vision model of identity (src/vision.js visionIdentity) answers positions in, for a
 * picture of size { width, height }: the one kept in file while it holds (KEEP; a day for an
 * unknown one; a scaled one only for pictures of its size), else measured once with ask(prompt,
 * picture), picture a calibration image saved in workspace's artifacts for it and removed after,
 * and kept. Concurrent callers for one model share one measurement. A caller's signal stops its
 * own wait; the last caller leaving stops the measurement through ask's third argument, its signal.
 * Ordinary read/ask/fit failures are "unknown"; cancellation rejects without caching that failure.
 * Resolves { identity, frame: grid|pixels|unit|scaled|unknown, kx,
 * ky, cx, cy (answer ≈ k × grid + c, after unswapping), swapped (answers y first), width, height,
 * checkedAt, sample (the answer, clipped), error? }.
 */
export async function measureFrame({ identity, size, ask, workspace, file = framesFile(), now = Date.now, signal }) {
  signal?.throwIfAborted()
  const key = JSON.stringify([file, identity])
  const known = flights.get(key)
  const entry = await waitForFrame(known, signal)
  signal?.throwIfAborted()
  if (entry && current(entry, size, now())) return entry
  // Another caller started a newer measurement while this one waited: share it.
  if (flights.get(key) !== known) return measureFrame({ identity, size, ask, workspace, file, now, signal })
  const controller = new AbortController()
  const flight = readFrames(file).then((stored) => {
    controller.signal.throwIfAborted()
    return current(stored[identity], size, now()) ? stored[identity] : calibrate({ identity, size, ask, workspace, file, now, signal: controller.signal })
  })
  const active = { key, controller, waiters: 0, finished: false }
  callers.set(flight, active)
  flights.set(key, flight)
  const finish = () => { active.finished = true; callers.delete(flight) }
  flight.then(finish, () => {
    finish()
    if (flights.get(key) === flight) flights.delete(key)
  })
  return waitForFrame(flight, signal)
}

// A pending request belongs to all its waiters. Removing one listener must neither cancel another
// caller nor leave a request running after everybody has stopped. Settled promises retain no owner.
function waitForFrame(flight, signal) {
  signal?.throwIfAborted()
  const active = callers.get(flight)
  if (!active) return flight
  active.waiters++
  return new Promise((resolve, reject) => {
    let waiting = true
    const leave = () => {
      if (!waiting) return false
      waiting = false
      signal?.removeEventListener("abort", stop)
      active.waiters--
      if (!active.waiters && !active.finished) {
        if (flights.get(active.key) === flight) flights.delete(active.key)
        active.controller.abort(signal?.reason ?? new DOMException("The measurement has no waiting callers", "AbortError"))
      }
      return true
    }
    const stop = () => { if (leave()) reject(signal.reason) }
    signal?.addEventListener("abort", stop, { once: true })
    flight.then((value) => { if (leave()) resolve(value) }, (error) => { if (leave()) reject(error) })
    if (signal?.aborted) stop()
  })
}

/**
 * description's positions (PAIR) read onto GRID by entry (measureFrame) for a picture of size:
 * pixels by the size the picture reaches the model at (src/image-fit.js reviewSize), a scaled frame
 * by its measured map, y-first answers unswapped, each rounded and kept within 0-1000. A straight
 * grid or unknown frame leaves the text as it is. { text, converted }.
 */
export function toGrid(description, entry, size) {
  if (entry.frame === "unknown" || entry.frame === "grid" && !entry.swapped || !positionPairs(description).length) return { text: description, converted: false }
  const sent = reviewSize(size)
  // Pixels are of this picture as sent, whatever size the frame was measured at.
  const read = (value, k, c, span) => Math.min(1000, Math.max(0, Math.round(entry.frame === "pixels" ? value * 1000 / span : (value - c) / k)))
  const text = description.replace(PAIR, (_, opening, first, separator, second) => {
    const answer = entry.swapped ? [Number(second), Number(first)] : [Number(first), Number(second)]
    return `${opening}${read(answer[0], entry.kx, entry.cx, sent.width)}${separator}${read(answer[1], entry.ky, entry.cy, sent.height)}`
  })
  return { text, converted: true }
}

/**
 * Keeps entry (measureFrame's) in file under its identity, written whole (0600) and renamed into
 * place, under the file's lock: models measured at once, in this process or another, all stay.
 */
export async function recordFrame(entry, file = framesFile()) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await withLock(`${file}.lock`, async () => {
    const kept = Object.entries(await readFrames(file)).filter(([, item]) => Date.parse(entry.checkedAt) - Date.parse(item?.checkedAt) < KEEP)
    const temporary = `${file}.${process.pid}.${randomUUID()}`
    await writeFile(temporary, `${JSON.stringify({ ...Object.fromEntries(kept), [entry.identity]: entry }, null, 2)}\n`, { mode: 0o600, flag: "wx" })
    await rename(temporary, file).catch(async (error) => {
      await rm(temporary, { force: true })
      throw error
    })
  })
}

async function calibrate({ identity, size, ask, workspace, file, now, signal }) {
  signal?.throwIfAborted()
  // Answers on the grid and in pixels coincide for a picture sent at about 1000 × 1000, so one that
  // tells them apart badly is measured at half its size: grid, pixels and fractions hold for any
  // size, and a scaled fit, which holds only for the size measured, then stays unverified.
  const sent = reviewSize(size)
  const apart = ["red", "blue"].reduce((sum, marker) => sum + Math.hypot(MARKERS[marker].x * (sent.width / 1000 - 1), MARKERS[marker].y * (sent.height / 1000 - 1)), 0) / 2 >= 1.5 * MISS
  const measured = apart ? size : { width: Math.max(1, Math.round(size.width / 2)), height: Math.max(1, Math.round(size.height / 2)) }
  const answered = await saveArtifact(workspace, `vision-frame-${randomUUID()}.png`, calibrationPicture(measured))
    .then((picture) => ask(FRAME_QUESTION, picture, signal).finally(() => rm(picture, { force: true })))
    .then((sample) => ({ sample: String(sample) }), (error) => {
      signal?.throwIfAborted()
      return { sample: "", error: String(error?.message ?? error).slice(0, 300) }
    })
  signal?.throwIfAborted()
  const read = readFrame(answered.sample, measured)
  const entry = { identity, ...read.frame === "scaled" && !apart ? UNKNOWN_FRAME : read, width: size.width, height: size.height, checkedAt: new Date(now()).toISOString(),
    sample: answered.sample.slice(0, 300), ...answered.error ? { error: answered.error } : {} }
  // A file that cannot be written costs a measurement in a later process, never this shot.
  await recordFrame(entry, file).catch(() => {})
  return entry
}

// The frame an answer to FRAME_QUESTION shows. Models place things only roughly (qwen3.5 answered
// the blue square's 200 as 150), so the frames models are known to answer in (the grid, pixels of
// the picture as sent, 0-1 fractions, each also y first) are tried as they are, and one is kept when
// its markers land within MISS of where they are drawn and clearly closer than the next best's.
// Only an answer no known frame explains is fitted through its two markers per axis (scaled), as a
// resized-input model's pixels are; that fit holds only for pictures of this size.
function readFrame(answer, size) {
  const markers = readMarkers(answer)
  if (!markers) return UNKNOWN_FRAME
  const sent = reviewSize(size)
  const miss = (item) => ["red", "blue"].reduce((sum, marker) => {
    const [first, second] = markers[marker]
    const [x, y] = item.swapped ? [second, first] : [first, second]
    return sum + Math.hypot((x - item.cx) / item.kx - MARKERS[marker].x, (y - item.cy) / item.ky - MARKERS[marker].y)
  }, 0) / 2
  const tried = [{ frame: "grid", kx: 1, ky: 1 }, { frame: "pixels", kx: sent.width / 1000, ky: sent.height / 1000 }, { frame: "unit", kx: 0.001, ky: 0.001 }]
    .flatMap((item) => [false, true].map((swapped) => ({ ...item, cx: 0, cy: 0, swapped })))
    .map((item) => ({ ...item, miss: miss(item) })).sort((a, b) => a.miss - b.miss)
  const exact = (value) => Math.round(value * 10000) / 10000
  const kept = ({ frame, kx, ky, cx, cy, swapped }) => ({ frame, kx: exact(kx), ky: exact(ky), cx: exact(cx), cy: exact(cy), swapped })
  if (tried[0].miss <= MISS && tried[0].miss < SURE * tried[1].miss) return kept(tried[0])
  const fit = (answers, expected) => {
    const k = (answers[1] - answers[0]) / (expected[1] - expected[0])
    return { k, c: answers[0] - k * expected[0] }
  }
  const scaled = [false, true].map((swapped) => {
    const x = fit([markers.red[swapped ? 1 : 0], markers.blue[swapped ? 1 : 0]], [MARKERS.red.x, MARKERS.blue.x])
    const y = fit([markers.red[swapped ? 0 : 1], markers.blue[swapped ? 0 : 1]], [MARKERS.red.y, MARKERS.blue.y])
    return { frame: "scaled", swapped, kx: x.k, ky: y.k, cx: x.c, cy: y.c }
  }).find((item) => [[item.kx, item.cx], [item.ky, item.cy]].every(([k, c]) => k > 0 && Math.abs(c) <= ORIGIN * k * 1000))
  return scaled ? kept(scaled) : UNKNOWN_FRAME
}

// The red and blue markers' answered pairs: by the marker named last before each pair, else the
// first two pairs in the order asked.
function readMarkers(answer) {
  const pairs = positionPairs(answer).map((match, index, all) => {
    const since = index ? all[index - 1].index + all[index - 1][0].length : 0
    const named = /.*\b(red|disc|circle|blue|square)\b/is.exec(answer.slice(since, match.index))?.[1].toLowerCase()
    return { values: [Number(match[2]), Number(match[4])], marker: Object.keys(NAMES).find((marker) => NAMES[marker].includes(named)) }
  })
  const red = pairs.find((pair) => pair.marker === "red")
  const blue = pairs.find((pair) => pair.marker === "blue")
  if (red && blue) return { red: red.values, blue: blue.values }
  if (pairs.length >= 2) return { red: pairs[0].values, blue: pairs[1].values }
}

// A light picture of size with a red disc and a blue square centred on MARKERS.
function calibrationPicture({ width, height }) {
  const data = Buffer.alloc(width * height * 3, 0xf2)
  const radius = Math.max(2, Math.round(Math.min(width, height) * 0.04))
  const paint = (marker, color, covers) => {
    const centre = { x: MARKERS[marker].x / 1000 * width, y: MARKERS[marker].y / 1000 * height }
    for (let y = Math.max(0, Math.floor(centre.y - radius)); y < Math.min(height, Math.ceil(centre.y + radius)); y++)
      for (let x = Math.max(0, Math.floor(centre.x - radius)); x < Math.min(width, Math.ceil(centre.x + radius)); x++)
        if (covers(x + 0.5 - centre.x, y + 0.5 - centre.y)) data.set(color, (y * width + x) * 3)
  }
  paint("red", [220, 30, 30], (dx, dy) => dx * dx + dy * dy <= radius * radius)
  paint("blue", [30, 60, 220], () => true)
  return encodePNG({ width, height, data })
}

function readFrames(file) {
  return readFile(file, "utf8").then(JSON.parse).then((frames) => frames && typeof frames === "object" && !Array.isArray(frames) ? frames : {}, () => ({}))
}

// Whether a kept entry still says how this model answers for a picture of size.
function current(entry, size, now) {
  if (!entry || typeof entry.swapped !== "boolean") return false
  const usable = entry.frame === "scaled" ? entry.width === size.width && entry.height === size.height && [entry.kx, entry.ky, entry.cx, entry.cy].every(Number.isFinite) && entry.kx > 0 && entry.ky > 0
    : ["grid", "pixels", "unit", "unknown"].includes(entry.frame)
  const age = now - Date.parse(entry.checkedAt)
  return usable && age >= 0 && age < (entry.frame === "unknown" ? DAY : KEEP)
}
