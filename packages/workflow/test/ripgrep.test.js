import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { RIPGREP, RUNTIME, runtimeFolders } from "../src/engine/index.js"
import { inspectRipgrep, provideRipgrep, ripgrepNotice } from "../src/ripgrep.js"
import { removeLast } from "./fixtures/remove-last.js"

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
const TARGET = "test-target"
const NAME = `ripgrep-${RIPGREP.version}-${TARGET}`

async function folder(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-ripgrep-")))
  removeLast(t, directory)
  return directory
}

// A release archive laid out as ripgrep's (NAME/rg beside its other files), its rg a script, and the
// pin that names both.
async function release(directory, script = "#!/bin/sh\necho ripgrep test\n") {
  const staging = path.join(directory, "staging")
  await mkdir(path.join(staging, NAME, "complete"), { recursive: true })
  await writeFile(path.join(staging, NAME, "rg"), script, { mode: 0o755 })
  await writeFile(path.join(staging, NAME, "README.md"), "ripgrep\n")
  const archive = path.join(directory, `${NAME}.tar.gz`)
  execFileSync("tar", ["-czf", archive, "-C", staging, NAME])
  const bytes = await readFile(archive)
  return { bytes, binary: Buffer.from(script), pin: { target: TARGET, archive: sha256(bytes), binary: sha256(Buffer.from(script)) } }
}

// A loopback release server serving `archive` under its name, counting what it was asked.
async function server(t, archive) {
  const asked = []
  const listening = http.createServer((request, response) => {
    asked.push(request.url)
    if (request.url !== `/download/${NAME}.tar.gz`) return response.writeHead(404).end()
    response.writeHead(200, { "content-type": "application/gzip" }).end(archive)
  })
  await new Promise((resolve) => listening.listen(0, "127.0.0.1", resolve))
  t.after(() => listening.close())
  return { asked, release: `http://127.0.0.1:${listening.address().port}/download` }
}

// A home of its own whose PATH holds no rg.
async function home(directory) {
  await mkdir(path.join(directory, "empty-path"), { recursive: true })
  return { HOME: path.join(directory, "home"), PATH: path.join(directory, "empty-path") }
}

const placedAt = (env) => path.join(runtimeFolders(env).cache.own, RIPGREP.folder, RIPGREP.binary)

test("setup places the pinned rg from the release where NurelCode's runtime looks, verified; once in place nothing is fetched again", async (t) => {
  const directory = await folder(t)
  const built = await release(directory)
  const served = await server(t, built.bytes)
  const env = await home(directory)
  assert.equal((await inspectRipgrep(env, built.pin)).state, "missing")
  const placed = await provideRipgrep({ env, release: served.release, pin: built.pin })
  assert.deepEqual(placed, { state: "placed", file: placedAt(env) })
  assert.ok(placedAt(env).startsWith(path.join(env.HOME, ".cache", "nurelcode", "runtime")), "inside NurelCode's own runtime cache")
  assert.deepEqual(await readFile(placedAt(env)), built.binary)
  assert.equal((await stat(placedAt(env))).mode & 0o777, 0o755)
  assert.equal(execFileSync(placedAt(env), { encoding: "utf8" }), "ripgrep test\n")
  assert.deepEqual(await readdir(path.dirname(placedAt(env))), ["rg"], "no partial file is left beside it")
  assert.deepEqual(served.asked, [`/download/${NAME}.tar.gz`])
  assert.deepEqual(await provideRipgrep({ env, release: served.release, pin: built.pin }), { state: "pinned", file: placedAt(env) })
  assert.equal(served.asked.length, 1, "the pinned build in place is not fetched again")
  // Another rg there (one the runtime downloaded for an earlier pin) is replaced by the pinned one.
  await writeFile(placedAt(env), "#!/bin/sh\necho older\n")
  assert.equal((await inspectRipgrep(env, built.pin)).state, "other")
  assert.equal((await provideRipgrep({ env, release: served.release, pin: built.pin })).state, "placed")
  assert.deepEqual(await readFile(placedAt(env)), built.binary)
  assert.match(ripgrepNotice(placed), /placed ripgrep .* \(sha256 verified\)/)
})

