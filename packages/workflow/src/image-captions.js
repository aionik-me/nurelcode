import path from "node:path"
import { askMain, askModelAt, callSpecialist } from "./endpoints.js"
import { readLibrary, updateImage } from "./image-library.js"
import { loadRegistry } from "./registry.js"
import { visionBacking } from "./vision.js"
import { timeBound } from "./timeout-signal.js"

// Captions for the image library (src/image-library.js), written in the background: what reads
// images for NurelCode (src/vision.js visionBacking: a vision helper the user added, else main's own
// model while it reads images) looks at a caption-size copy of each new image and writes one or two
// lines, 3-8 tags and any text it can read. Never in a turn's path: images are queued, a few at a
// time in this process, each within a time limit. A caption is kept in the image's record, so it is
// written once per content. Without a vision model the record says so and the caption stays empty;
// nothing is ever made up in its place.

export const NO_VISION = "No model here reads images: main's model takes no image input and no vision helper was added (nurelcode model vision PROVIDER/ALIAS on, or nurelcode plugin add vision)"
// How a caption is asked: effort low, and room for its thinking and its few lines (src/app-shot.js
// VISION_ROOM): a caption asked at a model's default effort, uncapped, took tens of seconds an image.
const CAPTION_ASK = { effort: "low", maxTokens: 8000 }
const PROMPT = [
  "Caption this image for an image library that a software team searches. Answer with JSON only, no other text:",
  "{\"caption\": \"...\", \"tags\": [\"...\"], \"text\": \"...\"}",
  "caption: one or two short sentences saying what the image shows: its subject, what kind of image it is (screenshot, render, photo, diagram, icon) and any notable state such as an error, a blank area or broken layout.",
  "tags: 3 to 8 lowercase words or hyphenated words someone would search it by.",
  "text: the legible text in the image, verbatim, at most 1500 characters; \"\" when there is none.",
  "Say only what is visible. Do not guess what is not shown.",
].join("\n")
// A failed caption is tried again on a later arrival or view, at most this often, this many times.
const RETRY_MS = 10 * 60 * 1000
const ATTEMPTS = 3
// Queues by workspace: every Instance of one runtime process shares one.
const queues = new Map()

/**
 * The caption queue of a workspace in this process (the first caller's options set it up):
 * registry (the registry file, read at each caption, so a vision model added later is used),
 * concurrency (default 1: a vision server often has one slot), timeoutMs (default 120000) and
 * prepare(library, record), which resolves a workspace path of the copy to show (default
 * src/image-ops.js captionCopy). add(hash) queues an image and never waits for it; idle() resolves
 * once nothing is queued or running. hold(ms) starts no caption until the release it returns is
 * called, or `ms` passed: a user's turn about to ask the vision server, which may have one slot,
 * comes first (src/image-library-plugin.js). A caption already started goes on.
 */
export function captionQueue({ workspace, registry, concurrency = 1, timeoutMs = 120000, prepare, ask, env = process.env, transport = fetch }) {
  const key = path.resolve(workspace)
  if (queues.has(key)) return queues.get(key)
  const waiting = []
  const queued = new Set()
  const state = { running: 0, idle: [], holds: new Set() }
  const settle = () => {
    if (state.running || waiting.length) return
    for (const resolve of state.idle.splice(0)) resolve()
  }
  const next = () => {
    while (!state.holds.size && state.running < concurrency && waiting.length) {
      const hash = waiting.shift()
      state.running++
      void captionImage({ workspace, registry, timeoutMs, prepare, ask, env, transport }, hash).catch(() => undefined).finally(() => {
        queued.delete(hash)
        state.running--
        next()
        settle()
      })
    }
  }
  const queue = {
    add(hash) {
      if (queued.has(hash)) return
      queued.add(hash)
      waiting.push(hash)
      next()
    },
    hold(ms) {
      const token = {}
      const release = () => {
        clearTimeout(timer)
        if (state.holds.delete(token)) next()
      }
      const timer = setTimeout(release, ms)
      timer.unref?.()
      state.holds.add(token)
      return release
    },
    idle: () => state.running || waiting.length ? new Promise((resolve) => state.idle.push(resolve)) : Promise.resolve(),
    // Tests start each workspace afresh.
    forget: () => queues.delete(key),
  }
  queues.set(key, queue)
  return queue
}

/**
 * Whether an image's caption should be written now: none yet, one the vision model failed fewer
 * than three times and not in the last ten minutes, one a process left pending past twice the time
 * limit, or one that waited for a vision model (status none) when there is one now (`seeing`).
 */
