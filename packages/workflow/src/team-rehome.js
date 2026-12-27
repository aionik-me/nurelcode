import { recordDigest } from "./record-digest.js"
import { randomUUID } from "node:crypto"
import { copyFile, link, lstat, mkdir, readdir, readFile, realpath, rename, rm } from "node:fs/promises"
import path from "node:path"
import { logTeam } from "./team-log.js"
import { escapeRegExp } from "./escape-regexp.js"

const HASH = /^[a-f0-9]{64}$/
// What a move leaves as it is: lock generations, records set aside with their bytes kept, and the
// originals a move keeps while it runs (keepOriginals). The log is text in .jsonl files, which no walk here reads.
const KEPT = new Set(["locks", "damaged", "rehome", "rehome.partial", "project-moves"])

/**
 * The team folder's identity on its disk (device and inode), which the manifest records when the store
 * is made: a rename keeps it, so a project moved on its disk still has it; a copy, a restore or a move to
 * another disk never does.
 */
export async function folderIdentity(directory) {
  const info = await lstat(directory)
  return `${info.dev}:${info.ino}`
}

/**
 * Brings team records made in another folder (`manifest.workspace`) here, to the store's workspace
 * (`view`: { workspace, directory, records, task, atomic }), with their history, or refuses with why and
 * what to do. The move is proven when that folder is gone and this team folder is the very one made there
 * (folderIdentity), or when that folder is this one by another path (a link left in the old place);
 * adopt is the user's word instead (nurelcode team rehome). Every workspace path a record holds is
 * rewritten to the same path here, and every hash a record proves over its own fields is taken again
 * over them as they read now, with the records that hold it; a hash nothing proves stays as it was, so a
 * record damaged before the move still reads as damaged. The bindings cleanup receipts and carried
 * approvals derive from other records are taken again where the records as they were give the value
 * they hold. Git's records of the checkouts are repaired. Runs under the store lock; a move cut off is
 * finished at the next open of the team folder that began it, from the originals it kept
 * (keepOriginals). Resolves { from, records, checkouts }.
 */
export async function rehome(view, manifest, { adopt = false } = {}) {
  const from = manifest.workspace
  const to = view.workspace
  const journal = path.join(view.directory, "rehome.json")
  const kept = path.join(view.directory, "rehome")
  // A move cut off goes on by itself only in the team folder that began it, as its journal names it;
  // in another (a copy of the project), or by a journal that does not say, only on the user's word.
  const begun = await underWay(view, manifest)
  if (begun && !begun.ours && !adopt) throw unprovenMove(view, manifest, begun)
  if (!begun && !adopt) await requireMoved(view, manifest)
  const by = begun?.ours ? begun.journal.by : adopt ? "user" : "root"
  await view.atomic(journal, { version: 1, from, to, by, folder: await folderIdentity(view.directory), at: Date.now() })
  await keepOriginals(view, from, kept)
  const records = await rewrite(view, from, path.join(kept, "records"))
  const repaired = await repairCheckouts(from, to)
  await logTeam(view.directory, { type: "note", from: by, detail: `Moved from ${from} to ${to}${by === "user" ? " on the user's word (nurelcode team rehome)" : ""}: `
    + `${records} team ${records === 1 ? "record now names" : "records now name"} the new folder`
    + (repaired.checkouts ? `, and Git's records of ${repaired.checkouts} checkout${repaired.checkouts === 1 ? "" : "s"} were repaired` : "")
    + (repaired.failed ? `; Git could not repair all its records of checkouts (${repaired.failed}): run git worktree repair in ${to}` : "")
    + "; resume the original main after a verified rename, or start a new main session and recover saved work with workflow_task_start continue_from" })
  await view.records("project-moves").write("current.json", { version: 1, id: randomUUID(), from, to, at: Date.now(), notified: false, ...by === "root" ? { folder: await folderIdentity(view.directory) } : {} })
  await view.atomic(path.join(view.directory, "manifest.json"), { version: 1, workspace: to, folder: await folderIdentity(view.directory) })
  // The originals go once the move is complete, and its journal after them.
  await rm(kept, { recursive: true, force: true })
  await rm(journal, { force: true })
  return { from, records, checkouts: repaired.checkouts }
}

