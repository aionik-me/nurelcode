import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, writeFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { CAPABILITIES, RUNTIME, engineGeneration, freshRuntimeProfile, runtimePackages, useRuntime } from "../src/engine/index.js"
import probePlugin from "../src/runtime-probe/probe-plugin.js"
import { sessionEvents } from "./fixtures/session-events.js"
import { removeLast } from "./fixtures/remove-last.js"

test("a version selects its backend generation, keeping future majors distinct and falling back only when unreadable", () => {
  for (const [version, generation] of [["1.19.4", 1], ["v1.19.7-next.2\n", 1], ["opencode v2.1.3", 2], ["3.0.0", 3], [undefined, 1], ["unreadable", 1]])
    assert.equal(engineGeneration(version), generation, String(version))
  assert.equal(engineGeneration(undefined, 2), 2)
  assert.equal(runtimePackages("1.19.4").package, RUNTIME.package)
  assert.notEqual(runtimePackages("2.1.3").package, RUNTIME.package, "candidate package selection uses the generation")
})

test("the facades retain every generation export and its identity, including mutable profile state", async () => {
  // The facade's own, the same for every generation: which generation runs, and the error every adapter throws.
  const neutral = ["engineGeneration", "EngineError"]
  for (const [facade, implementation] of [["index", "server"], ["ui", "tui"]]) {
    const publicAPI = await import(`../src/engine/${facade}.js`)
    const backend = await import(`../src/engine/v1/${implementation}.js`)
    for (const [name, value] of Object.entries(backend)) assert.equal(publicAPI[name], value, `${facade}.${name}`)
    assert.deepEqual(Object.keys(publicAPI).filter((name) => !neutral.includes(name)), Object.keys(backend))
  }
})

test("the startup probe still loads an independent adapter after a facade is cached", async (t) => {
  t.after(() => useRuntime(undefined))
  useRuntime("1.20.0")
  assert.deepEqual(await freshRuntimeProfile(), { profile: "1.19", version: undefined })
  assert.equal(CAPABILITIES.version, "1.20.0", "the probe leaves the active adapter's state alone")
})

test("the verifier's real probe init records fresh startup selection through the cached facade", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-engine-probe-"))
  removeLast(t, folder)
  t.after(() => useRuntime(undefined))
  useRuntime("1.20.0")
  const trace = path.join(folder, "probe.jsonl")
  const hooks = await probePlugin({ directory: folder, client: sessionEvents(folder).client }, { trace })
  try {
    const init = (await readFile(trace, "utf8")).trim().split("\n").map(JSON.parse).find((entry) => entry.type === "init")
    assert.deepEqual(init.told, { profile: "1.19", version: "1.20.0" })
    assert.deepEqual(init.asked, { profile: "1.19" }, "Node has no runtime version: the fresh implementation chooses the pin")
  } finally { await hooks.dispose() }
})

test("default plugin discovery resolves the checkout from the moved implementation", async (t) => {
  // Discovery reports real paths (macOS keeps temporary folders behind /var).
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-engine-layout-")))
  removeLast(t, folder)
  const checkout = path.join(folder, "checkout")
  await cp(fileURLToPath(new URL("../src/", import.meta.url)), path.join(checkout, "packages/workflow/src"), { recursive: true })
  await writeFile(path.join(checkout, "package.json"), JSON.stringify({ type: "module" }))
  const modules = path.join(checkout, ".nurel/runtime/node_modules")
  await mkdir(path.join(modules, RUNTIME.pluginPackage), { recursive: true })
  await writeFile(path.join(modules, RUNTIME.pluginPackage, "package.json"), JSON.stringify({ version: RUNTIME.version }))
  await mkdir(path.join(folder, "home"))
  const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e",
    `const api = await import(${JSON.stringify(pathToFileURL(path.join(checkout, "packages/workflow/src/engine/index.js")).href)}); console.log(JSON.stringify(await api.pluginModules() ?? null))`],
  { env: { PATH: process.env.PATH, HOME: path.join(folder, "home") }, timeout: 10000 })
  assert.equal(JSON.parse(result.stdout), modules, "the checkout's pinned package is found without any installed user package")
})
