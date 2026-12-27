import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { seedRuntimePlugins } from "../src/runtime-sandbox.js"
import { removeLast } from "./fixtures/remove-last.js"

// Each test starts node on the real plugin to see which modules it loads, which takes a fraction of a
// second of work and many seconds of waiting on a loaded machine: the child has no time budget of its
// own and ends with its test, whose limit only stops a hang.
test("loading team tools leaves asset implementations and GLB readers for the calls that need them", { timeout: 300000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-asset-tool-loading-"))
  removeLast(t, directory)
  const log = path.join(directory, "imports.txt")
  await promisify(execFile)(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(
    `import { register } from "node:module"; register(${JSON.stringify(new URL("./fixtures/asset-import-log.js", import.meta.url).href)});`,
  )}`, "--input-type=module", "-e", `await import(${JSON.stringify(new URL("../src/team-plugin.js", import.meta.url).href)})`],
  { env: { ...process.env, NUREL_TEST_ASSET_IMPORT_LOG: log }, signal: t.signal })
  const loaded = (await readFile(log, "utf8")).trim().split("\n")
  assert.ok(loaded.includes("team-plugin.js"), "the actual plugin was loaded and the observer ran")
  assert.deepEqual(loaded.filter((name) => ["assets.js", "asset-find.js", "asset-use.js", "asset-catalogue.js", "asset-fetch.js", "asset-sync.js", "glb-stats.js"].includes(name)), [],
    "schema registration does not load acquisition or model-measurement code")
  assert.ok(loaded.includes("asset-tools.js"), "the shared schemas and admission helpers are available")
})

for (const planned of [false, true]) test(`a coder's ${planned ? "frozen assets still reach its admission" : "non-3D admission leaves the asset implementation unloaded"}`, { timeout: 300000 }, async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-admission-")))
  removeLast(t, directory)
  await seedRuntimePlugins(directory)
  await Promise.all(["home", "data", "state", "cache", "tmp"].map((name) => mkdir(path.join(directory, name))))
  const log = path.join(directory, "imports.txt")
  await promisify(execFile)(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(
    `import { register } from "node:module"; register(${JSON.stringify(new URL("./fixtures/asset-import-log.js", import.meta.url).href)});`,
  )}`, fileURLToPath(new URL("./fixtures/asset-admission-loading.js", import.meta.url)), directory, planned ? "planned" : "none"],
  { env: { PATH: process.env.PATH, HOME: path.join(directory, "home"), TMPDIR: path.join(directory, "tmp"),
    XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
    XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
    NUREL_TEST_ASSET_IMPORT_LOG: log, NURELCODE_BROWSER: path.join(directory, "browser-disabled"), NURELCODE_KEY_STORE: "file",
    NURELCODE_UPDATE_CHECK: "off", TERM: "linux", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    ...process.env.NUREL_FIXTURE_PS_AUDIT ? { NUREL_FIXTURE_PS_AUDIT: process.env.NUREL_FIXTURE_PS_AUDIT } : {} }, signal: t.signal })
  const result = JSON.parse(await readFile(path.join(directory, "result.json"), "utf8"))
  assert.ok(result.callbacks > 0)
  assert.deepEqual(result.modelCalls, [])
  assert.deepEqual(result.requests, [])
  if (planned) {
    assert.equal(result.assetNotes.length, 1, "the actual hook still returns the frozen target")
    assert.match(result.assetNotes[0], /src\/api\/box\.glb/)
    return
  }
  assert.deepEqual(result.assetNotes, [])
  assert.ok(!result.loaded.includes("assets.js"), "no target should load manifest and allocation code")
  assert.deepEqual(result.loaded.filter((name) => ["asset-find.js", "asset-use.js", "asset-catalogue.js", "asset-fetch.js", "asset-sync.js", "glb-stats.js"].includes(name)), [])
})
