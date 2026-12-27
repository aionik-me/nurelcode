import { lstat } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"

// The project's 3D index, .nurel/team/assets/index.json: the one record that says whether a task is
// 3D work, so a task that is not reads nothing else (no image library, task snapshots or shots).
// { version: 1, models: { "<file>": { tasks: ["<task id>", …] } }, rendered: { "<task id>": "3d" | "game" }, skipped?, folders?, evidence? }
// models are the model files a task's candidate changed or the Blender plugin rendered, each with the
// tasks linked to it; rendered, the tasks with render ("3d") or Godot export ("game") shots. Each fact
// has one writer, once it is committed: the team store after it records a candidate with model files
// (src/team-store.js), the screenshots after they publish a render or Godot shot's record
// (src/screenshots.js). Writes merge under the store lock and never remove a fact; an index that
// cannot take one is dropped, so its next reader rebuilds it from what was committed. Before a task
// or shot is published, index.previous.json retires the current index atomically; its earlier facts
// seed a rebuild if publication is interrupted. The successful index is still the only warm read.
// A team store created with the index starts it complete (startAssetIndex), so its lookups never
// scan history; only a store whose history began before the index has none, and its history is read
// once, by the first reader (backfill). skipped, the tasks it could not
// read with the identity of their files then ({ task, seen, evidence }), says it has run; a skipped task is
// read again only once those files change. folders, the generations of the folders those files live
// in when skipped was last looked at, keeps that look constant: only a change of a folder sends a
// reader to the skipped files. The team store writes every record there by a new file renamed or
// linked into place (src/team-store.js atomic), and sets one aside by a rename, so no change to a
// skipped task's files leaves its folder's generation as it was. The index finds context; it never
// authorizes work. A library, not a plugin.

export const MODEL = /\.(?:glb|gltf|blend)$/i
const EMPTY = { version: 1, models: {}, rendered: {} }
// The folders a skipped task's files live in: its active or archived record and its snapshot.
const FOLDERS = ["tasks", "archive", "snapshots"]
// What a skipped task's files look like once none of them is left (set aside or pruned).
const GONE = FOLDERS.map(() => "-").join("|")

/**
 * The index as { models (file → linked task ids), rendered (task id → "3d" or "game") }. A missing
 * index on a store that holds tasks, one only writers made so far, or one that cannot be read is
 * built from the full history once and kept; a store without tasks or index reads as empty.
 */
export async function assetIndex(store) {
  const kept = await readIndex(store.records("assets"))
  const index = kept?.skipped ? await revisit(store, kept) : await backfill(store, kept)
  return { models: new Map(Object.entries(index.models).map(([file, model]) => [file, model.tasks])), rendered: new Map(Object.entries(index.rendered)) }
}

/**
 * Starts a new team store's index in folder, its assets records, while the store is created and the
 * caller holds its lock: complete (no skipped task) from the start, so no lookup ever scans its
 * history, with the model files the Blender plugin rendered in workspace before the team existed.
 */
export async function startAssetIndex(workspace, folder) {
  await noteAssets(folder, { models: linkedModels((await renderHistory(workspace)).links), skipped: [] })
}

/**
 * Merges committed facts ({ models: { file: [task ids] }, rendered: { task id: "3d" | "game" }, skipped? })
 * into the index in folder, the store's assets records, while the caller holds the store lock. A
 * damaged index starts from retired facts if available, and its next reader backfills the rest. One
 * that cannot be written is removed, so the fact is read again from committed history. Resolves
 * the index.
 */
export async function noteAssets(folder, facts) {
  const current = await readIndex(folder)
  const next = mergedIndex(current, facts)
  if (!isDeepStrictEqual(next, current)) await folder.write("index.json", next).catch(() => folder.remove("index.json"))
  return next
}

/**
 * Publishes a task or shot, then its derived index facts, while the caller holds the store lock.
 * Retire the old index first: a refused move changes no authoritative record, and a failed or
 * interrupted publication leaves no stale index to hide what was committed. A reader merges the
 * retired facts with actual history; earlier candidates' facts survive even when no longer current.
 * The successful merge keeps them too, so ordinary writes need no new history scan.
 */
export async function publishAssetFacts(folder, facts, publish) {
  const current = await readIndex(folder)
  await folder.move("index.json", "index.previous.json").catch((error) => { if (error.code !== "ENOENT") throw error })
  const result = await publish()
  await folder.write("index.json", mergedIndex(current, facts)).catch(() => folder.remove("index.json"))
  return result
}

