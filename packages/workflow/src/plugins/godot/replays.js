import { lstat, readFile, realpath } from "node:fs/promises"
import path from "node:path"

// Optional project tests. A phase holds the same inputs throughout, so extra samples never
// introduce key edges. Movement is in Godot world units (2D pixels or 3D metres) per physics tick.
const FILE = "test/replays.json"
const METRICS = ["x", "y", "z", "minY", "maxY", "travel", "peakStep", "floorTicks", "endVelocityX", "endVelocityY", "endVelocityZ"]
const MOTION = {
  peakSlip: "Check wheel radius, spin sign, lateral drift and road contact",
  minSpan: "Check rig compression, attachments and scale",
  maxSpan: "Check rig stretching, attachments and scale",
  peakSpeed: "Check movement units, the tick delta and teleports",
  peakAcceleration: "Check impulses, collision response and velocity resets at input edges",
  minAccelY: "Check gravity, vertical impulses and contact timing",
  maxAccelY: "Check gravity, vertical impulses and contact timing",
  peakTurnRate: "Check turn interpolation, rotation keys and parent transforms",
  maxDrift: "Check sliding, attachment and accumulated root motion",
}
const object = (value) => value && typeof value === "object" && !Array.isArray(value)
const range = (value) => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite) && value[0] <= value[1]

export async function replayPlans(project) {
  const file = path.join(project, FILE)
  const info = await lstat(file).catch((error) => {
    if (error.code !== "ENOENT") throw error
  })
  if (!info) return []
  if (!info.isFile() || info.size > 65536 || await realpath(file) !== file) throw new Error(`${FILE} must be a regular project file up to 64 KiB`)
  const cases = await readFile(file, "utf8").then(JSON.parse).catch((error) => {
    throw new Error(`${FILE}: ${error.message}`, { cause: error })
  })
  if (!Array.isArray(cases) || !cases.length) throw new Error(`${FILE} takes a nonempty array of replays`)
  const names = new Set()
  return cases.map((item, index) => {
    const where = `${FILE} replay ${index + 1}`
    if (!object(item) || Object.keys(item).some((key) => !["name", "scene", "track", "front", "phases", "runs", "wheelRadius", "spanTo"].includes(key))
      || typeof item.name !== "string" || !item.name.trim() || item.name.length > 100 || names.has(item.name)
      || typeof item.track !== "string" || !item.track.trim() || item.scene !== undefined && typeof item.scene !== "string"
      || !Array.isArray(item.phases) || !item.phases.length || item.phases.length > 16)
      throw new Error(`${where} needs a unique name, track, optional scene and 1-16 phases`)
    if (item.runs !== undefined && (!Number.isSafeInteger(item.runs) || item.runs < 1 || item.runs > 5))
      throw new Error(`${where} runs must be an integer from 1 to 5`)
    if (item.front !== undefined && (typeof item.front !== "string" || !item.front.trim() || item.front.length > 240
      || !/^[^:\\\x00-\x1f]+(?::[+-][XYZ])?$/.test(item.front) || item.front.split(":")[0].split("/").some((part) => !part || part === "..")))
      throw new Error(`${where} front needs an actor-relative marker or signed visual axis like Model:+Z`)
    if (item.wheelRadius !== undefined && (!Number.isFinite(item.wheelRadius) || item.wheelRadius <= 0))
      throw new Error(`${where} wheelRadius must be positive in world units`)
    if (item.spanTo !== undefined && (typeof item.spanTo !== "string" || !item.spanTo.trim() || item.spanTo.length > 240
      || /[:\\\x00-\x1f]/.test(item.spanTo) || item.spanTo.split("/").some((part) => !part || part === "..")))
      throw new Error(`${where} spanTo needs a scene-relative path`)
    names.add(item.name)
    const watches = new Set()
    const play = item.phases.map((phase, i) => {
      const label = `${where} (${item.name}) phase ${i + 1}`
      if (!object(phase) || Object.keys(phase).some((key) => !["hold", "ticks", "expect"].includes(key))
        || typeof phase.hold !== "string" || !phase.hold.trim() || phase.hold !== phase.hold.trim() || /[:,]/.test(phase.hold)
        || !Number.isSafeInteger(phase.ticks) || phase.ticks < 1 || !object(phase.expect) || !Object.keys(phase.expect).length)
        throw new Error(`${label} needs hold (action, chord or -), positive ticks and nonempty expect`)
      for (const [key, expected] of Object.entries(phase.expect)) {
        if (key === "render") {
          const video = expected?.video
          if (!object(expected) || Object.keys(expected).some((key) => !["step", "color", "tolerance", "video"].includes(key))
            || typeof expected.step !== "string" || !expected.step.trim() || expected.step.length > 200
            || typeof expected.color !== "string" || !/^#[a-f0-9]{6}$/i.test(expected.color)
            || !Number.isFinite(expected.tolerance) || expected.tolerance <= 0 || expected.tolerance > 0.25)
            throw new Error(`${label} render needs a journey step, a distinct #RRGGBB color and tolerance in (0, 0.25]`)
          if (video !== undefined && (!object(video) || Object.keys(video).some((key) => !["file", "at"].includes(key))
            || typeof video.file !== "string" || video.file.length > 240 || !/^[^:\\\x00-\x1f]+\.(mp4|webm|mov)$/i.test(video.file)
            || video.file.split("/").some((part) => !part || part.startsWith(".")) || !Number.isFinite(video.at) || video.at < 0))
            throw new Error(`${label} render.video needs a project-relative video file and at in seconds`)
          continue
        }
        if (key === "contact" && typeof expected === "string" && expected.trim() && expected.length <= 240) continue
        if (key === "peakSlip" && !item.wheelRadius) throw new Error(`${label} needs wheelRadius to check peakSlip`)
        if (["minSpan", "maxSpan"].includes(key) && !item.spanTo) throw new Error(`${label} needs spanTo to check geometry`)
        if ((METRICS.includes(key) || Object.hasOwn(MOTION, key)) && (Number.isFinite(expected) || range(expected))) continue
        if (["grounded", "inFrame", "clearView"].includes(key) && expected === true) continue
        if (key === "direction" && ["up", "down", "left", "right"].includes(expected)) continue
        if (key === "facing" && ["along", "opposite", "sideways"].includes(expected)) {
          if (!item.front) throw new Error(`${label} needs front on the replay to check facing`)
          continue
        }
        if (key === "model" && typeof expected === "string" && expected.length <= 240
          && /^res:\/\/[^\\\x00-\x1f]+\.(glb|gltf|blend)$/i.test(expected) && !expected.slice(6).split("/").some((part) => ["", ".", ".."].includes(part))) continue
        if (["state", "changes"].includes(key) && object(expected) && Object.keys(expected).length) {
          for (const [property, value] of Object.entries(expected)) {
            if (!/^[^,:]+:[^,:]+$/.test(property) || property.trim() !== property
              || !(key === "changes" ? Number.isSafeInteger(value) && value >= 0 : Number.isFinite(value) || range(value) || typeof value === "string" || typeof value === "boolean"))
              throw new Error(`${label} needs Node:property and a valid ${key} value for ${property}`)
            watches.add(property)
          }
          continue
        }
        throw new Error(`${label} has an unknown or invalid expectation for ${key}`)
      }
      return `${phase.hold}:${phase.ticks}`
    }).join(",")
    if (watches.size > 8) throw new Error(`${where} watches more than eight properties`)
    const args = watches.size ? ["--watch", [...watches].join(",")] : []
    if (item.wheelRadius) args.push("--radius", String(item.wheelRadius))
    if (item.spanTo) args.push("--span", item.spanTo)
    if (item.front) args.push("--front", item.front)
    return { name: item.name, runs: item.runs ?? 1, phases: item.phases, args: { action: "audit", track: item.track, scene: item.scene, play,
      frames: item.phases.reduce((sum, phase) => sum + phase.ticks, 0), args } }
  })
}