/**
 * Every record that can change, as it was, kept (a link to its bytes) before the first one does, so a
 * move cut off goes on from the same originals and gives the same records, wherever it goes on. They are
 * gathered in a folder of their own (rehome.partial) and published whole (rehome) by one rename, with
 * the folder the records were made in: a published one is always complete, and while there is none, no
 * record has changed. One published by an earlier move from another folder belongs to a move that
 * finished (the manifest names where it went), and goes. Only a record that holds a path in the folder
 * moved from, or a hash, can change.
 */
async function keepOriginals(view, from, kept) {
  const published = await lstat(kept).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })
  if (published) {
    const origin = await readMoveJSON(path.join(kept, "move.json")).catch((error) => { if (error.code === "ENOENT") return undefined; throw error })
    if (origin?.version === 1 && origin.from === from) return
    if (origin?.version !== 1 || typeof origin.from !== "string") throw elsewhere(`the team records in ${view.directory} were being moved here from ${from}, but what that move kept `
      + `of them as they were (${kept}) does not say which move it was for, so how far it got cannot be told, and NurelCode changes nothing`,
    `moving them aside (mv ${view.directory} ${view.directory}.old), which keeps them, for a team of this folder's own`)
    await rm(kept, { recursive: true, force: true })
  }
  const partial = path.join(view.directory, "rehome.partial")
  await rm(partial, { recursive: true, force: true })
  const names = []
  await inBatches(await recordFiles(view.directory), async (name) => {
    const text = await readMoveText(path.join(view.directory, name))
    // The folder anywhere in a record's text, as JSON writes it: a whole value or inside text.
    if (text.includes(JSON.stringify(from).slice(1, -1)) || /"[a-f0-9]{64}"/.test(text)) names.push(name)
  })
  for (const folder of new Set([path.join(partial, "records"), ...names.map((name) => path.dirname(path.join(partial, "records", name)))])) await mkdir(folder, { recursive: true, mode: 0o700 })
  await inBatches(names, (name) => link(path.join(view.directory, name), path.join(partial, "records", name)).catch(() => copyFile(path.join(view.directory, name), path.join(partial, "records", name))))
  await view.atomic(path.join(partial, "move.json"), { version: 1, from, to: view.workspace })
  await rename(partial, kept)
}

