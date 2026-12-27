import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { RUNTIME } from "../src/engine/index.js"
import { launcherScript } from "../src/shortcut.js"
import { removeLast } from "./fixtures/remove-last.js"

const run = promisify(execFile)
const root = fileURLToPath(new URL("../../../", import.meta.url))

test("Windows bootstrap selects the requested WSL 2 distribution and propagates setup failures", async (t) => {
  // Never target a real Windows directory or invoke a real distro installation.
  if (process.platform === "win32") return t.skip("The WSL fixture uses a POSIX executable")
  const home = await mkdtemp(path.join(tmpdir(), "windows setup "))
  removeLast(t, home)
  await mkdir(path.join(home, "System32"))
  await writeFile(path.join(home, "System32", "wsl.exe"), `#!/bin/sh
if [ "$1" = "--list" ]; then printf '%s\\n' "$ROWS"; exit 0; fi
printf '%s\\n' "$@" >"$LOG"
exit "$RESPONSE"
`, { mode: 0o755 })
  const rows = "* Ubuntu       Stopped    2\n  Test Lab     En cours   2\n  Legacy       Running    1\n  docker-desktop     Running   2"
  const log = path.join(home, "arguments")
  async function invoke(args, response = 0) {
    await rm(log, { force: true })
    await run("pwsh", ["-NoProfile", "-NonInteractive", "-File", "install.ps1", ...args], {
      cwd: root, timeout: 45000,
      env: { ...process.env, SystemRoot: home, ROWS: rows, LOG: log, RESPONSE: String(response), POWERSHELL_TELEMETRY_OPTOUT: "1" },
    })
    return (await readFile(log, "utf8")).trim().split("\n")
  }
  const check = await invoke(["-Check"]).catch((error) => {
    if (error.code !== "ENOENT" || error.syscall !== "spawn pwsh") throw error
  })
  if (!check) return t.skip("Install PowerShell Core to exercise the Windows bootstrap")
  assert.deepEqual(check, ["--distribution", "Ubuntu", "--cd", path.resolve(root), "--exec", "/bin/sh", "./bin/install-wsl", "--check"])
  assert.deepEqual(await invoke(["-SetupAudio"]), [...check.slice(0, -2), "./packages/workflow/src/voice/setup-wsl.sh"])
  assert.deepEqual(await invoke(["-Verify"]), [...check.slice(0, -1), "--verify"])
  assert.deepEqual(await invoke(["-Distribution", "Test Lab", "-SkipProbe"]), ["--distribution", "Test Lab", ...check.slice(2, -1), "--skip-probe"])
  for (const name of ["Legacy", "Unknown", "docker-desktop"]) {
    await assert.rejects(invoke(["-Distribution", name]), { code: 1 })
    await assert.rejects(readFile(log), { code: "ENOENT" })
  }
  await assert.rejects(invoke(["-Check"], 1), /WSL setup stopped/)
  await assert.rejects(invoke(["-Verify"], 1), /WSL verification failed/)
  assert.deepEqual(await invoke(["-InstallWSL"]), ["--install", "--distribution", "Ubuntu", "--no-launch"])
})

test("WSL checks reject ambiguous sources and destinations without replacing them", async (t) => {
  if (process.platform !== "linux" || !process.getuid()) return t.skip("Requires a regular Linux user")
  const home = await mkdtemp(path.join(tmpdir(), "windows checks "))
  removeLast(t, home)
  const dest = path.join(home, "nurelcode")
  const check = (option) => run("/bin/sh", [path.join(root, "bin/install-wsl"), option], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH }, timeout: 10000,
  })
  await assert.rejects(check("--verify"), /No installation/)
  await writeFile(path.join(home, ".git"), "gitdir: elsewhere")
  await assert.rejects(check("--check"), /Linked or redirected/)
  await symlink("missing", dest)
  await assert.rejects(check("--check"), /regular NurelCode checkout/)
  await rm(dest)
  await writeFile(dest, "keep")
  await assert.rejects(check("--verify"), /regular NurelCode checkout/)
  assert.equal(await readFile(dest, "utf8"), "keep")
})

test("WSL verification launches with an isolated registry and refuses a missing or mismatched runtime", async (t) => {
  if (process.platform !== "linux" || !process.getuid()) return t.skip("Requires a regular Linux user")
  const home = await mkdtemp(path.join(tmpdir(), "wsl home "))
  removeLast(t, home)
  const dest = path.join(home, "nurelcode")
  const workflow = path.join(dest, "packages/workflow")
  const entry = path.join(workflow, "src/entry.js")
  const registry = path.join(dest, ".nurel/workflow.json")
  const runtime = path.join(dest, ".nurel/runtime/bin/runtime")
  const launcher = path.join(home, "bin/nurelcode")
  for (const folder of [path.join(dest, ".git"), path.dirname(entry), path.dirname(runtime), path.dirname(launcher)])
    await mkdir(folder, { recursive: true })
  await writeFile(path.join(dest, "install"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
  await writeFile(path.join(workflow, "package.json"), await readFile(new URL("../package.json", import.meta.url)))
  await writeFile(entry, `import ${JSON.stringify(new URL("../src/entry.js", import.meta.url).href)}\n`)
  await writeFile(launcher, launcherScript({ entry, node: process.execPath, registry, runtime }), { mode: 0o755 })
  const invoke = (option) => run("/bin/sh", ["./bin/install-wsl", option], {
    cwd: root, timeout: 45000, env: { HOME: home, PATH: process.env.PATH, NURELCODE_RUNTIME: "/missing" },
  })
  await assert.rejects(invoke("--check"), /installed and executable/)
  await writeFile(runtime, "#!/bin/sh\necho 0.0.1\n", { mode: 0o755 })
  await assert.rejects(invoke("--verify"), /matching pinned runtime/)
  await writeFile(runtime, `#!/bin/sh\necho ${RUNTIME.version}\n`)
  assert.match((await invoke("--check")).stdout, /Existing installation/)
  assert.match((await invoke("--verify")).stdout, /Verified Linux launcher/)
  assert.deepEqual(await readdir(path.dirname(registry)), ["runtime"])
})
