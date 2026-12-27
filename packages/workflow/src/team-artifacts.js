import { lstat, opendir, readFile, realpath, rm } from "node:fs/promises"
import path from "node:path"
import { setImmediate } from "node:timers/promises"
import { RUNTIME } from "./engine/index.js"

// git runs through src/team-worktree.js, imported where it runs: the team's settings read this
// module (src/team-config.js), and with that one would load the team store into every launch.
const RESERVED = [".git", ".nurel", RUNTIME.projectFolder]
// Only compiled patterns are shared: every call still matches its current value. Bound both
// the number and length retained, since command and path scopes come from different projects.
const TASK_PATTERNS = new Map()
const normalized = (value) => value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
// **/NAME: a file or folder called NAME at any depth (web/node_modules as well as node_modules), with
// everything under it, as in .gitignore; never inside a reserved runtime folder.
const ANY_DEPTH = /^\*\*\/([^*?/\\]+)$/

export function validateArtifacts(patterns, label = "team.worktreeArtifacts") {
  if (!Array.isArray(patterns) || patterns.length > 64 || patterns.some((pattern) => {
    if (typeof pattern !== "string" || !pattern || pattern.trim() !== pattern || pattern.length > 200 || pattern.includes("\0")
      || /^[\\/]|^[a-z]:/i.test(pattern) || pattern.split(/[\\/]/).includes("..")) return true
    const first = (ANY_DEPTH.exec(pattern)?.[1] ?? normalized(pattern).split("/")[0]).normalize("NFC").toLowerCase()
    return !first || first === "." || RESERVED.some((name) => matchesTaskPattern(name, first))
  })) throw new Error(`Invalid ${label}; use up to 64 relative paths/globs without .. or reserved runtime paths (**/NAME names a literal folder at any depth, not **/*.ext; e.g. ["dist", "web/build", "**/coverage"])`)
  return patterns
}

// Godot asset extensions for which Godot generates a regular "<asset>.import" sidecar during
// headless checks and imports. Allowed beside its exact tracked peer only when Godot is enabled,
// never as a frozen writer artifact (so coders can still commit deliberate .import settings).
const GODOT_IMPORTABLE_EXTS = new Set([
  ".glb", ".gltf", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".bmp", ".tga", ".hdr", ".exr",
  ".obj", ".fbx", ".dae", ".escn", ".wav", ".ogg", ".mp3", ".ttf", ".otf", ".woff", ".woff2",
])

/**
 * Whether filename is a new (untracked) Godot "<tracked-asset>.import" sidecar beside an exact
 * tracked peer in trackedSet, outside reserved folders and with no path traversal.
 */
export function isGodotImportSidecar(filename, trackedSet) {
  if (typeof filename !== "string" || !filename || filename.endsWith("/") || !(trackedSet instanceof Set)) return false
  const name = filename.replaceAll("\\", "/")
  if (!name.endsWith(".import") || path.isAbsolute(name) || name.includes("\0")) return false
  const peer = name.slice(0, -7)
  return trackedSet.has(peer) && !trackedSet.has(name) && godotAssetPath(peer)
}

function godotAssetPath(name, extensions = GODOT_IMPORTABLE_EXTS) {
  const parts = name.split("/").map((part) => part.normalize("NFC").toLowerCase())
  return !RESERVED.includes(parts[0]) && !parts.some((part) => [".", "..", "", ".git"].includes(part))
    && extensions.has(path.posix.extname(name).toLowerCase())
}

// Dependency folders a setup command fills, and Godot's import cache (.godot), which workflow_godot and
// Godot's editor rebuild in any checkout of a Godot project; none belongs in a repository.
export const DEPENDENCY_FOLDERS = ["node_modules", ".venv", "venv", "target", ".gradle", ".godot"]

// The extra paths a task's checkouts may hold beside its tracked files, frozen with the task:
// team.worktreeArtifacts, and every dependency folder a setup or test fills (npm install's
// node_modules, say) unless the project tracks it (dependencies: **/NAME when the base tracks no
// path through one at any depth, so web/node_modules counts too, else NAME when it tracks none at
// the root). A JS project's review once failed on every attempt because its setup made
// node_modules, and a web app's tests in web/ lost every result to web/node_modules.
export function taskArtifacts(team = {}, dependencies = []) {
  return [...new Set([...team.worktreeArtifacts ?? [], ...dependencies.filter((folder) => DEPENDENCY_FOLDERS.includes(ANY_DEPTH.exec(folder)?.[1] ?? folder))])]
}

