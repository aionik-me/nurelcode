import { readdir } from "node:fs/promises"
import path from "node:path"
import { assetIndex, MODEL } from "./asset-index.js"
import { readLibrary, versionChain } from "./image-library.js"
import { ANSWER, renderedTasks, taskDomain } from "./review-angles.js"
import { readMilestones } from "./team-watch.js"
import { COMMIT_MESSAGE_LIMIT, matchesTaskPath, runGit, taskPaths } from "./team-worktree.js"

// 3D work's continuity across tasks and sessions, from what NurelCode already keeps: the asset's
// model file renders in the image library (src/image-library.js version chains), the earlier tasks
// that changed it and their milestones (src/team-watch.js), and the project's asset contract, a
// conventions file found by its name. A 3D task's coder gets it with its assignment (assetBrief), its
// reviewer with each review (assetReview), and main in workflow_task_status (assetStatus), so a
// follow-up builds on what exists instead of starting again. Other tasks get none of it, and cost
// one read of the project's asset index (src/asset-index.js): these rules cost prompt and reads only
// where they matter. A library, not a plugin.

// A conventions file for the project's assets: docs/asset-contract.md, ASSET_CONVENTIONS.md, docs/3d-guide.md.
const CONTRACT = /contract|(?:asset|3d|model|art)s?[-_ ]?(?:convention|guide|rule|spec)/i
const CONTRACT_FOLDERS = ["", "docs", path.join("docs", "assets"), "assets"]
// The views a render shot has (src/plugins/blender/run.js VIEWS), in the order a brief names them.
const VIEW_ORDER = ["material", "front", "wireframe", "right", "back", "left", "close"]

/**
 * What is known of the 3D assets `task` works on, or undefined when it is no 3D work: files, the
 * model files it names by path or name among those the project knows (rendered, or changed by a
 * task), or else the few its paths take in; contract, the project's asset conventions files;
 * renders, each file's newest library render of each view with how many versions it has; earlier,
 * the newest other tasks started before it that changed or rendered those files, with their
 * milestones and newest app shots. Whether it is 3D work is decided from the asset index alone.
 */
export async function assetHistory(store, task) {
  const index = await assetIndex(store)
  const files = assetFiles(task, [...index.models.keys()])
  if (!files.length && taskDomain(task, index.rendered) !== "3d") return
  const library = await readLibrary(store.workspace).catch(() => undefined)
  const images = [...library?.records.values() ?? []]
  const records = images.filter((record) => record.sources.includes("render") && record.subject && MODEL.test(record.path ?? ""))
  const renders = files.map((file) => ({ file, views: [...Map.groupBy(records.filter((record) => record.path === file), (record) => record.subject).values()]
    .map((versions) => versions.toSorted((a, b) => b.arrived - a.arrived)[0])
    .map((record) => ({ view: record.subject.split("#").at(-1), record, versions: versionChain(library, record).versions.length }))
    .sort((a, b) => rank(a.view) - rank(b.view)) })).filter((asset) => asset.views.length)
  // The index finds context, never authorizes work: each linked task is read and validated again, so
  // its state and evidence are current, and one that no longer reads (set aside, damaged) gives none.
  const linked = await Promise.all([...new Set(files.flatMap((file) => index.models.get(file)))].filter((id) => id !== task.id)
    .map((id) => store.task(id).catch(() => undefined)))
  const earlier = await Promise.all(linked.filter((other) => other && other.createdAt < task.createdAt)
    .toSorted((a, b) => b.createdAt - a.createdAt).slice(0, 2)
    .map(async (other) => ({ id: other.id, title: other.title, state: other.state, milestones: (await readMilestones(store, other.id).catch(() => [])).slice(-4),
      shots: images.filter((record) => record.sources.includes("screenshot") && record.tasks.some((owner) => owner.id === other.id)).toSorted((a, b) => b.arrived - a.arrived).slice(0, 2) })))
  return { files, contract: await assetContract(store.workspace), renders, earlier }
}

/**
 * The note a 3D task's coder gets with its assignment: the asset contract to read, the asset's
 * latest renders (ids and captions, not pixels), the earlier tasks' milestones, and what its
 * reviewer needs to see. Undefined for a task that is no 3D work.
 */
export async function assetBrief(store, task) {
  const history = await assetHistory(store, task)
  if (!history) return
  return ["[3D asset] What this task builds on, and what its reviewer needs:",
    ...history.contract.length ? [`- Asset contract: read ${history.contract.join(" and ")} before you start; it holds this project's conventions (axes, units, names, budgets), which outlast any one task.`] : [],
    ...history.renders.map((asset) => `- ${asset.file} so far: ${asset.views.slice(0, 4).map(viewLine).join("; ")}. workflow_image_view shows one; compare your renders with them, so the change moves the asset forward, not sideways.`),
    ...history.earlier.map((other) => `- Earlier task "${clip(other.title, 80)}" (${other.state}): ${other.milestones.map((entry) => clip(entry.message, 160)).join(" · ") || "no milestones"}`
      + `${other.shots.length ? `; its app shots: ${other.shots.map(imageLine).join("; ")}` : ""}`),
    "- Reviewers judge integration from the app: if it has no review hook, add one (a URL query such as ?review=1&focus=<object>, or a key) that hides the HUD and overlays and frames the named object, since a wide shot under a HUD shows no detail. In your last commit message list each acceptance criterion with its evidence (screens: <id> of a render or shot): your reviewer reads it.",
  ].join("\n")
}

