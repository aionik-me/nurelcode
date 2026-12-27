import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"

for (const mode of ["absent", "present", "invalid", "custom", "planned"]) test(`actual broker admission: ${mode} manifest keeps authority without unnecessary asset imports`, async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-asset-broker-")))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  await Promise.all(["home", "tmp", "data", "state", "cache"].map((name) => mkdir(path.join(directory, name))))
  const log = path.join(directory, "imports.txt")
  await promisify(execFile)(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(
    `import { register } from "node:module"; register(${JSON.stringify(new URL("./fixtures/asset-import-log.js", import.meta.url).href)});`,
  )}`, fileURLToPath(new URL("./fixtures/asset-broker-loading.js", import.meta.url)), directory, mode],
  { env: { PATH: process.env.PATH, HOME: path.join(directory, "home"), TMPDIR: path.join(directory, "tmp"),
    XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache"),
    XDG_CONFIG_HOME: path.join(directory, "config"), NURELCODE_BROWSER: path.join(directory, "browser-disabled"),
    NURELCODE_KEY_STORE: "file", NURELCODE_UPDATE_CHECK: "off", TERM: "linux", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    NUREL_TEST_ASSET_IMPORT_LOG: log }, timeout: 20000 })
  const result = JSON.parse(await readFile(path.join(directory, "result.json"), "utf8"))
  assert.deepEqual(result.nativeCalls, [])
  assert.equal(result.fixtureStoppedBeforeSDK, true)
  assert.equal(result.manifest, mode === "absent" ? null : mode === "custom" ? "design/frozen.json" : "assets/assets.json")
  assert.equal(result.hasAssets, mode === "planned")
  if (mode === "planned") {
    assert.deepEqual(result.files, { box: "src/api/box.glb" })
    assert.ok(result.loaded.includes("assets.js"), "selected assets still use the real allocation and validation implementation")
    return
  }
  assert.deepEqual(result.loaded.filter((name) => ["assets.js", "asset-find.js", "asset-use.js", "asset-catalogue.js", "asset-fetch.js", "asset-sync.js", "glb-stats.js"].includes(name)), [],
    "actual task admission without asset IDs must not load allocation, acquisition or model-measurement code")
})
