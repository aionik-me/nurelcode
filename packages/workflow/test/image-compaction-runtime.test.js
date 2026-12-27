import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { createHash } from "node:crypto"
import { buildConfig } from "../src/config.js"
import { imageFile, readLibrary } from "../src/image-library.js"
import { reviewBytes } from "../src/image-ops.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

// A valid one-pixel PNG with a large ancillary text chunk: transport bytes are
// not visual tokens. No image conversion, browser, socket or inference is used.
function largePNG() {
  const original = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64")
  const data = Buffer.from("Comment\0" + "m".repeat(5_000_000))
  const type = Buffer.from("tEXt")
  let crc = 0xffffffff
  for (const byte of Buffer.concat([type, data])) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
  }
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
  return Buffer.concat([original.subarray(0, -12), length, type, data, checksum, original.subarray(-12)])
}

for (const scenario of [{ provider: "lan" }, { provider: "ollama" }, { provider: "lan", auto: true }, { provider: "lan", auto: true, firstToolImage: true }]) test(`installed runtime: ${scenario.provider} ${scenario.firstToolImage ? "first tool image" : "image history"} compacts ${scenario.auto ? "automatically" : "after restart"} using measured input, keeping original image bytes`, {
  skip: !executable, timeout: 90000,
}, (t) => withRuntimeFixture({ name: `image-compaction-${scenario.provider}${scenario.auto ? "-auto" : ""}`, timeout: 85000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
  const provider = scenario.provider
  for (const folder of ["config", "data", "state", "cache", "home", "project/.opencode"])
    await mkdir(path.join(directory, folder), { recursive: true })
  await seedRuntimePlugins(directory)
  const project = path.join(directory, "project")
  const image = scenario.firstToolImage ? Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64") : largePNG()
  await writeFile(path.join(project, "screenshot.png"), image)
  await writeFile(path.join(project, "check.txt"), "Continue the visual check after compaction.\n")
  const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
  registry.main = `${provider}/visual`
  registry.specialists = {}
  registry.compaction = { auto: scenario.auto ?? false, prune: false, ...(scenario.auto ? { reserved: 104858 } : {}) }
  registry.providers[provider].baseURL = "http://fixture.invalid/v1"
  registry.providers[provider].models.visual = { id: "image-summary-fixture", tools: true, vision: true, context: 524288, contextMode: "manual", output: 4096,
    generation: { reasoningRetention: "all", repetitionGuard: false } }
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const trace = path.join(directory, "requests.jsonl")
  const environment = (compact) => {
    const config = buildConfig(registry, filename, project)
    config.agent.title = { disable: true }
    config.agent.summary = { disable: true }
    config.plugin.unshift([new URL("./fixtures/summary-cache-provider.js", import.meta.url).href, { trace, compact, provider, auto: scenario.auto,
      autoFile: path.join(project, scenario.firstToolImage ? "screenshot.png" : "check.txt"), inputTokens: 400000,
      ...(provider === "lan" ? { timings: { prompt_n: 1000, cache_n: 399000 } } : {}) }])
    return { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
  }
  const first = await run(executable, ["run", "--format", "json", "--agent", "nurel", ...(scenario.firstToolImage ? [] : ["-f", "screenshot.png"]), "--", "Review this screenshot."], { cwd: project, env: environment(false) }, { name: "normal image", timeout: 30000 })
  const session = first.stdout.trim().split("\n").map((line) => JSON.parse(line)).find((event) => event.sessionID)?.sessionID
  assert.ok(session)
  const prefixFolder = path.join(project, ".nurel/summary-prefixes")
  const records = await readdir(prefixFolder)
  const saved = JSON.parse(await readFile(path.join(prefixFolder, records[0]), "utf8"))
  if (!scenario.auto) assert.equal(saved.entry.imageBudget?.tokens, 400000)
  assert.ok((await readFile(path.join(prefixFolder, records[0]), "utf8")).length < 200000)
  const compacted = scenario.auto ? first : await run(executable, ["run", "--format", "json", "--agent", "nurel", "--session", session, "Compact this session."], { cwd: project, env: environment(true) }, { name: "compact after restart", timeout: 30000 })
  const events = compacted.stdout.trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(events.find((event) => event.type === "error"), undefined, compacted.stdout)
  const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.equal(requests.length, scenario.auto ? 3 : 2, "The visual summary must reach the SDK exactly once and continue without a compaction loop")
  const images = requests[1].messages.flatMap((message) => Array.isArray(message.content) ? message.content.filter((part) => part.type === "image_url") : [])
  assert.equal(images.length, 1)
  // A model that reads images gets a large PNG at review size (src/image-library-plugin.js), the same
  // bytes in the summary as before it; the image library keeps the original bytes.
  const shown = await reviewBytes(image, "image/png")
  assert.equal(images[0].image_url.url, `data:${shown.mime};base64,${shown.bytes.toString("base64")}`)
  const library = await readLibrary(project)
  assert.ok((await readFile(imageFile(library, library.records.get(createHash("sha256").update(image).digest("hex"))))).equals(image))
  const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
  assert.equal(hash(requests[1].messages.slice(0, requests[0].messages.length)), hash(requests[0].messages), "Every original prefix byte must match")
  assert.equal(hash(requests[1].tools), hash(requests[0].tools))
  if (scenario.auto) assert.match(compacted.stdout, /Visual history compacted once; review completed/)
  assert.doesNotMatch(compacted.stderr, /failed to load plugin|plugin config hook failed/)
}))
