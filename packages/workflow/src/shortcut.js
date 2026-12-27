import { execFile } from "node:child_process"
import { constants } from "node:fs"
import { access, chmod, readFile, realpath, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

// The `nurelcode` command setup installs: a small sh script marked as NurelCode's own, so setup and
// `nurelcode update` rewrite it and never another program's command of that name. It runs a
// checkout's entry.js with the Node.js setup ran with (a version manager such as nvm need not be
// loaded in the shell that starts it; a removed Node falls back to the one on PATH), and names the
// runtime and the registry setup chose unless the environment names others.
const MARK = "# nurelcode managed launcher"
const QUOTED = String.raw`('(?:[^']|'\\'')*')`
// The short command beside `nurelcode` (ncode by default) is the same script under another name. The
// launcher records the choice on a line of its own, "-" when the user declined one, so setup and
// update never ask again; a launcher without the line was never asked.
const NAME = "[a-z][a-z0-9-]{1,15}"
const SHORT = new RegExp(`^# nurelcode short command: (-|${NAME})$`, "m")
const SHORT_NAMES = ["ncode", "nurel", "nco", "ncd"]

// Without the Node.js setup used and with none on PATH, the launcher says so and how to set it up
// again, rather than sh's "node: not found"; entry.js itself refuses a Node.js older than 22.
export function launcherScript({ runtime, registry, node, entry, short }) {
  const missing = `command -v "$node" >/dev/null 2>&1 || { printf 'NurelCode needs Node.js 22 or newer and finds none: %s is gone and no node is on PATH. Run ./install in %s to set it up again.\\n' ${quote(node)} ${quote(path.resolve(entry, "../../../.."))} >&2; exit 127; }\n`
  return `#!/bin/sh\n${MARK}\n${short === undefined ? "" : `# nurelcode short command: ${short}\n`}if [ -z "\${NURELCODE_RUNTIME:-}" ] && [ -z "\${NURELCODE_OPENCODE:-}" ]; then export NURELCODE_RUNTIME=${quote(runtime)}; fi\nif [ -z "\${NURELCODE_REGISTRY:-}" ]; then export NURELCODE_REGISTRY=${quote(registry)}; fi\nnode=${quote(node)}\n[ -x "$node" ] || node=node\n${missing}exec "$node" ${quote(entry)} "$@"\n`
}

/**
 * Writes `content` as the launcher `file` and returns what the file held before (undefined when
 * there was none), so a caller can put it back. Another program's command is never overwritten.
 */
export async function writeLauncher(file, content) {
  const previous = await readFile(file, "utf8").catch((error) => { if (error.code !== "ENOENT") throw error; return undefined })
  if (previous !== undefined && !previous.includes(MARK)) throw new Error(`Refusing to overwrite unrelated command ${file}`)
  await writeFile(file, content, { mode: 0o755 })
  await chmod(file, 0o755)
  return previous
}

/**
 * Writes the launcher `file` from `settings` (what launcherScript takes) and, when settings.short
 * names one, the short command beside it: the same script, so it runs the same NurelCode. The short
 * command it named before (`before`) and no longer names is removed when it is NurelCode's own.
 */
export async function writeLaunchers(file, settings, before) {
  const content = launcherScript(settings)
  const folder = path.dirname(file)
  const files = [file, ...named(settings.short) ? [path.join(folder, settings.short)] : []]
  // Both are checked before either is written, so a refusal changes nothing.
  const unrelated = files[(await Promise.all(files.map(foreign))).findIndex(Boolean)]
  if (unrelated) throw new Error(`Refusing to overwrite unrelated command ${unrelated}`)
  await Promise.all(files.map((item) => writeLauncher(item, content)))
  if (named(before) && before !== settings.short) await removeLauncher(path.join(folder, before))
}

/**
 * Removes the launcher `file` if it is NurelCode's own. Resolves to false, leaving it, when it is
 * another program's; true when it was removed or was not there.
 */
export async function removeLauncher(file) {
  const other = await foreign(file)
  if (other) return false
  if (other === false) await unlink(file)
  return true
}

/**
 * Why `name` cannot be NurelCode's short command on this machine, or undefined when it can: it must
 * be 2-16 lowercase letters, digits or -, starting with a letter; no builtin, keyword or alias of the
 * user's shell (`shell`, $SHELL) or of /bin/sh; and no command in a folder on `searchPath` or in
 * `directory` (where it would go) unless that one is NurelCode's own launcher. The reason names what
 * the name already is and suggests a free one.
 */
export async function shortProblem(name, { searchPath = process.env.PATH ?? "", directory, shell = process.env.SHELL } = {}) {
  const place = { folders: shortFolders(searchPath, directory), shell }
  const reason = await conflict(name, place)
  if (!reason) return undefined
  const free = await firstFree(place)
  return `${reason}. ${free ? `Try ${free}, which is free.` : `Choose another name.`}`
}

/** The first of NurelCode's suggested short commands (ncode, nurel, nco, ncd) free here, or undefined. */
export function freeShort({ searchPath = process.env.PATH ?? "", directory, shell = process.env.SHELL } = {}) {
  return firstFree({ folders: shortFolders(searchPath, directory), shell })
}

/**
 * The launchers of this checkout's NurelCode on this machine: each `nurelcode` command in a folder
 * on PATH or in the folders setup chooses by default (~/.local/bin, ~/bin) that is NurelCode's own
 * and runs `entry`, and the short command each names beside it. Each is { file, text, runtime,
 * registry, node, entry, short }, as launcherScript wrote it; one this cannot read (an older form)
 * is left out.
 */
export async function findLaunchers(entry, { home = homedir(), searchPath = process.env.PATH ?? "" } = {}) {
  const folders = [...searchPath.split(path.delimiter).filter(Boolean), path.join(home, ".local", "bin"), path.join(home, "bin")]
  const target = await realpath(entry).catch(() => path.resolve(entry))
  const own = async (file) => {
    const text = await readFile(file, "utf8").catch(() => undefined)
    const read = text === undefined ? undefined : readLauncher(text)
    if (!read || await realpath(read.entry).catch(() => path.resolve(read.entry)) !== target) return undefined
    // The same launcher reached through a linked folder is one launcher.
    return { file, real: await realpath(file), text, ...read }
  }
  const main = (await Promise.all([...new Set(folders.map((folder) => path.resolve(folder, "nurelcode")))].map(own))).filter(Boolean)
  const short = await Promise.all(main.filter((launcher) => named(launcher.short)).map((launcher) => own(path.join(path.dirname(launcher.file), launcher.short))))
  return [...new Map([...main, ...short.filter(Boolean)].map((launcher) => [launcher.real, launcher])).values()].map(({ real, ...launcher }) => launcher)
}

/**
 * The script a launcher should hold now: what launcherScript writes today, with the launcher's own
 * runtime, registry and short command. Its Node.js stays while it runs; a removed one is replaced by
 * `node`. `runtime` maps the runtime the launcher names (one may be replaced by the current layout's).
 */
export async function refreshedLauncher(launcher, { node = process.execPath, runtime = (named) => named } = {}) {
  const kept = await access(launcher.node, constants.X_OK).then(() => launcher.node, () => node)
  return launcherScript({ runtime: runtime(launcher.runtime), registry: launcher.registry, node: kept, entry: launcher.entry, short: launcher.short })
}

/**
 * What a launcher of NurelCode's names: { runtime, registry, node, entry, short }, or undefined for
 * another program's command and a launcher this cannot read. short is the short command's name, "-"
 * when the user declined one, or undefined when never asked.
 */
export function readLauncher(text) {
  if (!text.includes(MARK)) return undefined
  const value = (pattern) => text.match(pattern)?.[1]?.slice(1, -1).replaceAll(String.raw`'\''`, "'")
  const read = {
    runtime: value(new RegExp(`export NURELCODE_RUNTIME=${QUOTED}`)), registry: value(new RegExp(`export NURELCODE_REGISTRY=${QUOTED}`)),
    node: value(new RegExp(`^node=${QUOTED}$`, "m")), entry: value(new RegExp(`exec "\\$node" ${QUOTED}`)),
  }
  return Object.values(read).every((item) => typeof item === "string") ? { ...read, short: text.match(SHORT)?.[1] } : undefined
}

// Whether `file` is another program's command: true or false, undefined when there is no file.
async function foreign(file) {
  const text = await readFile(file, "utf8").catch((error) => { if (error.code !== "ENOENT") throw error; return undefined })
  return text === undefined ? undefined : !text.includes(MARK)
}

// The short command a launcher names, without the "-" that records one declined.
function named(short) { return short !== undefined && short !== "-" }

function shortFolders(searchPath, directory) {
  return [...new Set([...searchPath.split(path.delimiter).filter(Boolean), ...directory ? [directory] : []].map((folder) => path.resolve(folder)))]
}

async function firstFree(place) {
  const conflicts = await Promise.all(SHORT_NAMES.map((name) => conflict(name, place)))
  return SHORT_NAMES.find((name, index) => !conflicts[index])
}

// What `name` already is, or undefined when nothing is. The user's shell and /bin/sh are asked,
// without startup files and with no PATH to search, whether they run it themselves (zsh has builtins
// such as autoload and rehash that /bin/sh lacks); a shell that is not installed knows nothing. A
// command in a folder is any executable that is not NurelCode's.
async function conflict(name, place) {
  if (!new RegExp(`^${NAME}$`).test(name)) return `"${name}" cannot be a command name: use 2 to 16 lowercase letters, digits or -, starting with a letter`
  if (name === "nurelcode") return "nurelcode is NurelCode's own command already"
  const asked = (file, args) => new Promise((resolve) => execFile(file, args, { env: { PATH: "/nonexistent" }, timeout: 10000, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve(error ? "" : stdout.trim())))
  // How each shell NurelCode knows says what a name is to it; another shell is left to /bin/sh.
  const own = {
    __proto__: null,
    zsh: { args: ["-f", "-c", 'whence -w -- "$1"', "_", name], runs: (out) => /: (?:builtin|reserved|alias)$/.test(out) },
    bash: { args: ["--norc", "--noprofile", "-c", 'type -t -- "$1"', "_", name], runs: (out) => /^(?:builtin|keyword|alias)$/.test(out) },
  }[path.basename(place.shell ?? "")]
  const builtin = (await Promise.all([
    asked("/bin/sh", ["-c", 'command -v "$1"', "sh", name]).then((out) => out === name),
    own && asked(place.shell, own.args).then(own.runs),
  ])).some(Boolean)
  if (builtin) return `${name} is a shell builtin or keyword`
  const taken = (await Promise.all(place.folders.map((folder) => path.join(folder, name)).map((file) => access(file, constants.X_OK)
    .then(() => readFile(file, "utf8")).then((text) => text.includes(MARK) ? undefined : file, () => undefined)))).find(Boolean)
  if (taken) return `${name} is already ${taken} on this machine`
  return undefined
}

function quote(text) { return `'${text.replaceAll("'", "'\\''")}'` }
