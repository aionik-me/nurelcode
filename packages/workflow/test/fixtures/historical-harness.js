import { access, realpath } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"

// Upgrade tests need the old product to produce its state. Loading today's plugins into a retired
// runtime would quietly turn the migration test into a compatibility test of an unsupported host.
export async function historicalHarness(directory, version) {
  if (!directory) throw new Error(`Set NURELCODE_TEST_LEGACY_WORKFLOW to the packages/workflow folder of a frozen harness that pins runtime ${version}.`)
  const root = await realpath(directory)
  const adapters = await Promise.all(["src/runtime-adapter.js", "src/engine/index.js"].map(async (name) => {
    const file = path.join(root, name)
    return await access(file).then(() => file, () => undefined)
  }))
  const adapter = adapters.find(Boolean)
  if (!adapter) throw new Error(`No runtime adapter in historical harness ${root}`)
  const backend = await import(pathToFileURL(adapter).href)
  if (backend.RUNTIME?.version !== version) throw new Error(`Historical harness pins ${backend.RUNTIME?.version ?? "no runtime"}, not ${version}`)
  const modules = await Promise.all(["config.js", "privacy.js"].map((name) => import(pathToFileURL(path.join(root, "src", name)).href)))
  if (typeof modules[0].buildConfig !== "function" || typeof modules[1].privateEnvironment !== "function") throw new Error("Historical harness has no launch configuration API")
  return { buildConfig: modules[0].buildConfig, privateEnvironment: modules[1].privateEnvironment, capabilities: backend.CAPABILITIES }
}
