import { createRequire } from "node:module"
import { access, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { RUNTIME, runtimeFolders, toolExecution } from "./engine/index.js"
import { ownExecution } from "./tool-executions.js"

// The plugin API's tool() each project folder resolved to: every plugin of every Instance asks for
// it (fifteen a project), and the answer only changes with a new runtime install, so it is looked up
// once a folder. A lookup that failed is dropped, so the next asks again.
const found = new Map()

// Server plugins that define tools need @opencode-ai/plugin's tool() helper.
export async function pluginTool(input) {
  if (!found.has(input.directory)) found.set(input.directory, (async () => {
    // Use the plugin API installed by the runtime, without adding monorepo dependencies: first the one
    // beside the runtime running this plugin (its binary sits in the node_modules it was installed
    // into), so a checkout without a private runtime, started on another one, still gets its tools. The
    // project's own .opencode comes last: a cloned repository's node_modules is code no one vetted.
    const folders = runtimeFolders({ HOME: homedir(), ...process.env })
    const candidates = [
      process.execPath,
      import.meta.url,
      new URL("../../../.nurel/runtime/package.json", import.meta.url).href,
      path.join(homedir(), ".opencode", "package.json"),
      ...[folders.config.own, folders.cache.shared, folders.config.shared].map((folder) => path.join(folder, "package.json")),
      path.join(input.directory, RUNTIME.projectFolder, "package.json"),
    ]
    // The package exports only an import condition, so require.resolve(tool)
    // fails despite an installed package. Resolve its declared import entry.
    const packages = [...new Set(candidates.flatMap((base) => createRequire(base).resolve.paths("@opencode-ai/plugin") ?? []))]
      .map((directory) => path.join(directory, "@opencode-ai/plugin/package.json"))
    const entries = await Promise.all(packages.map(async (filename) => {
      const manifest = await readFile(filename, "utf8").then(JSON.parse).catch(() => undefined)
      const entry = manifest?.exports?.["./tool"]?.import
      if (typeof entry !== "string") return
      const filenameEntry = path.resolve(path.dirname(filename), entry)
      return await access(filenameEntry).then(() => filenameEntry, () => undefined)
    }))
    const module = entries.find(Boolean)
    if (!module) throw new Error("Workflow tools require the plugin API installed with the runtime. Re-run ./setup.sh or check the runtime installation.")
    return (await import(pathToFileURL(module).href)).tool
  })().catch((error) => {
    found.delete(input.directory)
    throw error
  }))
  const tool = await found.get(input.directory)
  // A NurelCode tool the merge gate claimed releases its claim when its own execute settles. Its
  // error reaches the model as internalProblem leaves it.
  return Object.assign((definition) => tool({ ...definition, execute: toolExecution(input, (args, context) => Promise.resolve().then(() => ownExecution(args, () => definition.execute(args, context)))
    .catch((error) => { throw internalProblem(error, context?.agent) })) }), { schema: tool.schema })
}

// Errors that report NurelCode's own records or checkouts out of order, never something the calling
// model did: a model that reads one bare retries it, or tries to repair harness state by hand.
const INTERNAL = /^(?:Damaged |Review candidate parent differs from the effective task base|(?:Infrastructure-ended|Failed|Timed-out) round must finish|Task branch no longer descends from its base|Task (?:git repository|checked-out branch) identity changed|Exact review already has a different immutable verdict|Review request lacks its exact admitted preflight|[\w -]+ differs from its admitted (?:execution|input|task input))/

/**
 * A tool's error as the model that called it reads it: one of NurelCode's internal-state errors
 * (INTERNAL) wrapped once, saying it is not the model's doing and what to do instead; any other error as
 * it was. agent: the calling agent; main ("nurel") checks its tasks, any other agent tells main.
 */
export function internalProblem(error, agent) {
  if (!(error instanceof Error) || !INTERNAL.test(error.message)) return error
  const next = agent === "nurel" ? "call workflow_task_status or report to the user" : "tell the coordinator with workflow_message, or say so in your final reply"
  return Object.assign(new Error(`NurelCode internal state problem: ${error.message.replace(/\.$/, "")}. Not your fault; ${next}. Do not retry.`), { cause: error })
}
