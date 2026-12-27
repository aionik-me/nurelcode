import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { NO_VISION, captionQueue, captionStatus, captionWanted, parseCaption } from "../src/image-captions.js"
import { addImage, imageFile, imageLine, readLibrary } from "../src/image-library.js"
import { solidPNG } from "./fixtures/solid-png.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

// A project with a registry whose main model reads images (vision) or not.
async function project(t, { vision }) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-captions-")))
  removeLast(t, workspace)
  const registry = structuredClone(example)
  registry.providers.lan.baseURL = "http://caption-fixture.invalid/v1"
  Object.assign(registry.providers.lan.models.glm, { id: "glm/vision", contextMode: "manual", ...(vision ? { vision: true } : {}) })
  const file = path.join(workspace, "workflow.json")
  await writeFile(file, JSON.stringify(registry))
  return { workspace, registry: file }
}

const shown = (workspace) => async (library, record) => path.relative(workspace, imageFile(library, record))
const record = async (workspace, hash) => (await readLibrary(workspace)).records.get(hash)

test("without a vision model a caption stays empty and the record says why; nothing is asked", async (t) => {
  const { workspace, registry } = await project(t, { vision: false })
  const image = await addImage(workspace, solidPNG(32, 32, [1, 2, 3]), { source: "pasted" })
  assert.deepEqual((await captionStatus(registry)).reason, NO_VISION)
  const asked = []
  const queue = captionQueue({ workspace, registry, prepare: shown(workspace), ask: async (input) => { asked.push(input); return "{}" } })
  t.after(queue.forget)
  queue.add(image.hash)
  await queue.idle()
  const after = await record(workspace, image.hash)
  assert.equal(after.caption.status, "none")
  assert.equal(after.caption.reason, NO_VISION)
  assert.equal(asked.length, 0)
  assert.match(imageLine(after), /not captioned: No model here reads images/)
})

test("a caption is written once per content by what reads images, with tags and read text, a few at a time", async (t) => {
  const { workspace, registry } = await project(t, { vision: true })
  const images = await Promise.all([1, 2, 3, 4, 5].map((value) => addImage(workspace, solidPNG(16, 16, [value, 0, 0]), { source: "render" })))
  const state = { running: 0, most: 0, asked: [] }
  const queue = captionQueue({ workspace, registry, concurrency: 2, prepare: shown(workspace), ask: async ({ backing, file, prompt }) => {
    state.running++
    state.most = Math.max(state.most, state.running)
    state.asked.push({ model: backing.model, file })
    assert.match(prompt, /JSON only/)
    await setTimeout(20)
    state.running--
    return "```json\n{\"caption\": \"A dark red square.\", \"tags\": [\"Square\", \"dark red\", \"square\"], \"text\": \"\"}\n```"
  } })
  t.after(queue.forget)
  for (const image of images) queue.add(image.hash)
  queue.add(images[0].hash)
  await queue.idle()
  assert.equal(state.asked.length, 5, "one question per image, however often it was queued")
  assert.equal(state.most, 2, "never more than the queue's concurrency at once")
  assert.ok(state.asked.every((item) => item.model === "lan/glm" && item.file.startsWith(path.join(".nurel", "images"))))
  const done = await record(workspace, images[0].hash)
  assert.deepEqual([done.caption.status, done.caption.text, done.caption.tags, done.caption.model], ["done", "A dark red square.", ["square", "dark-red"], "lan/glm"])
  // Cached by content: the same bytes arriving again are not described again.
  await addImage(workspace, solidPNG(16, 16, [1, 0, 0]), { source: "read", path: "x.png" })
  queue.add(images[0].hash)
  await queue.idle()
  assert.equal(state.asked.length, 5)
})