// The records kept in `kept` as they were, rewritten in place in the team folder for the move from
// `from` (rehome). Resolves how many changed.
async function rewrite(view, from, kept) {
  const to = view.workspace
  // Malformed JSON keeps its bytes; an I/O failure must stop the move, never omit a record.
  const originals = new Map()
  await inBatches(await recordFiles(kept), async (name) => {
    const record = await readMoveJSON(path.join(kept, name))
    if (record !== undefined) originals.set(name, record)
  })
  const hashes = new Map()
  const unhashes = new Map()
  // A path in the folder moved from, a whole value or inside text (a review's prompt, a note): the root
  // where a path starts and ends there or goes on into it, never a longer name that only begins with
  // it (/a/repo2 for /a/repo) or one that ends with it (/b/a/repo).
  const pathsIn = (root) => new RegExp(`(?<![\\w.~${escapeRegExp(path.sep)}-])${escapeRegExp(root)}(?=[${escapeRegExp(path.sep)}\\s"'\`),:;\\]}>]|$)`, "g")
  const [fromPaths, toPaths] = [pathsIn(from), pathsIn(to)]
  const forward = (value) => hashes.get(value) ?? value.replace(fromPaths, () => to)
  const backward = (value) => unhashes.get(value) ?? value.replace(toPaths, () => from)
  // Whether the hash taken again changed anything since the last look.
  const changes = { any: false }
  const note = (stored, next) => {
    if (next === (hashes.get(stored) ?? stored)) return
    unhashes.delete(hashes.get(stored))
    hashes.set(stored, next)
    unhashes.set(next, stored)
    changes.any = true
  }
  // Each hash a record proves over a part of an object of its own is taken again over that part as it
  // reads here, and so is each hash of a whole record, wherever another record holds it: again until
  // nothing changes, as a hash can be over others.
  const proofs = new WeakMap()
  const wholes = new Map([...originals].map(([name, record]) => [name, recordDigest(record)]))
  // A record changes only through a path in the folder moved from or a hash taken again: one holding
  // neither reads as it did, and is passed over.
  const holds = new Map([...originals].map(([name, record]) => {
    const found = { moved: false, hashes: [] }
    translate(record, (value) => {
      if (HASH.test(value)) found.hashes.push(value)
      found.moved ||= value.search(fromPaths) >= 0
      return value
    })
    return [name, found]
  }))
  const changing = (name) => holds.get(name).moved || holds.get(name).hashes.some((value) => hashes.has(value))
  const resign = () => {
    changes.any = false
    for (const [name, record] of originals) {
      if (!changing(name)) continue
      const moved = translate(record, forward)
      const visit = (node, now) => {
        if (Array.isArray(node)) return node.forEach((item, index) => visit(item, now[index]))
        if (!node || typeof node !== "object") return
        const values = Object.values(now)
        Object.values(node).forEach((value, index) => {
          const over = typeof value === "string" && HASH.test(value) && proven(node, index, proofs)
          if (over) note(value, recordDigest(over(now)))
          visit(value, values[index])
        })
      }
      visit(record, moved)
      note(wholes.get(name), recordDigest(moved))
    }
    if (changes.any) resign()
  }
  // Each record as it now reads, written where it differs from what the team folder holds.
  const written = new Map()
  const write = () => inBatches([...originals].filter(([name]) => changing(name)), async ([name, record]) => {
    const next = JSON.stringify(translate(record, forward))
    if (next === (written.get(name) ?? JSON.stringify(record))) return
    await view.atomic(path.join(view.directory, name), JSON.parse(next))
    written.set(name, next)
  })
  // Bindings derived from other records, which no record's own fields prove: each is derived again
  // from the records as they read here, and kept where the same derivation from the records as they
  // were (backward) gives the value the record holds. Each round derives them all again, as one can be
  // over records another changes, until none changes.
  const { bindingRecords } = await import("./team-cleanup.js")
  const { carrySource } = await import("./team-approval.js")
  const derived = [...originals].flatMap(([name, record]) => {
    const folder = name.split(path.sep)[0]
    if (folder === "approval-carries") return record.kind === "carry" ? [[record.sourceHash, async () => carrySource(view, await view.task(record.taskID), translate(record, forward))]] : []
    if (folder !== "cleanup") return []
    return [[record.core?.taskDigest, () => view.task(record.core.taskID)], [record.core?.sourceDigest, async () => bindingRecords(view, await view.task(record.core.taskID))]]
  }).filter(([stored]) => typeof stored === "string" && HASH.test(stored))
  for (;;) {
    resign()
    await write()
    const values = await Promise.all(derived.map(async ([stored, derive]) => [stored, await derive().catch(() => undefined)]))
    changes.any = false
    for (const [stored, value] of values) if (value !== undefined && recordDigest(translate(value, backward)) === stored) note(stored, recordDigest(value))
    if (!changes.any) break
  }
  return written.size
}

/**
 * Refuses team records made in another folder for an open that only reads (a status view, a dry run),
 * which writes nothing and so brings nothing here: records nothing shows moved here are refused as
 * rehome refuses them, and ones that moved here, or whose move was cut off, with how to bring them.
 */