// Missing measurements must never satisfy a zero or false expectation.
export function assessReplay(plan, report) {
  if (report.error || report.incomplete || report.scriptErrors?.length) return { failures: [report.error || report.incomplete || report.scriptErrors[0]] }
  const samples = report.trace?.samples
  if (!samples || samples.length !== plan.phases.length + 1 || samples[0].frame !== 0 || samples[0].missing
    || report.frames !== plan.args.frames) return { failures: ["missing or incomplete replay"] }
  const failures = []
  const observed = []
  let frame = 0
  for (const [index, phase] of plan.phases.entries()) {
    frame += phase.ticks
    const sample = samples[index + 1]
    const label = `phase ${index + 1} ending at tick ${frame}`
    if (sample.frame !== frame || sample.incomplete || sample.missing || !sample.position
      || sample.held.join("+") !== (phase.hold === "-" ? "" : phase.hold)) {
      failures.push(`${label} missing or mismatched input`)
      continue
    }
    const valuesAtTick = { tick: frame }
    observed.push(valuesAtTick)
    const check = (key, expected, actual, hint = "") => {
      valuesAtTick[key] = actual
      if (Array.isArray(expected) ? Number.isFinite(actual) && expected[0] <= actual && actual <= expected[1] : actual === expected) return
      failures.push(`${label} ${key} expected ${JSON.stringify(expected)}, got ${actual == null ? "unavailable" : JSON.stringify(actual)}${hint}`)
    }
    const values = { x: sample.position[0], y: sample.position[1], z: sample.position[2], minY: sample.min?.[1], maxY: sample.max?.[1],
      travel: sample.distance, peakStep: sample.peakStep, floorTicks: sample.floorTicks,
      endVelocityX: sample.endVelocity?.[0], endVelocityY: sample.endVelocity?.[1], endVelocityZ: sample.endVelocity?.[2] }
    for (const [key, expected] of Object.entries(phase.expect)) {
      if (key === "render") {
        const rect = sample.bounds?.screenRect
        if (sample.bounds?.framing !== "inside frame" || sample.bounds.incomplete || !Array.isArray(rect)
          || rect.length !== 4 || !rect.every(Number.isFinite) || rect[2] <= 0 || rect[3] <= 0) {
          failures.push(`${label} needs a complete, in-frame 3D mesh projection for ${expected.step}. Check the camera and visible geometry.`)
          continue
        }
        valuesAtTick.render = { ...expected, target: plan.args.track, center: [rect[0] + rect[2] / 2, rect[1] + rect[3] / 2] }
        continue
      }
      if (Object.hasOwn(MOTION, key)) {
        const point = sample.motion?.[key]
        const valid = Number.isFinite(point?.value) && Number.isSafeInteger(point.tick)
          && point.tick > frame - phase.ticks && point.tick <= frame
          && (!["peakAcceleration", "minAccelY", "maxAccelY"].includes(key) || point.tick >= 2)
        const unit = key === "peakTurnRate" ? "deg/s" : (report.trace.units ?? "units")
          + (["maxDrift", "minSpan", "maxSpan"].includes(key) ? "" : ["peakSpeed", "peakSlip"].includes(key) ? "/s" : "/s²")
        check(key, expected, valid ? point.value : undefined, valid
          ? ` ${unit} at tick ${point.tick} on ${plan.args.track}. ${MOTION[key]}.`
          : " (need a valid transform and physics clock, and two ticks for acceleration)")
        continue
      }
      if (key === "contact") {
        const contacts = Array.isArray(sample.contacts) ? sample.contacts : []
        check(key, expected, contacts.includes(expected) ? expected : undefined,
          ` (check the CharacterBody slide contacts and collision layers, found ${contacts.join(", ") || "none"})`)
        continue
      }
      if (key === "direction") {
        check(key, expected, sample.direction, ` (check ${phase.hold}, movement and the camera at phase start)`)
        continue
      }
      if (key === "facing") {
        check(key, expected, sample.facing, ` (check the visible front and travel after turning, alignment ${sample.alignment ?? "unavailable"})`)
        continue
      }
      if (key === "grounded") {
        check("floorTicks", phase.ticks, sample.floorTicks, sample.firstAir ? ` (first airborne tick ${sample.firstAir})` : "")
        continue
      }
      if (key === "model") {
        const models = sample.bounds?.models
        check("model", expected, models?.includes(expected) ? expected : undefined, ` on ${plan.args.track}, found ${models?.join(", ") || "no linked model"}`)
        continue
      }
      if (key === "clearView") {
        const sight = sample.bounds?.sight
        check("blocked sight rays", 0, sight?.rays === 3 && !sample.bounds.incomplete ? sight.blocked : undefined,
          sight?.blockers?.length ? ` behind ${sight.blockers.join(", ")}` : " (check the active camera, mesh and framing)")
        continue
      }
      if (key === "inFrame") {
        const start = samples[index]
        const miss = start.bounds?.framing === "inside frame" ? sample.cameraMiss : { frame: start.frame, framing: start.bounds?.framing }
        check("camera", "inside frame", miss ? miss.framing : sample.bounds?.framing, miss ? ` at tick ${miss.frame}` : "")
        continue
      }
      if (key === "state" || key === "changes") {
        for (const [property, value] of Object.entries(expected)) {
          const measured = sample.state?.[property]
          const changes = measured != null && sample.changes ? sample.changes[property] ?? 0 : undefined
          check(`${key} ${property}`, value, key === "changes" ? changes : measured)
        }
        continue
      }
      check(key, expected, values[key], key === "peakStep" && sample.peakAt ? ` at tick ${sample.peakAt}` : "")
    }
  }
  return { failures, observed }
}

