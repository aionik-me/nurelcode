import { isDeepStrictEqual } from "node:util"
import { briefItems } from "./team-submission.js"

// Explicit visual acceptance items only. A task may mention the whole product
// while owning just the API, or ship one item and defer another.
const EVIDENCE = {
  phone: "a full phone viewport up to 480 CSS px wide",
  touch: "a phone view (width 390, frames 1) ending in a tap action with a visible result. The before frame is automatic",
  desktop: "a full desktop viewport at least 1024 CSS px wide",
  change: "two same-size views of the same page in order, before and after extra input with a visible result",
  play: "one gameplay capture under ordinary rules with input and at least two changing frames. Verify threats and outcomes in the implementation. Test-only routes cannot prove gameplay",
  render: "a full Blender inspection of the submitted model including material and wireframe",
}

export function visualTargets(task, review) {
  if (!/\bView\(/i.test(task?.prompt)) return []
  const scope = review.candidate.scope
  return briefItems(task.prompt).flatMap((text, index) => {
    if (scope && !scope.shipped.includes(`I${index + 1}`)) return []
    const match = /^View\((phone|touch|desktop|change|play|render)\):\s*(\S.*)$/i.exec(text)
    if (!match) return []
    const kind = match[1].toLowerCase()
    return [{ id: `V${index + 1}`, kind, expect: match[2], evidence: EVIDENCE[kind] }]
  })
}

export async function namedTarget(candidate, expect) {
  const targets = visualTargets(await candidate.store.task(candidate.review.taskID), candidate.review)
  if (!targets.length) return
  const target = targets.find((item) => item.id === expect.trim().toUpperCase())
  if (!target) throw new Error(`Choose a required visual check on this candidate: ${targets.map((item) => item.id).join(", ")}`)
  return target
}

// Reject unsuitable evidence before spending a vision call. Changed frames
// alone never prove behavior. The reviewer still checks the requested outcome.
export async function checkTarget(target, shots, records) {
  const fail = (reason = "Use exact candidate shot IDs, with all frames and overlays visible.") => {
    throw new Error(`${target.id} needs ${target.evidence}. ${reason} Otherwise return the task with findings.`)
  }
  const graphics = shots.flatMap((shot) => shot?.consoleErrors ?? []).find((line) => line.startsWith("WebGL error: "))
  if (graphics) fail(graphics)
  const missing = shots.find((shot) => shot?.visualFailure)
  if (missing) fail(`${missing.visualFailure}. Restore the page or asset and capture again.`)
  if (target.kind === "play" && shots.some((shot) => shot?.automation))
    fail("The play probe detects browser automation. Require ordinary gameplay with identical rules in the browser and for a player.")
  const frames = new Set(records.flatMap((record) => record.shots.map((link) => link.frame)))
  if (shots.length !== 1 && !(target.kind === "change" && shots.length === 2) ||
    shots.some((shot) => !shot || shot.frames.some((frame) => !frames.has(frame.name)))) fail()
  const [first, second] = shots
  if (target.kind === "phone" && !(first.phoneLayout > 0 && first.phoneLayout <= 480))
    fail("Capture a phone width such as 390. Check the page's viewport meta tag.")
  if (target.kind === "render") {
    const { VIEWS } = await import("./plugins/blender/run.js")
    if (first.kind !== "render" || !VIEWS.every((name) => first.views?.includes(name)) ||
        first.views.length !== first.frames.length || first.views.some((name) => /^(draft-|pose-)/.test(name))) fail()
    return
  }
  if (shots.some((shot) => shot.source !== "review" || shot.checkout || shot.diagnostic || shot.ready?.failed || shot.ready?.timedOut ||
    shot.region || shot.hidden || shot.overlays?.taken === "scene" || shot.subject === "not in view" ||
    !shot.viewport?.width || !shot.viewport.height || shot.pageErrors?.length ||
    shot.failedRequests?.some((line) => line.includes("expected an asset but received HTML")))) fail()
  if (["phone", "touch"].includes(target.kind) && first.viewport.width > 480 || target.kind === "desktop" && first.viewport.width < 1024) fail()
  const inputs = (shot) => (shot.actions ?? []).filter((step) => ["press", "click", "tap", "down", "up", "type"].includes(step.type))
  if (target.kind === "play") {
    if (first.tap || !inputs(first).length || !first.changes?.some(Boolean) || first.frames.length < 2 || records.length < 2) fail()
    // Diagnostic routes remain useful for debugging. Check both endpoints so
    // a redirect cannot turn their screenshots into ordinary play evidence.
    if ([first.requested, first.url].some(diagnosticMode))
      throw new Error(`${target.id} uses a test mode. Capture ordinary gameplay with normal opponents, controls and win/loss conditions. A fixed random seed is fine.`)
  }
  // Two paired taps can share an intermediate frame, or return to the original
  // pixels. Check for two distinct images per tap after library deduplication.
  const visibleTap = (shot) => shot.tap?.layout > 0 && shot.tap.layout <= 480 && shot.viewport.width <= 480 &&
    inputs(shot).at(-1)?.type === "tap" && shot.frames.length === 2 && shot.changes?.[0] === true &&
    records.filter((record) => record.shots.some((link) => link.id === shot.id)).length === 2
  if (target.kind === "touch" && !visibleTap(first)) fail()
  if (target.kind !== "change") return
  const paired = shots.some((shot) => shot.tap)
  if (paired && !shots.every(visibleTap)) fail("Each phone tap ID must show both states with a visible change. Send one paired ID alone or two paired IDs in order.")
  if (!paired && (!second || shots.some((shot) => shot.frames.length !== 1) || records.length !== 2))
    fail("Send two different single-frame shot IDs in order or one phone tap ID containing both frames.")
  if (!second) return
  // Each launch has a fresh loopback port. Identical pixels, waits alone or
  // navigation to another fixture cannot stand in for a control's effect.
  const view = (shot) => {
    const url = new URL(shot.requested ?? shot.url)
    return JSON.stringify([url.pathname, url.search, url.hash, shot.godot?.project, shot.viewport.width, shot.viewport.height, shot.scale ?? 1])
  }
  const before = inputs(first)
  const after = inputs(second)
  if (view(first) !== view(second) || first.tap?.layout !== second.tap?.layout)
    fail("Use the same page, viewport and scale for both shots.")
  if (after.length <= before.length || !isDeepStrictEqual(before, after.slice(0, before.length)) || paired && after.length !== before.length + 1)
    fail(`Replay the first shot's inputs in the second shot, then append ${paired ? "one tap" : "the input under test"}. Waits may differ.`)
}

function diagnosticMode(address) {
  if (!address) return false
  const url = new URL(address)
  const fragment = new URLSearchParams(url.hash.slice(1).split("?").at(-1))
  return [...url.searchParams, ...fragment].some(([name, value]) =>
    /^(?:test|testmode|debug|journey|e2e|cheat|godmode)$/i.test(name) && /^(?:1|true|on|yes|)$/i.test(value)
    || name.toLowerCase() === "mode" && /^(?:test|debug|e2e|journey)$/i.test(value))
}
