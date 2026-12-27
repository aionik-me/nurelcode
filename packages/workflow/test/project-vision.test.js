import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { describeFrames } from "../src/app-shot.js"
import { loadRegistry, saveRegistry, updateRegistry } from "../src/registry.js"
import { PNG } from "./fixtures/connect-media.js"
import { removeLast } from "./fixtures/remove-last.js"

for (const backing of ["helper", "main"]) test(`frame descriptions use the project's ${backing} image reader`, async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-project-vision-reader-")))
  removeLast(t, root)
  const [a, b] = ["a", "b"].map((name) => path.join(root, name))
  await Promise.all([a, b].map((folder) => mkdir(folder)))
  const picture = path.join(a, "fixture.png")
  await Promise.all([a, b].map((folder) => writeFile(path.join(folder, "fixture.png"), PNG)))
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    assert.equal(request.url, "/v1/chat/completions")
    const body = JSON.parse(Buffer.concat(chunks))
    requests.push(body.model)
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: `Read by ${body.model}` }, finish_reason: "stop" }] }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  const filename = path.join(root, "workflow.json")
  await saveRegistry(filename, { version: 1, main: "fixture/text", providers: { fixture: {
    kind: "openai-compatible", baseURL: `http://127.0.0.1:${server.address().port}/v1`, models: {
      text: { id: "fixture-text", tools: true }, eyes: { id: "fixture-default-eyes", tools: true, vision: true },
      own: { id: "fixture-project-eyes", tools: true, vision: true },
    },
  } }, specialists: backing === "helper" ? { reader: { kind: "vision", enabled: true, model: "fixture/eyes", description: "Reads fixture pictures" } } : {} })
  await updateRegistry(filename, (registry) => backing === "helper"
    ? { ...registry, specialists: { ...registry.specialists, reader: { ...registry.specialists.reader, model: "fixture/own" } } }
    : { ...registry, main: "fixture/own" }, { workspace: a })
  const before = await loadRegistry(filename).then(JSON.stringify)
  assert.equal(await describeFrames({ workspace: a, registry: filename, files: [picture], question: "Private fixture picture", unseen: "unseen" }), "Read by fixture-project-eyes")
  assert.equal(await describeFrames({ workspace: b, registry: filename, files: [path.join(b, "fixture.png")], question: "Private fixture picture", unseen: "unseen" }),
    backing === "helper" ? "Read by fixture-default-eyes" : "unseen")
  assert.deepEqual(requests, backing === "helper" ? ["fixture-project-eyes", "fixture-default-eyes"] : ["fixture-project-eyes"])
  assert.equal(await loadRegistry(filename).then(JSON.stringify), before, "describing pictures never persists a per-request model choice")
})