function mergedIndex(current, facts) {
  const base = current ?? EMPTY
  const models = facts.models ?? {}
  const rendered = facts.rendered ?? {}
  return { ...base,
    models: { ...base.models, ...Object.fromEntries(Object.entries(models).map(([file, tasks]) => [file, { tasks: [...new Set([...base.models[file]?.tasks ?? [], ...tasks])].sort() }])) },
    // A task with both is judged as 3D work, whose angles ask for the renders.
    rendered: { ...base.rendered, ...Object.fromEntries(Object.entries(rendered).map(([id, domain]) => [id, base.rendered[id] === "3d" ? "3d" : domain])) },
    ...facts.skipped ? { skipped: facts.skipped, folders: facts.folders, evidence: evidenceFolders(facts.skipped) } : {} }
}

// The previous index keeps committed facts only. Its old completion/skipped marker cannot claim
// that the publication it preceded finished: a reader must backfill what actually committed since.
async function readIndex(folder) {
  const current = validIndex(await folder.read("index.json").catch(() => undefined))
  if (current) return current
  const previous = validIndex(await folder.read("index.previous.json").catch(() => undefined))
  if (previous) return { version: 1, models: previous.models, rendered: previous.rendered }
}

// The history before the index, read once: every task's candidate model files, the library's model
// renders with their tasks, and the tasks' render and Godot shots. A task that cannot be read is
// someone else's problem: it is skipped and named, never an error.
async function backfill(store, kept) {
  // Taken before any read, so a change made during the scan is looked at again by the next reader.
  const folders = await generations(store)
  const history = await store.taskRecords({ withDependencies: true })
  if (!history.tasks.length && !history.damaged.length) return kept ?? EMPTY
  const skipped = history.damaged.map((task) => ({ task: task.name, seen: null, evidence: task.evidence ?? [] }))
  // Evidence folders are learned by that first failed read, then observed before the final check.
  // Keep the base folders' earlier generations, so changes during the scan cannot be missed.
  const observed = new Map([...folders, ...await generations(store, evidenceFolders(skipped))])
  const [renders, again] = await Promise.all([renderHistory(store.workspace),
    // Looked at once more, so each skipped task's identity is taken before the read that last failed.
    recheck(store, skipped, observed)])
  const models = linkedModels([...candidateModels([...history.tasks, ...again.repaired]), ...renders.links])
  const rendered = Object.fromEntries(renders.shots.filter((shot) => shot.task?.id && (shot.kind === "render" || shot.source === "godot"))
    .sort((a, b) => Number(a.kind === "render") - Number(b.kind === "render")).map((shot) => [shot.task.id, shot.kind === "render" ? "3d" : "game"]))
  return store.withStoreLock(() => noteAssets(store.records("assets"), { models, rendered, skipped: again.skipped, folders: folderStamp(observed, evidenceFolders(again.skipped)) }))
}

// What the Blender and Godot plugins left in workspace: { shots, every shot; links, each rendered model
// file with its tasks, from the library's render records and from render shots published before the
// library indexed them }. Only the backfill and a new store's index load the library and the shots.
async function renderHistory(workspace) {
  const { readLibrary, renderedModel } = await import("./image-library.js")
  const { listShots } = await import("./screenshots.js")
  const [library, shots] = await Promise.all([readLibrary(workspace).catch(() => undefined), listShots(workspace).catch(() => [])])
  const renders = [...library?.records.values() ?? []].filter((record) => record.sources.includes("render") && record.subject && MODEL.test(record.path ?? ""))
  return { shots, links: [...renders.map((record) => [record.path, record.tasks.map((task) => task.id)]),
    // A published shot is a fact even when its writer exited before indexing the image library.
    ...shots.filter((shot) => shot.kind === "render" && MODEL.test(renderedModel(shot) ?? "")).map((shot) => [renderedModel(shot), shot.task?.id ? [shot.task.id] : []])] }
}

