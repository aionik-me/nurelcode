import { wrapCells } from "./cells.js"
import { fitCells } from "./halfblock.js"

// What the image viewer (./image-view.jsx) and the screenshots gallery (./screens.jsx) show, with
// nothing read from disk: an image file's kind and size from its first bytes, a screenshot record's
// details and where they go beside the picture, the files and shots a review's findings name, and
// the gallery's list of tasks, review rounds and shots (src/screenshots.js groupShots). The review
// gallery's page uses them too.

export const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp"])
// The cells a record line's label takes, before its text.
export const LABEL_CELLS = 9
// A screenshot's frame inside the project: .nurel/screenshots/view-<time>-<id>[-n].png.
export const SHOT_PATH = /^\.nurel\/screenshots\/(view-\d+-[0-9a-f]{8})(?:-[2-8])?\.png$/

export function isImagePath(name) {
  const lower = String(name ?? "").toLowerCase()
  return IMAGE_EXTENSIONS.has(lower.slice(lower.lastIndexOf(".") + 1))
}

/**
 * An image file's format and pixel size from its first bytes: PNG, JPEG (its first frame header),
 * GIF, WebP (lossy, lossless or extended) and BMP. Undefined for anything else.
 */
export function imageInfo(bytes) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47) return { format: "PNG", width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  if (data.length >= 10 && data.toString("latin1", 0, 3) === "GIF") return { format: "GIF", width: data.readUInt16LE(6), height: data.readUInt16LE(8) }
  if (data.length >= 26 && data.toString("latin1", 0, 2) === "BM") return { format: "BMP", width: data.readInt32LE(18), height: Math.abs(data.readInt32LE(22)) }
  if (data.length >= 30 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return webpInfo(data)
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) return jpegInfo(data)
  return undefined
}

function webpInfo(data) {
  const chunk = data.toString("latin1", 12, 16)
  if (chunk === "VP8X") return { format: "WebP", width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) }
  if (chunk === "VP8L") {
    const bits = data.readUInt32LE(21)
    return { format: "WebP", width: 1 + (bits & 0x3fff), height: 1 + (bits >> 14 & 0x3fff) }
  }
  return { format: "WebP", width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff }
}

// The first start-of-frame marker (SOF0-SOF15, but not DHT, JPG or DAC) names the size.
function jpegInfo(data) {
  for (let offset = 2; offset + 9 < data.length;) {
    if (data[offset] !== 0xff) return { format: "JPEG", width: 0, height: 0 }
    const marker = data[offset + 1]
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { format: "JPEG", width: data.readUInt16BE(offset + 7), height: data.readUInt16BE(offset + 5) }
    offset += 2 + data.readUInt16BE(offset + 2)
  }
  return { format: "JPEG", width: 0, height: 0 }
}

/**
 * The files a review's findings name, as `path:line` or `path` with an extension, in the order
 * they appear, each once (at most 9): what the viewer opens in the editor, at that line.
 */
