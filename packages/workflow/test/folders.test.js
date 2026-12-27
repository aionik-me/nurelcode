import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { nurelFolders, rendezvousFolder, xdgFolders } from "../src/folders.js"
import { hostFiles } from "../src/host.js"
import { companionDirectory } from "../src/companion.js"
import { COMPANION_FOLDER_SCRIPT } from "../src/companion-ssh.js"
import { DIAGNOSIS } from "../src/ssh-session.js"
import { removeLast } from "./fixtures/remove-last.js"

// One resolver (src/folders.js) decides every folder: NurelCode's own follow the XDG variables that
// name absolute folders, and the rendezvous folder, where processes started with other environments
// meet, is the home's whatever they say.

async function scratch(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-folders-")))
  removeLast(t, root)
  return root
}

test("NurelCode's folders are each XDG variable that names an absolute folder, else its default under the home: an empty or a relative one is ignored", () => {
  const home = { HOME: "/home/ada" }
  const defaults = { state: "/home/ada/.local/state/nurelcode", config: "/home/ada/.config/nurelcode", data: "/home/ada/.local/share/nurelcode", cache: "/home/ada/.cache/nurelcode" }
  assert.deepEqual(nurelFolders(home), defaults)
  assert.deepEqual(nurelFolders({ ...home, XDG_STATE_HOME: "", XDG_CONFIG_HOME: "", XDG_DATA_HOME: "", XDG_CACHE_HOME: "" }), defaults, "empty ones")
  assert.deepEqual(nurelFolders({ ...home, XDG_STATE_HOME: "state", XDG_CONFIG_HOME: "./config", XDG_DATA_HOME: "../data", XDG_CACHE_HOME: "cache" }), defaults, "relative ones")
  assert.deepEqual(nurelFolders({ ...home, XDG_STATE_HOME: "/x/state", XDG_CONFIG_HOME: "/x/config", XDG_DATA_HOME: "/x/data", XDG_CACHE_HOME: "/x/cache" }),
    { state: "/x/state/nurelcode", config: "/x/config/nurelcode", data: "/x/data/nurelcode", cache: "/x/cache/nurelcode" })
  assert.deepEqual(xdgFolders({ ...home, XDG_CACHE_HOME: "/x/cache", XDG_DATA_HOME: "relative" }),
    { state: "/home/ada/.local/state", config: "/home/ada/.config", data: "/home/ada/.local/share", cache: "/x/cache" })
  assert.equal(rendezvousFolder({ ...home, XDG_STATE_HOME: "/x/state" }), "/home/ada/.local/state/nurelcode", "the rendezvous folder is the home's whatever XDG_STATE_HOME says")
})

test("a launch with an empty XDG_STATE_HOME keeps its slot leases in the home's state folder, never in the project folder it runs in", async (t) => {
  const root = await scratch(t)
  const [home, project] = ["home", "project"].map((name) => path.join(root, name))
  await Promise.all([home, project].map((folder) => mkdir(folder)))
  const registry = { version: 1, main: "lan/glm", specialists: {},
    providers: { lan: { kind: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", contextSource: "llama.cpp", parallelSlots: 2, models: { glm: { id: "glm", tools: true, slot: 0 } } } } }
  const lease = new URL("../src/lease.js", import.meta.url).href
  execFileSync(process.execPath, ["--input-type=module", "-e", `const { claimSlots } = await import(${JSON.stringify(lease)}); await claimSlots(${JSON.stringify(registry)}, process.cwd())`],
    { cwd: project, env: { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: "" } })
  assert.deepEqual(await readdir(project), [], "nothing lands in the project")
  assert.deepEqual(await readdir(path.join(home, ".local", "state", "nurelcode", "slot-leases")), ["127.0.0.1_9-slot-0"])
})

test("both ends of a rendezvous find one folder whatever XDG_STATE_HOME each was started with: a host's record that the look at HOST counts, and the companion folder the Mac forwards into", async (t) => {
  const root = await scratch(t)
  const home = path.join(root, "home")
  const met = path.join(home, ".local", "state", "nurelcode")
  const files = hostFiles("/srv/project", { HOME: home, XDG_STATE_HOME: path.join(root, "elsewhere") })
  assert.equal(path.dirname(files.record), path.join(met, "hosts"))
  await mkdir(path.dirname(files.record), { recursive: true })
  await writeFile(files.record, JSON.stringify({ v: 1, workspace: "/srv/project", pid: process.pid }))
  for (const state of [undefined, "", "relative", path.join(root, "elsewhere")]) {
    const env = { PATH: "/usr/bin:/bin", HOME: home, ...state === undefined ? {} : { XDG_STATE_HOME: state } }
    assert.match(execFileSync("/bin/sh", ["-c", DIAGNOSIS, "nurelcode-doctor"], { cwd: root, env, encoding: "utf8" }), /^hosts=1$/m, `XDG_STATE_HOME ${JSON.stringify(state)}`)
    // HOST's NurelCode looks where the Mac's script made the folder.
    const made = execFileSync("/bin/sh", ["-c", COMPANION_FOLDER_SCRIPT, "nurelcode-companion", ""], { cwd: root, env, encoding: "utf8" }).trim()
    assert.equal(made, path.join(met, "companion"))
    assert.equal(companionDirectory(env), made)
  }
})

test("no module but src/folders.js decides where a folder of NurelCode's, of the runtime's or of the user's is", async () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url))
  const files = (await readdir(src, { recursive: true })).filter((name) => /\.jsx?$/.test(name) && name !== "folders.js")
  // An XDG variable read (by JavaScript or a shell script), or a default folder under the home.
  const DECIDES = /\benv\.XDG_(?:STATE|CONFIG|DATA|CACHE)_HOME\b|\("XDG_(?:STATE|CONFIG|DATA|CACHE)_HOME"\)|\$\{?XDG_(?:STATE|CONFIG|DATA|CACHE)_HOME|"\.local", "(?:state|share)"|["'`]\.local\/(?:state|share)|\$HOME\/\.local\/state|(?:homedir\(\)|home), "\.(?:config|cache)"/
  const found = (await Promise.all(files.map(async (name) => (await readFile(path.join(src, name), "utf8")).split("\n")
    .flatMap((line, index) => DECIDES.test(line) && !/^\s*(?:\/\/|\*)/.test(line) ? [`${name}:${index + 1}`] : [])))).flat()
  assert.deepEqual(found, [])
})