export function captionWanted(caption, { seeing, now = Date.now(), timeoutMs = 120000 }) {
  if (!caption) return true
  if (caption.status === "none") return seeing
  if (caption.status === "pending") return now - caption.at > timeoutMs * 2
  if (caption.status === "failed") return (caption.attempts ?? 1) < ATTEMPTS && now - caption.at > RETRY_MS
  return false
}

/**
 * The status an image's caption has when it is queued, at once: "none" with the reason when nothing
 * here reads images (so a reference line never promises a caption that cannot come), else
 * undefined. A registry that cannot be read gives undefined too: the queue says why later.
 */
export async function captionStatus(registryFile, workspace) {
  const registry = await loadRegistry(registryFile, workspace).catch(() => undefined)
  if (registry && !visionBacking(registry)) return { status: "none", reason: NO_VISION, at: Date.now() }
}

async function captionImage(options, hash) {
  const library = await readLibrary(options.workspace)
  const record = library.records.get(hash)
  if (!record || record.pruned) return
  const registry = await loadRegistry(options.registry, options.workspace).catch((error) => error)
  if (registry instanceof Error) return updateImage(options.workspace, hash, { caption: { status: "failed", reason: `the registry could not be read: ${registry.message}`.slice(0, 300), at: Date.now() } })
  const backing = visionBacking(registry)
  if (!captionWanted(record.caption, { seeing: Boolean(backing), timeoutMs: options.timeoutMs })) return
  if (!backing) return updateImage(options.workspace, hash, { caption: { status: "none", reason: NO_VISION, at: Date.now() } })
  const model = backing.model
  const attempts = (record.caption?.status === "failed" ? record.caption.attempts ?? 1 : 0) + 1
  await updateImage(options.workspace, hash, { caption: { status: "pending", model, at: Date.now(), attempts } })
  const bound = timeBound(options.timeoutMs)
  const signal = bound.signal
  // The time limit covers the copy and the request; the transport stops the request itself.
  const transport = (url, init = {}) => options.transport(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal })
  const limit = new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error(`no answer within ${options.timeoutMs >= 1000 ? `${Math.round(options.timeoutMs / 1000)} s` : `${options.timeoutMs} ms`}`)), { once: true }))
  const answered = await Promise.race([(async () => {
    const prepare = options.prepare ?? (await import("./image-ops.js")).captionCopy
    const file = await prepare(library, record)
    if (options.ask) return options.ask({ registry, backing, prompt: PROMPT, file })
    if (backing.gateway) return askModelAt(registry, model, PROMPT, [file], options.workspace, options.env, transport, signal, CAPTION_ASK)
    return backing.specialist
      ? (await callSpecialist(registry, backing.specialist, { prompt: PROMPT, image_path: file }, options.workspace, options.env, transport, undefined, CAPTION_ASK)).content[0].text
      : askMain(registry, PROMPT, [file], options.workspace, options.env, transport, undefined, CAPTION_ASK)
  })(), limit]).then((text) => ({ text }), (error) => ({ error })).finally(bound.clear)
  if (answered.error) return updateImage(options.workspace, hash, { caption: { status: "failed", model, reason: String(answered.error.message ?? answered.error).slice(0, 300), at: Date.now(), attempts } })
  const caption = parseCaption(answered.text)
  if (!caption.text) return updateImage(options.workspace, hash, { caption: { status: "failed", model, reason: "the vision model answered with no caption", at: Date.now(), attempts } })
  return updateImage(options.workspace, hash, { caption: { status: "done", model, at: Date.now(), ...caption } })
}

/**
 * A vision model's answer as a caption: { text, tags, ocr }, from the JSON asked for (inside a code
 * fence or other words too), else its first two lines as the text with no tags (format "plain").
 * Bounded: text 300 characters, 8 tags of up to 24, ocr 2000.
 */
export function parseCaption(answer) {
  const json = String(answer ?? "").match(/\{[\s\S]*\}/)?.[0]
  const value = json ? parsed(json) : undefined
  if (typeof value?.caption === "string" && value.caption.trim()) return {
    text: flat(value.caption, 300),
    tags: [...new Set((Array.isArray(value.tags) ? value.tags : []).map((tag) => String(tag).toLowerCase().trim().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "")).filter((tag) => tag && tag.length <= 24))].slice(0, 8),
    ocr: String(typeof value.text === "string" ? value.text : "").trim().slice(0, 2000),
  }
  const lines = String(answer ?? "").split("\n").map((line) => line.replace(/^[#*>\s-]+/, "").trim()).filter(Boolean)
  return { text: flat(lines.slice(0, 2).join(" "), 300), tags: [], ocr: "", format: "plain" }
}

function flat(text, max) {
  const value = String(text).replace(/\s+/g, " ").trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

function parsed(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
