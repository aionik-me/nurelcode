import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import attachmentPlugin from "../src/attachment-plugin.js"
import imageLibraryPlugin from "../src/image-library-plugin.js"
import { captionQueue } from "../src/image-captions.js"
import { addImage, imageLine, readLibrary, updateImage } from "../src/image-library.js"
import { imageSlots } from "../src/image-context.js"
import { solidPNG } from "./fixtures/solid-png.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))

async function project(t) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-image-plugin-")))
  t.after(async () => {
    await captionQueue({ workspace }).idle()
    captionQueue({ workspace }).forget()
    await rm(workspace, { recursive: true, force: true })
  })
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "glm"
  await writeFile(path.join(workspace, "workflow.json"), JSON.stringify(registry))
  const hooks = await imageLibraryPlugin({ directory: workspace, client: {} }, { workspace, registry: path.join(workspace, "workflow.json"), coordinator: "nurel", chatAgents: [], live: 2, visionModels: ["lan/visual"] })
  return { workspace, hooks }
}

const dataURL = (bytes) => `data:image/png;base64,${bytes.toString("base64")}`
const message = (id, role, parts) => ({ info: { id, role, sessionID: "ses_1" }, parts: parts.map((part, index) => ({ id: `${id}-${index}`, sessionID: "ses_1", messageID: id, ...part })) })

test("a pasted image joins the library with its reference line beside it, and a message's IMG ids and #tags get theirs, without pixels", async (t) => {
  const { workspace, hooks } = await project(t)
  assert.deepEqual(Object.keys(hooks.tool).sort(), ["workflow_image_check", "workflow_image_find", "workflow_image_view"])
  const earlier = await addImage(workspace, solidPNG(30, 20, [0, 0, 200]), { source: "render", subject: "render:a.glb#front" })
  const hero = await addImage(workspace, solidPNG(30, 20, [0, 200, 0]), { source: "generated" })
  await updateImage(workspace, hero.hash, { tags: ["hero"] })
  const pasted = solidPNG(64, 48, [200, 0, 0])
  const output = { message: { id: "msg_1", role: "user" }, parts: [
    { id: "p1", type: "text", text: `Fix what ${earlier.id} shows, using #hero; IMG-ffffff too` },
    { id: "p2", type: "file", mime: "image/png", filename: "clipboard.png", url: dataURL(pasted) },
  ] }
  await hooks["chat.message"]({ sessionID: "ses_1", agent: "nurel" }, output)
  const library = await readLibrary(workspace)
  const kept = [...library.records.values()].find((record) => record.sources.includes("pasted"))
  assert.deepEqual([kept.width, kept.height, kept.sessions.map((session) => session.id), kept.agent], [64, 48, ["ses_1"], "nurel"])
  assert.equal(kept.caption.status, "none", "nothing here reads images, and the record says so at once")
  assert.equal(output.parts.length, 3, "a text part joins; no pixels without asking")
  const added = output.parts[2]
  assert.equal(added.synthetic, true)
  assert.equal(added.text, [`The user's image is kept in the project's image library: ${imageLine(kept)}`,
    "Images this message names, from the project's image library (workflow_image_view shows one; workflow_image_find searches it):",
    imageLine(library.records.get(earlier.hash)), imageLine(library.records.get(hero.hash)), "IMG-ffffff: no image in this project's library has that id."].join("\n"))
  // Another agent's message, or the assistant's, is left alone.
  const other = { message: { id: "msg_2", role: "user" }, parts: [{ id: "p3", type: "text", text: `see ${earlier.id}` }] }
  await hooks["chat.message"]({ sessionID: "ses_1", agent: "code-review" }, other)
  assert.equal(other.parts.length, 1)
})

