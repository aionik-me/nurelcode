import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { access, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { xdgFolders } from "../folders.js"

// What install-backed plugins share (src/plugins/catalog.js): running system tools, and the shared
// libraries their programs (the browser, Blender) need on Linux, fetched without root: the
// distribution's own packages are downloaded with its package manager (apt-get download, dnf
// download), unpacked into the program's private folder, and given to that program alone through
// LD_LIBRARY_PATH. Nothing is installed on the system. Packages repeat until the dynamic linker
// finds every library.

// Debian and Ubuntu packages for the libraries Chrome's headless shell and Blender link, newest name
// first (Ubuntu 24.04 renamed many with t64). A library missing here is guessed from its name.
const DEBIAN = {
  "libasound.so.2": ["libasound2t64", "libasound2"], "libatk-1.0.so.0": ["libatk1.0-0t64", "libatk1.0-0"],
  "libatk-bridge-2.0.so.0": ["libatk-bridge2.0-0t64", "libatk-bridge2.0-0"], "libatspi.so.0": ["libatspi2.0-0t64", "libatspi2.0-0"],
  "libcups.so.2": ["libcups2t64", "libcups2"], "libdbus-1.so.3": ["libdbus-1-3"], "libdrm.so.2": ["libdrm2"], "libgbm.so.1": ["libgbm1"],
  "libglib-2.0.so.0": ["libglib2.0-0t64", "libglib2.0-0"], "libgobject-2.0.so.0": ["libglib2.0-0t64", "libglib2.0-0"],
  "libgio-2.0.so.0": ["libglib2.0-0t64", "libglib2.0-0"], "libgmodule-2.0.so.0": ["libglib2.0-0t64", "libglib2.0-0"],
  "libnspr4.so": ["libnspr4"], "libplc4.so": ["libnspr4"], "libplds4.so": ["libnspr4"], "libnss3.so": ["libnss3"], "libnssutil3.so": ["libnss3"],
  "libsmime3.so": ["libnss3"], "libX11.so.6": ["libx11-6"], "libXcomposite.so.1": ["libxcomposite1"], "libXdamage.so.1": ["libxdamage1"],
  "libXext.so.6": ["libxext6"], "libXfixes.so.3": ["libxfixes3"], "libXrandr.so.2": ["libxrandr2"], "libXrender.so.1": ["libxrender1"],
  "libXi.so.6": ["libxi6"], "libXau.so.6": ["libxau6"], "libXdmcp.so.6": ["libxdmcp6"], "libxcb.so.1": ["libxcb1"], "libxkbcommon.so.0": ["libxkbcommon0"],
  "libexpat.so.1": ["libexpat1"], "libudev.so.1": ["libudev1"], "libpango-1.0.so.0": ["libpango-1.0-0"], "libcairo.so.2": ["libcairo2"],
  "libvulkan.so.1": ["libvulkan1"], "libffi.so.8": ["libffi8"], "libpcre2-8.so.0": ["libpcre2-8-0"], "libwayland-server.so.0": ["libwayland-server0"],
  "libxshmfence.so.1": ["libxshmfence1"], "libgcc_s.so.1": ["libgcc-s1"], "libatomic.so.1": ["libatomic1"], "libz.so.1": ["zlib1g"],
  "libSM.so.6": ["libsm6"], "libICE.so.6": ["libice6"], "libXxf86vm.so.1": ["libxxf86vm1"], "libGL.so.1": ["libgl1"], "libGLX.so.0": ["libglx0"],
  "libGLdispatch.so.0": ["libglvnd0"], "libEGL.so.1": ["libegl1"],
}
const FONTS = { apt: ["fonts-liberation", "fonts-dejavu-core"], dnf: ["liberation-sans-fonts", "dejavu-sans-fonts"] }
const MANAGERS = { apt: ["apt-get", "apt-cache", "dpkg-deb"], dnf: ["dnf", "rpm2cpio", "cpio"] }
const ROUNDS = 8

// Shared libraries the dynamic linker cannot find for this program, as ldd reports them.
export async function missingLibraries(executable, { env, run = runTool } = {}) {
  // A script or static program needs no shared libraries.
  const result = await run("ldd", [executable], { env, timeoutMs: 30000 }).catch((error) => {
    if (/not a dynamic executable/.test(`${error.stdout}${error.stderr}`)) return { stdout: "" }
    throw error
  })
  return parseLdd(result.stdout)
}

export function parseLdd(text) {
  return [...new Set(text.split("\n").map((line) => /^\s*(\S+)\s+=>\s+not found/.exec(line)?.[1]).filter(Boolean))]
}

// Whether text would render: Chrome's bundled fontconfig reads the system's configuration, and a
// system without fonts (a minimal server) shows pages with no text at all.
export async function fontsNeeded(env = process.env) {
  const home = env.HOME || homedir()
  const folders = ["/usr/share/fonts", "/usr/local/share/fonts", path.join(xdgFolders(env).data, "fonts"), path.join(home, ".fonts")]
  const found = await Promise.all(folders.map((folder) => readdir(folder, { recursive: true }).then((names) => names.some((name) => /\.(ttf|otf|ttc|pfb)$/i.test(name)), () => false)))
  const configured = await access("/etc/fonts/fonts.conf").then(() => true, () => false)
  return !configured || !found.some(Boolean)
}

// Which package manager can fetch packages here without root, from /etc/os-release and the tools on PATH.
export async function packageManager({ env = process.env, osRelease = "/etc/os-release" } = {}) {
  const release = parseOsRelease(await readFile(osRelease, "utf8").catch(() => ""))
  const names = [release.ID, ...(release.ID_LIKE ?? "").split(/\s+/)].filter(Boolean)
  const manager = names.some((name) => ["debian", "ubuntu"].includes(name)) ? "apt" : names.some((name) => ["fedora", "rhel", "centos"].includes(name)) ? "dnf" : undefined
  const tools = manager ? await Promise.all(MANAGERS[manager].map((tool) => onPath(tool, env))) : []
  return { manager, name: release.PRETTY_NAME ?? release.NAME ?? "this Linux system", missingTools: MANAGERS[manager]?.filter((_, index) => !tools[index]) ?? [] }
}

export function parseOsRelease(text) {
  return Object.fromEntries(text.split("\n").map((line) => /^([A-Z_]+)=(.*)$/.exec(line.trim())).filter(Boolean).map((match) => [match[1], match[2].replace(/^"(.*)"$/, "$1")]))
}

// Debian package names that may provide a library: the known ones, else Debian's naming rule
// (libfoo.so.3 in libfoo3, libfoo2.so.4 in libfoo2-4), Ubuntu's t64 name first.
export function debianCandidates(library) {
  if (Object.hasOwn(DEBIAN, library)) return DEBIAN[library]
  const match = /^(lib[\w+.-]+?)\.so(?:\.(\d+))?/.exec(library)
  if (!match) return []
  const stem = match[1].toLowerCase()
  const name = match[2] === undefined ? stem : /\d$/.test(stem) ? `${stem}-${match[2]}` : `${stem}${match[2]}`
  return [`${name}t64`, name]
}

// The one command someone with root runs to give the system those libraries instead.
export function sudoCommand(manager, libraries) {
  if (manager === "apt") return `sudo apt-get install -y ${[...new Set(libraries.map((library) => debianCandidates(library).at(-1)).filter(Boolean))].join(" ")}`
  if (manager === "dnf") return `sudo dnf install -y ${libraries.map((library) => `'${library}()(64bit)'`).join(" ")}`
}

// Fetch and unpack packages into folder until the program's libraries all resolve, and fonts when
// it draws text (fonts) and the system has none. Returns the install record's libraries: the
// folders for LD_LIBRARY_PATH and the fontconfig file (relative to folder), and each package with
// its checksum. label names the program in errors.
export async function resolveLibraries({ executable, folder, env = process.env, progress = () => {}, run = runTool, osRelease, signal, label = "NurelCode's browser", fonts = true }) {
  const system = await packageManager({ env, osRelease })
  const unsupported = (libraries, why) => new Error(`${label} needs shared libraries this machine lacks (${libraries.join(", ")}). ${why} `
    + (sudoCommand(system.manager, libraries) ? `Someone with root can install them instead: ${sudoCommand(system.manager, libraries)}` : "Someone with root can install the packages that provide them with the system's package manager."))
  const root = path.join(folder, "root")
  const downloads = path.join(folder, "packages")
  await rm(folder, { recursive: true, force: true })
  await mkdir(downloads, { recursive: true, mode: 0o700 })
  await mkdir(root, { recursive: true })
  const packages = []
  const textFonts = fonts && await fontsNeeded(env)
  const wanted = textFonts && system.manager ? [...FONTS[system.manager]] : []
  for (let round = 1; ; round++) {
    const libraryPath = await libraryFolders(root)
    const missing = await missingLibraries(executable, { env: { ...env, LD_LIBRARY_PATH: libraryPath.map((item) => path.join(folder, item)).join(":") }, run })
    if (!missing.length && !wanted.length) return { manager: system.manager, path: libraryPath, ...(textFonts ? { fontconfig: await writeFontconfig(folder) } : {}), packages }
    if (!system.manager) throw unsupported(missing, `NurelCode fetches them without root on Debian, Ubuntu and Fedora; this is ${system.name}.`)
    if (system.missingTools.length) throw unsupported(missing, `Fetching them without root needs ${system.missingTools.join(", ")}, which ${system.name} does not have.`)
    if (round > ROUNDS) throw unsupported(missing, `They were still missing after ${ROUNDS} rounds of packages.`)
    const chosen = await choosePackages(system.manager, missing, { run, env })
    const unknown = missing.filter((library) => !chosen.has(library))
    if (unknown.length) throw unsupported(unknown, `${system.name}'s package lists name no package for them.`)
    const fetch = [...new Set([...chosen.values(), ...wanted.splice(0)])].filter((name) => !packages.some((item) => item.name === name))
    if (!fetch.length) throw unsupported(missing, "The packages that should provide them did not.")
    progress(`Fetching ${fetch.join(", ")}`)
    const files = await download(system.manager, fetch, downloads, { run, env, signal }).catch((error) => {
      throw unsupported(missing, `${system.manager === "apt" ? "apt-get download" : "dnf download"} failed (${error.message}); if the package lists are out of date, an update by root fixes it.`)
    })
    for (const file of files) {
      await unpack(system.manager, path.join(downloads, file), root, { run, env })
      const name = fetch.find((item) => file.startsWith(`${item}_`) || file.startsWith(`${item}-`)) ?? file
      packages.push({ name, file, sha256: createHash("sha256").update(await readFile(path.join(downloads, file))).digest("hex") })
    }
  }
}

// One package for each library: the first candidate the package lists know.
async function choosePackages(manager, libraries, { run, env }) {
  if (manager === "dnf") {
    const found = await Promise.all(libraries.map((library) => run("dnf", ["repoquery", "-q", "--whatprovides", `${library}()(64bit)`, "--qf", "%{name}\n"], { env, timeoutMs: 300000 })
      .then((result) => result.stdout.split("\n").map((line) => line.trim()).find(Boolean), () => undefined)))
    return new Map(libraries.flatMap((library, index) => found[index] ? [[library, found[index]]] : []))
  }
  const candidates = [...new Set(libraries.flatMap(debianCandidates))]
  const known = new Set(Object.entries(parsePolicy((await run("apt-cache", ["policy", ...candidates], { env, timeoutMs: 60000 })).stdout)).filter(([, candidate]) => candidate && candidate !== "(none)").map(([name]) => name))
  return new Map(libraries.flatMap((library) => {
    const name = debianCandidates(library).find((candidate) => known.has(candidate))
    return name ? [[library, name]] : []
  }))
}

// apt-cache policy: each package's candidate version, "(none)" for a name only other packages provide.
export function parsePolicy(text) {
  const result = {}
  let current
  for (const line of text.split("\n")) {
    const name = /^(\S+):$/.exec(line)?.[1]
    if (name) { current = name; result[name] = undefined; continue }
    const candidate = /^\s+Candidate:\s*(\S+)/.exec(line)?.[1]
    if (candidate && current) result[current] = candidate
  }
  return result
}

async function download(manager, names, folder, { run, env, signal }) {
  const before = new Set(await readdir(folder))
  if (manager === "apt") await run("apt-get", ["download", ...names], { cwd: folder, env, timeoutMs: 600000, signal })
  else await run("dnf", ["download", "--destdir", folder, ...names], { env, timeoutMs: 600000, signal })
  return (await readdir(folder)).filter((file) => !before.has(file) && /\.(deb|rpm)$/.test(file)).sort()
}

async function unpack(manager, file, root, { run, env }) {
  if (manager === "apt") return run("dpkg-deb", ["-x", file, root], { env, timeoutMs: 120000 })
  // The file name reaches the shell as an argument, never as script text.
  return run("sh", ["-c", "rpm2cpio \"$1\" | cpio -idm --quiet", "sh", file], { cwd: root, env, timeoutMs: 120000 })
}

// Folders under root that hold shared libraries, relative to root's parent.
async function libraryFolders(root) {
  const names = await readdir(root, { recursive: true }).catch(() => [])
  return [...new Set(names.filter((name) => /(^|\/)lib[^/]*\.so(\.\d+)*$/.test(name)).map((name) => path.join("root", path.dirname(name))))].sort()
}

// The browser's own fontconfig file: its unpacked fonts, the system's usual font folders, the
// families Chrome asks for by default (Times New Roman, Arial, Courier New and the generic names)
// mapped to the unpacked ones, then the system configuration when there is one.
async function writeFontconfig(folder) {
  const own = path.join(folder, "root", "usr", "share", "fonts")
  const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  const aliases = [[["serif", "Times New Roman", "Times"], ["Liberation Serif", "DejaVu Serif"]], [["sans-serif", "Arial", "Helvetica"], ["Liberation Sans", "DejaVu Sans"]],
    [["monospace", "Courier New", "Courier"], ["Liberation Mono", "DejaVu Sans Mono"]]]
    .flatMap(([names, prefer]) => names.map((name) => `  <alias binding="same"><family>${name}</family><prefer>${prefer.map((family) => `<family>${family}</family>`).join("")}</prefer></alias>\n`)).join("")
  await writeFile(path.join(folder, "fonts.conf"), `<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">\n<fontconfig>\n`
    + `  <dir>${escape(own)}</dir>\n  <dir>/usr/share/fonts</dir>\n  <dir>/usr/local/share/fonts</dir>\n  <dir prefix="xdg">fonts</dir>\n${aliases}`
    + `  <cachedir>${escape(path.join(folder, "fontcache"))}</cachedir>\n  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>\n</fontconfig>\n`)
  return "fonts.conf"
}

async function onPath(tool, env) {
  const found = await Promise.all((env.PATH ?? "").split(":").filter(Boolean).map((folder) => access(path.join(folder, tool)).then(() => true, () => false)))
  return found.some(Boolean)
}

// Run a program to its end and collect its output, for the helpers that call system tools; a
// failure carries the tool's own error text.
export function runTool(command, args, { env, timeoutMs = 120000, cwd, signal } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env: env ? { ...process.env, ...env } : process.env, timeout: timeoutMs, cwd, signal, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(Object.assign(new Error(`${path.basename(command)} ${args.slice(0, 3).join(" ")} failed: ${String(stderr || error.message).trim().split("\n").slice(-3).join(" ")}`), { code: error.code, stdout, stderr }))
      resolve({ stdout, stderr })
    })
  })
}