/**
 * The note each review of a 3D task gets: judge it per criterion, each from the evidence that can
 * show it, and against the coder's milestones and its last commit message in full. Undefined for a
 * task that is no 3D work.
 */
export async function assetReview(store, review) {
  const task = await store.task(review.taskID)
  if (taskDomain(task, await renderedTasks(store), review.candidate?.files ?? task.candidate?.files) !== "3d") return
  const milestones = await readMilestones(store, task.id).catch(() => [])
  const last = milestones.filter((entry) => entry.by !== "nurelcode").at(-1)
  const message = last && await runGit(store.workspace, ["show", "-s", "--format=%B", last.commit]).then((bytes) => bytes.toString("utf8").trim(), () => "")
  return [`[3D review] Judge this change against its task, criterion by criterion, and whether it moved the asset toward them, not only whether it looks fine alone. In your findings give one line per criterion: ${ANSWER}.`,
    "Asset detail (textures, spokes, bevels, materials, topology) shows only in close Blender renders of the exported model, and integration (placement, scale against the scene, lighting, motion, collisions) only in the app, because the app's camera is far and its HUD covers the frame. So never answer a detail question from a wide app shot or from file size: a detail you cannot see is needs evidence, naming what would decide it, such as \"a close render of the wheel from workflow_blender\".",
    ...milestones.length ? ["The coder's milestones, oldest first:", ...milestones.slice(-6).map((entry) => `- ${entry.commit.slice(0, 12)}: ${entry.message}`)] : [],
    ...message && message.split("\n").filter(Boolean).length > 3 ? [`Its last commit message in full:\n${clip(message, COMMIT_MESSAGE_LIMIT)}`] : [],
  ].join("\n")
}

/**
 * The asset history workflow_task_status shows main for one 3D task: { asset } with its files,
 * contract, each file's version count and newest renders, and the earlier tasks with their
 * milestones; {} for a task that is no 3D work.
 */
export async function assetStatus(store, task) {
  const history = await assetHistory(store, task)
  if (!history) return {}
  return { asset: { files: history.files, ...history.contract.length ? { contract: history.contract } : {},
    renders: history.renders.map((asset) => `${asset.file}: ${Math.max(...asset.views.map((view) => view.versions))} versions; newest ${asset.views.slice(0, 3).map(viewLine).join("; ")}`),
    earlier: history.earlier.map((other) => ({ id: other.id, title: other.title, state: other.state, milestones: other.milestones.map((entry) => `${entry.commit.slice(0, 12)}: ${entry.message}`),
      ...other.shots.length ? { shots: other.shots.map(imageLine) } : {} })) } }
}

// The model files a task works on: those it names by path, or by a name of four letters or more
// (biplane for public/models/biplane.glb); without any, those its paths take in, when they are few.
function assetFiles(task, known) {
  const text = ` ${`${task.title}\n${task.prompt}`.toLowerCase().replace(/[-_]/g, " ")} `
  const named = known.filter((file) => {
    const name = path.basename(file, path.extname(file)).toLowerCase().replace(/[-_]/g, " ")
    return text.includes(file.toLowerCase().replace(/[-_]/g, " ")) || mentionsModel(text, name)
  })
  const covered = known.filter((file) => (taskPaths(task) ?? []).some((pattern) => matchesTaskPath(file, pattern)))
  return (named.length ? named : covered.length <= 3 ? covered : []).slice(0, 3)
}

// Literal names with the same ASCII word edges and optional plural as the matching rule, without
// compiling a separate regular expression for every model on every task lookup.
function mentionsModel(text, name) {
  if (name.length < 4) return false
  for (let index = text.indexOf(name); index !== -1; index = text.indexOf(name, index + 1)) {
    const end = index + name.length
    if (index > 0 && /[^a-z0-9]/.test(text[index - 1])
      && /[^a-z0-9]/.test((text[end] === "s" ? text[end + 1] : text[end]) ?? "")) return true
  }
  return false
}

// The project's asset conventions files, by name, at its root, in docs, docs/assets or assets.
async function assetContract(workspace) {
  const found = await Promise.all(CONTRACT_FOLDERS.map(async (folder) => (await readdir(path.join(workspace, folder), { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isFile() && /\.(?:md|txt|json|ya?ml)$/i.test(entry.name) && CONTRACT.test(entry.name)).map((entry) => path.join(folder, entry.name))))
  return found.flat().slice(0, 3)
}

function viewLine(view) {
  return `${view.record.id} ${view.view} (${caption(view.record)})`
}

function imageLine(record) {
  return `${record.id} (${caption(record)})`
}

function caption(record) {
  return record.caption?.status === "done" ? clip(record.caption.text, 100) : "not captioned"
}

function rank(view) {
  const index = VIEW_ORDER.indexOf(view)
  return index < 0 ? VIEW_ORDER.length : index
}

function clip(text, max) {
  const plain = String(text ?? "")
  return plain.length > max ? `${plain.slice(0, max - 1)}…` : plain
}