export function findingRefs(text) {
  const found = [...String(text ?? "").matchAll(/(?<![\w/.:-])((?:[\w.-]+\/)*[\w-][\w.-]*\.[A-Za-z][A-Za-z0-9]{0,7})(?::(\d+))?(?![\w/])/g)]
    .filter((match) => !/^\d+(\.\d+)+$/.test(match[1]) && !/^[\w-]+\.(?:com|org|net|io|dev)$/i.test(match[1]))
    .map((match) => ({ path: match[1].replace(/^\.\//, ""), line: match[2] ? Number(match[2]) : undefined }))
  return found.filter((ref, index) => found.findIndex((other) => other.path === ref.path && other.line === ref.line) === index).slice(0, 9)
}

/**
 * The shots a review's findings cite, each once in order of appearance: a reviewer cites one as
 * screens: <id> (workflow_review_view returns the id); any shot id in the text counts.
 */
export function citedShots(text) {
  return [...new Set(String(text ?? "").match(/\bview-\d+-[0-9a-f]{8}\b/g) ?? [])]
}

/**
 * A screenshot record's details as labelled lines ({ label, text, tone }), the most useful first:
 * what the vision model saw, the question, what the page reported, then where and when it was
 * taken and by whom. `findings` (a review's) adds the files it names, numbered for the keys 1-9.
 */
export function shotDetails(shot, { findings, now = Date.now() } = {}) {
  if (!shot) return []
  const problems = [...(shot.pageErrors ?? []).map((text) => ["exception", text]), ...(shot.consoleErrors ?? []).map((text) => ["console", text]), ...(shot.failedRequests ?? []).map((text) => ["request", text])]
  const refs = findingRefs(findings)
  return [
    shot.task ? { label: "task", text: `${shot.task.title ?? shot.task.id}${shot.task.state ? ` · ${shot.task.state}` : ""}`, tone: "text" } : undefined,
    shot.review ? { label: "review", text: `round ${shot.review.round ?? "?"}${shot.review.reviewer ? ` · ${shot.review.reviewer}` : ""}${shot.review.active ? " · under review" : ""}`, tone: "text" } : undefined,
    // A reviewer's shot: the candidate it shows, and whether the review's findings cite it.
    shot.candidate ? { label: "commit", text: `${String(shot.candidate.commit ?? "").slice(0, 10)}${shot.serve?.command ? ` · served by ${shot.serve.command}` : ""}`, tone: "textMuted" } : undefined,
    findings && citedShots(findings).includes(shot.id) ? { label: "cited", text: "in the review's findings", tone: "accent" } : undefined,
    // Blender's renders of a model: which file, its stats and the views.
    shot.kind === "render" && shot.model ? { label: "model", text: `${shot.model.file ?? shot.title ?? "?"} · ${renderStats(shot.model)}${shot.views?.length ? ` · ${shot.views.join(", ")}` : ""}`, tone: "text", wrap: true } : undefined,
    shot.description ? { label: "seen", text: shot.description, tone: "text", wrap: true } : shot.recorded === false ? { label: "seen", text: "Saved before screenshots were recorded: nothing is known about it.", tone: "textMuted", wrap: true } : undefined,
    shot.question ? { label: "asked", text: shot.question, tone: "textMuted", wrap: true } : undefined,
    ...problems.slice(0, 8).map(([kind, text]) => ({ label: kind, text, tone: "error", wrap: true })),
    problems.length > 8 ? { label: "", text: `${problems.length - 8} more problems`, tone: "error" } : undefined,
    shot.recorded !== false && !problems.length && shot.kind !== "render" ? { label: "errors", text: "none reported", tone: "success" } : undefined,
    ...(shot.consoleWarnings?.length ? [{ label: "warnings", text: `${shot.consoleWarnings.length}: ${shot.consoleWarnings[0]}`, tone: "warning", wrap: true }] : []),
    shot.motion ? { label: "motion", text: shot.motion, tone: "textMuted", wrap: true } : undefined,
    shot.warning ? { label: "warning", text: shot.warning, tone: "warning", wrap: true } : undefined,
    shot.restored?.length ? { label: "restored", text: `the server wrote ${shot.restored.length} path${shot.restored.length === 1 ? "" : "s"} in the review checkout, put back: ${shot.restored.slice(0, 3).join(", ")}`, tone: "textMuted", wrap: true } : undefined,
    shot.url ? { label: "page", text: `${shot.url}${shot.title ? ` · ${shot.title}` : ""}`, tone: "textMuted" } : undefined,
    shot.viewport ? { label: "viewport", text: `${shot.viewport.width}×${shot.viewport.height}${shot.frames?.length > 1 ? ` · ${shot.frames.length} frames` : ""}`, tone: "textMuted" } : undefined,
    { label: "taken", text: `${ago(shot.at, now)}${shot.agent ? ` by ${shot.agent}` : ""}${shot.source === "services" ? " from /services" : shot.source === "review" ? " in its review checkout"
      : shot.kind === "render" ? ` with ${shot.blender ?? "Blender"}${shot.engine ? ` (${shot.engine}${shot.seconds ? `, ${shot.seconds} s` : ""})` : ""}` : ""}`, tone: "textMuted" },
    ...refs.map((ref, index) => ({ label: index ? "" : "files", text: `${index + 1} ${ref.path}${ref.line ? `:${ref.line}` : ""}`, tone: "accent", ref })),
  ].filter(Boolean)
}

/**
 * An image library entry's details (src/image-library.js imageEntry: { record, versions }) as
 * labelled lines before a screenshot's, so a narrow viewer still shows the shot's own record: its id
 * and source with the user's tags (#), the caption's tags and its place among its versions, then its
 * caption and the model that wrote it, or why it has none, then its latest check
 * (workflow_image_check) when it has one: the verdict, who checked it and the checker's answer. An
 * entry that is `unavailable` (a library on another machine that cannot be read) says why instead.
 */
export function imageDetails(entry) {
  if (!entry) return []
  if (entry.unavailable) return [{ label: "image", wrap: true, tone: "textMuted", text: entry.unavailable }]
  const record = entry.record
  const caption = record.caption
  const source = record.sources[0] === "read" && record.path ? `read ${record.path}` : record.sources[0]
  const tags = [...record.tags.map((tag) => `#${tag}`), ...caption?.tags ?? []].join(" ")
  const versions = entry.versions ?? ""
  return [
    { label: "image", wrap: true, tone: "accent", text: [`${record.id} · ${source}${record.pruned ? " · pixels pruned" : ""}`, tags, versions].filter(Boolean).join(" · ") },
    { label: "caption", wrap: true, tone: caption?.status === "done" ? "text" : "textMuted",
      text: caption?.status === "done" ? `${caption.text} (captioned by ${caption.model})` : caption?.status === "none" ? `none: ${caption.reason}`
        : caption?.status === "failed" ? `not written: ${caption.reason}` : caption?.status === "pending" ? `being written by ${caption.model}` : "not written yet" },
    ...record.check ? [{ label: "check", wrap: true, tone: { matches: "success", partly: "warning", "does not match": "error" }[record.check.verdict] ?? "textMuted",
      text: `${record.check.verdict} by ${record.check.model}${record.check.by ? ` for ${record.check.by}` : ""}: ${record.check.text}` }] : [],
  ]
}

// A rendered model's size in a few words, from what its render record keeps.
export function renderStats(model) {
  const count = (value, word) => Number.isSafeInteger(value) ? `${value.toLocaleString("en-US")} ${word}${value === 1 ? "" : "s"}` : undefined
  const size = Array.isArray(model.size) && model.size.length === 3 ? `${model.size.map((value) => Number(value).toFixed(2)).join(" × ")} m` : undefined
  return [count(model.triangles, "triangle"), count(model.materials, "material"), count(model.textures, "texture"), size].filter(Boolean).join(", ")
}

/**
 * Where the image viewer puts a picture and its record (shotDetails' lines) in width × height
 * cells: { beside, picture: { columns, rows }, details: { width, height } }, picture being the room
 * for the picture's cells, with its caption line below. Zoomed, or without a record, the picture
 * takes it all. Otherwise the record goes beside the picture (from 90 columns only) or below it,
 * whichever draws the picture larger (size: its pixels, when known), below only when every line
 * of the record fits in 40% of the rows: there it starts right under the fitted picture and takes
 * the rows left. Without the size, the record goes beside from 90 columns, else below.
 */
/**
 * What a picture the terminal draws (Kitty's or iTerm2's protocol) needs: `clear` the one `drawn`
 * ({ x, y, columns, rows, bytes }), `draw` the one `wanted`. `wanted` is undefined when nothing
 * drawable is selected (loading, failed, a format the protocol cannot draw, nothing left), and may
 * give only some of its fields (its size, before the layout says where): only those are compared.
 * The terminal draws pictures over text, so one left behind covers whatever is drawn next.
 */
export function pictureStep({ drawn, wanted, covered = false }) {
  const same = Boolean(drawn && wanted) && ["x", "y", "columns", "rows", "bytes"].every((key) => wanted[key] === undefined || wanted[key] === drawn[key])
  return { clear: Boolean(drawn) && (covered || !same), draw: wanted?.x !== undefined && !covered && !same }
}

export function viewerLayout({ width, height, size, details, zoom = false }) {
  const rows = Math.max(2, height - 1)
  if (zoom || !details.length) return { beside: false, picture: { columns: width, rows }, details: { width, height: 0 } }
  const side = Math.max(34, Math.floor(width * 0.38))
  const beside = { beside: true, picture: { columns: Math.max(4, width - side - 1), rows }, details: { width: side, height } }
  // A record below has a rule above it; its wrapped lines take the rows they wrap to.
  const needed = details.reduce((total, line) => total + (line.wrap ? wrapCells(line.text, width - LABEL_CELLS).length : 1), 1)
  const cap = Math.max(3, Math.floor(height * 0.4))
  const room = Math.max(2, height - 1 - Math.min(needed, cap))
  const fitted = size?.width && size?.height ? fitCells(size.width, size.height, width, room) : undefined
  const below = { beside: false, picture: { columns: width, rows: fitted?.rows ?? room }, details: { width, height: Math.max(0, height - 1 - (fitted?.rows ?? room)) } }
  if (width < 90) return below
  if (!fitted || needed > cap) return beside
  const across = fitCells(size.width, size.height, beside.picture.columns, beside.picture.rows)
  return fitted.columns * fitted.rows > across.columns * across.rows ? below : beside
}

/**
 * The gallery's list (src/screenshots.js groupShots): a header row per task and per review round,
 * then a row per shot (the only rows one selects), newest first within each.
 */
export function galleryRows(groups) {
  return groups.flatMap((group) => [
    { kind: "task", key: `task:${group.key}`, text: group.task ? group.task.title : "Other screenshots", note: group.task ? `${group.count} · ${group.task.state ?? ""}` : `${group.count} · not for a task`, task: group.task },
    ...group.rounds.flatMap((round) => [
      ...(group.task ? [{ kind: "round", key: `round:${group.key}:${round.key}`, text: round.label, note: `${round.shots.length}`, review: round.review }] : []),
      ...round.shots.map((shot) => ({ kind: "shot", key: shot.id, shot, task: group.task, review: round.review })),
    ]),
  ])
}

// 45 s ago, 12 min ago, 3 h ago, then the date.
export function ago(at, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return `${seconds} s ago`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`
  return new Date(at).toISOString().slice(0, 16).replace("T", " ")
}