test("a library that cannot be written never refuses or changes a turn", async (t) => {
  const { workspace, hooks } = await project(t)
  const outside = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-image-outside-")))
  removeLast(t, outside)
  await mkdir(path.join(workspace, ".nurel"), { recursive: true })
  await symlink(outside, path.join(workspace, ".nurel", "images"))
  const output = { message: { id: "msg_1", role: "user" }, parts: [{ id: "p2", type: "file", mime: "image/png", url: dataURL(solidPNG(8, 8, [1, 1, 1])) }] }
  await hooks["chat.message"]({ sessionID: "ses_1", agent: "nurel" }, output)
  assert.equal(output.parts.length, 1)
})

test("each request shows the newest images in full, older ones as references, and every reference line says what the library knows now", async (t) => {
  const { workspace, hooks } = await project(t)
  const records = await Promise.all([1, 2, 3].map((value) => addImage(workspace, solidPNG(16, 16, [value * 40, 0, 0]), { source: "read", path: `shot-${value}.png` })))
  const read = (record, index) => ({ type: "tool", tool: "read", callID: `c${index}`, state: { status: "completed", input: { filePath: record.path }, output: `Image read successfully\n${imageLine(record)}`,
    attachments: [{ type: "file", mime: "image/png", url: dataURL(solidPNG(16, 16, [(index + 1) * 40, 0, 0])) }] } })
  const messages = [message("u1", "user", [{ type: "text", text: "look" }]), ...records.map((record, index) => message(`a${index}`, "assistant", [read(record, index)]))]
  const stored = structuredClone(messages)
  const output = { messages: [...messages] }
  await hooks["experimental.chat.messages.transform"]({}, output)
  assert.deepEqual(messages, stored, "stored parts are never changed")
  const sent = output.messages
  assert.deepEqual(sent.map((item) => item.parts[0].state?.attachments?.length ?? null), [null, 0, 1, 1], "the budget of 2 keeps the newest two")
  // Nothing here reads images: the line says so as soon as it is drawn, never "pending".
  const now = (await readLibrary(workspace)).records.get(records[0].hash)
  assert.match(imageLine(now), /not captioned: No model here reads images/)
  assert.equal(sent[1].parts[0].state.output, `Image read successfully\n${imageLine(now)}\n(${records[0].id} is not shown in full here any more, to keep the context small: workflow_image_view ${records[0].id} shows it again.)`)
  // A caption written since reaches the next request's lines.
  await updateImage(workspace, records[2].hash, { caption: { status: "done", text: "A red square", tags: ["red"], model: "lan/glm", at: 1 } })
  const next = { messages: [...messages] }
  await hooks["experimental.chat.messages.transform"]({}, next)
  assert.match(next.messages[3].parts[0].state.output, /A red square \(captioned by lan\/glm\)/)
  assert.deepEqual(next.messages.slice(0, 3).map((item) => item.parts[0].state?.output), sent.slice(0, 3).map((item) => item.parts[0].state?.output), "earlier lines stay the same bytes")
})

test("viewing an older image again keeps its pixels in the budgeted history", async (t) => {
  const { hooks } = await project(t)
  const picture = (color) => ({ type: "file", mime: "image/png", url: dataURL(solidPNG(8, 8, [color, 20, 30])) })
  const viewed = (color) => ({ type: "tool", tool: "workflow_image_view", state: { status: "completed", output: "Image viewed.", attachments: [picture(color)] } })
  const messages = [message("u1", "user", [{ type: "text", text: "compare" }]),
    message("a1", "assistant", [1, 2, 3, 4, 5].map(viewed)), message("a2", "assistant", [viewed(1)])]
  const before = structuredClone(messages)
  const output = { messages: [...messages] }
  await hooks["experimental.chat.messages.transform"]({}, output)
  assert.ok(imageSlots(output.messages).some((slot) => slot.url === picture(1).url))
  assert.ok(imageSlots(output.messages).length <= 2)
  assert.deepEqual(messages, before, "stored parts are never changed")
})

