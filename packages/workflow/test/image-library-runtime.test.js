import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { readLibrary } from "../src/image-library.js"
import { fittedSize } from "../src/image-ops.js"
import { encodePNG } from "../src/png.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

// Main, whose model reads images, reads a 2 MB Blender render, reads it again, finds it by a word
// of the caption the vision model wrote for it in the background, and views a crop of it. The
// render reaches the model once, at review size; the repeat and the find are reference lines; the
// crop comes as one small picture; every request stays a small fraction of the render's bytes.
test("installed runtime: an image read twice, found by its caption and viewed as a crop stays small in context", { skip: !executable, timeout: 120000 }, (t) =>
  withRuntimeFixture({ name: "image-library", timeout: 115000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode", "project/renders"])
      await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const render = path.join(project, "renders", "plane.png")
    await writeFile(render, picture(1600, 1100))
    const size = (await readFile(render)).length
    assert.ok(size > 1.5 * 1024 * 1024 && size < 3 * 1024 * 1024, `a render of about 2 MB (${size} bytes)`)
    // The vision model's server: what NurelCode's caption queue asks (main's own model reads images).
    const asked = []
    const server = http.createServer((request, response) => {
      const chunks = []
      request.on("data", (chunk) => chunks.push(chunk))
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString())
        asked.push({ url: request.url, images: body.messages.flatMap((message) => Array.isArray(message.content) ? message.content : []).filter((part) => part.type === "image_url").map((part) => part.image_url.url.slice(0, 30)) })
        response.setHeader("content-type", "application/json")
        response.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "{\"caption\": \"A red biplane render on a grey ground, seen from the front.\", \"tags\": [\"biplane\", \"render\", \"red\"], \"text\": \"\"}" } }] }))
      })
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    t.after(() => server.close())
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.main = "lan/visual"
    registry.specialists = {}
    registry.providers.lan.baseURL = `http://127.0.0.1:${server.address().port}/v1`
    delete registry.providers.lan.contextSource
    registry.providers.lan.models.visual = { id: "library-fixture", tools: true, vision: true, context: 262144, contextMode: "manual", output: 4096,
      generation: { reasoningRetention: "all", repetitionGuard: false } }
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }
    config.agent.summary = { disable: true }
    config.plugin.unshift([new URL("./fixtures/image-library-provider.js", import.meta.url).href, { trace, render, index: path.join(project, ".nurel", "images", "index.jsonl") }])
    const environment = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    const ran = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Check the plane render."], { cwd: project, env: environment },
      { name: "image library session", timeout: 90000, stdout: "file" })
    const events = ran.stdout.trim().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(events.filter((event) => event.type === "error").map((event) => event.error?.data?.message), [])
    assert.match(ran.stdout, /Crop viewed\./)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    assert.equal(requests.length, 5)
    const library = await readLibrary(project)
    assert.equal(library.records.size, 1, "one image, however often it was read")
    const record = [...library.records.values()][0]
    assert.deepEqual([record.sources, record.path, record.width, record.height, record.bytes], [["read"], "renders/plane.png", 1600, 1100, size])
    assert.deepEqual([record.caption.status, record.caption.model, record.caption.tags], ["done", "lan/visual", ["biplane", "render", "red"]])
    assert.ok(record.viewed, "viewing it is recorded")
    assert.equal(asked.length, 1, "the caption is asked once")
    assert.match(asked[0].images[0], /^data:image\/(jpeg|png);base64,/)
    // The first read reaches the model once, at review size; the repeat is a note and its line.
    const review = fittedSize(1600, 1100, { side: 1568, pixels: 1_150_000 })
    assert.deepEqual(requests[1].images.map((image) => [image.mime, image.width, image.height]), [["image/jpeg", review.width, review.height]])
    assert.match(requests[1].text, new RegExp(`\\[${record.id} · read renders/plane\\.png · `))
    assert.equal(requests[2].images.length, 1, "the second read brings no second copy")
    assert.match(requests[2].text, /look at that one instead of reading it again/)
    // The caption reached the lines once written; the find answers with the reference line.
    assert.match(requests[3].text, new RegExp(`\\[${record.id} · read renders/plane\\.png · A red biplane render on a grey ground, seen from the front\\. \\(captioned by lan/visual\\) · 1600×1100\\]`))
    assert.match(requests[3].text, /1 of 1 images for "biplane"/)
    // The crop comes back as one picture: the bottom right quarter, 800×550.
    assert.deepEqual(requests[4].images.map((image) => image.width), [review.width, 800])
    assert.equal(requests[4].images[1].height, 550)
    assert.match(requests[4].text, /crop 0\.5,0\.5,0\.5,0\.5 \(800×550 at 800,550 of 1600×1100\)/)
    // Small throughout: the last request, with both pictures and all the text, is a fraction of
    // what two full-size reads of the render would send.
    const largest = Math.max(...requests.map((request) => request.bytes))
    assert.ok(largest < size * 4 / 3 * 2 / 3, `the largest request is ${largest} bytes; two full-size reads would be ${Math.round(size * 4 / 3 * 2)}`)
    console.log(`render ${size} bytes; requests ${requests.map((request) => request.bytes).join(", ")} bytes`)
  }))

// A render's smooth gradient with a little grain: about 2 MB as a PNG.
function picture(width, height) {
  const data = new Uint8Array(width * height * 3)
  const state = { value: 7 }
  for (let index = 0; index < data.length; index++) {
    state.value = (Math.imul(state.value, 1664525) + 1013904223) >>> 0
    data[index] = (index % (width * 3)) * 200 / (width * 3) + (state.value >>> 30)
  }
  return encodePNG({ width, height, data })
}