// The paths kept in a coder's worktree from one task to its next: team.worktreeCache when set,
// else the artifact paths that name node_modules, which still works after its checkout moves and
// holds no build output. A virtualenv records its absolute path (scripts and editable installs
// would run another checkout's code) and a target folder keeps stale classes, so those are kept
// only when named. Only artifacts can be kept: any other extra file stops review and cleanup.
export function worktreeCache(team = {}) {
  return team.worktreeCache ?? (team.worktreeArtifacts ?? []).filter((pattern) => normalized(pattern).split("/")
    .some((part) => part.replace(/[*?]/g, "") === "node_modules"))
}

// A literal directory grants its subtree, and **/NAME grants NAME's subtree at any depth. Other
// wildcards have the same semantics as native permissions (* spans slashes); no filename is
// implicitly an artifact.
export function matchesArtifact(filename, patterns) {
  return patterns.some((pattern) => {
    const selected = normalized(pattern)
    const name = filename.replace(/\/+$/, "")
    const nested = ANY_DEPTH.exec(selected)?.[1]
    if (nested) {
      const parts = name.split("/")
      return parts.includes(nested) && !parts.includes(".git") && !RESERVED.includes(parts[0].normalize("NFC").toLowerCase())
    }
    return /[*?]/.test(selected) ? matchesTaskPattern(name, selected) || matchesTaskPattern(filename, selected)
      : name === selected || name.startsWith(`${selected}/`)
  })
}

// Matches installed runtime 1.4.3 Wildcard.match, rather than shell/minimatch
// globs: * spans slashes, ? spans one character, other regexp syntax is literal.
export function matchesTaskPattern(value, pattern) {
  const cached = TASK_PATTERNS.get(pattern)
  if (cached) return cached.test(value.replaceAll("\\", "/"))
  const escaped = pattern.replaceAll("\\", "/").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  const compiled = new RegExp(`^${escaped.endsWith(" .*") ? escaped.slice(0, -3) + "( .*)?" : escaped}$`, "s")
  if (typeof pattern === "string" && pattern.length <= 512) {
    TASK_PATTERNS.set(pattern, compiled)
    if (TASK_PATTERNS.size > 128) TASK_PATTERNS.delete(TASK_PATTERNS.keys().next().value)
  }
  return compiled.test(value.replaceAll("\\", "/"))
}

// Porcelain v1 status entries as a person reads them: the first five, and how many more.
export function described(entries) {
  return `${entries.slice(0, 5).map((entry) => `${{ "??": "untracked", "!!": "ignored" }[entry.slice(0, 2)] ?? "changed"} ${entry.slice(3)}`).join(", ")}${entries.length > 5 ? `, ${entries.length - 5} more` : ""}`
}

/**
 * The ignored output in a checkout outside its artifact allowance (a build folder, coverage, a
 * cache, installed dependencies): Git's fresh checkout of the commit has none of it, and it does not
 * change what the commit holds. `status` is the checkout's porcelain v1 status with ignored entries;
 * the paths are as it names them. Only "!!" entries that a .gitignore tracked in the checkout ignores
 * count: a rule in .git/info/exclude, or in a .gitignore a command wrote, is not the commit's, so
 * what only it hides is left for verification to refuse.
 */
export async function ignoredOutput(directory, status, patterns) {
  return ignoredByCommit(directory, status.filter((entry) => entry.startsWith("!! ") && !matchesArtifact(entry.slice(3), patterns)).map((entry) => entry.slice(3)), status)
}

/**
 * Removes the ignored output (ignoredOutput) a command left in a checkout. `directory` is the
 * checkout's canonical path. Each goes only while its folder still resolves inside the checkout, and
 * a link is removed itself, never what it points to. Resolves the paths removed.
 */
export async function clearIgnoredOutput(directory, status, patterns) {
  if (await realpath(directory) !== directory) throw new Error("The checkout no longer resolves to its recorded folder; nothing was removed")
  const output = await ignoredOutput(directory, status, patterns)
  const removed = await Promise.all(output.map((entry) => entry.replace(/\/+$/, "")).map(async (name) => {
    const target = path.resolve(directory, name)
    const parent = await realpath(path.dirname(target)).catch(() => undefined)
    if (!target.startsWith(`${directory}${path.sep}`) || !parent || (parent !== directory && !parent.startsWith(`${directory}${path.sep}`))) return []
    await rm(target, { recursive: true, force: true })
    return [name]
  }))
  return removed.flat()
}