test("a caption that is retried never changes a line a request already sent: it changes once the caption is written", async (t) => {
  const { workspace, hooks } = await project(t)
  const record = await addImage(workspace, solidPNG(16, 16, [9, 9, 9]), { source: "read", path: "shot.png" })
  const messages = [message("u1", "user", [{ type: "text", text: "look" }]), message("a0", "assistant", [{ type: "tool", tool: "read", callID: "c0",
    state: { status: "completed", input: { filePath: "shot.png" }, output: `Image read successfully\n${imageLine(record)}` } }])]
  const sent = async (caption) => {
    await updateImage(workspace, record.hash, { caption })
    const output = { messages: [...messages] }
    await hooks["experimental.chat.messages.transform"]({}, output)
    return output.messages[1].parts[0].state.output
  }
  // A recent pending caption and a failed one out of attempts are never queued again here.
  const first = await sent({ status: "pending", model: "lan/visual", at: Date.now() })
  assert.equal(await sent({ status: "failed", model: "lan/visual", reason: "no answer within 120 s", at: Date.now(), attempts: 3 }), first)
  assert.match(await sent({ status: "done", text: "A gray square", tags: [], model: "lan/visual", at: Date.now() }), /A gray square \(captioned by lan\/visual\)/)
})

test("asking to look at an image attaches it at review size, and a large pasted image goes at review size while its stored part stays whole", async (t) => {
  const { workspace, hooks } = await project(t)
  const wide = solidPNG(2400, 1200, (x) => x < 1200 ? [255, 0, 0] : [0, 0, 255])
  const render = await addImage(workspace, wide, { source: "render" })
  const output = { message: { id: "msg_1", role: "user" }, parts: [{ id: "p1", type: "text", text: `Please look at ${render.id} and fix it` }] }
  await hooks["chat.message"]({ sessionID: "ses_1", agent: "nurel" }, output)
  const attached = output.parts.find((part) => part.type === "file")
  assert.ok(attached, "the image the message asks to look at is attached")
  assert.equal(attached.filename, `${render.id}.png`)
  const { imageInfo } = await import("../src/ui/image-model.js")
  const info = imageInfo(Buffer.from(attached.url.slice(attached.url.indexOf(",") + 1), "base64"))
  assert.ok(info.width <= 1568 && info.width * info.height <= 1_150_000, `${info.width}×${info.height}`)
  const pasted = (model) => ({ ...message("u1", "user", [{ type: "text", text: "this" }, { type: "file", mime: "image/png", filename: "big.png", url: dataURL(wide) }]),
    info: { id: "u1", role: "user", sessionID: "ses_1", model: { providerID: "lan", modelID: model } } })
  const seeing = pasted("visual")
  const request = { messages: [seeing] }
  await hooks["experimental.chat.messages.transform"]({}, request)
  const sent = request.messages[0].parts[1]
  const shown = imageInfo(Buffer.from(sent.url.slice(sent.url.indexOf(",") + 1), "base64"))
  assert.ok(shown.width <= 1568 && shown.width < 2400, `${shown.width}×${shown.height}`)
  assert.equal(seeing.parts[1].url, dataURL(wide), "the stored part is never changed")
  // A text-only model's description bridge saves and describes the user's own full-size image.
  const blind = { messages: [pasted("glm")] }
  await hooks["experimental.chat.messages.transform"]({}, blind)
  assert.equal(blind.messages[0].parts[1].url, dataURL(wide))
})

