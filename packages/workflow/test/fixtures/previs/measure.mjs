// Only for shot.cpp. Feed decoded 640x352 RGB24 frames on stdin. With --recolor,
// stdout carries the new RGB24 stream. --mask emits its 8-bit matte instead. The original geometry never guides detection.
import { once } from "node:events"
import { readFile, writeFile } from "node:fs/promises"
import { parseArgs } from "node:util"

const { values } = parseArgs({ options: {
  track: { type: "string", default: "track.csv" }, report: { type: "string" }, mask: { type: "boolean" }, recolor: { type: "boolean" },
} })
if (!values.report || values.mask && values.recolor) throw new Error("Give --report FILE [--track track.csv] [--recolor | --mask]")
const track = (await readFile(values.track, "utf8")).trim().split("\n").map((row) => row.split(",").map(Number))
const width = 640
const height = 352
const size = width * height * 3
const frames = []
let buffer = Buffer.alloc(0)
for await (const chunk of process.stdin) {
  buffer = Buffer.concat([buffer, chunk])
  while (buffer.length >= size) {
    const frame = buffer.subarray(0, size)
    buffer = buffer.subarray(size)
    const mask = values.mask ? Buffer.alloc(width * height) : undefined
    frames.push(measure(frame, mask))
    if ((values.recolor || mask) && !process.stdout.write(mask ?? frame)) await once(process.stdout, "drain")
  }
}
if (buffer.length || !frames.length) throw new Error("Expected complete RGB24 frames")
const detected = frames.filter((item) => item.x !== null)
const errors = frames.flatMap((item, i) => item.x === null || !track[i] ? [] : [Math.abs(item.x - track[i][1])])
const hold = frames.slice(29, 42).flatMap((frame) => frame.x === null ? [] : [frame.x])
const result = {
  frames: frames.length, expected: track.length, detected: detected.length, compared: errors.length,
  meanErrorX: errors.length ? round(errors.reduce((a, b) => a + b, 0) / errors.length) : null,
  worstErrorX: errors.length ? round(Math.max(...errors)) : null,
  startX: frames[0].x, middleX: frames[36]?.x, endX: frames.at(-1).x,
  holdRange: hold.length === 13 ? round(Math.max(...hold) - Math.min(...hold)) : null,
  railSpans: [0, 12, 24, 36, 48, 60, 72].map((i) => frames[i]?.railSpan ?? null),
  globalLampPixels: frames.reduce((n, frame) => n + frame.globalLampPixels, 0),
  recoloredPixels: frames.reduce((n, frame) => n + frame.recoloredPixels, 0),
  recoloredLampPixels: frames.reduce((n, frame) => n + frame.recoloredLampPixels, 0),
}
console.error(JSON.stringify(result))
await writeFile(values.report, JSON.stringify({ result, frames }, null, 2) + "\n")

function round(value) {
  return Math.round(value * 10) / 10
}

function measure(frame, mask) {
  // Find the densest 144px-wide group of warm pixels in the subject band. The
  // wall lamps are above the search band, the floor reflection is below it.
  const weights = new Uint32Array(width)
  let globalLampPixels = 0
  for (let y = 0; y < 280; y++) for (let x = 0; x < width; x++) {
    if (!orange(frame, (y * width + x) * 3)) continue
    if (x >= 430 && y < 116) globalLampPixels++
    if (y >= 116) weights[x]++
  }
  let sum = 0
  let weighted = 0
  let mass = 0
  let center = 0
  for (let x = 0; x < width; x++) {
    sum += weights[x]
    weighted += weights[x] * (x + 0.5)
    if (x >= 144) {
      sum -= weights[x - 144]
      weighted -= weights[x - 144] * (x - 143.5)
    }
    if (sum > mass) {
      mass = sum
      center = weighted / mass
    }
  }
  // Independent push-in check. Use the white vertical rail on each side of the
  // door, above the ball's path. An absent or ambiguous rail is unmeasured.
  function rail(left) {
    const cols = []
    for (let x = left; x < left + 104; x++) {
      let bright = 0
      for (let y = 101; y < 116; y++) {
        const i = (y * width + x) * 3
        if (frame[i] > 95 && frame[i + 1] > 145 && frame[i + 2] > 165) bright++
      }
      if (bright >= 10) cols.push(x)
    }
    return cols.length >= 3 && cols.at(-1) - cols[0] <= 22 ? (cols[0] + cols.at(-1)) / 2 : null
  }
  const left = rail(105)
  const right = rail(431)
  const railSpan = left === null || right === null ? null : right - left
  let recoloredPixels = 0
  let recoloredLampPixels = 0
  if ((mask || values.recolor) && mass >= 500) {
    const original = Buffer.from(frame)
    // Warm highlights and the softer floor reflection travel with the sphere.
    for (let y = 116; y < height; y++) for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3
      const red = frame[i]
      const blue = frame[i + 2]
      if (Math.abs(x - center) > (y < 280 ? 83 : 142) || red <= blue || red <= frame[i + 1]) continue
      if (mask) mask[y * width + x] = 255
      frame[i] = blue
      frame[i + 1] = Math.round(frame[i + 1] * .64 + red * .36)
      frame[i + 2] = red
      recoloredPixels++
    }
    for (let y = 0; y < 116; y++) for (let x = 430; x < width; x++) {
      const i = (y * width + x) * 3
      if (original[i] !== frame[i] || original[i + 1] !== frame[i + 1] || original[i + 2] !== frame[i + 2]) recoloredLampPixels++
    }
  }
  return { x: mass >= 500 ? round(center) : null, mass, railSpan, globalLampPixels, recoloredPixels, recoloredLampPixels }
}

function orange(bytes, i) {
  return bytes[i] >= 100 && bytes[i] > bytes[i + 1] * 1.38 && bytes[i + 1] >= bytes[i + 2] * 1.1 && bytes[i] - bytes[i + 2] > 50
}
