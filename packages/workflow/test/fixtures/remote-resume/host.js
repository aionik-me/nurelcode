import { execFileSync, spawn } from "node:child_process"
import { mkdir, open, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { saveRegistry } from "../../../src/registry.js"
import { launcherScript } from "../../../src/shortcut.js"

// Readies test/remote-resume-docker.js's container as a machine nurelcode remote reaches over ssh
// (run as root, before sshd): the user node signs in with the test's throwaway key, nurelcode is
// installed for it as setup installs it (~/.local/bin/nurelcode), its registry's one model server is
// this container's fixture (model.js, on loopback), a git project waits in ~/project, and this
// machine's own sidebar choice is "hide", which the Mac's must win over in the UI it attaches.
const home = "/home/node"
const model = 18080
await mkdir(path.join(home, ".ssh"), { recursive: true, mode: 0o700 })
await writeFile(path.join(home, ".ssh", "authorized_keys"), `${process.env.AUTHORIZED_KEY}\n`, { mode: 0o600 })
const registry = JSON.parse(await readFile(new URL("../../../registry.example.json", import.meta.url), "utf8"))
delete registry.providers.openrouter
for (const [name, provider] of Object.entries(registry.providers)) {
  provider.baseURL = name === "lan" ? `http://127.0.0.1:${model}/v1` : "http://127.0.0.1:9/v1"
  delete provider.apiKeyEnv
}
Object.assign(registry.providers.lan.models.glm, { id: "fixture-tui", context: 131072, contextMode: "manual" })
registry.specialists = Object.fromEntries(Object.entries(registry.specialists).filter(([, item]) => !item.model?.startsWith("openrouter/")))
for (const item of Object.values(registry.specialists)) item.enabled = false
const filename = path.join(home, ".config", "nurelcode", "workflow.json")
await mkdir(path.dirname(filename), { recursive: true })
await saveRegistry(filename, registry)
await mkdir(path.join(home, ".local", "bin"), { recursive: true })
await writeFile(path.join(home, ".local", "bin", "nurelcode"), launcherScript({ runtime: "/nurelcode/.nurel/runtime/node_modules/.bin/opencode", registry: filename,
  node: process.execPath, entry: "/nurelcode/packages/workflow/src/entry.js" }), { mode: 0o755 })
const state = path.join(home, ".local", "state", "nurelcode", "runtime", "opencode")
await mkdir(state, { recursive: true })
await writeFile(path.join(state, "kv.json"), JSON.stringify({ sidebar: "hide" }))
const project = path.join(home, "project")
await mkdir(project, { recursive: true })
await writeFile(path.join(project, "notes.txt"), "Remote resume fixture project.\n")
const git = (...args) => execFileSync("git", ["-c", "user.name=Remote Fixture", "-c", "user.email=fixture@remote.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: project, stdio: "inherit" })
git("init", "-q", "-b", "main")
git("add", "notes.txt")
git("commit", "-q", "-m", "Remote resume fixture project")
// Start on a tagged build. The driver fast-forwards the installation while its host serves.
const install = (...args) => git("-C", "/nurelcode", ...args)
install("init", "-q", "-b", "main")
const manifests = ["/nurelcode/package.json", "/nurelcode/packages/workflow/package.json"]
const files = await Promise.all(manifests.map((file) => readFile(file, "utf8")))
for (const [i, file] of manifests.entries()) await writeFile(file, JSON.stringify({ ...JSON.parse(files[i]), version: "0.7.0-beta.0" }))
install("add", "package.json", "bin", "packages")
install("commit", "-qm", "Initial release")
install("tag", "-a", "nurelcode-v0.7.0-beta.0", "-m", "Initial release")
install("switch", "-qc", "updated")
for (const [i, file] of manifests.entries()) await writeFile(file, files[i])
install("commit", "-qam", "Next release")
install("switch", "-q", "main")
execFileSync("chown", ["-R", "node:node", home, "/nurelcode"])
execFileSync("ssh-keygen", ["-A"])
await mkdir("/run/sshd", { recursive: true })
const log = await open("/tmp/model.log", "a")
spawn(process.execPath, [new URL("./model.js", import.meta.url).pathname, String(model)], { detached: true, stdio: ["ignore", log.fd, log.fd], uid: 1000, gid: 1000 }).unref()
await log.close()