test("on a one-slot vision server the user's turn describes its image before the library captions it, and the caption still comes", async (t) => {
  // A stand-in vision server with one slot: it records what it was asked in arrival order and
  // answers one request at a time.
  const asked = []
  const slot = { free: Promise.resolve() }
  const server = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const prompt = JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content[0].text
    const kind = prompt.startsWith("Caption this image") ? "caption" : "description"
    asked.push(kind)
    const turn = slot.free.then(() => setTimeout(100))
    slot.free = turn
    await turn
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ choices: [{ message: { content: kind === "caption" ? "{\"caption\": \"A red square.\", \"tags\": [\"square\"], \"text\": \"\"}" : "A red square on a blank canvas." } }] }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-image-turn-")))
  t.after(async () => {
    await captionQueue({ workspace }).idle()
    captionQueue({ workspace }).forget()
    await rm(workspace, { recursive: true, force: true })
  })
  // Main's model reads no images; a vision helper on the one-slot server reads them for it.
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "glm-text"
  registry.providers.ollama.baseURL = `http://127.0.0.1:${server.address().port}/v1`
  registry.providers.ollama.models["qwen-vl"] = { id: "qwen2.5vl:32b", name: "Qwen2.5-VL 32B", vision: true, output: 4096 }
  Object.assign(registry.specialists["image-to-text"], { enabled: true, optional: true, model: "ollama/qwen-vl" })
  const file = path.join(workspace, "workflow.json")
  await writeFile(file, JSON.stringify(registry))
  const library = await imageLibraryPlugin({ directory: workspace, client: {} }, { workspace, registry: file, coordinator: "nurel", chatAgents: [], live: 2, visionModels: [] })
  const attachments = await attachmentPlugin({ directory: workspace, client: {} }, { workspace, registry: file, textOnly: ["lan/glm"], vision: { specialist: "image-to-text" } })
  const model = { providerID: "lan", modelID: "glm" }
  const output = { message: { id: "msg_1", role: "user", model }, parts: [
    { id: "p1", sessionID: "ses_1", messageID: "msg_1", type: "text", text: "What is broken here?" },
    { id: "p2", sessionID: "ses_1", messageID: "msg_1", type: "file", mime: "image/png", filename: "clipboard.png", url: dataURL(solidPNG(64, 48, [200, 0, 0])) },
  ] }
  await library["chat.message"]({ sessionID: "ses_1", agent: "nurel", model }, output)
  // As the runtime goes on a moment later: the turn's request is built, each plugin rewriting its
  // history (the attachment bridge describes the image for the text-only model), and then sent.
  await setTimeout(300)
  const request = { messages: [{ info: { id: "msg_1", role: "user", sessionID: "ses_1", model }, parts: output.parts }] }
  await library["experimental.chat.messages.transform"]({}, request)
  await attachments["experimental.chat.messages.transform"]({}, request)
  await library["chat.headers"]?.({ sessionID: "ses_1", agent: "nurel", model: { providerID: "lan", id: "glm" }, message: request.messages[0].info }, { headers: {} })
  assert.match(request.messages[0].parts[1].text, /Description by vision model Qwen2\.5-VL 32B:\nA red square on a blank canvas\./)
  await captionQueue({ workspace }).idle()
  assert.deepEqual(asked, ["description", "caption"], "the turn's own description goes first; the caption follows")
  // The caption reaches the image's reference line in the next request.
  const kept = [...(await readLibrary(workspace)).records.values()][0]
  assert.equal(kept.caption.status, "done")
  const next = { messages: [{ info: { id: "msg_1", role: "user", sessionID: "ses_1", model }, parts: output.parts }] }
  await library["experimental.chat.messages.transform"]({}, next)
  assert.match(next.messages[0].parts[2].text, /A red square\. \(captioned by ollama\/qwen-vl\)/)
})

