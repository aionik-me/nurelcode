import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"

// The plugin API a tool is built with is code NurelCode imports: the one installed beside the runtime
// comes before a project's own .opencode/node_modules, which a cloned repository could carry.
test("the plugin API comes from the runtime's own folders before the project's", async (t) => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-plugin-api-")))
  t.after(() => rm(directory, { recursive: true, force: true }))
  // In a process whose home and config folders are this test's: a stand-in API in the runtime's own
  // config folder and another in the project, each saying which it is when it is imported.
  const script = `import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
const { runtimeFolders } = await import(${JSON.stringify(new URL("../src/engine/index.js", import.meta.url).href)})
const standIn = async (folder, name) => {
  const api = path.join(folder, "node_modules", "@opencode-ai", "plugin")
  await mkdir(api, { recursive: true })
  await writeFile(path.join(api, "package.json"), JSON.stringify({ type: "module", exports: { "./tool": { import: "./tool.js" } } }))
  await writeFile(path.join(api, "tool.js"), "export const tool = Object.assign((definition) => ({ ...definition, from: " + JSON.stringify(name) + " }), { schema: {} })\\n")
}
await standIn(runtimeFolders(process.env).config.own, "runtime")
await standIn(path.join(process.argv[1], ".opencode"), "project")
const { pluginTool } = await import(${JSON.stringify(new URL("../src/plugin-api.js", import.meta.url).href)})
const tool = await pluginTool({ directory: process.argv[1] })
process.stdout.write(tool({ description: "x", args: {}, execute: async () => "" }).from ?? "installed")`
  const project = path.join(directory, "project")
  const result = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, project], {
    env: { PATH: process.env.PATH, HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"),
      XDG_STATE_HOME: path.join(directory, "state"), XDG_CACHE_HOME: path.join(directory, "cache") } })
  // A checkout with its runtime installed has the real API beside it, which comes before both stand-ins.
  assert.match(result.stdout, /^(runtime|installed)$/)
})
