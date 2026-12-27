import { createHash, randomUUID } from "node:crypto"
import { createWriteStream } from "node:fs"
import { access, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import http from "node:http"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { promisify } from "node:util"
import zlib from "node:zlib"
import { withLock } from "../../lock.js"
import { pluginHome } from "../homes.js"
import { runTool } from "../libraries.js"

// NurelCode's own browser for workflow_app_view: Chrome for Testing's headless shell, pinned to
// one build and checked against each archive's SHA-256, installed into NurelCode's data folder,
// never into a project or the system. On Linux the shared libraries it lacks come from the
// distribution's own packages, unpacked beside it without root (../libraries.js), or the
// browser runs inside a container that has them (./container.js).
export const BROWSER = {
  version: "156.0.8078.47",
  source: "https://storage.googleapis.com/chrome-for-testing-public",
  archives: {
    "linux-x64": { platform: "linux64", sha256: "0d5acc62c3e213f8c87d3c298d66ffcf9a236d12ea4b9f85318bf85dbc279daa" },
    "linux-arm64": { platform: "linux-arm64", sha256: "955059fa7020d7be85eb503e21339fd4d718f51f5996d3b60633fbf908bda132" },
    "darwin-arm64": { platform: "mac-arm64", sha256: "2fd1c09a3e1ebde9e69e6aba92f1dd3f21ad247b55d9bf66e39213ff4205436d" },
    "darwin-x64": { platform: "mac-x64", sha256: "5e230044c6ac989597f4a4e301a0a710d257e07d6f7754754da2bf62ea3d272c" },
  },
}

const RECORD = "install.json"
const METHODS = ["auto", "native", "container"]

// <data home>/nurelcode/browsers, beside NurelCode's other per-user data.
export function browserHome(env = process.env) {
  return pluginHome("browsers", env)
}

// The pinned archive for this machine, and where its browser lands.
export function browserTarget({ env = process.env, pin = BROWSER, platform = process.platform, arch = process.arch } = {}) {
  const archive = pin.archives[`${platform}-${arch}`]
  if (!archive) throw new Error(`NurelCode has no browser build for ${platform}-${arch}; set NURELCODE_BROWSER to a Chromium-based browser instead`)
  const folder = path.join(browserHome(env), pin.version)
  const name = `chrome-headless-shell-${archive.platform}`
  return { version: pin.version, platform: archive.platform, sha256: archive.sha256, url: `${pin.source}/${pin.version}/${archive.platform}/${name}.zip`,
    folder, executable: path.join(folder, name, "chrome-headless-shell") }
}

// The installed browser of the pinned version, as its install record describes it, or undefined
// while it is not installed (or only partly: the record is written last).
export async function readBrowser(options = {}) {
  const target = browserTarget(options)
  const record = await readFile(path.join(target.folder, RECORD), "utf8").then(JSON.parse, () => undefined)
  if (record?.version !== target.version || record.sha256 !== target.sha256) return
  return access(target.executable).then(() => ({ ...record, folder: target.folder, executable: target.executable }), () => undefined)
}

// A launch for viewApp, or undefined while NurelCode's browser is not installed.
export async function managedBrowser(options = {}) {
  const record = await readBrowser(options)
  return record && browserLaunch(record)
}

// How viewApp starts this browser: its library folders and font settings belong to this browser
// alone, never to the session or to other programs.
export function browserLaunch(record) {
  const label = `NurelCode's browser (Chrome for Testing ${record.version}${record.method === "container" ? `, in ${record.container.runtime}` : ""})`
  if (record.method === "container") return { label, launch: async (flags, { url } = {}) => {
    const { containerLaunch } = await import("./container.js")
    return containerLaunch(record, flags, { url })
  } }
  const own = path.join(record.folder, "libs")
  const libraries = (record.libraries?.path ?? []).map((folder) => path.join(own, folder))
  const env = {
    ...(libraries.length ? { LD_LIBRARY_PATH: [...libraries, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") } : {}),
    ...(record.libraries?.fontconfig ? { FONTCONFIG_FILE: path.join(own, record.libraries.fontconfig) } : {}),
  }
  return { label, launch: async (flags) => ({ command: record.executable, args: [...(record.sandbox === false ? ["--no-sandbox"] : []), ...flags], env }) }
}

// Main once improvised a browser's system libraries itself (apt-get download, dpkg-deb and
// LD_LIBRARY_PATH outside the project); the browser is NurelCode's to provide, and every failure says so.
const OWN_BROWSER = "Do not install a browser, system packages or shared libraries for it yourself (no apt, apt-get download, dpkg-deb, patchelf or LD_LIBRARY_PATH): NurelCode provides the browser."
const STARTUP = /before it was ready|did not start its DevTools/

// Run view with the browser workflow_app_view uses: the user's NURELCODE_BROWSER, NurelCode's own
// browser, then one found on this machine. Without one that starts, the user is asked once, in the
// runtime's prompt, to let NurelCode install its own, and the view runs with it.
export async function withBrowser(context, view, { env = process.env, pin = BROWSER, find } = {}) {
  const managed = env.NURELCODE_BROWSER ? undefined : await managedBrowser({ env, pin }).catch(() => undefined)
  const found = managed ?? await (find ?? (await import("../../app-view.js")).findBrowser)(env)
  if (!found && env.NURELCODE_BROWSER) throw new Error(`NURELCODE_BROWSER names ${env.NURELCODE_BROWSER}, which does not exist; the user can correct or unset it`)
  if (!found) return view(await installWithConsent(context, "No Chrome or Chromium was found on this machine", { env, pin }))
  return view(found).catch(async (error) => {
    if (managed && STARTUP.test(error.message)) throw new Error(`NurelCode's browser could not start: ${error.message}. ${OWN_BROWSER} Tell the user; nurelcode plugin remove browser, then nurelcode plugin add browser, sets it up again.`)
    if (managed || env.NURELCODE_BROWSER || !STARTUP.test(error.message)) throw error
    return view(await installWithConsent(context, `The browser at ${found} could not start (${error.message})`, { env, pin }))
  })
}

// The runtime asks the user (permission browser_install, never remembered); progress shows on the
// tool call, and a refusal or failure tells the caller to leave the browser to NurelCode and the user.
async function installWithConsent(context, reason, { env, pin }) {
  const target = browserTarget({ env, pin })
  await context.ask({ permission: "browser_install", patterns: [`Chrome for Testing ${pin.version} into ${target.folder}`], always: [],
    metadata: { version: pin.version, folder: target.folder, reason } }).catch((error) => {
    throw new Error(`${reason}, and the user did not allow NurelCode to install its own browser (${error.message}). The app was not viewed. ${OWN_BROWSER} Tell the user that viewing needs it: they can run nurelcode plugin add browser, or set NURELCODE_BROWSER to a Chromium-based browser.`)
  })
  const installed = await installBrowser({ env, pin, signal: context.abort, progress: (text) => context.metadata?.({ title: text }) }).catch((error) => {
    throw new Error(`NurelCode could not install its browser: ${error.message} The app was not viewed. ${OWN_BROWSER} Tell the user what failed; nurelcode plugin status browser shows the browser's state.`)
  })
  return browserLaunch(installed.record)
}

// Install the pinned browser once: download, check, unpack, give it the libraries it lacks, prove it
// shows a local page, then record it. A second install while one runs waits for it; an install of
// the version already recorded does nothing. method: auto (default), native or container.
export async function installBrowser({ env = process.env, pin = BROWSER, method = env.NURELCODE_BROWSER_METHOD || "auto", progress = () => {}, signal, platform = process.platform, arch = process.arch, run } = {}) {
  if (!METHODS.includes(method)) throw new Error(`Unknown browser method ${method}; use ${METHODS.join(", ")}`)
  const target = browserTarget({ env, pin, platform, arch })
  await mkdir(target.folder, { recursive: true, mode: 0o700 })
  return withLock(installLock(env), async () => {
    const existing = await readBrowser({ env, pin, platform, arch })
    if (existing && (method === "auto" || existing.method === method)) return { record: existing, already: true }
    if (!existing) await unpackBrowser(target, { progress, signal })
    const record = await prepareBrowser(target, { env, method, platform, progress, signal, run })
    await writeFile(path.join(target.folder, `${RECORD}.${process.pid}`), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    await rename(path.join(target.folder, `${RECORD}.${process.pid}`), path.join(target.folder, RECORD))
    // Builds of earlier pins are replaced by this one.
    const others = (await readdir(path.dirname(target.folder))).filter((name) => /^\d+\.\d+\.\d+\.\d+$/.test(name) && name !== target.version)
    await Promise.all(others.map((name) => rm(path.join(path.dirname(target.folder), name), { recursive: true, force: true })))
    return { record: { ...record, folder: target.folder, executable: target.executable }, already: false }
  }, { timeoutMs: 15 * 60000, operation: "browser install" })
}

// Remove every browser NurelCode installed.
export async function removeBrowser({ env = process.env } = {}) {
  const home = browserHome(env)
  if (!(await access(home).then(() => true, () => false))) return undefined
  // Under the install's lock: an install under way finishes first, and none starts while this removes.
  return withLock(installLock(env), async () => {
    const present = await access(home).then(() => true, () => false)
    await rm(home, { recursive: true, force: true })
    return present ? home : undefined
  }, { timeoutMs: 30 * 60000 })
}

// The lock an install and a removal take, beside the browsers' folder so a removal can take that folder whole.
const installLock = (env) => path.join(path.dirname(browserHome(env)), "browser-install")

// NurelCode's own browser as nurelcode plugin status browser describes it.
export async function browserStatus(options = {}) {
  const target = browserTarget(options)
  const record = await readBrowser(options)
  if (!record) return `NurelCode's browser (Chrome for Testing ${target.version}) is not installed. nurelcode plugin add browser installs it\nIt would go to ${target.folder}\n`
  const libraries = record.libraries?.packages?.length ? `\nLibraries: ${record.libraries.packages.length} ${record.libraries.manager} packages unpacked in ${path.join(record.folder, "libs")} (${record.libraries.packages.map((item) => item.name).join(", ")})` : ""
  return [`NurelCode's browser: Chrome for Testing ${record.version} (${record.platform}), installed ${record.installedAt}`,
    `Runs: ${record.method === "container" ? `in ${record.container.runtime} from ${record.container.image}` : record.executable}${record.sandbox === false ? " (without Chrome's sandbox: this system does not allow it)" : ""}`,
    `Checked: showed a local page${record.checked?.title ? ` ("${record.checked.title}")` : ""} at ${record.checked?.at ?? record.installedAt}${libraries}`, ""].join("\n")
}

// A download that sends no bytes for STALL_MS stops, as does one past MOST_BYTES (the pins carry no
// size; every Chrome for Testing archive is well under it), before its checksum is ever taken.
const STALL_MS = 60000
const MOST_BYTES = 512 * 1024 ** 2

// Download and check the archive, then unpack it in place of any earlier, unrecorded attempt.
async function unpackBrowser(target, { progress, signal }) {
  const archive = path.join(target.folder, `download-${randomUUID().slice(0, 8)}.zip`)
  const staging = path.join(target.folder, `staging-${randomUUID().slice(0, 8)}`)
  try {
    progress(`Downloading Chrome for Testing ${target.version}`)
    const stalled = new AbortController()
    const idle = setTimeout(() => stalled.abort(new Error(`Downloading ${target.url} stopped: nothing came for ${STALL_MS / 1000} s`)), STALL_MS)
    const bound = signal ? AbortSignal.any([signal, stalled.signal]) : stalled.signal
    const response = await fetch(target.url, { signal: bound }).catch((error) => { clearTimeout(idle); throw stalled.signal.aborted ? stalled.signal.reason : error })
    if (!response.ok || !response.body) {
      clearTimeout(idle)
      throw new Error(`Downloading ${target.url} failed: HTTP ${response.status}`)
    }
    const total = Number(response.headers.get("content-length")) || 0
    const hash = createHash("sha256")
    let received = 0
    let shown = -1
    await pipeline(Readable.fromWeb(response.body), async function* (source) {
      for await (const chunk of source) {
        idle.refresh()
        hash.update(chunk)
        received += chunk.length
        if (received > MOST_BYTES) throw new Error(`Downloading ${target.url} stopped: it sent more than ${MOST_BYTES / 1024 ** 2} MB; nothing was installed`)
        const percent = total ? Math.floor(received / total * 100) : -1
        if (percent !== shown && percent % 10 === 0) { shown = percent; progress(`Downloading Chrome for Testing ${target.version}: ${percent}%`) }
        yield chunk
      }
    }, createWriteStream(archive, { mode: 0o600 }), { signal: bound }).catch((error) => { throw stalled.signal.aborted ? stalled.signal.reason : error }).finally(() => clearTimeout(idle))
    const digest = hash.digest("hex")
    if (digest !== target.sha256) throw new Error(`The downloaded browser does not match its pinned checksum (SHA-256 ${digest}, expected ${target.sha256}); nothing was installed`)
    progress("Unpacking the browser")
    await extractZip(archive, staging)
    const unpacked = path.join(target.folder, path.basename(path.dirname(target.executable)))
    await rm(unpacked, { recursive: true, force: true })
    await rename(path.join(staging, path.basename(unpacked)), unpacked)
  } finally {
    await Promise.all([rm(archive, { force: true }), rm(staging, { recursive: true, force: true })])
  }
}

// Choose how this browser runs here and prove it shows a local page: as it is; in a container when
// it lacks libraries or fonts and one is available (or asked for); or with them unpacked beside it.
async function prepareBrowser(target, { env, method, platform, progress, signal, run }) {
  const base = { version: target.version, platform: target.platform, sha256: target.sha256, installedAt: new Date().toISOString() }
  const native = { ...base, method: "native", folder: target.folder, executable: target.executable }
  if (platform !== "linux") {
    if (method === "container") throw new Error("The container method is for Linux; on this system NurelCode's browser runs natively")
    return finish(native, await checkBrowser(native, progress))
  }
  const { fontsNeeded, missingLibraries, resolveLibraries } = await import("../libraries.js")
  const missing = await missingLibraries(target.executable, { env, run })
  const fonts = await fontsNeeded(env)
  if (!missing.length && !fonts && method !== "container") return finish(native, await sandboxed(native, progress))
  const failures = []
  if (method !== "native") {
    const { findContainerRuntime, pullImage } = await import("./container.js")
    const runtime = await findContainerRuntime({ env, run })
    if (!runtime && method === "container") throw new Error("No working container runtime was found (rootless podman or docker); run nurelcode plugin add browser without --container to use the browser natively")
    if (runtime) {
      progress(`Preparing the browser's container image with ${runtime.runtime}`)
      const contained = { ...base, method: "container", folder: target.folder, executable: target.executable, sandbox: false,
        container: { ...runtime, image: await pullImage(runtime, { env, signal, run }) } }
      const checked = await checkBrowser(contained, progress).catch((error) => { failures.push(`in ${runtime.runtime}: ${error.message}`) })
      if (checked) return finish(contained, checked)
      if (method === "container") throw new Error(`NurelCode's browser could not show a page in ${runtime.runtime}: ${failures[0]}`)
    }
  }
  progress(`Fetching ${[missing.length && `${missing.length} missing system libraries`, fonts && "fonts"].filter(Boolean).join(" and ")} without root`)
  const libraries = await resolveLibraries({ executable: target.executable, folder: path.join(target.folder, "libs"), env, progress, signal, run })
  return finish({ ...native, libraries }, await sandboxed({ ...native, libraries }, progress).catch((error) => {
    throw new Error(`${error.message}${failures.length ? ` (the container attempt failed too: ${failures.join("; ")})` : ""}`)
  }))
}

// Chrome's sandbox needs unprivileged user namespaces, which some Linux systems (Ubuntu 24.04 and
// later, through AppArmor) refuse to a browser not installed by the system. The browser then runs
// without it, as Playwright runs Chromium on Linux: it only opens this machine's own servers.
async function sandboxed(record, progress) {
  return checkBrowser(record, progress).then((checked) => ({ ...checked, sandbox: true }), (error) => {
    if (!/sandbox|namespace|zygote/i.test(error.message)) throw error
    progress("Chrome's sandbox is not allowed on this system; checking the browser without it")
    return checkBrowser({ ...record, sandbox: false }, progress).then((checked) => ({ ...checked, sandbox: false }))
  })
}

function finish(record, checked) {
  const { folder, executable, ...kept } = record
  return { ...kept, ...(checked.sandbox === undefined ? {} : { sandbox: checked.sandbox }), checked: { at: new Date().toISOString(), title: checked.title } }
}

// Prove the browser works the way workflow_app_view uses it: show a page this machine serves.
async function checkBrowser(record, progress) {
  progress("Checking that the browser shows a local page")
  return { title: await showLocalPage(browserLaunch(record)), sandbox: record.sandbox }
}

// The browser workflow_app_view would use now (as withBrowser chooses it, without installing)
// shows a local page: nurelcode plugin status browser's health check. Resolves { ok, detail }.
export async function browserHealth({ env = process.env, pin = BROWSER, find } = {}) {
  const managed = env.NURELCODE_BROWSER ? undefined : await managedBrowser({ env, pin }).catch(() => undefined)
  const found = managed ?? await (find ?? (await import("../../app-view.js")).findBrowser)(env)
  if (!found) return { ok: false, detail: "No browser to check: none is installed or found on this machine." }
  return showLocalPage(found).then(() => ({ ok: true, detail: `${managed?.label ?? found} showed a local page.` }), (error) => ({ ok: false, detail: `${managed?.label ?? found} could not show a local page: ${error.message}` }))
}

// Resolves the title the browser showed for a page this machine serves.
async function showLocalPage(browser) {
  const { viewApp } = await import("../../app-view.js")
  const server = http.createServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8")
    response.end("<!doctype html><title>NurelCode browser check</title><h1 style=\"font-family:sans-serif\">NurelCode browser check</h1>")
  })
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve))
  try {
    const view = await viewApp(`http://127.0.0.1:${server.address().port}/`, { browser, waitMs: 100, width: 400, height: 200, timeoutMs: 60000 })
    if (view.title !== "NurelCode browser check") throw new Error(`The browser showed "${view.title}" instead of the check page`)
    return view.title
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

const inflate = promisify(zlib.inflateRaw)

// A zip reader for the browser archive (Node.js has no unzip): the central directory names each
// entry, its Unix mode and its local header. Entries that would land outside the folder, including
// through a link, are refused; the archive's checksum is already verified.
export async function extractZip(file, destination) {
  const zip = await readFile(file)
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]), Math.max(0, zip.length - 22))
  if (end < 0) throw new Error(`${file} is not a zip archive`)
  const count = zip.readUInt16LE(end + 10)
  if (count === 0xffff || zip.readUInt32LE(end + 16) === 0xffffffff) throw new Error("ZIP64 archives are not supported")
  const root = path.resolve(destination)
  await mkdir(root, { recursive: true })
  let offset = zip.readUInt32LE(end + 16)
  const inside = (target) => target.startsWith(`${root}${path.sep}`)
  for (let index = 0; index < count; index++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error(`${file} has a damaged central directory`)
    const method = zip.readUInt16LE(offset + 10)
    const size = zip.readUInt32LE(offset + 24)
    const name = zip.toString("utf8", offset + 46, offset + 46 + zip.readUInt16LE(offset + 28))
    const mode = zip.readUInt32LE(offset + 38) >>> 16
    const local = zip.readUInt32LE(offset + 42)
    const compressed = zip.readUInt32LE(offset + 20)
    offset += 46 + zip.readUInt16LE(offset + 28) + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32)
    const target = path.resolve(root, name)
    if (!inside(target)) throw new Error(`The archive entry ${name} would land outside ${root}`)
    if (name.endsWith("/")) { await mkdir(target, { recursive: true }); continue }
    if (zip.readUInt32LE(local) !== 0x04034b50) throw new Error(`${file} has a damaged entry ${name}`)
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const raw = zip.subarray(start, start + compressed)
    if (![0, 8].includes(method)) throw new Error(`The archive entry ${name} uses compression method ${method}, which is not supported`)
    // Inflated off the runtime's thread (the browser's largest entry is over 100 MB), and never past its stated size.
    const data = method === 8 ? await inflate(raw, { maxOutputLength: size + 1 }) : raw
    if (data.length !== size) throw new Error(`The archive entry ${name} unpacked to ${data.length} bytes instead of ${size}`)
    await mkdir(path.dirname(target), { recursive: true })
    if ((mode & 0o170000) === 0o120000) {
      if (!inside(path.resolve(path.dirname(target), data.toString("utf8")))) throw new Error(`The archive link ${name} points outside ${root}`)
      await symlink(data.toString("utf8"), target)
      continue
    }
    await writeFile(target, data, { mode: mode & 0o777 || 0o644 })
  }
}
