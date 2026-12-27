import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { imageBridge } from "../src/attachments.js"
import { buildConfig } from "../src/config.js"
import { saveRegistry } from "../src/registry.js"
import attachmentPlugin from "../src/attachment-plugin.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
const pasted = `data:image/png;base64,${png.toString("base64")}`

function registry() {
  const data = structuredClone(example)
  data.providers.lan.models.glm.id = "glm-text"
  data.providers.ollama.models["qwen-vl"] = { id: "qwen2.5vl:32b", name: "Qwen2.5-VL 32B", vision: true, output: 4096 }
  Object.assign(data.specialists["image-to-text"], { enabled: true, optional: true, model: "ollama/qwen-vl" })
  return data
}

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-attachments-")))
  removeLast(t, directory)
  return directory
}

// A fresh part ID gets its own frozen note; reusing one returns the note written first.
function withPart(id) {
  const messages = conversation()
  messages[0].parts[1].id = id
  return messages
}

function conversation() {
  const model = { providerID: "lan", modelID: "glm" }
  return [
    { info: { role: "user", model }, parts: [
      { id: "text-1", sessionID: "s", messageID: "m1", type: "text", text: "analyze [Image 1]" },
      { id: "file-1", sessionID: "s", messageID: "m1", type: "file", mime: "image/png", filename: "clipboard", url: pasted },
    ] },
    { info: { role: "assistant" }, parts: [{ id: "tool-1", type: "tool", tool: "read", state: { status: "completed", output: "Image read successfully", attachments: [
      { type: "file", mime: "image/png", url: pasted }, { type: "file", mime: "application/pdf", url: "data:application/pdf;base64,AA==" },
    ] } }] },
  ]
}

// A later prompt moves the pasted image and the tool screenshot into an earlier turn.
function resumed() {
  return [...conversation(), { info: { role: "user", model: { providerID: "lan", modelID: "glm" } }, parts: [{ id: "text-2", sessionID: "s", messageID: "m2", type: "text", text: "continue" }] }]
}

test("text-only models receive pasted and tool images as one cached description with a saved workspace copy", async (t) => {
  const directory = await workspace(t)
  const requests = []
  const transport = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) })
    return Response.json({ choices: [{ message: { content: "Red square in the top-left; the rest of the canvas is blank." } }] })
  }
  const notices = []
  const options = { registry: registry(), workspace: directory, textOnly: ["lan/glm"], vision: { specialist: "image-to-text" }, visionName: "Qwen2.5-VL 32B", tool: "workflow_specialist_image_to_text", notify: async (message) => { notices.push(message) } }
  const messages = conversation()
  const stored = structuredClone(messages)
  const bridged = await imageBridge(options, transport)(messages)
  assert.deepEqual(messages, stored, "stored session parts are never modified")
  const note = bridged[0].parts[1]
  assert.deepEqual([note.id, note.messageID, note.type], ["file-1", "m1", "text"])
  assert.match(note.text, /^\[Attached image "clipboard", saved at \.nurel\/attachments\/[0-9a-f]{16}\.png\]\nDescription by vision model Qwen2\.5-VL 32B:\nRed square in the top-left/)
  assert.match(note.text, /call workflow_specialist_image_to_text with image_path "\.nurel\/attachments\/[0-9a-f]{16}\.png"/)
  const saved = note.text.match(/\.nurel\/attachments\/[0-9a-f]{16}\.png/)[0]
  assert.deepEqual(await readFile(path.join(directory, saved)), png)
  assert.equal(await readFile(path.join(directory, ".nurel/.gitignore"), "utf8"), "*\n")
  const tool = bridged[1].parts[0]
  assert.match(tool.state.output, /^Image read successfully\n\n\[Image returned by read, saved at \.nurel\/attachments\/[0-9a-f]{16}\.png\]\nDescription by/)
  assert.deepEqual(tool.state.attachments.map((item) => item.mime), ["application/pdf"])
  assert.equal(requests.length, 2, "identical content is described once for the user's words and once for the tool")
  assert.equal(requests[0].url, "http://127.0.0.1:11434/v1/chat/completions")
  assert.equal(requests[0].body.model, "qwen2.5vl:32b")
  assert.match(requests[0].body.messages.at(-1).content[1].image_url.url, /^data:image\/png;base64,/)
  assert.equal(notices.length, 2)
  assert.match(notices[0], /^Describing (attached image "clipboard"|image returned by read) with Qwen2\.5-VL 32B…$/)
  // Later requests and restarted sessions send identical text without another vision call.
  assert.deepEqual(await imageBridge(options, transport)(conversation()), bridged)
  const later = await imageBridge(options, transport)(resumed())
  assert.deepEqual(later.slice(0, 2), bridged)
  assert.equal(later[2].parts[0].text, "continue")
  assert.equal(requests.length, 2)
})

