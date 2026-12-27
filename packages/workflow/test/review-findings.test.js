import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, writeFile, symlink, readdir, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { spawn } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { imageBridge } from "../src/attachments.js"
import { configureSlots } from "../src/slots.js"
import { slotConflicts, saveRegistry } from "../src/registry.js"
import { backgroundTools } from "../src/background.js"
import { waitForLoading } from "../src/endpoints.js"
import { repetitionDetector, repetitionGuard } from "../src/repetition.js"
import { claimSlots } from "../src/lease.js"
import { replyStream } from "../src/reply-stream.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
const pasted = (url = `data:image/png;base64,${png.toString("base64")}`) => [{ info: { role: "user", model: { providerID: "lan", modelID: "glm" } }, parts: [{ id: "image-1", type: "file", mime: "image/png", filename: "screenshot.png", url }] }]
const successful = async () => Response.json({ choices: [{ message: { content: "A red square." } }] })

async function temporary(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-findings-")))
  removeLast(t, directory)
  return directory
}

function vision(workspace) {
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "text-model"
  registry.providers.ollama.models.vision = { id: "fixture-vision", vision: true }
  Object.assign(registry.specialists["image-to-text"], { enabled: true, model: "ollama/vision" })
  return { registry, workspace, textOnly: ["lan/glm"], vision: { specialist: "image-to-text" }, visionName: "fixture-vision", tool: "workflow_specialist_image_to_text" }
}

function slotted() {
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "fixture-model"
  return configureSlots(registry, "code-review", { slots: "3" })
}

function textStream(text, size = 13) {
  return Array.from({ length: Math.ceil(text.length / size) }, (_, index) => `data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(index * size, index * size + size) } }] })}\n\n`).join("")
}

test("F1: an image's outgoing text is frozen across restarts, vision recovery and file changes", async (t) => {
  const options = vision(await temporary(t))
  const offline = await imageBridge(options, async () => { throw new Error("offline") })(pasted())
  assert.match(offline[0].parts[0].text, /The vision model could not describe it: Cannot reach .*offline.*Call workflow_specialist_image_to_text with image_path/)
  // A restarted bridge with the vision server back online sends the same text for this message.
  assert.deepEqual(await imageBridge(options, successful)(pasted()), offline)
  const directory = await temporary(t)
  const filename = path.join(directory, "screenshot.png")
  await writeFile(filename, png)
  const fileOptions = vision(directory)
  const first = await imageBridge(fileOptions, successful)(pasted(pathToFileURL(filename).href))
  await writeFile(filename, Buffer.concat([png, Buffer.from([1])]))
  assert.deepEqual(await imageBridge(fileOptions, successful)(pasted(pathToFileURL(filename).href)), first)
})

test("F1: simultaneous bridge instances share one vision call per image", async (t) => {
  const options = vision(await temporary(t))
  let calls = 0
  const transport = async () => { calls++; await delay(50); return successful() }
  const [a, b] = await Promise.all([imageBridge(options, transport)(pasted()), imageBridge(options, transport)(pasted())])
  assert.equal(calls, 1)
  assert.deepEqual(a, b)
})

test("F2: an attachments symlink pointing outside the workspace is refused before any bytes are written", async (t) => {
  const directory = await temporary(t)
  const project = path.join(directory, "project")
  const outside = path.join(directory, "outside")
  await mkdir(path.join(project, ".nurel"), { recursive: true })
  await mkdir(outside)
  await symlink(outside, path.join(project, ".nurel", "attachments"))
  const output = await imageBridge(vision(project), successful)(pasted())
  assert.match(output[0].parts[0].text, /could not be prepared for this text-only model: Image path is outside the workspace/)
  assert.deepEqual(await readdir(outside), [])
})

test("F3: slot conflicts are judged by server and slot, not by provider name", async (t) => {
  const mirror = slotted()
  mirror.providers.mirror = structuredClone(mirror.providers.lan)
  mirror.specialists["code-review"].model = "mirror/glm"
  assert.match(slotConflicts(mirror)[0], /code-review would share main slot 0 on 192\.168\.231\.21:8080/)
  await assert.rejects(saveRegistry(path.join(await temporary(t), "registry.json"), mirror), /would share main slot 0/)
  const rooted = slotted()
  rooted.providers.mirror = structuredClone(rooted.providers.lan)
  rooted.providers.mirror.baseURL = "http://192.168.231.21:8080/"
  rooted.specialists["code-review"].model = "mirror/glm"
  assert.match(slotConflicts(rooted)[0], /would share main slot 0/, "a root URL and its /v1 form are the same server")
  const workers = slotted()
  workers.providers.workers = structuredClone(workers.providers.lan)
  workers.providers.workers.baseURL = "http://workers.invalid/v1"
  workers.specialists["code-review"].model = "workers/code-review-slot-1"
  workers.specialists["project-check"] = { kind: "agent", enabled: true, background: true, model: "workers/code-review-slot-1" }
  assert.match(slotConflicts(workers)[0], /code-review and project-check both use slot 1 on workers\.invalid/)
})