// The skipped tasks again, only when one's files changed since: a repaired task gives its candidate's
// models and leaves skipped. While their folders are unchanged that costs three looks at base folders
// plus only the implicated evidence folders of tasks whose validation failed there,
// however many tasks were skipped; after a change, one look at each skipped task's files, and the new
// generations are kept. No file is read either way, so a decision stays one read of the index.
async function revisit(store, index) {
  if (!index.skipped.length) return index
  const folders = await generations(store, [...FOLDERS, ...index.evidence ?? []])
  if (index.evidence && folderStamp(folders, index.evidence) === index.folders) return index
  // An older index learns failed validation's dependencies once, even when its base files did not change.
  const again = await recheck(store, index.skipped, folders, { learn: !index.evidence })
  return store.withStoreLock(() => noteAssets(store.records("assets"), { models: linkedModels(candidateModels(again.repaired)), skipped: again.skipped, folders: folderStamp(folders, evidenceFolders(again.skipped)) }))
}

// Each skipped task whose record or snapshot changed since it was seen (a repair, a transition, a
// set-aside), read again: { repaired (the tasks that read now), skipped (the rest, as now seen) }.
async function recheck(store, skipped, folders, { learn = false } = {}) {
  const looks = await Promise.all(skipped.map(async (entry) => {
    const files = await identity(store, entry.task)
    return { ...entry, gone: files === GONE, now: [files, ...(entry.evidence ?? []).map((folder) => `${folder}:${folders.get(folder) ?? "?"}`)].join("|") }
  }))
  const due = looks.filter((look) => !look.gone && (look.now !== look.seen || learn))
  const attempted = new Map(await Promise.all(due.map(async (look) => [look.task,
    await store.task(look.task).then((task) => ({ task }), (error) => ({ evidence: error.taskEvidenceFolders ?? [] }))])))
  return { repaired: [...attempted.values()].flatMap((result) => result.task ? [result.task] : []),
    skipped: looks.filter((look) => !look.gone && !attempted.get(look.task)?.task).map((look) => {
      const evidence = attempted.get(look.task)?.evidence ?? look.evidence ?? []
      return { task: look.task, seen: look.now, ...evidence.length ? { evidence } : {} }
    }) }
}

// A task's record (active or archived) and snapshot files as they are now, by their generations alone.
async function identity(store, name) {
  return (await Promise.all(FOLDERS.map((folder) => generation(path.join(store.directory, folder, `${name}.json`))))).join("|")
}

// The generations of the folders a skipped task's files live in.
async function generations(store, folders = FOLDERS) {
  return new Map(await Promise.all(folders.map(async (folder) => [folder, await generation(path.join(store.directory, folder))])))
}

function evidenceFolders(skipped) {
  return [...new Set(skipped.flatMap((entry) => entry.evidence ?? []))].filter((folder) => !FOLDERS.includes(folder)).sort()
}

function folderStamp(folders, evidence) {
  return [...FOLDERS.map((folder) => folders.get(folder) ?? "?"), ...evidence.map((folder) => `${folder}:${folders.get(folder) ?? "?"}`)].join("|")
}

// A file's or folder's generation: replaced, rewritten or changed, it is another; "-" while it is missing.
async function generation(file) {
  return lstat(file, { bigint: true }).then((info) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`, () => "-")
}

function candidateModels(tasks) {
  return tasks.flatMap((task) => (task.candidate?.files ?? []).filter((file) => MODEL.test(file)).map((file) => [file, [task.id]]))
}

function linkedModels(links) {
  return Object.fromEntries([...Map.groupBy(links, ([file]) => file)].map(([file, linked]) => [file, linked.flatMap(([, tasks]) => tasks)]))
}

// The index when it has the shape writers give it, else undefined: a damaged index is rebuilt.
function validIndex(index) {
  const entries = (value) => value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : undefined
  const models = entries(index?.models)
  const rendered = entries(index?.rendered)
  if (index?.version !== 1 || !models || !rendered) return
  if (index.skipped !== undefined && !(Array.isArray(index.skipped) && index.skipped.every((entry) => typeof entry?.task === "string" && typeof entry.seen === "string" && validEvidence(entry.evidence)))) return
  if (index.folders !== undefined && typeof index.folders !== "string") return
  if (!validEvidence(index.evidence)) return
  if (!models.every(([file, model]) => MODEL.test(file) && Array.isArray(model?.tasks) && model.tasks.every((id) => typeof id === "string"))) return
  return rendered.every(([, domain]) => domain === "3d" || domain === "game") ? index : undefined
}

function validEvidence(folders) {
  return folders === undefined || Array.isArray(folders) && folders.every((folder) => typeof folder === "string"
    && folder.split("/").every((part) => /^[\w.-]+$/.test(part) && part !== "." && part !== ".."))
}
