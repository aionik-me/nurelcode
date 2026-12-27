import { test } from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { once } from "node:events"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { access, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import zlib from "node:zlib"
import { testBrowser } from "./fixtures/browser.js"
import { BROWSER, browserHome, browserStatus, browserTarget, extractZip, installBrowser, managedBrowser, readBrowser, removeBrowser, withBrowser } from "../src/plugins/browser/install.js"
import { debianCandidates, fontsNeeded, packageManager, parseLdd, parseOsRelease, parsePolicy, resolveLibraries, sudoCommand } from "../src/plugins/libraries.js"
import { CONTAINER_IMAGE, containerArgs, containerLaunch, findContainerRuntime } from "../src/plugins/browser/container.js"
import { viewApp } from "../src/app-view.js"
import { buildConfig } from "../src/config.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const realBrowser = await testBrowser()
const exists = (file) => access(file).then(() => true, () => false)

async function folder(t, prefix = "nurel-browser-") {
  const made = await mkdtemp(path.join(tmpdir(), prefix))
  removeLast(t, made)
  return made
}

// Executables standing in for the system's own tools (ldd, apt-get, podman, ...) on a private PATH.
async function tools(t, scripts) {
  const bin = await folder(t, "nurel-tools-")
  for (const [name, body] of Object.entries(scripts)) await writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return bin
}

// A zip archive as the browser's is laid out: central directory entries with Unix modes.
function zipOf(entries) {
  const locals = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const data = Buffer.from(entry.data ?? "")
    const body = entry.store ? data : zlib.deflateRawSync(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(entry.store ? 0 : 8, 8)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0)
    record.writeUInt16LE(entry.store ? 0 : 8, 10)
    record.writeUInt32LE(body.length, 20)
    record.writeUInt32LE(data.length, 24)
    record.writeUInt16LE(name.length, 28)
    record.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38)
    record.writeUInt32LE(offset, 42)
    locals.push(local, name, body)
    central.push(record, name)
    offset += 30 + name.length + body.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

test("the pinned browser is one Chrome for Testing build with a SHA-256 for each supported platform, kept in NurelCode's data folder", () => {
  assert.match(BROWSER.version, /^\d+\.\d+\.\d+\.\d+$/)
  assert.deepEqual(Object.keys(BROWSER.archives).sort(), ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"])
  for (const archive of Object.values(BROWSER.archives)) assert.match(archive.sha256, /^[0-9a-f]{64}$/)
  assert.equal(browserHome({ XDG_DATA_HOME: "/data", HOME: "/home/u" }), "/data/nurelcode/browsers")
  assert.equal(browserHome({ XDG_DATA_HOME: "relative", HOME: "/home/u" }), "/home/u/.local/share/nurelcode/browsers", "a relative XDG_DATA_HOME is ignored, as the XDG rules say")
  const target = browserTarget({ env: { HOME: "/home/u" }, platform: "linux", arch: "x64" })
  assert.deepEqual(target, { version: BROWSER.version, platform: "linux64", sha256: BROWSER.archives["linux-x64"].sha256,
    url: `https://storage.googleapis.com/chrome-for-testing-public/${BROWSER.version}/linux64/chrome-headless-shell-linux64.zip`,
    folder: `/home/u/.local/share/nurelcode/browsers/${BROWSER.version}`,
    executable: `/home/u/.local/share/nurelcode/browsers/${BROWSER.version}/chrome-headless-shell-linux64/chrome-headless-shell` })
  assert.equal(browserTarget({ env: { HOME: "/h" }, platform: "darwin", arch: "arm64" }).platform, "mac-arm64")
  assert.throws(() => browserTarget({ env: { HOME: "/h" }, platform: "win32", arch: "x64" }), /no browser build for win32-x64; set NURELCODE_BROWSER/)
})

test("the archive reader unpacks stored and deflated entries with their modes, and refuses entries or links that leave its folder", async (t) => {
  const base = await folder(t)
  const good = path.join(base, "good.zip")
  await writeFile(good, zipOf([{ name: "chrome-headless-shell-x/", mode: 0o040755 }, { name: "chrome-headless-shell-x/chrome-headless-shell", data: "#!/bin/sh\necho hi\n", mode: 0o100755 },
    { name: "chrome-headless-shell-x/locales/en-US.pak", data: "x".repeat(5000) }, { name: "chrome-headless-shell-x/ABOUT", data: "about", store: true },
    { name: "chrome-headless-shell-x/link", data: "ABOUT", mode: 0o120777, store: true }]))
  const out = path.join(base, "out")
  await extractZip(good, out)
  assert.equal(await readFile(path.join(out, "chrome-headless-shell-x/locales/en-US.pak"), "utf8"), "x".repeat(5000))
  assert.equal(await readFile(path.join(out, "chrome-headless-shell-x/ABOUT"), "utf8"), "about")
  assert.equal((await stat(path.join(out, "chrome-headless-shell-x/chrome-headless-shell"))).mode & 0o777, 0o755)
  assert.ok((await lstat(path.join(out, "chrome-headless-shell-x/link"))).isSymbolicLink())
  for (const [name, entries, message] of [["slip", [{ name: "../evil", data: "x" }], /would land outside/],
    ["link", [{ name: "a/escape", data: "../../outside", mode: 0o120777, store: true }], /points outside/]]) {
    const file = path.join(base, `${name}.zip`)
    await writeFile(file, zipOf(entries))
    await assert.rejects(extractZip(file, path.join(base, name)), message, name)
  }
  assert.equal(await exists(path.join(base, "evil")), false)
  await writeFile(path.join(base, "plain.txt"), "not a zip")
  await assert.rejects(extractZip(path.join(base, "plain.txt"), path.join(base, "plain")), /not a zip archive/)
})

test("ldd's missing libraries, apt-cache candidates and os-release are read as the tools print them", () => {
  assert.deepEqual(parseLdd(`\tlinux-vdso.so.1 (0x00007ffd)\n\tlibatk-1.0.so.0 => not found\n\tlibnss3.so => /usr/lib/x86_64-linux-gnu/libnss3.so (0x1)\n\tlibgbm.so.1 => not found\n\tlibatk-1.0.so.0 => not found\n`),
    ["libatk-1.0.so.0", "libgbm.so.1"])
  assert.deepEqual(parsePolicy("libasound2t64:\n  Installed: (none)\n  Candidate: 1.2.15-1\n  Version table:\n     1.2.15-1 500\nlibasound2:\n  Installed: (none)\n  Candidate: (none)\n"),
    { libasound2t64: "1.2.15-1", libasound2: "(none)" })
  assert.deepEqual(parseOsRelease(`PRETTY_NAME="Ubuntu 26.04.1 LTS"\nID=ubuntu\nID_LIKE=debian\n`), { PRETTY_NAME: "Ubuntu 26.04.1 LTS", ID: "ubuntu", ID_LIKE: "debian" })
})

test("libraries map to Debian packages, Ubuntu's t64 names first, and unknown ones are guessed from their names", () => {
  assert.deepEqual(debianCandidates("libasound.so.2"), ["libasound2t64", "libasound2"])
  assert.deepEqual(debianCandidates("libgio-2.0.so.0"), ["libglib2.0-0t64", "libglib2.0-0"], "several libraries share one package")
  assert.deepEqual(debianCandidates("libXcomposite.so.1"), ["libxcomposite1"])
  assert.deepEqual(debianCandidates("libXss.so.1"), ["libxss1t64", "libxss1"])
  assert.deepEqual(debianCandidates("libfoo2.so.4"), ["libfoo2-4t64", "libfoo2-4"])
  assert.deepEqual(debianCandidates("not-a-library"), [])
  assert.equal(sudoCommand("apt", ["libasound.so.2", "libgio-2.0.so.0", "libglib-2.0.so.0"]), "sudo apt-get install -y libasound2 libglib2.0-0")
  assert.equal(sudoCommand("dnf", ["libgbm.so.1"]), "sudo dnf install -y 'libgbm.so.1()(64bit)'")
  assert.equal(sudoCommand(undefined, ["libgbm.so.1"]), undefined)
})

test("the package manager comes from os-release and the tools on PATH", async (t) => {
  const base = await folder(t)
  const release = (text) => writeFile(path.join(base, "os-release"), text).then(() => path.join(base, "os-release"))
  const apt = await tools(t, { "apt-get": "", "apt-cache": "", "dpkg-deb": "" })
  assert.deepEqual(await packageManager({ env: { PATH: apt }, osRelease: await release(`PRETTY_NAME="Ubuntu 26.04.1 LTS"\nID=ubuntu\nID_LIKE=debian\n`) }),
    { manager: "apt", name: "Ubuntu 26.04.1 LTS", missingTools: [] })
  assert.deepEqual(await packageManager({ env: { PATH: apt }, osRelease: await release(`NAME="Fedora Linux"\nID=fedora\n`) }),
    { manager: "dnf", name: "Fedora Linux", missingTools: ["dnf", "rpm2cpio", "cpio"] })
  assert.deepEqual(await packageManager({ env: { PATH: apt }, osRelease: await release(`PRETTY_NAME="Arch Linux"\nID=arch\n`) }), { manager: undefined, name: "Arch Linux", missingTools: [] })
})

// The system's tools as they behave: ldd finds a library once a folder on LD_LIBRARY_PATH holds it
// (libatspi is needed only through libatk), apt-cache knows only Ubuntu's t64 names, apt-get
// download writes .deb files, and dpkg-deb -x unpacks the library each one holds.
const APT = {
  ldd: `have() { for d in $(echo "$LD_LIBRARY_PATH" | tr ':' ' '); do [ -e "$d/$1" ] && return 0; done; return 1; }
have libatk-1.0.so.0 || printf '\\tlibatk-1.0.so.0 => not found\\n'
have libatk-1.0.so.0 && ! have libatspi.so.0 && printf '\\tlibatspi.so.0 => not found\\n'
have libXmystery.so.9 || [ -z "$MYSTERY" ] || printf '\\tlibXmystery.so.9 => not found\\n'
exit 0`,
  "apt-cache": `shift; for name in "$@"; do case "$name" in libatk1.0-0t64|libatspi2.0-0t64|fonts-*) printf '%s:\\n  Installed: (none)\\n  Candidate: 1.0\\n' "$name";; *) printf '%s:\\n  Installed: (none)\\n  Candidate: (none)\\n' "$name";; esac; done`,
  "apt-get": `shift; for name in "$@"; do echo "$name" > "\${name}_1.0_amd64.deb"; done`,
  "dpkg-deb": `name=$(cat "$2"); case "$name" in
  libatk1.0-0t64) mkdir -p "$3/usr/lib/x86_64-linux-gnu" && touch "$3/usr/lib/x86_64-linux-gnu/libatk-1.0.so.0";;
  libatspi2.0-0t64) mkdir -p "$3/usr/lib/x86_64-linux-gnu" && touch "$3/usr/lib/x86_64-linux-gnu/libatspi.so.0";;
  fonts-*) mkdir -p "$3/usr/share/fonts/truetype/$name" && touch "$3/usr/share/fonts/truetype/$name/font.ttf";;
esac`,
}

test("missing libraries are fetched without root, round after round until ldd finds them all, and given to the browser alone", async (t) => {
  const base = await folder(t)
  const bin = await tools(t, APT)
  const osRelease = path.join(base, "os-release")
  await writeFile(osRelease, `PRETTY_NAME="Ubuntu 26.04.1 LTS"\nID=ubuntu\nID_LIKE=debian\n`)
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: base, XDG_DATA_HOME: path.join(base, "data") }
  const libs = path.join(base, "libs")
  const steps = []
  const libraries = await resolveLibraries({ executable: path.join(base, "chrome-headless-shell"), folder: libs, env, osRelease, progress: (text) => steps.push(text) })
  const fonts = await fontsNeeded(env)
  assert.deepEqual(libraries.path, ["root/usr/lib/x86_64-linux-gnu"])
  assert.equal(libraries.manager, "apt")
  assert.deepEqual(libraries.packages.map((item) => item.name), [...(fonts ? ["fonts-dejavu-core", "fonts-liberation"] : []), "libatk1.0-0t64", "libatspi2.0-0t64"],
    "libatspi comes in a second round, once libatk shows it is needed")
  for (const item of libraries.packages) assert.match(item.sha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(steps, [`Fetching libatk1.0-0t64${fonts ? ", fonts-liberation, fonts-dejavu-core" : ""}`, "Fetching libatspi2.0-0t64"])
  if (fonts) {
    assert.equal(libraries.fontconfig, "fonts.conf")
    const config = await readFile(path.join(libs, "fonts.conf"), "utf8")
    assert.ok(config.includes(`<dir>${path.join(libs, "root", "usr", "share", "fonts")}</dir>`))
    assert.ok(config.includes("<alias binding=\"same\"><family>Arial</family><prefer><family>Liberation Sans</family>"))
  }
  // A library no package provides ends with the libraries named and the one command for root.
  await assert.rejects(resolveLibraries({ executable: path.join(base, "chrome-headless-shell"), folder: libs, env: { ...env, MYSTERY: "1" }, osRelease }),
    /needs shared libraries this machine lacks \(libXmystery\.so\.9\)\. Ubuntu 26\.04\.1 LTS's package lists name no package for them\. Someone with root can install them instead: sudo apt-get install -y libxmystery9/)
  // A distribution NurelCode cannot fetch packages for says so, and how root installs them.
  await writeFile(osRelease, `PRETTY_NAME="Arch Linux"\nID=arch\n`)
  await assert.rejects(resolveLibraries({ executable: path.join(base, "chrome-headless-shell"), folder: libs, env, osRelease }),
    /lacks \(libatk-1\.0\.so\.0\)\. NurelCode fetches them without root on Debian, Ubuntu and Fedora; this is Arch Linux\. Someone with root can install the packages that provide them/)
})

test("a container runtime is detected, rootless podman with pasta first, and never required", async (t) => {
  const podman = await tools(t, { podman: `echo '{"host":{"security":{"rootless":true},"pasta":{"executable":"/usr/bin/pasta"}}}'`, docker: "exit 1" })
  assert.deepEqual(await findContainerRuntime({ env: { PATH: podman } }), { runtime: "podman", rootless: true, network: "pasta" })
  const docker = await tools(t, { podman: "echo 'Cannot connect to Podman' >&2; exit 125", docker: `echo '{"SecurityOptions":["name=seccomp,profile=builtin"]}'` })
  assert.deepEqual(await findContainerRuntime({ env: { PATH: docker } }), { runtime: "docker", rootless: false, network: "host" })
  assert.equal(await findContainerRuntime({ env: { PATH: await tools(t, {}) } }), undefined)
})

test("a containerized view reaches only this machine's local servers' ports with pasta, keeps its profile inside, and mounts the pinned browser read-only", async () => {
  const flags = ["--headless=new", "--remote-debugging-port=0", "--user-data-dir=/tmp/nurel-view-abc", "--window-size=800,600", "about:blank"]
  const pasta = containerArgs({ name: "nurel-browser-1", image: CONTAINER_IMAGE, browser: "/data/browsers/1/chrome-headless-shell-linux64", pasta: true, ports: [5199], debug: 40111, flags })
  assert.deepEqual(pasta, ["run", "--rm", "-i", "--init", "--name", "nurel-browser-1", "--network=pasta:-T,5199,-t,127.0.0.1/40111",
    "-v", "/data/browsers/1/chrome-headless-shell-linux64:/opt/nurel-browser:ro,z", CONTAINER_IMAGE, "/opt/nurel-browser/chrome-headless-shell", "--no-sandbox",
    "--disable-dev-shm-usage", "--remote-debugging-address=0.0.0.0", "--headless=new", "--remote-debugging-port=40111", "--user-data-dir=/tmp/nurel-profile", "--window-size=800,600", "about:blank"])
  const host = containerArgs({ name: "nurel-browser-2", image: CONTAINER_IMAGE, browser: "/b", pasta: false, ports: [5199], debug: 0, flags })
  assert.ok(host.includes("--network=host") && host.includes("--remote-debugging-port=0") && !host.includes("--remote-debugging-address=0.0.0.0"))
  // A front end on :5173 calling its API on :3000 reaches both: every port this user's servers listen on is forwarded, each an -T of its own.
  const record = { executable: "/data/browsers/1/chrome-headless-shell-linux64/chrome-headless-shell", container: { runtime: "podman", network: "pasta", image: CONTAINER_IMAGE } }
  // A container left by a NurelCode killed outright (its process gone) is removed at the next view; a live one's stays.
  const ran = []
  const run = async (command, args) => {
    ran.push([command, ...args])
    return { stdout: args[0] === "ps" ? `nurel-browser-999999999-abc123\nnurel-browser-${process.pid}-def456\nsomeone-else\n` : "" }
  }
  const launch = await containerLaunch(record, flags, { url: "http://localhost:5173/", run, listeners: async () => [{ port: 3000 }, { port: 5173 }, { port: 8080 }] })
  assert.match(launch.args.find((arg) => arg.startsWith("--network=")), /^--network=pasta:-T,5173,-T,3000,-T,8080,-t,127\.0\.0\.1\/\d+$/)
  assert.deepEqual(ran.filter((args) => args[1] === "rm"), [["podman", "rm", "-f", "nurel-browser-999999999-abc123"]])
  assert.match(launch.args[launch.args.indexOf("--name") + 1], new RegExp(`^nurel-browser-${process.pid}-[0-9a-f]{12}$`))
  assert.match(CONTAINER_IMAGE, /^mcr\.microsoft\.com\/playwright:v[\d.]+-noble@sha256:[0-9a-f]{64}$/, "the image is pinned by digest")
})

test("main's guidance and permissions leave the browser to NurelCode: installing it asks the user, and so does unpacking system packages by hand", () => {
  const registry = structuredClone(example)
  registry.providers.lan.models.glm.id = "glm"
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp/project", process.env, new Set(), {}, ["browser"])
  assert.equal(config.permission.browser_install, "ask")
  assert.equal(config.agent.nurel.permission.browser_install, "ask")
  for (const pattern of ["apt-get download *", "dpkg-deb -x *", "patchelf *"]) assert.equal(config.agent.nurel.permission.bash[pattern], "ask", pattern)
  assert.equal(config.agent.nurel.permission.bash["*"], "allow", "project installs (npm install, pip in a .venv) still run without asking")
  assert.match(config.agent.nurel.prompt, /The browser is NurelCode's: when the browser here cannot start, the tool itself shows the user a permission prompt to install NurelCode's own, so call it without asking first/)
  // Without a browser, main has neither the tool nor the guidance.
  const without = buildConfig(registry, "/tmp/registry.json", "/tmp/project")
  assert.doesNotMatch(without.agent.nurel.prompt, /workflow_app_view \(a headless browser screenshot/)
  assert.ok(!without.plugin.some(([url]) => url.endsWith("/view-plugin.js")) && config.plugin.some(([url]) => url.endsWith("/view-plugin.js")))
})

// A browser found on this machine that cannot start, as on a Linux system without its libraries.
async function brokenBrowser(t) {
  const bin = await tools(t, { chrome: "echo 'chrome: error while loading shared libraries: libatk-1.0.so.0: cannot open shared object file: No such file or directory' >&2; exit 127" })
  return path.join(bin, "chrome")
}

// The user's own Chrome as much as NurelCode's: a view never opens a window.
test("the view starts every browser headless, with a temporary profile of its own", async (t) => {
  const bin = await tools(t, { chrome: `printf '%s\\n' "$@" > "$(dirname "$0")/args"\nexit 3` })
  await assert.rejects(viewApp("http://127.0.0.1:9/", { browser: path.join(bin, "chrome"), timeoutMs: 15000 }), /exited \(3\) before it was ready/)
  const args = (await readFile(path.join(bin, "args"), "utf8")).trim().split("\n")
  assert.equal(args[0], "--headless=new")
  assert.ok(args.some((arg) => /^--user-data-dir=.*nurel-view-/.test(arg)), args.join(" "))
})

test("without a browser that starts, the view asks the user once to install NurelCode's own, and a refusal installs nothing and says what to do", async (t) => {
  const base = await folder(t)
  const env = { HOME: base, XDG_DATA_HOME: path.join(base, "data") }
  const asked = []
  const declined = { ask: async (request) => { asked.push(request); throw new Error("The user rejected permission to use this specific tool call.") } }
  const view = (browser) => viewApp("http://127.0.0.1:9/", { browser, timeoutMs: 15000 })
  await assert.rejects(withBrowser(declined, view, { env, find: async () => undefined }),
    /No Chrome or Chromium was found on this machine, and the user did not allow NurelCode to install its own browser \(The user rejected permission.*\)\. The app was not viewed\. Do not install a browser, system packages or shared libraries for it yourself \(no apt, apt-get download, dpkg-deb, patchelf or LD_LIBRARY_PATH\).*nurelcode plugin add browser/)
  const target = browserTarget({ env })
  assert.deepEqual(asked, [{ permission: "browser_install", patterns: [`Chrome for Testing ${BROWSER.version} into ${target.folder}`], always: [],
    metadata: { version: BROWSER.version, folder: target.folder, reason: "No Chrome or Chromium was found on this machine" } }])
  const broken = await brokenBrowser(t)
  await assert.rejects(withBrowser(declined, view, { env, find: async () => broken }), /did not allow NurelCode to install its own browser/)
  assert.match(asked[1].metadata.reason, new RegExp(`The browser at ${broken} could not start \\(The browser exited \\(127\\) before it was ready: chrome: error while loading shared libraries: libatk-1\\.0\\.so\\.0`))
  assert.equal(await exists(target.folder), false, "nothing was downloaded or unpacked")
  // The user's own NURELCODE_BROWSER is never replaced: a wrong one is reported, without a prompt.
  await assert.rejects(withBrowser(declined, view, { env: { ...env, NURELCODE_BROWSER: "/nonexistent/chrome" } }), /NURELCODE_BROWSER names \/nonexistent\/chrome, which does not exist/)
  await assert.rejects(withBrowser(declined, view, { env: { ...env, NURELCODE_BROWSER: broken } }), /exited \(127\) before it was ready/)
  assert.equal(asked.length, 2)
})

// The pinned archive as Chrome for Testing serves it, from this machine: its browser is this
// machine's own Chrome, behind the executable name the archive uses.
async function archiveServer(t, executableScript) {
  const archive = zipOf([{ name: "chrome-headless-shell-test/chrome-headless-shell", data: executableScript, mode: 0o100755 }])
  const requests = []
  const server = http.createServer((request, response) => {
    requests.push(request.url)
    if (!request.url.endsWith("/chrome-headless-shell-test.zip")) { response.statusCode = 404; return response.end() }
    response.setHeader("content-length", archive.length)
    response.end(archive)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  // Installs name darwin, so no Linux libraries are fetched; reading it back uses this platform's key.
  const pin = (version, sha256 = createHash("sha256").update(archive).digest("hex")) => ({ version, source: `http://127.0.0.1:${server.address().port}`,
    archives: { [`darwin-${process.arch}`]: { platform: "test", sha256 }, [`${process.platform}-${process.arch}`]: { platform: "test", sha256 } } })
  return { pin, requests }
}

test("NurelCode's browser installs once from its checked archive, proves it shows a local page, is used first, and is removed whole", { skip: !realBrowser && "no Chrome or Chromium on this machine", timeout: 120000 }, async (t) => {
  const base = await folder(t)
  const env = { HOME: base, XDG_DATA_HOME: path.join(base, "data") }
  const served = await archiveServer(t, `#!/bin/sh\nexec "${realBrowser}" "$@"\n`)
  const options = { env, platform: "darwin" }
  // A checksum that does not match installs nothing and leaves no download behind.
  await assert.rejects(installBrowser({ ...options, pin: served.pin("1.0.0.1", "0".repeat(64)) }), /does not match its pinned checksum/)
  assert.equal(await readBrowser({ ...options, pin: served.pin("1.0.0.1", "0".repeat(64)) }), undefined)
  assert.deepEqual((await readdir(path.join(browserHome(env), "1.0.0.1"))).filter((name) => name.endsWith(".zip")), [])
  const steps = []
  const first = await installBrowser({ ...options, pin: served.pin("1.0.0.1"), progress: (text) => steps.push(text) })
  assert.equal(first.already, false)
  assert.equal(first.record.method, "native")
  assert.equal(first.record.checked.title, "NurelCode browser check")
  assert.deepEqual(steps.filter((step) => !/: \d+%$/.test(step)), ["Downloading Chrome for Testing 1.0.0.1", "Unpacking the browser", "Checking that the browser shows a local page"])
  assert.equal((await stat(first.record.executable)).mode & 0o111, 0o111)
  // A rerun downloads nothing.
  const downloads = served.requests.length
  assert.equal((await installBrowser({ ...options, pin: served.pin("1.0.0.1") })).already, true)
  assert.equal(served.requests.length, downloads)
  assert.match(await browserStatus({ ...options, pin: served.pin("1.0.0.1") }), /^NurelCode's browser: Chrome for Testing 1\.0\.0\.1 \(test\), installed .*\nRuns: .*chrome-headless-shell\nChecked: showed a local page \("NurelCode browser check"\)/)
  // The view uses it before looking for any other browser, and asks nothing.
  const page = http.createServer((request, response) => response.end("<!doctype html><title>Managed</title><h1>ok</h1>"))
  page.listen(0, "127.0.0.1")
  await once(page, "listening")
  t.after(() => page.close())
  const never = { ask: async () => assert.fail("an installed browser needs no consent") }
  const shown = await withBrowser(never, (browser) => viewApp(`http://127.0.0.1:${page.address().port}/`, { browser, waitMs: 100, width: 320, height: 200 }),
    { env, pin: served.pin("1.0.0.1"), find: async () => assert.fail("NurelCode's browser comes first") })
  assert.equal(shown.title, "Managed")
  assert.equal((await managedBrowser({ ...options, pin: served.pin("1.0.0.1") })).label, "NurelCode's browser (Chrome for Testing 1.0.0.1)")
  // A newer pin replaces the earlier build.
  await installBrowser({ ...options, pin: served.pin("1.0.0.2") })
  assert.equal(await exists(path.join(browserHome(env), "1.0.0.1")), false)
  assert.equal(await removeBrowser({ env }), browserHome(env))
  assert.equal(await exists(browserHome(env)), false)
  assert.equal(await removeBrowser({ env }), undefined)
})

// On Linux an install also fetches libraries; a Linux machine proves that path instead.
test("after the user's yes the view installs NurelCode's browser, showing progress on the tool call, and views the page with it", { skip: process.platform !== "darwin" ? "needs macOS: a Linux install also fetches libraries" : !realBrowser && "no Chrome or Chromium on this machine", timeout: 120000 }, async (t) => {
  const base = await folder(t)
  const env = { HOME: base, XDG_DATA_HOME: path.join(base, "data") }
  const served = await archiveServer(t, `#!/bin/sh\nexec "${realBrowser}" "$@"\n`)
  const page = http.createServer((request, response) => response.end("<!doctype html><title>After consent</title>"))
  page.listen(0, "127.0.0.1")
  await once(page, "listening")
  t.after(() => page.close())
  const titles = []
  const agreed = { ask: async () => {}, metadata: (input) => titles.push(input.title), abort: new AbortController().signal }
  const view = await withBrowser(agreed, (browser) => viewApp(`http://127.0.0.1:${page.address().port}/`, { browser, waitMs: 100 }),
    { env, pin: served.pin("2.0.0.1"), find: async () => brokenBrowser(t) })
  assert.equal(view.title, "After consent")
  assert.ok(titles.includes("Downloading Chrome for Testing 2.0.0.1") && titles.includes("Checking that the browser shows a local page"), titles.join(" | "))
})

test("the browser plugin's commands need no registry and say what to do; the old browser command names them", async (t) => {
  const base = await folder(t)
  const run = (args) => new Promise((resolve) => {
    // Status describes this private install, independently of the outer runner's browser override.
    const child = spawn(process.execPath, [new URL("../src/entry.js", import.meta.url).pathname, ...args], { env: { ...process.env, HOME: base, XDG_DATA_HOME: path.join(base, "data"), NURELCODE_BROWSER: "", NURELCODE_REGISTRY: path.join(base, "missing.json") } })
    const output = { stdout: "", stderr: "" }
    child.stdout.on("data", (chunk) => { output.stdout += chunk })
    child.stderr.on("data", (chunk) => { output.stderr += chunk })
    child.on("close", (code) => resolve({ code, ...output }))
  })
  const status = await run(["plugin", "status"])
  assert.equal(status.code, 0)
  assert.match(status.stdout, /^Browser \(browser\): (ready|not installed)\n/)
  assert.ok(status.stdout.includes(`NurelCode's browser (Chrome for Testing ${BROWSER.version}) is not installed. nurelcode plugin add browser installs it`), status.stdout)
  assert.match((await run(["plugin", "remove", "browser"])).stdout, /The browser plugin had nothing installed/)
  assert.match((await run(["plugin", "fetch", "browser"])).stderr, /Use plugin list, plugin status \[NAME\], plugin add NAME or plugin remove NAME/)
  assert.match((await run(["plugin", "add", "browser", "--native", "--container"])).stderr, /Choose --native or --container/)
  assert.match((await run(["agents", "--container"])).stderr, /--container applies to plugin add, not agents/)
  assert.match((await run(["browser", "install"])).stderr, /nurelcode browser is now a plugin: use nurelcode plugin add browser/)
  assert.match((await run(["plugin", "browser", "-h"])).stdout, /The browser plugin is ready when workflow_app_view has a browser/)
})
