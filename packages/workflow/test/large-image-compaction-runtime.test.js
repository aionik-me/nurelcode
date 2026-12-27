import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { encodePNG } from "../src/png.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

// A user's session of Blender renders: main read full-size PNGs until its history passed the
// 16 MB a summary frame may capture (as sessions did before reads came at review size), then
// the context filled and the runtime compacted on its own. The summary must go out and the turn
// continue, never refuse; a new read meanwhile comes at review size.
test("installed runtime: a session past 16 MB of full-size read images compacts automatically and continues", { skip: !executable, timeout: 150000 }, (t) =>
  withRuntimeFixture({ name: "large-image-compaction", timeout: 145000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode", "project/renders"])
      await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    const images = await Promise.all([0, 1, 2].map(async (index) => {
      const file = path.join(project, "renders", `view-${index}.png`)
      await writeFile(file, picture(1600, 1200, index + 1, "noise"))
      return file
    }))
    const fresh = path.join(project, "renders", "hero.png")
    await writeFile(fresh, picture(2000, 1500, 7, "render"))
    const check = path.join(project, "check.txt")
    await writeFile(check, "Continue the visual review.\n")
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.main = "lan/visual"
    registry.specialists = {}
    registry.compaction = { auto: true, prune: false, reserved: 104858 }
    registry.providers.lan.baseURL = "http://fixture.invalid/v1"
    registry.providers.lan.models.visual = { id: "large-image-fixture", tools: true, vision: true, context: 524288, contextMode: "manual", output: 4096,
      generation: { reasoningRetention: "all", repetitionGuard: false } }
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    const environment = (phase) => {
      const config = buildConfig(registry, filename, project)
      config.agent.title = { disable: true }
      config.agent.summary = { disable: true }
      // The session was read before reads came at review size: its images are full PNGs.
      if (phase === "build") config.plugin = config.plugin.filter(([url]) => !url.endsWith("/image-read-plugin.js"))
      config.plugin.unshift([new URL("./fixtures/large-image-provider.js", import.meta.url).href, { trace, phase, images, fresh, check }])
      return { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
        XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
    }
    // Their events carry the images too: captured through a file, which a runtime exiting early cannot cut short.
    const built = await run(executable, ["run", "--format", "json", "--agent", "nurel", "Review these renders."], { cwd: project, env: environment("build") },
      { name: "full-size reads", timeout: 60000, stdout: "file" })
    const session = built.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((event) => event.sessionID)?.sessionID
    assert.ok(session)
    const compacted = await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", session, "Continue the review."], { cwd: project, env: environment("compact") },
      { name: "automatic compaction", timeout: 75000, anyExit: true, stdout: "file" })
    const events = compacted.stdout.trim().split("\n").map((line) => JSON.parse(line))
    assert.deepEqual(events.filter((event) => event.type === "error").map((event) => event.error?.data?.message), [], "no refusal")
    assert.equal(compacted.code, 0)
    assert.match(compacted.stdout, /Review continued after compaction\./)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    const reviewed = requests.find((request) => request.phase === "build" && request.step === 2)
    assert.ok(reviewed.images.filter((image) => image.mime === "image/png" && image.width === 1600).reduce((sum, image) => sum + image.length, 0) > 16 * 1024 * 1024,
      "the session's full-size images alone pass the 16 MB capture limit")
    const later = requests.filter((request) => request.phase === "compact")
    assert.deepEqual(later.map((request) => request.summary ? "summary" : request.step), [1, 2, "summary", 3], "one summary, then the turn continues")
    // The summary asks for NurelCode's checkpoint: this runtime's own section template was recognised and replaced.
    assert.match(later.find((request) => request.summary).text, /## Primary request and intent\n[\s\S]*## Critical context\n[\s\S]*Never call a tool/)
    assert.doesNotMatch(later.find((request) => request.summary).text, /<template>/)
    const hero = later.find((request) => request.step === 2).images.filter((image) => image.width !== 1600)
    assert.deepEqual(hero.map((image) => [image.mime, image.width, image.height]), [["image/jpeg", 1238, 929]], "a new read comes at review size")
    assert.match(later.find((request) => request.step === 2).text, /scaled from 2000×1500/)
  }))

// A PNG of width × height pixels: pure noise, which keeps it near its raw size, or a render's
// smooth gradient with a little grain.
function picture(width, height, seed, kind) {
  const data = new Uint8Array(width * height * 3)
  const state = { value: seed }
  for (let index = 0; index < data.length; index++) {
    state.value = (Math.imul(state.value, 1664525) + 1013904223) >>> 0
    data[index] = kind === "noise" ? state.value >>> 24 : (index % (width * 3)) * 200 / (width * 3) + (state.value >>> 28)
  }
  return encodePNG({ width, height, data })
}
