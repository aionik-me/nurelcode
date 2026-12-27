import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises"
import { createReadStream } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { commitHeader, objectTree, objectType, reachable } from "./git-objects.js"

// Answers for the read-only git questions NurelCode asks most (where a checkout's repository is,
// what HEAD or a branch points at, a commit's tree and parents, ancestry), without starting git.
// The answer is git's exact output, read from the repository's files or the resident object
// reader. Anything unusual (another layout, config that moves the work tree, symbolic or
// reftable refs, replace refs, grafts, shallow or partial clones, a missing ref or object, a
// negative answer) resolves undefined and the caller runs git itself. Refs are read fresh each
// time: they move.
export async function localGit(directory, args) {
  const command = withoutStatConfig(args)
  const answer = command && ANSWERS.find((item) => item.match(command))
  if (!answer) return undefined
  const result = await gitLayout(directory).then((repository) => repository && answer.run(repository, command)).catch(() => undefined)
  if (result !== QUIET_FAILURE) return result
  throw Object.assign(new Error(`Command failed: git ${command.join(" ")}`), { code: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) })
}

// git's exit status 1 without output, for a question whose answer is "no".
const QUIET_FAILURE = Symbol("exit 1")

const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const line = (value) => value === undefined ? undefined : Buffer.from(`${value}\n`)
const same = (command, ...expected) => command.length === expected.length && expected.every((item, index) => typeof item === "string" ? command[index] === item : item.test(command[index]))
// A name for a revision: HEAD, a branch or NurelCode's own ref, or a full object ID, optionally
// peeled to its tree or commit.
const REVISION = /^(?:HEAD|refs\/(?:heads|nurel)\/[^\s^~:?*[\\]+|[a-f0-9]{40}|[a-f0-9]{64})(?:\^\{(?:tree|commit)\})?$/

const ANSWERS = [
  { match: (command) => same(command, "rev-parse", "--show-toplevel"), run: (repository) => line(repository.top) },
  { match: (command) => same(command, "rev-parse", /^--(?:git-common-dir|git-dir|absolute-git-dir)$/),
    // Callers resolve these against the checkout; absolute real paths resolve to the same folder.
    run: (repository, command) => line(command[1] === "--git-common-dir" ? repository.commonDir : repository.gitDir) },
  { match: (command) => same(command, "rev-parse", REVISION) || same(command, "rev-parse", "--verify", REVISION)
    || same(command, "rev-parse", "--verify", /^(?:--quiet|-q)$/, REVISION),
  run: async (repository, command) => line(await revision(repository, command.at(-1))) },
  { match: (command) => same(command, "symbolic-ref", "HEAD") || same(command, "symbolic-ref", /^(?:--quiet|-q)$/, "HEAD"),
    run: async (repository, command) => {
      const head = await readHead(repository)
      if (head?.ref) return line(head.ref)
      // Detached: -q exits 1 without output; without it git's own error is kept.
      return head?.oid && command.length === 3 ? QUIET_FAILURE : undefined
    } },
  { match: (command) => same(command, "symbolic-ref", /^(?:--quiet|-q)$/, "--short", "HEAD"),
    run: async (repository) => {
      const head = await readHead(repository)
      if (!head?.ref) return head?.oid ? QUIET_FAILURE : undefined
      const short = /^refs\/heads\/([A-Za-z0-9_-]+)$/.exec(head.ref)?.[1]
      if (!short) return undefined
      // Git's shortening depends on ambiguity. More complex names and any competing ref
      // stay with git; a plain branch with no competing name has one exact short form.
      const names = [`refs/${short}`, `refs/tags/${short}`, `refs/remotes/${short}`, `refs/remotes/${short}/HEAD`]
      const packed = await packedRefs(repository.commonDir)
      if (!packed || names.some((name) => packed.has(name))) return undefined
      const occupied = await Promise.all([path.join(repository.gitDir, short), ...names.map((name) => path.join(repository.commonDir, name))]
        .map((file) => lstat(file).then(() => true, (error) => !["ENOENT", "ENOTDIR"].includes(error.code))))
      return occupied.some(Boolean) ? undefined : line(short)
    } },
  { match: (command) => same(command, "hash-object", "--no-filters", "--", /^[^\0]+$/),
    run: async (repository, command) => line(await fileHash(repository, command[3])) },
  { match: (command) => same(command, "cat-file", "-t", OID),
    run: async (repository, command) => await exactObjects(repository) ? line(await objectType(repository.commonDir, command[2])) : undefined },
  { match: (command) => same(command, "rev-list", "--parents", "-n", "1", /^(?:HEAD|[a-f0-9]{40}|[a-f0-9]{64})$/),
    run: async (repository, command) => {
      const commit = command[4] === "HEAD" ? await revision(repository, "HEAD") : command[4]
      const header = commit && await exactObjects(repository) ? await commitHeader(repository.commonDir, commit) : undefined
      return header ? line([commit, ...header.parents].join(" ")) : undefined
    } },
  { match: (command) => same(command, "merge-base", "--is-ancestor", OID, OID),
    run: async (repository, command) => await exactObjects(repository) && await reachable(repository.commonDir, command[2], command[3]) ? Buffer.alloc(0) : undefined },
  { match: (command) => same(command, "check-ref-format", /^refs\//), run: (repository, command) => plainRefName(command[1]) ? Buffer.alloc(0) : undefined },
]

// What `git rev-parse <name>` prints for a revision that resolves; undefined otherwise.
async function revision(repository, name) {
  const peel = /\^\{(tree|commit)\}$/.exec(name)?.[1]
  const base = peel ? name.slice(0, -peel.length - 3) : name
  // A bare object ID is printed by git without checking that the object exists.
  if (OID.test(base) && !peel) return undefined
  const head = base === "HEAD" ? await readHead(repository) : undefined
  const oid = OID.test(base) ? base : base === "HEAD" ? head?.oid ?? await readRef(repository, head?.ref) : await readRef(repository, base)
  // git treats a ref holding the null object ID as broken.
  if (!oid || /^0+$/.test(oid)) return undefined
  if (!peel) return oid
  if (!await exactObjects(repository)) return undefined
  if (peel === "tree") return objectTree(repository.commonDir, oid)
  return await objectType(repository.commonDir, oid) === "commit" ? oid : undefined
}

// The checkout at `directory` as git finds it: a `.git` folder, or a `.git` file naming a linked
// worktree's or separate git dir, with its common dir. Undefined unless git would find exactly
// this: the work tree is `directory` itself, the repository config leaves it there, and everything
// is owned by this user (git refuses other owners' repositories unless safe.directory allows them).
export async function gitLayout(directory) {
  if (process.platform === "win32" || process.geteuid?.() === 0) return undefined
  const top = await realpath(directory).catch(() => undefined)
  if (!top) return undefined
  const dotGit = path.join(top, ".git")
  const entry = await lstat(dotGit).catch(() => undefined)
  const named = entry?.isDirectory() ? dotGit : entry?.isFile() ? await gitFile(top, dotGit) : undefined
  const gitDir = named && await realpath(named).catch(() => undefined)
  if (!gitDir) return undefined
  // A linked worktree's git dir names the repository's common dir; any other git dir is its own.
  const common = await readFile(path.join(gitDir, "commondir"), "utf8").then((text) => {
    const target = text.replace(/[\r\n]+$/, "")
    return target && !/[\0\n]/.test(target) ? realpath(path.resolve(gitDir, target)).then((folder) => ({ folder, linked: true })) : undefined
  }, (error) => error.code === "ENOENT" ? { folder: gitDir, linked: false } : undefined).catch(() => undefined)
  if (!common || entry.isDirectory() && common.linked) return undefined
  const commonDir = common.folder
  const [head, objects, refs, owners] = await Promise.all([
    readHeadFile(gitDir), stat(path.join(commonDir, "objects")).catch(() => undefined), stat(path.join(commonDir, "refs")).catch(() => undefined),
    Promise.all([top, dotGit, gitDir].map((item) => lstat(item).then((info) => info.uid, () => -1))),
  ])
  if (!head || !objects?.isDirectory() || !refs?.isDirectory() || owners.some((uid) => uid !== process.geteuid?.())) return undefined
  const config = await repositoryConfig(commonDir, gitDir, common.linked)
  if (!config) return undefined
  return { top, gitDir, commonDir, ...config }
}

// git's gitfile: "gitdir: <path>", the path relative to the file's folder.
async function gitFile(top, file) {
  const text = await readFile(file, "utf8").catch(() => "")
  if (!text.startsWith("gitdir: ")) return undefined
  const target = text.slice(8).replace(/[\r\n]+$/, "")
  return target && !/[\0\r\n]/.test(target) ? path.resolve(top, target) : undefined
}

// The repository config keys that change where git finds the work tree or how it reads refs and
// objects. Includes, core.worktree, a bare repository, an unknown format or extension: undefined.
// Like git, a linked worktree ignores the shared core.bare and core.worktree (a bare repository's
// worktrees are ordinary checkouts) unless per-worktree config is on.
async function repositoryConfig(commonDir, gitDir, linked) {
  const shared = parseConfig(await readFile(path.join(commonDir, "config"), "utf8").catch(() => undefined))
  if (!shared) return undefined
  const value = (entries, key) => entries.findLast((item) => item.key === key)?.value
  const worktreeConfig = /^(?:true|yes|on|1)$/i.test(value(shared, "extensions.worktreeconfig") ?? "")
  const own = worktreeConfig ? parseConfig(await readFile(path.join(gitDir, "config.worktree"), "utf8").catch((error) => error.code === "ENOENT" ? "" : undefined)) : []
  if (!own) return undefined
  const entries = [...shared, ...own]
  const placing = linked && !worktreeConfig ? [] : entries
  const version = value(entries, "core.repositoryformatversion") ?? "0"
  const bare = value(placing, "core.bare")
  const format = (value(entries, "extensions.objectformat") ?? "sha1").toLowerCase()
  const storage = (value(entries, "extensions.refstorage") ?? "files").toLowerCase()
  const known = new Set(["extensions.worktreeconfig", "extensions.objectformat", "extensions.refstorage", "extensions.relativeworktrees"])
  if (!["0", "1"].includes(version) || bare !== undefined && !/^(?:false|no|off|0)$/i.test(bare) || value(placing, "core.worktree") !== undefined
    || entries.some((item) => item.section === "include" || item.section === "includeif" || item.key.startsWith("extensions.") && !known.has(item.key))
    || !["sha1", "sha256"].includes(format) || !["files", "reftable"].includes(storage)) return undefined
  const promisor = entries.some((item) => /^remote\..*\.promisor$/.test(item.key) && !/^(?:false|no|off|0)$/i.test(item.value))
  return { hexLength: format === "sha256" ? 64 : 40, files: storage === "files", promisor }
}

// Sections and keys of a git config file, lowercased (subsections keep their case). Quoted or
// continued values and anything else this reader does not know make it undefined.
function parseConfig(text) {
  if (text === undefined) return undefined
  const entries = []
  let section
  for (const raw of text.split(/\r?\n/)) {
    const content = raw.replace(/^\s+/, "")
    if (!content || content.startsWith("#") || content.startsWith(";")) continue
    const header = /^\[([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\\n]|\\.)*)")?\]\s*(?:[#;].*)?$/.exec(content)
    if (header) {
      section = { name: header[1].toLowerCase(), sub: header[2] }
      continue
    }
    const pair = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*([^"\\#;]*?))?\s*(?:[#;].*)?$/.exec(content)
    if (!pair || !section) return undefined
    const name = section.name.includes(".") ? section.name : section.sub === undefined ? section.name : `${section.name}.${section.sub}`
    // A key without "=" is a boolean true.
    entries.push({ section: section.name, key: `${name}.${pair[1].toLowerCase()}`, value: pair[2] ?? "true" })
  }
  return entries
}

// HEAD as git's validate_headref accepts it: a symbolic ref to a plain branch, or an object ID.
async function readHeadFile(gitDir) {
  const file = path.join(gitDir, "HEAD")
  const info = await lstat(file).catch(() => undefined)
  if (!info?.isFile()) return undefined
  const text = await readFile(file, "latin1").catch(() => undefined)
  const symbolic = /^ref:[ \t]*(\S+)[ \t]*\n?$/.exec(text ?? "")?.[1]
  if (symbolic) return plainRefName(symbolic) ? { ref: symbolic } : undefined
  const oid = /^([a-f0-9]{40}|[a-f0-9]{64})\n?$/.exec(text ?? "")?.[1]
  return oid ? { oid } : undefined
}

// HEAD read again now, not when the layout was found; a branch it names must not be symbolic.
async function readHead(repository) {
  const head = await readHeadFile(repository.gitDir)
  if (!head?.ref || !repository.files) return head?.oid?.length === repository.hexLength ? head : undefined
  const loose = await looseRef(repository, head.ref)
  return loose === undefined ? undefined : head
}

// The object ID a branch or NurelCode ref holds: its loose file, else packed-refs.
async function readRef(repository, name) {
  if (!name || !repository.files || !plainRefName(name)) return undefined
  const loose = await looseRef(repository, name)
  if (loose) return loose.length === repository.hexLength ? loose : undefined
  if (loose === undefined) return undefined
  const packed = await packedRefs(repository.commonDir)
  return packed?.get(name)
}

// A loose ref's object ID, null when there is no loose file, undefined for a symbolic or
// unreadable one.
async function looseRef(repository, name) {
  const file = path.join(repository.commonDir, name)
  const info = await lstat(file).catch((error) => ["ENOENT", "ENOTDIR"].includes(error.code) ? null : undefined)
  if (info === null || info?.isDirectory()) return null
  if (!info?.isFile()) return undefined
  return /^([a-f0-9]{40}|[a-f0-9]{64})\n?$/.exec(await readFile(file, "latin1").catch(() => ""))?.[1]
}

// packed-refs parsed once per version of the file, told apart as git does by its stat data.
async function packedRefs(commonDir) {
  const file = path.join(commonDir, "packed-refs")
  const info = await stat(file, { bigint: true }).catch((error) => error.code === "ENOENT" ? null : undefined)
  if (info === null) return new Map()
  if (!info) return undefined
  const version = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  const known = packed.get(file)
  if (known?.version === version) return known.refs
  const text = await readFile(file, "latin1").catch(() => undefined)
  const refs = new Map()
  for (const entry of (text ?? "\0").split("\n")) {
    if (!entry || entry.startsWith("# pack-refs with:") || /^\^[a-f0-9]{40,64}$/.test(entry)) continue
    const match = /^([a-f0-9]{40}|[a-f0-9]{64}) (\S+)$/.exec(entry)
    if (!match) return undefined
    refs.set(match[2], match[1])
  }
  packed.set(file, { version, refs })
  if (packed.size > 64) packed.delete(packed.keys().next().value)
  return refs
}

const packed = new Map()

// --no-filters hashes exactly the file's bytes with Git's blob header. Stream them rather than
// buffering a whole file; if its identity changes during the read, let git retry the question.
async function fileHash(repository, filename) {
  const file = path.resolve(repository.top, filename)
  const before = await lstat(file, { bigint: true })
  if (!before.isFile()) return undefined
  const hash = createHash(repository.hexLength === 64 ? "sha256" : "sha1").update(`blob ${before.size}\0`)
  let bytes = 0n
  for await (const chunk of createReadStream(file)) {
    bytes += BigInt(chunk.length)
    hash.update(chunk)
  }
  const after = await lstat(file, { bigint: true })
  return bytes === before.size && ["dev", "ino", "size", "mtimeNs", "ctimeNs"].every((key) => before[key] === after[key]) ? hash.digest("hex") : undefined
}

// Whether an object's tree and parents are what its bytes say: no replace refs, grafts, shallow
// boundary or promisor remote that would fetch missing objects. Checked on every question.
async function exactObjects(repository) {
  if (!repository.files || repository.promisor) return false
  const [replace, grafts, shallow, refs] = await Promise.all([
    readdir(path.join(repository.commonDir, "refs/replace")).then((names) => names.length === 0, (error) => error.code === "ENOENT"),
    lstat(path.join(repository.commonDir, "info/grafts")).then(() => false, (error) => error.code === "ENOENT"),
    lstat(path.join(repository.commonDir, "shallow")).then(() => false, (error) => error.code === "ENOENT"),
    packedRefs(repository.commonDir),
  ])
  return replace && grafts && shallow && !!refs && ![...refs.keys()].some((name) => name.startsWith("refs/replace/"))
}

// A ref name git's check-ref-format accepts, conservatively: plain components under refs/.
function plainRefName(name) {
  return /^refs\/(?:[A-Za-z0-9_+=-][A-Za-z0-9._+=-]*\/)*[A-Za-z0-9_+=-][A-Za-z0-9._+=-]*$/.test(name)
    && name.split("/").length >= 3 && !name.includes("..") && name.split("/").every((part) => !part.endsWith(".") && !part.endsWith(".lock"))
}

// Callers prepend -c settings for index and work-tree comparisons; none of them changes these
// answers. Any other leading option leaves the command to git.
function withoutStatConfig(args) {
  const harmless = /^core\.(?:checkStat|trustctime|ignoreStat|fileMode|excludesFile)=/
  const index = args.findIndex((arg, position) => !(arg === "-c" && harmless.test(args[position + 1] ?? "")) && !(args[position - 1] === "-c" && harmless.test(arg)))
  return index < 0 ? undefined : args.slice(index)
}
