import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { access, mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { findLaunchers } from "../src/shortcut.js"

// The Windows checkout can be a different release from the Linux installation.
// Use the Linux launcher's own version check and its own runtime pin.
async function verify() {
  const root = path.join(homedir(), "nurelcode")
  const workflow = path.join(root, "packages/workflow")
  const entry = path.join(workflow, "src/entry.js")
  const launchers = await findLaunchers(entry, { searchPath: "" })
  const launcher = launchers.find((item) => path.basename(item.file) === "nurelcode")
  if (!launcher || await realpath(launcher.file) !== launcher.file)
    throw new Error("No managed Linux launcher points to this checkout.")
  const runtime = path.join(root, ".nurel/runtime")
  if (await realpath(entry) !== entry || await realpath(runtime) !== runtime ||
      !(await realpath(launcher.runtime)).startsWith(runtime + path.sep))
    throw new Error("The launcher or private runtime points outside the installed checkout.")
  await access(launcher.file, constants.X_OK)
  await access(launcher.runtime, constants.X_OK)
  if (process.argv[2] === "--check") {
    console.log("Existing installation found. Use -Verify to test the launcher and runtime.")
    return
  }

  // An empty home and registry force a fresh runtime version read. No model
  // credentials, session data or version cache from the user are needed.
  const home = await mkdtemp(path.join(tmpdir(), "nurelcode-wsl-"))
  try {
    const result = await promisify(execFile)(launcher.file, ["version"], {
      cwd: home, timeout: 30000,
      env: { PATH: process.env.PATH, HOME: home, NURELCODE_REGISTRY: path.join(home, "workflow.json") },
    })
    const version = JSON.parse(await readFile(path.join(workflow, "package.json"), "utf8")).version
    const line = result.stdout.trim()
    // The CLI also returns zero for an unreadable runtime or a different pin.
    if (!line.startsWith(`NurelCode ${version} `) || !/ \(runtime \d+\.\d+\.\d+\)$/.test(line))
      throw new Error("The launcher did not report the installed release and matching pinned runtime.")
    console.log(`Verified Linux launcher and private runtime. ${line}`)
    if (process.env.WSL_INTEROP || process.env.WSL_DISTRO_NAME) {
      const { desktop } = await import("../src/desktop.js")
      console.log(await desktop("show", undefined, root).catch(() => "Desktop checks unavailable. Run nurelcode desktop show in WSL."))
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

await verify().catch((error) => {
  const reason = error.code || error.signal ? "Check that the Linux launcher and runtime are installed and executable." : error.message
  console.error(`${reason} For a trusted checkout, run cd ~/nurelcode && ./install inside Linux.`)
  process.exitCode = 1
})