test("a user's image is described with their words, design specifics included, and other words describe it again", async (t) => {
  const directory = await workspace(t)
  const prompts = []
  const transport = async (url, init) => {
    prompts.push(JSON.parse(init.body).messages.at(-1).content[0].text)
    return Response.json({ choices: [{ message: { content: `Description ${prompts.length}` } }] })
  }
  const options = { registry: registry(), workspace: directory, textOnly: ["lan/glm"], vision: { specialist: "image-to-text" }, visionName: "Qwen2.5-VL 32B", tool: "workflow_specialist_image_to_text" }
  const asked = (id, words) => {
    const messages = withPart(id)
    messages[0].parts[0].text = words
    messages[0].parts.push({ id: `${id}-library`, sessionID: "s", messageID: "m1", type: "text", text: "The user's image is kept in the project's image library: [IMG-0000 · pasted]", synthetic: true })
    messages[1].parts[0].state.attachments = []
    return messages
  }
  const first = await imageBridge(options, transport)(asked("file-a", "Make the settings page look like this"))
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /Transcribe all legible text verbatim/, "what is there is still read")
  assert.match(prompts[0], /"""\nMake the settings page look like this\n"""/, "the describer reads the user's words")
  assert.doesNotMatch(prompts[0], /IMG-0000/, "NurelCode's own notes are not the user's words")
  assert.match(prompts[0], /exact colors as hex, font family, size and weight, spacing and padding in pixels, alignment and grid, corner radius, shadows/)
  assert.match(first[0].parts[1].text, /Description 1/)
  // The same image with the same words reuses the description; other words ask the describer again.
  await imageBridge(options, transport)(asked("file-b", "Make the settings page look like this"))
  assert.equal(prompts.length, 1)
  const other = await imageBridge(options, transport)(asked("file-c", "Why is the sidebar cut off?"))
  assert.equal(prompts.length, 2)
  assert.match(prompts[1], /"""\nWhy is the sidebar cut off\?\n"""/)
  assert.match(other[0].parts[1].text, /Description 2/)
  // Long words are clipped.
  await imageBridge(options, transport)(asked("file-d", "x".repeat(5000)))
  assert.match(prompts[2], /"""\nx{1000}\n"""/)
})

test("where the vision helper's tool is not the reader's, the note points at workflow_image_view; main's own model describes when it reads images", async (t) => {
  const directory = await workspace(t)
  const requests = []
  const transport = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) })
    return Response.json({ choices: [{ message: { content: "A blue button." } }] })
  }
  // Main reads images itself and no vision helper was added: a text-only chat agent or coder still gets descriptions.
  const data = registry()
  data.specialists["image-to-text"].enabled = false
  data.main = "ollama/qwen-vl"
  const options = { registry: data, workspace: directory, textOnly: ["lan/glm"], vision: { main: true }, visionName: "Qwen2.5-VL 32B" }
  const bridged = await imageBridge(options, transport)(withPart("file-main"))
  assert.equal(requests.length, 2)
  assert.equal(requests[0].url, "http://127.0.0.1:11434/v1/chat/completions")
  assert.equal(requests[0].body.model, "qwen2.5vl:32b")
  assert.match(bridged[0].parts[1].text, /Description by vision model Qwen2\.5-VL 32B:\nA blue button\.\nFor details this description does not cover, call workflow_image_view with the IMG id of its reference line \(crop takes part of it\)\.$/)
  assert.doesNotMatch(bridged[0].parts[1].text, /workflow_specialist_/)
  const earlier = await imageBridge(options, async () => { throw new Error("no call") })(resumed().map((message, index) => index ? message : { ...message, parts: message.parts.map((part) => part.type === "file" ? { ...part, id: "file-earlier", url: `data:image/png;base64,${Buffer.concat([png, Buffer.from([1])]).toString("base64")}` } : part) }))
  assert.match(earlier[0].parts[1].text, /If it matters now, call workflow_image_view with the IMG id of its reference line \(crop takes part of it\)\.$/)
})