// A replay is one obligation however often it runs. A later pass cannot erase
// an earlier failure. Retain one observation or the first divergent phase.
export function replayResult(name, attempts) {
  const failure = attempts.find((attempt) => attempt.failures.length)
  const first = failure ?? attempts[0]
  // One capture can check every simulated run. Keep only extra projections,
  // so a matching first run cannot hide a later drift.
  const observed = !failure && attempts.length > 1 ? first.observed?.map((entry, index) => {
    if (!entry.render) return entry
    const repeated = attempts.slice(1).map((attempt) => attempt.observed[index].render.center)
    return { ...entry, render: { ...entry.render, repeated } }
  }) : first.observed
  const runs = attempts.length
  const passedRuns = attempts.filter((attempt) => !attempt.failures.length).length
  const unstable = Boolean(failure && passedRuns)
  const prefix = unstable ? `Inconsistent outcome (${passedRuns}/${runs} passed). First failure on run ${attempts.indexOf(failure) + 1}. Check random physics contacts, timers and reset state. ` : ""
  return { name, passed: !failure, frames: first.frames, ...(runs > 1 ? { runs, passedRuns, unstable } : {}),
    ...failure ? { failures: failure.failures.slice(0, 5).map((message, index) => index ? message : prefix + message) } : { observed } }
}