/**
 * Removes newly generated untracked regular Godot "<tracked-asset>.import" sidecars created during
 * a review gate run in canonical `directory`, plus Theora video UIDs, GLB texture copies and their generated
 * sidecars. Leaves tracked files, symlinks, directories,
 * hardlinks, and orphan sidecars untouched so verification refuses them. Resolves paths removed.
 */
export async function clearGodotImportSidecars(directory, status, trackedPaths) {
  if (await realpath(directory) !== directory) throw new Error("The checkout no longer resolves to its recorded folder; nothing was removed")
  const trackedSet = new Set(trackedPaths)
  const extras = new Set(status.filter((entry) => ["??", "!!"].includes(entry.slice(0, 2))).map((entry) => entry.slice(3)))
  const candidates = [...extras].filter((name) => isGodotImportSidecar(name, trackedSet))
  const regular = async (name, max = Infinity) => {
    const target = path.resolve(directory, name)
    if (!target.startsWith(`${directory}${path.sep}`) || await realpath(target).catch(() => undefined) !== target) return
    const info = await lstat(target).catch(() => undefined)
    if (info?.isFile() && info.nlink === 1 && info.size <= max) return target
  }
  // Theora video is loaded directly. Godot gives it a UID instead of an import file.
  // Never treat arbitrary UID files (in particular, script IDs) as disposable.
  const videos = new Set([".ogv"])
  for (const name of extras) {
    if (!name.endsWith(".uid") || trackedSet.has(name) || name.includes("\\") || path.isAbsolute(name)) continue
    const peer = name.slice(0, -4)
    if (!trackedSet.has(peer) || !godotAssetPath(peer, videos) || !await regular(peer)) continue
    const id = await regular(name, 21)
    if (id && /^uid:\/\/[a-z0-9]{1,13}\r?\n?$/.test(await readFile(id, "utf8"))) candidates.push(name)
  }
  // A GLB can import as a scene plus extracted textures. Only clear a pair in
  // this disposable checkout when the image is a byte-for-byte embedded copy.
  // Process one model at a time, and leave ambiguous output for verification.
  const pairs = new Set([...extras].filter((name) => /\.(png|jpg|webp)$/.test(name) && extras.has(`${name}.import`)))
  if (pairs.size) {
    const { embeddedTextures } = await import("./glb-stats.js")
    for (const model of trackedPaths.filter((name) => name.endsWith(".glb") && godotAssetPath(name))) {
      const prefix = `${model.slice(0, -4)}_`
      if (![...pairs].some((name) => name.startsWith(prefix))) continue
      const source = await regular(model, 128 * 1024 * 1024)
      if (!source) continue
      for (const texture of embeddedTextures(await readFile(source))) {
        const name = prefix + texture.name
        if (!pairs.has(name) || /[/\\]/.test(texture.name) || trackedSet.has(name) || trackedSet.has(`${name}.import`)) continue
        const image = await regular(name, texture.data.length)
        const sidecar = await regular(`${name}.import`, 64 * 1024)
        if (!image || !sidecar || !(await readFile(image)).equals(texture.data)) continue
        const metadata = await readFile(sidecar, "utf8")
        if (!/^importer="texture"$/m.test(metadata) || !/^generator_parameters=\{/m.test(metadata)) continue
        candidates.push(name, `${name}.import`)
        pairs.delete(name)
      }
    }
  }
  const removed = await Promise.all(candidates.map(async (name) => {
    const target = await regular(name)
    if (!target) return []
    await rm(target, { force: true })
    return [name]
  }))
  return removed.flat()
}

// The paths a tracked .gitignore ignores, by the rule git check-ignore names for each. A path that
// git would quote (control or non-ASCII characters, quotes, backslashes) is left out: it stays, so
// verification refuses it rather than this reading a quoted name wrongly. A folder that ignores
// itself (pytest, ruff and mypy write a .gitignore of "*" into their caches) is named whole, once
// nothing under it is tracked or shows in status unignored: the folder is the tool's, not the commit's.
async function ignoredByCommit(directory, names, status) {
  const plain = names.filter((name) => /^[\x21-\x7e][\x20-\x7e]*$/.test(name) && !/["\\]/.test(name))
  if (!plain.length) return []
  const { runGit } = await import("./team-worktree.js")
  // In batches, so a run that leaves thousands of ignored files stays within the argument limit.
  const lines = (await Promise.all(Array.from({ length: Math.ceil(plain.length / 500) }, (_, index) => plain.slice(index * 500, index * 500 + 500))
    .map((batch) => runGit(directory, ["-c", "core.excludesFile=/dev/null", "check-ignore", "-v", "--no-index", "--", ...batch])
      .then((bytes) => bytes.toString("utf8").split("\n").filter(Boolean), (error) => { if (error.code === 1) return []; throw error })))).flat()
  // Each line is SOURCE:LINE:PATTERN, a tab, then the path; .git/info/exclude is named by its absolute path.
  const sources = new Map(lines.flatMap((line) => {
    const tab = line.lastIndexOf("\t")
    const source = /^(.*?):\d+:/.exec(line.slice(0, Math.max(tab, 0)))?.[1]
    return tab > 0 && source && !path.isAbsolute(source) && path.posix.basename(source) === ".gitignore" ? [[line.slice(tab + 1), source]] : []
  }))
  if (!sources.size) return []
  const tracked = new Set((await runGit(directory, ["--literal-pathspecs", "ls-files", "-z", "--", ...new Set(sources.values())])).toString("utf8").split("\0").filter(Boolean))
  const own = [...new Set(sources.values())].filter((source) => source !== ".gitignore" && !tracked.has(source) && sources.get(source) === source)
  const folders = (await Promise.all(own.map(async (source) => {
    const folder = `${path.posix.dirname(source)}/`
    if (status.some((entry) => !entry.startsWith("!! ") && entry.slice(3).startsWith(folder))) return []
    return (await runGit(directory, ["--literal-pathspecs", "ls-files", "-z", "--", folder])).length ? [] : [folder]
  }))).flat()
  return [...plain.filter((name) => tracked.has(sources.get(name)) && !folders.some((folder) => name.startsWith(folder))), ...folders]
}

// An ignored directory can hide both symlinks and nested repositories from
// porcelain status. Links may resolve to declared artifacts or tracked candidate
// source inside this checkout; nothing else becomes an allowed extra input.
export async function verifyArtifactPaths(directory, filenames, patterns, { tracked = [], allowExtra, maxEntries = 1000000, deadlineAt = Date.now() + 30000, signal } = {}) {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || !Number.isSafeInteger(deadlineAt) || !Array.isArray(tracked))
    throw new Error("Invalid artifact verification bounds or tracked paths")
  const guard = () => {
    signal?.throwIfAborted()
    if (Date.now() >= deadlineAt) throw new Error("Review artifact verification deadline exceeded; narrow the setup artifacts")
  }
  guard()
  // Each refusal names the path it refuses, relative to the checkout.
  const refused = (message, filename, cause) => new Error(`${message} (${path.relative(directory, filename)})`, { cause })
  if (!filenames.length) return
  if (filenames.length > maxEntries || tracked.length > maxEntries) throw new Error("Review artifact verification entry limit exceeded; narrow the setup artifacts")
  const sources = new Set()
  const folders = new Set()
  let indexed = 0
  for (const filename of tracked) {
    if (++indexed % 2048 === 0) { await setImmediate(); guard() }
    if (typeof filename !== "string" || !filename || path.isAbsolute(filename) || filename.includes("\0") || filename.split(path.sep).some((part) => [".", "..", ""].includes(part)))
      throw new Error("Invalid tracked candidate artifact target")
    sources.add(filename)
    if (sources.size + folders.size > maxEntries) throw new Error("Review artifact verification entry limit exceeded; narrow the setup artifacts")
    for (let parent = path.dirname(filename); parent !== "."; parent = path.dirname(parent)) {
      if (folders.has(parent)) break
      folders.add(parent)
      if (sources.size + folders.size > maxEntries) throw new Error("Review artifact verification entry limit exceeded; narrow the setup artifacts")
    }
  }
  // A folder's entry that is no symlink is already canonical, since its folder was resolved:
  // only the given paths, symlinks and entries of unknown type need realpath.
  const pending = filenames.map((name) => ({ filename: path.resolve(directory, name), canonical: false }))
  const visited = new Set()
  const extraOnly = (filename) => {
    const relative = path.relative(directory, filename)
    return Boolean(relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)
      && !matchesArtifact(relative, patterns) && allowExtra?.(relative))
  }
  const allowed = (filename, container = false, source = true) => {
    const relative = path.relative(directory, filename)
    const parts = relative.split(path.sep).map((part) => part.normalize("NFC").toLowerCase())
    return relative && !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)
      && !RESERVED.includes(parts[0]) && !parts.includes(".git")
      && (matchesArtifact(relative, patterns) || container && matchesArtifact(`${relative}/`, patterns)
        || Boolean(allowExtra?.(relative))
        || source && (sources.has(relative) || container && folders.has(relative)))
  }
  const outside = pending.find((item) => !allowed(item.filename, true, false))
  if (outside) throw refused("Review artifact contains a reserved path or escapes its declared allowance", outside.filename)
  // git status --untracked-files=all skips nested .git entries while listing sibling files: check
  // every ancestor folder of each artifact path (strictly inside the checkout) for a nested .git.
  const checkedAncestors = new Set()
  for (const item of pending) {
    for (let dir = path.dirname(item.filename); dir !== directory && dir.startsWith(`${directory}${path.sep}`); dir = path.dirname(dir)) {
      if (checkedAncestors.has(dir)) break
      checkedAncestors.add(dir)
      const nestedGit = path.join(dir, ".git")
      if (await lstat(nestedGit).then(() => true, () => false))
        throw refused("Review artifact contains a reserved path or escapes its declared allowance", nestedGit)
    }
  }
  let entries = pending.length
  // A hard link is safe only when every one of its names lies inside the verified artifacts
  // (esbuild's installer links its binary between two node_modules paths); a link to any file
  // elsewhere would let the review read or alter it.
  const links = new Map()
  while (pending.length) {
    guard()
    // A batch at a time, so the file system answers many entries at once: one by one, a
    // dependency folder of 20,000 files took seconds, and every review and cleanup walks it.
    const resolved = await Promise.all(pending.splice(-64).map(async (item) => {
      if (!allowed(item.filename, true)) throw refused("Review artifact contains a reserved path or escapes its declared allowance", item.filename)
      const actual = item.canonical ? item.filename : await realpath(item.filename).catch((error) => { throw refused(`Review artifact cannot be resolved safely: ${error.code}`, item.filename, error) })
      if (!allowed(actual, true)) throw refused("Review artifact symlink escapes its checkout or declared allowance", item.filename)
      // Default sidecar allowances (allowExtra) only accept regular files in place, never symlinks.
      if (extraOnly(item.filename) && actual !== item.filename) throw refused("Review artifact symlink escapes its checkout or declared allowance", item.filename)
      return { filename: item.filename, actual }
    }))
    const unseen = resolved.filter((item) => {
      if (visited.has(item.actual)) return false
      visited.add(item.actual)
      return true
    })
    const inspected = await Promise.all(unseen.map(async (item) => {
      const info = await lstat(item.actual).catch((error) => { throw refused(`Review artifact cannot be resolved safely: ${error.code}`, item.filename, error) })
      if (!info.isDirectory()) return { ...item, info }
      if (extraOnly(item.filename)) throw refused("Review artifacts must resolve to regular files or directories", item.filename)
      const children = []
      for await (const entry of await opendir(item.actual)) {
        guard()
        if (++entries > maxEntries) throw new Error("Review artifact verification entry limit exceeded; narrow the setup artifacts")
        children.push({ filename: path.join(item.actual, entry.name), canonical: entry.isFile() || entry.isDirectory() })
      }
      return { ...item, info, children }
    }))
    for (const item of inspected) {
      if (item.children) {
        // One by one: spreading a folder of 125,000 entries into push() overflows the stack.
        for (const child of item.children) pending.push(child)
        continue
      }
      if (!allowed(item.actual) || !allowed(item.filename)) throw refused("Review artifact file falls outside its declared allowance", item.filename)
      if (!item.info.isFile()) throw refused("Review artifacts must resolve to regular files or directories", item.filename)
      if (item.info.nlink > 1) {
        const key = `${item.info.dev}:${item.info.ino}`
        links.set(key, { nlink: item.info.nlink, seen: (links.get(key)?.seen ?? 0) + 1, filename: links.get(key)?.filename ?? item.filename })
      }
    }
  }
  const linked = [...links.values()].find((item) => item.seen < item.nlink)
  if (linked) throw refused("Review artifact is multiply linked to a file outside its artifacts; use copied or reflinked dependencies instead of hardlinks", linked.filename)
  guard()
}