export async function refuseMoved(view, manifest) {
  const begun = await underWay(view, manifest)
  if (begun && !begun.ours) throw unprovenMove(view, manifest, begun)
  if (!begun) await requireMoved(view, manifest)
  throw elsewhere(`the team records in ${view.directory} were made in ${manifest.workspace} and moved here with the project, and are not brought here yet`,
    `launching NurelCode in ${view.workspace} once, which brings them here with their history, or running nurelcode team rehome there`)
}

// The journal of a move of these records here that began and was cut off, as { journal, ours }: ours
// when this team folder is the one that began it, by the identity the journal names; { unreadable } for
// one that does not read, which shows neither how far it got nor where it began; undefined for none, or
// for the journal of another move (one that finished, the manifest naming where it went).
async function underWay(view, manifest) {
  const text = await readMoveText(path.join(view.directory, "rehome.json")).catch((error) => { if (error.code === "ENOENT") return; throw error })
  if (text === undefined) return
  const journal = (() => { try { return JSON.parse(text) } catch (error) { return error } })()
  if (journal instanceof Error) return { unreadable: journal.message }
  if (journal?.version !== 1 || typeof journal.from !== "string" || typeof journal.to !== "string") return { unreadable: "it is not a move journal NurelCode wrote" }
  if (journal.from !== manifest.workspace || journal.to !== view.workspace) return
  return { journal, ours: journal.folder === await folderIdentity(view.directory) }
}

// A move cut off that nothing shows this team folder began (underWay): only the user's word goes on with it.
function unprovenMove(view, manifest, begun) {
  const records = view.directory
  const fix = `running nurelcode team rehome in ${view.workspace}, which finishes that move here from the records it kept as they were, if this is the project you moved, `
    + `or moving them aside (mv ${records} ${records}.old) if they are another project's`
  if (begun.unreadable) return elsewhere(`the team records in ${records} were being moved here from ${manifest.workspace}, but the journal of that move `
    + `(${path.join(records, "rehome.json")}) cannot be read (${begun.unreadable}), so nothing shows this team folder is the one that began it`, fix)
  return elsewhere(`the team records in ${records} were being moved here from ${manifest.workspace} when that move was cut off, and nothing shows this team folder is the one `
    + `that began it: ${begun.journal.folder === undefined ? "its journal predates the folder identity that shows which one did" : "this team folder is a copy of it"}`, fix)
}

// Records made elsewhere that nothing shows moved here are refused with why, and what to do for each
// way they can have come.
async function requireMoved(view, manifest) {
  const from = manifest.workspace
  const there = await realpath(from).catch((error) => ["ENOENT", "ENOTDIR"].includes(error.code) ? undefined : error)
  if (there === view.workspace) return
  if (there === undefined && manifest.folder === await folderIdentity(view.directory)) return
  const records = view.directory
  const here = `running nurelcode team rehome in ${view.workspace}, which brings them here with their history`
  const aside = `moving them aside (mv ${records} ${records}.old)`
  if (there !== undefined) throw elsewhere(`the team records in ${records} were made in ${from}, which ${there instanceof Error ? `NurelCode cannot look at (${there.code})` : "still exists"}, `
    + "so this folder may be a copy of that project", `starting NurelCode in ${from}, where they were made; ${here}; or ${aside} for a team of this folder's own`)
  throw elsewhere(`the team records in ${records} were made in ${from}, which no longer exists, and nothing shows this folder is that project moved here: `
    + (manifest.folder === undefined ? "they predate the folder identity that proves a move" : "this team folder is a copy, not the one made there"),
  `${here}, if you moved the project here, or ${aside} if they are another project's`)
}

