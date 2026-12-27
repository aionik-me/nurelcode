import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { privateEnvironment } from "../src/privacy.js"
import { loadRegistry, saveRegistry } from "../src/registry.js"
import { RUNTIME } from "../src/engine/index.js"
import { withRuntimeFixture } from "./fixtures/runtime-process.js"

// Six runs of the real CLI, each a cold start of its modules: seconds of waiting each on a loaded
// machine, though none does any slow work. So no run has a time budget of its own (Infinity: the
// fixture's), and the test's limit only stops a hang.
test("real CLI launch records detected-but-off vision; doctor stays read-only and on updates every slot", { timeout: 300000 },
  (t) => withRuntimeFixture({ name: "vision-launch-metadata", timeout: 300000, signal: t.signal }, async ({ directory, run }) => {
    for (const folder of ["config", "data", "state", "cache", "home", "project"])
      await mkdir(path.join(directory, folder), { recursive: true })
    const registry = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
    registry.providers.lan.baseURL = "http://vision-launch-fixture.invalid/v1"
    registry.providers.lan.parallelSlots = 3
    registry.providers.lan.models.glm = { id: "vision-launch", tools: true, context: 524288, contextMode: "manual", outputMode: "server", slot: 0 }
    registry.providers.lan.models.worker = { ...registry.providers.lan.models.glm, slot: 1 }
    Object.assign(registry.specialists["code-review"], { enabled: true, model: "lan/worker" })
    const filename = path.join(directory, "workflow.json")
    await saveRegistry(filename, registry)
    const trace = path.join(directory, "requests.jsonl")
    const captured = path.join(directory, "captured-config.json")
    const executable = path.join(directory, "recorder.cjs")
    await writeFile(executable, `#!${process.execPath}\nif (process.argv.includes("--version")) { console.log("${RUNTIME.version}"); process.exit(0) }\nrequire("node:fs").writeFileSync(process.env.NUREL_TEST_CAPTURE_CONFIG, process.env.OPENCODE_CONFIG_CONTENT)\n`, { mode: 0o700 })
    const env = { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
      NUREL_TEST_METADATA_TRACE: trace, NUREL_TEST_CAPTURE_CONFIG: captured }
    const args = ["--import", new URL("./fixtures/vision-metadata-fetch.js", import.meta.url).pathname, new URL("../src/cli.js", import.meta.url).pathname]
    const launch = ["run", "--registry", filename, "--workspace", path.join(directory, "project"), "--opencode", executable, "--no-status"]
    const first = await run(process.execPath, [...args, ...launch], { cwd: directory, env }, { name: "launch", timeout: Infinity })
    assert.match(first.stderr, /image input \(not in use\)/)
    const detected = await loadRegistry(filename)
    assert.equal(detected.providers.lan.models.glm.visionDetected?.available, true)
    assert.equal(detected.providers.lan.models.worker.visionDetected?.available, true)
    assert.equal(detected.providers.lan.models.glm.vision, undefined)
    assert.equal(JSON.parse(await readFile(captured, "utf8")).provider.lan.models.glm.attachment, false)
    const before = await readFile(filename, "utf8")
    const diagnosis = await run(process.execPath, [...args, "doctor", "--registry", filename, "--opencode", executable], { cwd: directory, env: { ...env, NUREL_TEST_VISION: "false" } }, { name: "doctor", timeout: Infinity })
    assert.equal(JSON.parse(diagnosis.stdout)[0].vision.available, false)
    assert.equal(await readFile(filename, "utf8"), before, "Doctor cannot change saved image settings or evidence")
    await run(process.execPath, [...args, "model", "vision", "lan/glm", "on", "--registry", filename], { cwd: directory, env }, { name: "enable", timeout: Infinity })
    await run(process.execPath, [...args, ...launch], { cwd: directory, env }, { name: "enabled launch", timeout: Infinity })
    const config = JSON.parse(await readFile(captured, "utf8"))
    assert.equal(config.provider.lan.models.glm.attachment, true)
    assert.equal(config.provider.lan.models.worker.attachment, true)
    const requests = (await readFile(trace, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    assert.ok(requests.every((item) => item.method === "GET"), "Detection must not infer or load models")
    await run(process.execPath, [...args, "model", "vision", "lan/glm", "off", "--registry", filename], { cwd: directory, env }, { name: "disable", timeout: Infinity })
    const declined = await run(process.execPath, [...args, ...launch], { cwd: directory, env }, { name: "declined launch", timeout: Infinity })
    assert.doesNotMatch(declined.stderr, /image input \(not in use\)/, "an explicit off is a decision, not a missed capability")
  }))
