import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { privateEnvironment } from "../src/privacy.js"
import { saveRegistry } from "../src/registry.js"
import { recordVision, setVision, visionIdentity } from "../src/vision.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="

for (const scenario of [{ agent: "nurel", enabled: true }, { agent: "code-review", enabled: true }, { agent: "nurel", enabled: false }, { agent: "nurel", enabled: true, provider: "ollama" }]) {
  test(`installed runtime: detected image input ${scenario.enabled ? "enabled" : "off"} for ${scenario.agent} on ${scenario.provider ?? "llama.cpp"}`, {
    skip: !executable, timeout: 90000,
  }, (t) => withRuntimeFixture({ name: `vision-${scenario.agent}-${scenario.enabled}`, timeout: 90000, signal: t.signal, runtime: executable }, async ({ directory, run }) => {
    for (const folder of ["config", "data/opencode", "state", "cache", "home", "project"])
      await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    await writeFile(path.join(project, "screenshot.png"), Buffer.from(png, "base64"))
    const initial = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    initial.providers.lan.baseURL = "http://native-vision-fixture.invalid/v1"
    initial.providers.lan.models.glm = { id: "native-vision", tools: true, context: 32768, contextMode: "manual", output: 4096 }
    initial.providers.lan.models.worker = { ...initial.providers.lan.models.glm }
    Object.assign(initial.specialists["code-review"], { enabled: true, model: "lan/worker" })
    if (scenario.provider === "ollama") {
      initial.providers.ollama.baseURL = "http://native-ollama-vision-fixture.invalid/v1"
      initial.providers.ollama.models.glm = { ...initial.providers.lan.models.glm }
      initial.providers.ollama.models.worker = { ...initial.providers.lan.models.worker }
      initial.main = "ollama/glm"
      initial.specialists["code-review"].model = "ollama/worker"
    }
    const provider = initial.providers[scenario.provider ?? "lan"]
    const detected = recordVision(initial, [{ model: initial.main, vision: { available: true, source: scenario.provider === "ollama" ? "Ollama /api/show" : "llama.cpp /props", identity: visionIdentity(provider, provider.models.glm) } }])
    const registry = scenario.enabled ? setVision(detected, initial.main, true) : detected
    const filename = path.join(directory, "registry.json")
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    const config = buildConfig(registry, filename, project)
    config.plugin.unshift([new URL("./fixtures/vision-provider.js", import.meta.url).href, { trace, provider: scenario.provider ?? "lan" }])
    const options = {
      cwd: project, env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
        XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
        OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    }
    const first = await run(executable, ["run", "--format", "json", "--agent", scenario.agent, "-f", "screenshot.png", "--", "Read this screenshot"], options, { name: "image", timeout: 30000 })
    const events = first.stdout.trim().split("\n").map((line) => JSON.parse(line))
    const session = events.find((event) => event.sessionID)?.sessionID
    assert.ok(session, "The native image turn must have a session")
    assert.ok(events.some((event) => event.type === "text"), "The native provider must complete")
    await run(executable, ["run", "--format", "json", "--session", session, "--agent", scenario.agent, "--", "Continue using the same screenshot"], options, { name: "follow-up", timeout: 30000 })
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((request) => request.tools)
    assert.equal(requests.length, 2)
    const images = (request) => request.messages.flatMap((message) => Array.isArray(message.content) ? message.content.filter((part) => part.type === "image_url") : [])
    if (scenario.enabled) {
      assert.equal(images(requests[0]).length, 1)
      assert.equal(images(requests[0])[0].image_url.url, `data:image/png;base64,${png}`)
      assert.deepEqual(images(requests[1]), images(requests[0]), "Follow-up must retain the original image unchanged")
      assert.doesNotMatch(JSON.stringify(requests[0].messages), /cannot see images|No vision model is configured/)
    } else {
      assert.deepEqual(images(requests[0]), [])
      assert.deepEqual(images(requests[1]), [])
      assert.match(JSON.stringify(requests[0].messages), /Attached image/)
    }
    assert.doesNotMatch(first.stderr, /failed to load plugin|plugin config hook failed/)
  }))
}