test("setup repairs a pinned rg without execute permission without downloading its bytes again", { skip: process.platform === "win32" && "requires POSIX execute permissions" }, async (t) => {
  const directory = await folder(t)
  const built = await release(directory)
  const served = await server(t, built.bytes)
  const env = await home(directory)
  await provideRipgrep({ env, release: served.release, pin: built.pin })
  await chmod(placedAt(env), 0o644)
  assert.equal((await inspectRipgrep(env, built.pin)).state, "unusable", "matching bytes alone do not make rg runnable")
  assert.match(ripgrepNotice(await inspectRipgrep(env, built.pin)), /not executable.*setup\.sh.*permissions/)
  assert.deepEqual(await provideRipgrep({ env, release: served.release, pin: built.pin }), { state: "pinned", file: placedAt(env) })
  assert.equal((await stat(placedAt(env))).mode & 0o777, 0o755)
  assert.deepEqual(await readFile(placedAt(env)), built.binary)
  assert.equal(execFileSync(placedAt(env), { encoding: "utf8" }), "ripgrep test\n")
  assert.deepEqual(served.asked, [`/download/${NAME}.tar.gz`], "permission repair reuses the verified bytes")
})

test("a download that does not match the pin is refused: nothing is placed and an rg already there stays", async (t) => {
  const directory = await folder(t)
  const built = await release(directory)
  const served = await server(t, built.bytes)
  const env = await home(directory)
  const archive = await provideRipgrep({ env, release: served.release, pin: { ...built.pin, archive: "0".repeat(64) } })
  assert.equal(archive.state, "missing")
  assert.match(archive.problem, new RegExp(`is not the pinned ripgrep ${RIPGREP.version} \\(sha256 ${built.pin.archive}, pinned 0{64}\\), so it was not used`))
  assert.equal(existsSync(path.dirname(placedAt(env))), false, "nothing is placed")
  // The archive matches but the rg inside does not.
  const binary = await provideRipgrep({ env, release: served.release, pin: { ...built.pin, binary: "1".repeat(64) } })
  assert.equal(binary.state, "missing")
  assert.match(binary.problem, /the rg in .* is not the pinned build, so it was not used/)
  assert.equal(existsSync(placedAt(env)), false)
  await mkdir(path.dirname(placedAt(env)), { recursive: true })
  await writeFile(placedAt(env), "#!/bin/sh\necho older\n", { mode: 0o755 })
  const kept = await provideRipgrep({ env, release: served.release, pin: { ...built.pin, archive: "0".repeat(64) } })
  assert.equal(kept.state, "other")
  assert.equal(await readFile(placedAt(env), "utf8"), "#!/bin/sh\necho older\n")
  assert.deepEqual(await readdir(path.dirname(placedAt(env))), ["rg"])
  assert.match(ripgrepNotice(kept), /is not the pinned ripgrep .*; the glob and grep tools still use it, and \.\/setup\.sh replaces it/)
})

test("an rg on PATH is the one the runtime runs: nothing is downloaded or placed", async (t) => {
  const directory = await folder(t)
  const built = await release(directory)
  const served = await server(t, built.bytes)
  const env = await home(directory)
  const own = path.join(directory, "tools", "rg")
  await mkdir(path.dirname(own), { recursive: true })
  await writeFile(own, "#!/bin/sh\necho mine\n", { mode: 0o755 })
  const found = await provideRipgrep({ env: { ...env, PATH: `${env.PATH}${path.delimiter}${path.dirname(own)}` }, release: served.release, pin: built.pin })
  assert.deepEqual(found, { state: "path", file: own })
  assert.deepEqual(served.asked, [])
  assert.equal(existsSync(placedAt(env)), false)
  assert.equal(ripgrepNotice(found), `File search: rg on PATH (${own}), which the glob and grep tools use`)
})