// A refusal of team records made in another folder: they cannot be used here (src/team-store.js
// unusableStore), and the team's off notice gives why (reason) and what turns team features on (fix).
function elsewhere(reason, fix) {
  return Object.assign(new Error(`Invalid team manifest workspace: ${reason}; resolve it by ${fix}`), { code: "NUREL_TEAM_ELSEWHERE", reason, fix })
}

// The team's records in `directory`, by their names in it: every JSON file but the manifest, the move's
// journal and what a move leaves as it is (KEPT).
async function recordFiles(directory) {
  return (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)))
    .filter((name) => !KEPT.has(name.split(path.sep)[0]) && !["manifest.json", "rehome.json"].includes(name))
}

function readMoveText(file) {
  return readFile(file, "utf8").catch((error) => {
    throw Object.assign(new Error(`Cannot read team record ${file} (${error.code ?? error.message}). The move stopped with its journal and original records retained. `
      + `${["EMFILE", "ENFILE"].includes(error.code) ? "Close programs using many files" : "Restore access to that file"}, then reopen NurelCode in this project to retry the move.`, { cause: error }), { code: error.code })
  })
}

function readMoveJSON(file) {
  return readMoveText(file).then(JSON.parse).catch((error) => {
    if (error instanceof SyntaxError) return undefined
    throw error
  })
}

// Leave room for the lock, loader and other work when the process has only 64 file descriptors.
// A step that fails stops what is left, once every other step of its batch has ended.
async function inBatches(items, step) {
  for (let start = 0; start < items.length; start += 16) {
    const failed = (await Promise.allSettled(items.slice(start, start + 16).map(step))).find((item) => item.status === "rejected")
    if (failed) throw failed.reason
  }
}

// A value with every string, keys too, as `string` gives it.
function translate(node, string) {
  if (typeof node === "string") return string(node)
  if (Array.isArray(node)) return node.map((item) => translate(item, string))
  if (!node || typeof node !== "object") return node
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [string(key), translate(value, string)]))
}

// What part of an object the hash in its field at `index` is over, as the object proves it: one of its
// other fields, the object without that field, or the fields before it. Picked by position, so it
// picks the same part of the object as it reads after the move; undefined when no part gives the hash.
function proven(node, index, proofs) {
  const known = proofs.get(node) ?? proofs.set(node, new Map()).get(node)
  if (known.has(index)) return known.get(index)
  const stored = Object.values(node)[index]
  const parts = [...Object.keys(node).flatMap((_, other) => other === index ? [] : [(value) => Object.values(value)[other]]),
    (value) => Object.fromEntries(Object.entries(value).filter((_, other) => other !== index)),
    (value) => Object.fromEntries(Object.entries(value).slice(0, index))]
  const over = parts.find((part) => part(node) !== undefined && recordDigest(part(node)) === stored)
  known.set(index, over)
  return over
}

// Git's records of the checkouts the move took along, and of the main checkout, made right again
// (git worktree repair). Resolves { checkouts, failed }: none in a folder that is not a Git project.
// Git failing in one that is (it has .git) is said, not taken for no project: its checkouts stay unrepaired.
async function repairCheckouts(from, to) {
  const { runGit, worktrees } = await import("./team-worktree.js")
  const listed = await worktrees(to).then((value) => ({ value }), (error) => ({ error }))
  if (listed.error) return lstat(path.join(to, ".git")).then(() => ({ checkouts: 0, failed: `git worktree list: ${String(listed.error.message).trim().split("\n").at(-1).slice(0, 300)}` }), () => ({ checkouts: 0 }))
  const moved = listed.value.filter((worktree) => worktree.directory.startsWith(`${from}${path.sep}`)).map((worktree) => `${to}${worktree.directory.slice(from.length)}`)
  const present = (await Promise.all(moved.map((directory) => lstat(directory).then(() => [directory], () => [])))).flat()
  const failed = await runGit(to, ["worktree", "repair", ...present]).then(() => undefined, (error) => String(error.message).slice(0, 300))
  return { checkouts: present.length, failed }
}
