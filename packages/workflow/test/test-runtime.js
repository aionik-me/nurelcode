import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { PRIVATE_RUNTIME, privateBinary } from "../src/runtime.js"

/**
 * The runtime that runtime-backed tests (test/run.js) and the terminal checks (npm run release-check)
 * start, as NURELCODE_TEST_OPENCODE names it to them: the one it names already (empty: none), else the
 * private runtime this checkout's setup installed, else, for a worktree without one, its main
 * checkout's. { binary, modules }, modules being its packages (NURELCODE_TEST_PLUGIN_MODULES) when it
 * is a private runtime, or a named binary installed as a package's (node_modules/.bin/opencode):
 * tests that drive a runtime server load the SDK of the runtime they start from there. Undefined
 * without one.
 */
export function testRuntime(env = process.env) {
  if (env.NURELCODE_TEST_OPENCODE !== undefined) {
    const modules = path.dirname(path.dirname(env.NURELCODE_TEST_OPENCODE))
    const installed = path.basename(path.dirname(env.NURELCODE_TEST_OPENCODE)) === ".bin" && path.basename(modules) === "node_modules" && existsSync(modules)
    return { binary: env.NURELCODE_TEST_OPENCODE, ...installed ? { modules } : {} }
  }
  const common = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8" })
  const folder = [PRIVATE_RUNTIME, ...common.status === 0 ? [path.join(path.dirname(common.stdout.trim()), ".nurel", "runtime")] : []]
    .find((folder) => existsSync(privateBinary(folder)))
  return folder && { binary: privateBinary(folder), modules: path.join(folder, "node_modules") }
}

// The byte checks must examine the same installation the runner selected. The
// npm entry point can be a launcher script, so read its package binary directly.
export function runtimeBytes() {
  const runtime = testRuntime()
  return runtime?.modules ? path.join(runtime.modules, "opencode-ai", "bin", "opencode.exe") : runtime?.binary
}