test("an earlier turn's undescribed image never waits for the vision model", async (t) => {
  const directory = await workspace(t)
  const requests = []
  const transport = async (url, init) => {
    requests.push(url)
    return Response.json({ choices: [{ message: { content: "A chart with a blank right half." } }] })
  }
  const notices = []
  const options = { registry: registry(), workspace: directory, textOnly: ["lan/glm"], vision: { specialist: "image-to-text" }, visionName: "Qwen2.5-VL 32B", tool: "workflow_specialist_image_to_text", notify: async (message) => { notices.push(message) } }
  // A resumed session: the image and the tool screenshot predate the newest prompt and were never described.
  const bridged = await imageBridge(options, transport)(resumed())
  assert.equal(requests.length, 0, "no vision call for earlier turns")
  assert.deepEqual(notices, [])
  assert.match(bridged[0].parts[1].text, /^\[Attached image "clipboard", saved at (\.nurel\/attachments\/[0-9a-f]{16}\.png)\]\nThis image is from an earlier turn and was not described automatically\. If it matters now, call workflow_specialist_image_to_text with image_path "\1" and a specific question\.$/)
  assert.match(bridged[1].parts[0].state.output, /^Image read successfully\n\n\[Image returned by read, saved at \.nurel\/attachments\/[0-9a-f]{16}\.png\]\nThis image is from an earlier turn/)
  const saved = bridged[0].parts[1].text.match(/\.nurel\/attachments\/[0-9a-f]{16}\.png/)[0]
  assert.deepEqual(await readFile(path.join(directory, saved)), png, "the image is still saved for the vision tool")
  // The note is frozen: describing the same content later in a new turn does not rewrite the earlier prompt.
  const fresh = withPart("file-new")
  assert.match((await imageBridge(options, transport)(fresh))[0].parts[1].text, /Description by vision model Qwen2\.5-VL 32B:\nA chart with a blank right half\./)
  assert.equal(requests.length, 1)
  assert.deepEqual(await imageBridge(options, transport)(resumed()), bridged)
  // An undescribed earlier image whose content was described before reuses that description.
  const other = resumed()
  other[0].parts[1].id = "file-other"
  other[1].parts[0].id = "tool-other"
  assert.match((await imageBridge(options, transport)(other))[0].parts[1].text, /Description by vision model Qwen2\.5-VL 32B:\nA chart with a blank right half\./)
  assert.equal(requests.length, 1)
})

test("a slow description keeps reporting elapsed time until it finishes", async (t) => {
  const directory = await workspace(t)
  t.mock.timers.enable({ apis: ["setInterval"] })
  const reply = Promise.withResolvers()
  const transport = async () => reply.promise
  const notices = []
  const options = { registry: registry(), workspace: directory, textOnly: ["lan/glm"], vision: { specialist: "image-to-text" }, visionName: "Qwen2.5-VL 32B", tool: "workflow_specialist_image_to_text", notify: async (message) => { notices.push(message) } }
  const messages = withPart("file-slow")
  messages[1].parts[0].state.attachments = []
  const pending = imageBridge(options, transport)(messages)
  while (notices.length === 0) await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(10000)
  t.mock.timers.tick(10000)
  assert.equal(notices.length, 3)
  assert.match(notices[0], /^Describing attached image "clipboard" with Qwen2\.5-VL 32B…$/)
  assert.match(notices[2], /^Describing attached image "clipboard" with Qwen2\.5-VL 32B… \d+ s$/)
  reply.resolve(Response.json({ choices: [{ message: { content: "Done." } }] }))
  assert.match((await pending)[0].parts[1].text, /Description by vision model Qwen2\.5-VL 32B:\nDone\./)
  t.mock.timers.tick(30000)
  assert.equal(notices.length, 3, "progress stops when the description arrives")
})