test("captions wait while a turn holds the queue, and go once it lets go or its bound passes", async (t) => {
  const { workspace, registry } = await project(t, { vision: true })
  const [first, second] = await Promise.all([1, 2].map((value) => addImage(workspace, solidPNG(16, 16, [0, value, 0]), { source: "pasted" })))
  const asked = []
  const queue = captionQueue({ workspace, registry, prepare: shown(workspace), ask: async ({ file }) => {
    asked.push(file)
    return "{\"caption\": \"A green square.\", \"tags\": [], \"text\": \"\"}"
  } })
  t.after(queue.forget)
  const release = queue.hold(60000)
  queue.add(first.hash)
  await setTimeout(150)
  assert.equal(asked.length, 0, "a held queue asks the vision model nothing")
  release()
  await queue.idle()
  assert.equal(asked.length, 1)
  // A turn that never lets go (stopped before its request) holds captions back no longer than its
  // bound. That timer holds no process open by itself; the runtime's server does.
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  queue.hold(50)
  queue.add(second.hash)
  await queue.idle()
  assert.equal(asked.length, 2)
  assert.equal((await record(workspace, second.hash)).caption.status, "done")
})

test("a vision model that does not answer in time leaves a failed caption saying so, through the real request path", async (t) => {
  const { workspace, registry } = await project(t, { vision: true })
  const image = await addImage(workspace, solidPNG(16, 16, [9, 9, 9]), { source: "screenshot" })
  const requests = []
  const transport = (url, init) => new Promise((_, reject) => {
    requests.push({ url: String(url), body: JSON.parse(init.body) })
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })
  })
  const queue = captionQueue({ workspace, registry, timeoutMs: 150, prepare: shown(workspace), transport })
  t.after(queue.forget)
  // The time limit's timer does not hold a process open by itself; the runtime's server does.
  const alive = setInterval(() => {}, 1000)
  t.after(() => clearInterval(alive))
  const started = Date.now()
  queue.add(image.hash)
  await queue.idle()
  assert.ok(Date.now() - started < 2000)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, "http://caption-fixture.invalid/v1/chat/completions")
  assert.match(requests[0].body.messages[0].content[1].image_url.url, /^data:image\/png;base64,/)
  const after = await record(workspace, image.hash)
  assert.deepEqual([after.caption.status, after.caption.reason, after.caption.attempts], ["failed", "no answer within 150 ms", 1])
  assert.match(imageLine(after), /not captioned: no answer within 150 ms/)
  // A failed caption is tried again later, a few times.
  assert.equal(captionWanted(after.caption, { seeing: true, now: after.caption.at + 1000 }), false)
  assert.equal(captionWanted(after.caption, { seeing: true, now: after.caption.at + 11 * 60 * 1000 }), true)
  assert.equal(captionWanted({ ...after.caption, attempts: 3 }, { seeing: true, now: after.caption.at + 11 * 60 * 1000 }), false)
  assert.equal(captionWanted({ status: "none" }, { seeing: true }), true, "a vision model added later captions what waited")
  assert.equal(captionWanted({ status: "pending", at: 0 }, { seeing: true, now: 1000, timeoutMs: 100 }), true, "a claim left behind is taken over")
})

test("a vision model's answer is read as JSON, else its first lines; never more than the bounds", () => {
  assert.deepEqual(parseCaption("Sure! {\"caption\": \"A login\\n form.\", \"tags\": [\"login\", 5, \"a b\"], \"text\": \"Sign in\"}"),
    { text: "A login form.", tags: ["login", "5", "a-b"], ocr: "Sign in" })
  assert.deepEqual(parseCaption("## A settings page\nwith two tabs.\nMore detail."), { text: "A settings page with two tabs.", tags: [], ocr: "", format: "plain" })
  const bounded = parseCaption(JSON.stringify({ caption: "x".repeat(500), tags: Array.from({ length: 20 }, (_, index) => `t${index}`), text: "y".repeat(5000) }))
  assert.equal(bounded.text.length, 300)
  assert.equal(bounded.tags.length, 8)
  assert.equal(bounded.ocr.length, 2000)
})