test("F4: a timed-out child keeps its slot until its prompt settles or OpenCode reports it idle", async () => {
  const completion = Promise.withResolvers()
  const state = { created: 0, aborts: 0, status: undefined }
  const fixture = backgroundTools({ directory: "/fixture", client: { session: {
    create: async () => ({ data: { id: `child-${++state.created}` } }),
    prompt: () => completion.promise,
    abort: async () => { state.aborts++; return { error: { message: "abort failed" } } },
    status: async () => state.status,
  } } }, { agents: { "code-review": { model: "lan/review", destination: "http://fixture.invalid/v1", slot: 1, timeoutMs: 10 } } })
  const context = { agent: "nurel", sessionID: "parent", abort: new AbortController().signal, metadata() {} }
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review." }, context)
  await delay(35)
  assert.equal(state.aborts, 1)
  await assert.rejects(fixture.before({ tool: "task" }, { args: { subagent_type: "code-review" } }), /already stopping in the background \(task_id: child-1\)/)
  await assert.rejects(fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Again." }, context), /has not confirmed stopping/)
  // OpenCode still reports the child as busy: the slot stays held.
  state.status = { data: { "child-1": { type: "busy" } } }
  await assert.rejects(fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Again." }, context), /has not confirmed stopping/)
  // Once OpenCode reports it idle, admission resumes.
  state.status = { data: {} }
  assert.equal(JSON.parse(await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Again." }, context)).task_id, "child-2")
  completion.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Done." }] } })
})

test("F4: without a status API, only prompt settlement releases a cancelled child's slot", async () => {
  const completion = Promise.withResolvers()
  let created = 0
  const fixture = backgroundTools({ directory: "/fixture", client: { session: {
    create: async () => ({ data: { id: `child-${++created}` } }),
    prompt: () => completion.promise,
    abort: async () => ({}),
  } } }, { agents: { "code-review": { model: "lan/review", destination: "http://fixture.invalid/v1", slot: 1, timeoutMs: 10000 } } })
  const context = { agent: "nurel", sessionID: "parent", abort: new AbortController().signal, metadata() {} }
  await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Review." }, context)
  assert.equal(JSON.parse(await fixture.tools.workflow_agent_cancel.execute({ task_id: "child-1" }, context)).status, "cancelled")
  await assert.rejects(fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Again." }, context), /has not confirmed stopping/)
  completion.resolve({ data: { info: { finish: "stop" }, parts: [{ type: "text", text: "Done." }] } })
  await delay(5)
  assert.equal(JSON.parse(await fixture.tools.workflow_agent_start.execute({ agent: "code-review", prompt: "Again." }, context)).task_id, "child-2")
})

test("F5: only a model-loading 503 makes launch wait", async () => {
  let calls = 0
  const unavailable = async () => { calls++; return Response.json({ error: { message: "backend unavailable", type: "unavailable_error" } }, { status: 503 }) }
  assert.equal(await waitForLoading(slotted(), () => assert.fail("must not wait"), { intervalMs: 1, limitMs: 25, transport: unavailable }), false)
  assert.equal(calls, 1)
})

test("F6: final-answer code, data and diagrams pass while degenerate output still stops", async () => {
  const passes = (text) => {
    const detector = repetitionDetector("text")
    for (let offset = 0; offset < text.length; offset += 13) if (detector(text.slice(offset, offset + 13))) return false
    return true
  }
  assert.ok(passes(`const lookup = [\n${"0, ".repeat(1200)}\n];`), "an unfenced 1200-zero literal")
  assert.ok(passes(`\`\`\`js\nconst zeros = [${"0, ".repeat(20000)}]\n\`\`\``), "a long fenced data literal")
  assert.ok(passes(`\`\`\`\n${"+------+------+\n|      |      |\n".repeat(800)}\`\`\``), "a fenced ASCII diagram")
  assert.ok(passes(Array.from({ length: 3000 }, (_, index) => `${index + 1},user${index % 40},login,success,2026-10-${String(index % 28 + 1).padStart(2, "0")}`).join("\n")), "repeated CSV rows")
  const paragraph = "Wait, I need to reconsider whether the canvas context is created before the element is attached to the document, because that ordering would explain the blank output from the previous attempt, so let me check the initialization sequence in the render module again and compare it with the resize observer callback that schedules the first frame. "
  assert.ok(!passes(paragraph.repeat(90)), "an unfenced paragraph loop in the answer still stops")
  const reasoning = repetitionDetector("reasoning")
  assert.ok(Array.from({ length: 400 }, () => "0, 0, 0, 0, ").some((chunk) => reasoning(chunk)), "reasoning keeps the strict checks")
  const controller = new AbortController()
  const body = textStream(`const lookup = [\n${"0, ".repeat(1200)}\n];`)
  assert.equal(await replyStream(new Response(body, { headers: { "content-type": "text/event-stream" } }), { abort: controller, observers: [repetitionGuard()] }).text(), body)
  assert.equal(controller.signal.aborted, false)
})

test("F7: a launcher that leaves does not erase another live holder's lease", async (t) => {
  const directory = await temporary(t)
  const registry = slotted()
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"])
  t.after(() => other.kill())
  const original = await claimSlots(registry, "/first", { pid: process.pid, directory })
  const second = await claimSlots(registry, "/second", { pid: other.pid, directory })
  assert.ok(second.warnings.length > 0)
  await second.release()
  const third = await claimSlots(registry, "/third", { pid: 2147483001, directory })
  assert.match(third.warnings[0], new RegExp(`pid ${process.pid} \\(/first\\)`))
  await original.release()
  await third.release()
})

test("partner T1 re-review: a new part with already-described content reuses the cached description", async (t) => {
  const options = vision(await temporary(t))
  let calls = 0
  const bridge = imageBridge(options, async () => { calls++; return successful() })
  const first = await bridge(pasted())
  const second = pasted()
  second[0].parts[0].id = "image-2"
  const reused = await bridge(second)
  assert.match(reused[0].parts[0].text, /Description by vision model fixture-vision:\nA red square\./)
  assert.equal(reused[0].parts[0].text, first[0].parts[0].text.replace("image-1", "image-2"))
  assert.equal(calls, 1)
  // A restarted bridge hits the on-disk cache for yet another part.
  const third = pasted()
  third[0].parts[0].id = "image-3"
  assert.match((await imageBridge(options, async () => assert.fail("no new vision call"))(third))[0].parts[0].text, /A red square/)
})

test("partner T1 re-review: a notes folder that escapes the workspace is neither written nor read", async (t) => {
  const directory = await temporary(t)
  const project = path.join(directory, "project")
  const outside = path.join(directory, "outside")
  await mkdir(path.join(project, ".nurel", "attachments"), { recursive: true })
  await mkdir(outside)
  await writeFile(path.join(outside, "image-1.txt"), "INJECTED TEXT FROM OUTSIDE")
  await symlink(outside, path.join(project, ".nurel", "attachments", "notes"))
  const output = await imageBridge({ ...vision(project), vision: undefined }, successful)(pasted())
  assert.match(output[0].parts[0].text, /could not be prepared for this text-only model: Image path is outside the workspace/)
  assert.doesNotMatch(output[0].parts[0].text, /INJECTED/)
  assert.deepEqual(await readdir(outside), ["image-1.txt"])
})

test("partner re-review #24: code fences split across deltas in any way are recognized", () => {
  const stops = (chunks) => { const detector = repetitionDetector("text"); return chunks.some((chunk) => detector(chunk)) }
  const data = Array(2000).fill("0, 0, 0, 0, ")
  for (const [open, close] of [[["```", "js\n"], ["\n```", "\n"]], [["`", "``js\n"], ["\n``", "`\n"]], [["``", "`js\n"], ["\n`", "``\n"]]]) {
    assert.equal(stops([...open, ...data, ...close]), false, `fenced data split as ${JSON.stringify(open)}`)
    assert.equal(stops(["```js\nconst x = 1;\n", ...close, ...Array(100).fill("Let me run.\n")]), true, `a closing fence split as ${JSON.stringify(close)} restores detection`)
  }
  assert.equal(stops(["Use `x` and ``y`` here.\n", ...Array(100).fill("Let me run.\n")]), true, "inline code does not open a fence that would hide a later loop")
})

test("partner re-review #29: a live launcher with an incomplete lease record keeps its lease and is reported", async (t) => {
  const directory = await temporary(t)
  const registry = slotted()
  await mkdir(path.join(directory, "192.168.231.21_8080-slot-0"), { recursive: true })
  await writeFile(path.join(directory, "192.168.231.21_8080-slot-0", `${process.pid}.json`), "")
  const other = await claimSlots(registry, "/second", { pid: 2147483001, directory })
  assert.match(other.warnings[0], new RegExp(`pid ${process.pid} \\(workspace unknown\\)`))
  assert.deepEqual((await readdir(path.join(directory, "192.168.231.21_8080-slot-0"))).sort(), [`${process.pid}.json`, "2147483001.json"].sort())
  await other.release()
})

test("starting an agent that is not set up for background work names the background agents and the fix", async () => {
  const fixture = backgroundTools({ directory: "/fixture", client: { session: {} } },
    { agents: { "code-review": { model: "lan/review", destination: "http://fixture.invalid/v1", timeoutMs: 10 } } })
  const context = { agent: "nurel", sessionID: "parent", abort: new AbortController().signal, metadata() {} }
  await assert.rejects(fixture.tools.workflow_agent_start.execute({ agent: "discover", prompt: "Look around" }, context),
    /discover is not set up for background work\. Background agents: code-review\. .*task tool.*\/agents /)
})