test("vision-capable models pass through; failures and missing vision models give stable explicit notes", async (t) => {
  const directory = await workspace(t)
  const messages = conversation()
  const failing = async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }) }
  const options = { registry: registry(), workspace: directory, textOnly: ["lan/glm"], vision: { specialist: "image-to-text" }, visionName: "Qwen2.5-VL 32B", tool: "workflow_specialist_image_to_text" }
  assert.equal(await imageBridge({ ...options, textOnly: [] }, failing)(messages), messages)
  const bridge = imageBridge(options, failing)
  const failed = await bridge(messages)
  assert.match(failed[0].parts[1].text, /^\[Attached image "clipboard", saved at (\.nurel\/attachments\/[0-9a-f]{16}\.png)\]\nThe vision model could not describe it: Cannot reach http:\/\/127\.0\.0\.1:11434\/v1\/chat\/completions: ECONNREFUSED\. Call workflow_specialist_image_to_text with image_path "\1" and a specific question to retry, or ask the user what it shows\.$/)
  assert.deepEqual(await bridge(messages), failed, "a session keeps one stable note")
  const without = await imageBridge({ ...options, vision: undefined }, failing)(withPart("file-9"))
  assert.match(without[0].parts[1].text, /saved at \.nurel\/attachments\/[0-9a-f]{16}\.png\]\nNo vision model is configured, so you cannot see this image/)
  const broken = withPart("file-broken")
  broken[0].parts[1].url = "data:image/png;base64,"
  assert.match((await imageBridge(options, failing)(broken))[0].parts[1].text, /could not be prepared for this text-only model: the image data is empty/)
})

test("config enables the bridge for text-only native models and names the vision specialist", () => {
  const data = registry()
  const config = buildConfig(data, "/tmp/registry.json", "/tmp/project")
  const [, options] = config.plugin.find(([url]) => url.endsWith("attachment-plugin.js"))
  assert.deepEqual(options, { registry: "/tmp/registry.json", workspace: "/tmp/project", textOnly: ["lan/glm"], vision: { specialist: "image-to-text", model: "ollama/qwen-vl" } })
  data.providers.lan.models.glm.vision = true
  const visual = buildConfig(data, "/tmp/registry.json", "/tmp/project")
  assert.ok(!visual.plugin.some(([url]) => url.endsWith("attachment-plugin.js")))
  assert.doesNotMatch(visual.agent.nurel.prompt, /cannot see images|reach you as descriptions/)
})

test("the plugin describes images even when the client has no toast endpoint", async (t) => {
  const directory = await workspace(t)
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry())
  const hooks = await attachmentPlugin({ client: {} }, { registry: filename, workspace: directory, textOnly: ["lan/glm"] })
  const output = { messages: conversation() }
  await hooks["experimental.chat.messages.transform"]({}, output)
  assert.match(output.messages[0].parts[1].text, /No vision model is configured/)
  // A coder's Instance (its task worktree) never names the vision helper's tool, which its permissions leave out.
  const data = registry()
  data.providers.ollama.baseURL = "http://127.0.0.1:1/v1"
  await saveRegistry(filename, data)
  const options = { registry: filename, workspace: directory, textOnly: ["lan/glm"], vision: { specialist: "image-to-text" } }
  const coder = { messages: withPart("file-coder") }
  await (await attachmentPlugin({ client: {}, directory: path.join(directory, ".nurel/worktrees/task-1") }, options))["experimental.chat.messages.transform"]({}, coder)
  assert.match(coder.messages[0].parts[1].text, /could not describe it: .*Call workflow_image_view with the IMG id of its reference line \(crop takes part of it\) to retry/)
  const main = { messages: withPart("file-main") }
  await (await attachmentPlugin({ client: {}, directory }, options))["experimental.chat.messages.transform"]({}, main)
  assert.match(main.messages[0].parts[1].text, /Call workflow_specialist_image_to_text with image_path/)
})