test("while the model answering a gateway role reads no images (the one that does is offline or too small), its requests carry them as reference lines, a new paste only while another model of the role takes it, and they come back with that model", async (t) => {
  const { workspace } = await project(t)
  const { documentKey } = await import("../src/nurel-connect.js")
  process.env.NUREL_BLIND_TEST_KEY = "blind-key"
  t.after(() => delete process.env.NUREL_BLIND_TEST_KEY)
  const provider = { kind: "nurel", baseURL: "http://gateway.invalid/v1", apiKeyEnv: "NUREL_BLIND_TEST_KEY" }
  const file = path.join(workspace, "gateway.json")
  const registry = structuredClone(example)
  registry.providers.gw = { ...provider, models: {
    main: { id: "@main", tools: true, vision: true, gateway: { role: "main", serves: "deepseek", state: "ready", streams: 3 } },
    glm: { id: "glm", tools: true, vision: true } } }
  await writeFile(file, JSON.stringify(registry))
  const cache = path.join(workspace, "connect-cache.json")
  let rev = 1
  const save = (glm) => writeFile(cache, JSON.stringify({ version: 1, documents: { [documentKey(provider, process.env)]: { at: Date.now() + rev, doc: {
    schema: "nurel.connect/v1", rev: rev++, roles: { main: ["glm", "deepseek", "small"] }, models: [
      { alias: "glm", state: glm, caps: { tools: true, vision: true }, context: { window: 524288 } },
      { alias: "deepseek", state: "ready", caps: { tools: true, vision: false }, context: { window: 524288 } },
      { alias: "small", state: "ready", caps: { tools: true, vision: true }, context: { window: 82688 } }] } } } }))
  await save("offline")
  const hooks = await imageLibraryPlugin({ directory: workspace, client: {} }, { workspace, registry: file, coordinator: "nurel", chatAgents: [], live: 2, visionModels: ["gw/main", "gw/glm"] })
  const record = await addImage(workspace, solidPNG(16, 16, [200, 0, 0]), { source: "read", path: "shot.png" })
  const pasted = solidPNG(8, 8, [0, 200, 0])
  const messages = (modelID, used = 200000) => [
    message("u1", "user", [{ type: "text", text: "look" }]),
    { ...message("a0", "assistant", [{ type: "text", text: "ok" }]), info: { id: "a0", role: "assistant", sessionID: "ses_1", tokens: { input: 1000, output: 500, cache: { read: used - 1500, write: 0 } } } },
    message("a1", "assistant", [{ type: "tool", tool: "workflow_image_view", callID: "c1", state: { status: "completed", output: `Image viewed.\n${imageLine(record)}`,
      attachments: [{ type: "file", mime: "image/png", url: dataURL(solidPNG(16, 16, [200, 0, 0])) }] } }]),
    { ...message("u2", "user", [{ type: "text", text: "and this" }, { type: "file", mime: "image/png", filename: "new.png", url: dataURL(pasted) }]) },
  ].map((item) => item.info.role === "user" ? { ...item, info: { ...item.info, model: { providerID: "gw", modelID } } } : item)
  const send = async (modelID, used) => {
    const output = { messages: messages(modelID, used) }
    await hooks["experimental.chat.messages.transform"]({}, output)
    return output.messages
  }
  const blind = await send("main")
  assert.deepEqual(imageSlots(blind), [], "no image goes, the user's newest too: glm is offline, and the 200K conversation outgrows small's 82K")
  const reason = "deepseek, which answers @main now, does not take images in this conversation"
  assert.ok(blind[2].parts[0].state.output.endsWith(`\n(${record.id} is not shown: ${reason}; its caption says what it shows, and workflow_image_check ${record.id} asks a vision model about it.)`))
  assert.match(blind[3].parts[1].text, new RegExp(`^\\[IMG-[0-9a-f]+ · .*\\(the user's image, not shown: ${reason}; .*workflow_image_check IMG-`))
  const small = await send("main", 60000)
  assert.deepEqual(imageSlots(small).map((slot) => slot.user), [true], "a conversation small holds: the user's new image goes (small takes that turn), the earlier one stays out so deepseek keeps @main")
  assert.equal(imageSlots(await send("glm")).length, 2, "a model named for itself keeps its images: its own caps say it reads them")
  await save("loading")
  assert.deepEqual(imageSlots(await send("main")).map((slot) => slot.user), [true], "glm loading: the user's new image waits for it, the earlier one stays out so deepseek answers meanwhile")
  await save("ready")
  assert.equal(imageSlots(await send("main")).length, 2, "glm answers @main again: every image goes")
})