// Setup itself, offline (its ripgrep mirror refuses connections, as a machine without network
// does): it still finishes, and says what the glob and grep tools need and how to get it.
const pinned = RIPGREP.archives[`${process.arch}-${process.platform}`]
test("an offline setup still succeeds and says the glob and grep tools need rg, how to install it, and that setup fetches it next time", { skip: !pinned && "no ripgrep is pinned for this platform" }, async (t) => {
  const directory = await folder(t)
  const env = await home(directory)
  const closed = http.createServer()
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve))
  const port = closed.address().port
  await new Promise((resolve) => closed.close(resolve))
  const runtime = path.join(directory, "bin", "fake-runtime")
  await mkdir(path.dirname(runtime), { recursive: true })
  await writeFile(runtime, `#!/bin/sh\necho ${RUNTIME.version}\n`, { mode: 0o755 })
  const child = spawn(process.execPath, [fileURLToPath(new URL("../src/setup.js", import.meta.url)), "--registry", path.join(directory, "registry.json"), "--runtime", runtime,
    "--skip-probe", "--no-shell", "--short", "no", "--bin-dir", path.join(directory, "shortcut")], { cwd: directory, stdio: ["ignore", "pipe", "pipe"],
    env: { ...env, XDG_CONFIG_HOME: path.join(directory, "config"), XDG_DATA_HOME: path.join(directory, "data"), XDG_STATE_HOME: path.join(directory, "state"),
      XDG_CACHE_HOME: path.join(directory, "cache"), NURELCODE_KEY_STORE: "file", NURELCODE_RIPGREP_MIRROR: `http://127.0.0.1:${port}/releases` } })
  const output = []
  child.stdout.on("data", (chunk) => output.push(chunk))
  child.stderr.on("data", (chunk) => output.push(chunk))
  const [code] = await once(child, "close")
  const printed = Buffer.concat(output).toString()
  assert.equal(code, 0, printed)
  const line = printed.split("\n").find((text) => text.startsWith("File search:"))
  assert.equal(line, `File search: ripgrep is missing (could not download http://127.0.0.1:${port}/releases/ripgrep-${RIPGREP.version}-${pinned.target}.tar.gz: ECONNREFUSED). `
    + `The glob and grep tools need rg: install ripgrep with ${process.platform === "darwin" ? "brew install ripgrep" : "your package manager, for example sudo apt install ripgrep"} and NurelCode uses it from PATH, `
    + `or run ./setup.sh again once online and it fetches the pinned ripgrep ${RIPGREP.version}. Until then the runtime tries to download it the first time they run`)
  assert.doesNotMatch(line, /opencode/i)
  assert.match(printed, /NurelCode is ready/)
  assert.equal(existsSync(path.join(directory, "cache", "nurelcode", "runtime", "opencode", RIPGREP.folder)), false, "nothing is placed")
})

// The pin is the pinned runtime's own: the release it downloads from, and the build of each platform.
test("the pinned ripgrep is the release the pinned runtime downloads", { skip: !process.env.NURELCODE_TEST_OPENCODE && "NURELCODE_TEST_OPENCODE names no runtime" }, async () => {
  const binary = await readFile(await realpath(process.env.NURELCODE_TEST_OPENCODE))
  for (const text of [`${RIPGREP.release}/`, `ripgrep-${RIPGREP.version}-`, ...Object.values(RIPGREP.archives).map((pin) => `"${pin.target}"`)])
    assert.ok(binary.includes(text), `the runtime names ${text}`)
  for (const pin of Object.values(RIPGREP.archives)) assert.match(`${pin.archive} ${pin.binary}`, /^[0-9a-f]{64} [0-9a-f]{64}$/)
})
