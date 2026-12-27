import { createHash } from "node:crypto"
import path from "node:path"
import { KINDS, MADE, WHO, freshness, parseQuery, isTest, kindOf, latestPerView, madeAt, placeOf, problemsOf, requestGate, viewOf, whoOf } from "./gallery-model.js"
import { THEATER_HTML, THEATER_SCRIPT, THEATER_STYLE } from "./gallery-theater.js"
import { REGION_HTML, REGION_SCRIPT, REGION_STYLE } from "./gallery-region.js"
import { frameBinding, frameTime, traceInputs } from "./motion-captions.js"
import { AS_SEEN, SCENE_ONLY, roundLabel } from "./screenshots.js"
import { citedShots, renderStats } from "./ui/image-model.js"
import { WEB_GROUNDS, cssVars } from "./web-look.js"

// What the review gallery's web page (src/gallery-server.js) shows, as HTML: the page itself, the
// cards it fetches as the reader scrolls, a task's progress lines and what a search finds. Every
// value from a record reaches the page escaped; model text gets a light markdown subset on top of
// that, never markup of its own. The page wears the theme in use (src/web-look.js), like the Files
// panel's manager, and has no colors of its own.

// The shots the page draws in full; the rest are placeholders it fills as the reader nears them.
export const FIRST_SHOTS = 12
// The orders the page shows its shots in, the first by default; the script remembers the reader's.
const ORDERS = { newest: "Newest first", oldest: "Oldest first", tasks: "By task", films: "Films", assets: "Assets" }
// A video's place in its film (src/gallery-model.js filmStatus) as a pill: its words and tone.
const FILM = { final: ["final cut", "acc"], test: ["test cut", ""], draft: ["storyboard draft", ""], chosen: ["chosen take", "ok"], rejected: ["rejected", ""] }
// A task's state as a pill: its words and tone.
const STATES = { merged: ["merged", "ok"], approved: ["approved", "ok"], ready: ["ready", "ok"], reviewing: ["in review", "info"], "waiting-review": ["in review", "info"],
  fixing: ["fixing", "warn"], "tests-failed": ["tests failed", "bad"], running: ["running", "pri"], testing: ["testing", "pri"],
  integrating: ["integrating", "pri"], queued: ["queued", ""], cancelled: ["cancelled", ""], "timed-out": ["timed out", "bad"], rejected: ["rejected", "bad"], failed: ["failed", "bad"] }
const SUBJECTS = { visible: ["subject visible", "ok"], partly: ["subject partly visible", "warn"], "not in view": ["subject not in view", "bad"], unknown: ["subject not established", "warn"] }
const OUTCOMES = { pass: "ok", fail: "bad", unknown: "warn", observed: "info" }
// What the continuity supervisor said of a take (src/continuity.js): checking, not reviewed, its open
// findings, or clear.
function continuityPills(continuity) {
  if (!continuity) return []
  if (continuity.checked === "pending") return [pill("continuity: checking", "info")]
  if (continuity.checked === "unreviewed") return [pill("not reviewed", "bad")]
  const open = continuity.findings.filter((finding) => finding.status === "open")
  const major = open.filter((finding) => finding.severity === "major").length
  return open.length ? [pill(`${major ? `${major} major` : ""}${major && open.length - major ? ", " : ""}${open.length - major ? `${open.length - major} minor` : ""} continuity`, major ? "bad" : "warn")] : [pill("continuity clear", "ok")]
}

// A video's use in the project (src/video-use.js): the one it holds, one a later video replaced, or a take.
const USES = { "in-project": ["in the project", "ok"], replaced: ["replaced", "warn"], take: ["take, not in the project", ""] }

/**
 * The whole page for `data` (src/gallery-server.js galleryData) as `query` (src/gallery-model.js
 * parseQuery's) asks for it: a sticky header with the view (newest or oldest first, or by task), the
 * search and filters as the query sets them, the tasks beside the shots, and the viewer, compare and
 * progress overlays. The filters follow the title on its row while they fit and otherwise wrap onto
 * rows of their own under it, the search widening to fill; on a phone the header scrolls away with
 * the page, so its rows never cover the shots.
 * `page` is the first page of the list (listPage's): its sections (days, or tasks with a divider
 * per run of their review rounds), the shots `full` names drawn in full and the rest as
 * placeholders, and a marker that loads the next page. The script swaps the list for another
 * query's (/list), keeps the query in the address and fills placeholders as they near (/cards).
 * look is src/web-look.js webLook's; motions maps a shot id to readShotMotion's result; tag is the
 * revision of the gallery's data the page was drawn from; zone the time zone of its days.
 */
export function galleryPage({ data, model, page, query, full, token, workspace, look, motions, tag, zone }) {
  const shots = data.shots
  const controls = galleryControls(data, model, page, query)
  const project = path.basename(workspace)
  const roles = ["main", "coder", "reviewer"].map((role, index) => `--w-${role}:var(--${look.team[index]?.color ?? "primary"})`).join(";")
  const toggle = (id, on, label, title = "", hide = false) => `<label class="toggle"${hide ? " hidden" : ""}${title ? ` title="${title}"` : ""}><input id="${id}" type="checkbox"${on ? " checked" : ""}> ${label}</label>`
  const order = ["tasks", "films", "assets"].includes(query.view) ? query.view : query.order
  const filters = [...new URLSearchParams(page.query).keys()].filter((key) => !["view", "order", "focus"].includes(key)).length
  return `<!doctype html>
<html lang="en" data-finish="${look.current.finish}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(project)} · NurelCode gallery</title>
<style>:root{${cssVars(look.current)};${roles};--w-you:var(--accent)}</style><link rel="stylesheet" href="${assetHref("css", token)}"></head>
<body data-tag="${escape(tag)}" data-token="${escape(token)}" data-scope="${escape(workspace)}" data-newest="${controls.newest}" data-focus="${escape(page.focus ?? "")}" data-home="${model.home ?? "timeline"}" data-view="${query.view}" data-query="${escape(page.query)}" data-zone="${escape(zone)}">
<header class="top" id="top">
<div class="bar"><a class="brand" href="#top"><span class="logo" aria-hidden="true">${escape(look.current.logo)}</span><span>NurelCode <span class="muted">gallery</span></span></a>
<span class="where" title="${escape(workspace)}">${escape(project)}</span><span id="count" class="count">${countText(page)}</span><button id="collapseHistory" class="small"${query.asset || !controls.history ? " hidden" : ""} type="button" aria-pressed="${query.latest}" title="Keep the latest version of each output and view per task">${query.latest ? "Show history" : "Hide older versions"}</button><button id="fresh" class="fresh" type="button" aria-live="polite" hidden></button><button id="fbtn" class="small fbtn" type="button" aria-controls="filters" aria-expanded="false" title="Filters (f)">Filters${filters ? ` (${filters})` : ""}</button><button id="khelp" class="small khelp" type="button" aria-haspopup="dialog" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts">?</button>
<div id="order" class="seg" role="group" aria-label="Order" hidden>${Object.entries(ORDERS).map((entry) => `<button class="small" type="button" data-order="${entry[0]}" aria-pressed="${entry[0] === order}">${entry[1]}</button>`).join("")}</div></div>
<div id="filters" class="filters" hidden>
<input id="q" type="search" placeholder="Search files, tasks, reviews, shots" aria-label="Search the shots" autocomplete="off" value="${escape(query.q)}">
<select id="views" aria-label="Capture type">${controls.options.views}</select>
<select id="tk" aria-label="Task">${controls.options.tk}</select>
<select id="who" aria-label="Taken by">${controls.options.who}</select>
<select id="kind" aria-label="Kind">${controls.options.kind}</select>
<select id="version" aria-label="File versions"><option value="">All versions</option>${option("current", "Newest per file", query.version)}${option("earlier", "Earlier versions", query.version)}</select>
<label class="date">From <input type="date" id="from" value="${escape(query.from)}"></label>
<label class="date">Through <input type="date" id="through" value="${escape(query.through)}"></label>
<button class="small" type="button" id="asset" value="${escape(query.asset)}"${query.asset ? "" : " hidden"}>File history ×</button>
<button class="small" type="button" id="resetFilters"${filters ? "" : " hidden"}>Clear filters</button>
${toggle("tests", query.tests, `Test cuts <span class="muted">${model.tests}</span>`, "Trial cuts (test-*.mp4)", !model.tests && !query.tests)}
${toggle("problems", query.problems, "Problems only")}
${toggle("latest", query.latest, "Latest per view")}
${toggle("wide", false, "Wide videos", "", !controls.wide)}
</div>
</header>
<div class="layout">
<nav class="side" aria-label="Tasks"${controls.nav ? "" : " hidden"}>${controls.nav}</nav>
<main id="main">
<p id="empty" class="empty"${shots.length ? " hidden" : ""}>No screenshots yet. This page updates as agents save artwork, previews and review captures.</p>
<div id="shots">${galleryList({ data, model, page, full, token, motions })}</div>
<p id="none" class="empty"${shots.length && !page.shown && !page.stills?.length ? "" : " hidden"}>${noneText(query.view)}</p>
<noscript><p class="empty">Scripts are off: shots past the first ${FIRST_SHOTS} show on <a href="/?t=${encodeURIComponent(token)}&amp;all=1">the page with every shot</a>.</p></noscript>
</main>
</div>
<p id="live" class="sr" role="status" aria-live="polite" aria-atomic="true"></p>
${KEYS_HTML}
${OVERLAYS}
${THEATER_HTML}
${REGION_HTML}
<script src="${assetHref("js", token)}"></script>
</body></html>`
}

const option = (value, label, chosen) => `<option value="${escape(value)}"${value === chosen ? " selected" : ""}>${escape(label)}</option>`

// A gallery opened before the first capture must gain the same filters and task
// navigation as a newly opened page. Only exchange rendered labels and counts.
export function galleryControls(data, model, page, query = parseQuery(new URLSearchParams(page.query), model.home)) {
  const kinds = new Set(model.entries.map((entry) => entry.kind))
  const roles = new Set(model.entries.map((entry) => entry.who))
  return {
    newest: data.shots.reduce((max, shot) => Math.max(max, shot.at), 0),
    history: model.entries.some((entry) => entry.earlier),
    wide: data.shots.some((shot) => clipOf(shot)),
    tests: model.tests,
    nav: data.groups.map((group) => navLink(group, page, query)).join(""),
    options: {
      views: [option("all", "All captures", query.show), option("made", `Outputs only (${model.made})`, query.show), option("views", `Agent views (${model.views})`, query.show)].join(""),
      tk: option("", "All tasks") + data.groups.map((group) => option(group.key, group.task ? group.task.title : "Other screenshots", query.group)).join("")
        + (query.group && !data.groups.some((group) => group.key === query.group) ? option(query.group, "Previous task", query.group) : ""),
      who: option("", "Everyone") + Object.keys(WHO).filter((role) => roles.has(role) || query.who === role).map((role) => option(role, role === "you" ? "You" : `${WHO[role]}s`, query.who)).join(""),
      kind: option("", "All kinds") + Object.keys(KINDS).filter((kind) => kinds.has(kind) || query.kind === kind).map((kind) => option(kind, KINDS[kind], query.kind)).join(""),
    },
  }
}

// The page's script and style, the same for every page and every gallery: served apart from the
// page (src/gallery-server.js) under a name carrying a hash of their content, so a browser keeps
// them for good and a changed script is a new address. What differs per page (the token, the
// workspace, the newest shot, the focus) rides on the body's data attributes.
let assets
/** The page's static assets by extension: their content type, text and content hash, built once. */
export function galleryAssets() {
  if (assets) return assets
  const script = `"use strict"
const TOKEN = document.body.dataset.token
const SCOPE = document.body.dataset.scope
let newest = Number(document.body.dataset.newest)
const FOCUS = document.body.dataset.focus
const gate = (${requestGate.toString()})(document.body.dataset.tag)
const freshness = ${freshness.toString()}
${SCRIPT}
${THEATER_SCRIPT}
${REGION_SCRIPT}
`
  const asset = (type, text) => ({ type, text, hash: createHash("sha256").update(text).digest("hex").slice(0, 20) })
  assets = { js: asset("text/javascript; charset=utf-8", script), css: asset("text/css; charset=utf-8", `${WEB_GROUNDS}${STYLE}${THEATER_STYLE}${REGION_STYLE}`) }
  return assets
}
/** The address of the page's asset `ext` (js or css) at its current hash, with the gallery's token. */
export function assetHref(ext, token) {
  return `/app.${galleryAssets()[ext].hash}.${ext}?t=${encodeURIComponent(token)}`
}

/**
 * One page of the list (src/gallery-model.js listPage's) as HTML: each section, with its header
 * where it begins on this page (a section carried on from the page before says data-more, for the
 * script to append its cards to its start), the shots `full` names in full and the rest as
 * placeholders, and, while there is more, a marker that loads the next page.
 */
export function galleryList({ data, model, page, full, token, motions }) {
  const context = shotContext(data, token, motions, model)
  const byId = new Map(data.shots.map((shot) => [shot.id, shot]))
  return `${(page.stills ?? []).map((film, index) => stillsSection(film, index, token)).join("\n")}${page.sections.map((section) => {
    // A collapsed section's cards wait as placeholders until it is opened.
    const cards = section.ids.map((id) => `${Object.hasOwn(section.marks, id) ? `<h3 class="round">${escape(section.marks[id])}</h3>` : ""}${full.has(id) && !section.collapsed ? card(byId.get(id), context) : stub(byId.get(id))}`).join("\n")
    const head = !section.first || (section.collapsed && !section.film) ? "" : section.group ? groupHead(section.group, data) : section.film ? filmHead(section, model) : `<h2 class="day">${escape(section.title)}</h2>`
    const body = section.empty && !section.ids.length ? `<p class="notyet muted">Not made yet</p>` : section.collapsed && section.first ? `<details class="drafts"><summary>${escape(section.title)} <span class="muted">${section.ids.length}</span></summary><div class="cards">${cards}</div></details>` : `<div class="cards">${cards}</div>`
    return `<section class="sec${section.group ? " group" : ""}${section.film ? " film" : ""}${section.empty ? " empty" : ""}" ${section.group ? `id="${escape(section.key)}" data-g="${escape(section.key)}"` : `id="${escape(section.key)}"`} data-s="${escape(section.key)}"${section.first ? "" : " data-more"}>
${head}${body}</section>`
  }).join("\n")}${page.next === null ? "" : `\n<div class="pager" data-next="${page.next}"><button class="small" type="button">Show more</button></div>`}`
}

/**
 * The shots a page of the list draws in full: on the first page the first FIRST_SHOTS and those
 * about its focused shot, every one with `all`; a later page's are placeholders.
 */
export function drawnInFull(page, all = false) {
  if (all) return new Set(page.ids)
  if (page.cursor) return new Set()
  const near = (page.focused ?? []).map((id) => page.ids.indexOf(id)).filter((at) => at >= 0).flatMap((at) => page.ids.slice(Math.max(0, at - 6), at + 7))
  return new Set([...page.ids.slice(0, FIRST_SHOTS), ...near])
}

/** The cards of the shots `ids` names, in full, for the page to put in place of their placeholders. */
export function galleryCards({ data, model, ids, token, motions }) {
  const wanted = new Set(ids)
  const context = shotContext(data, token, motions, model)
  return data.shots.filter((shot) => wanted.has(shot.id)).map((shot) => card(shot, context)).join("\n")
}

/** The shots drawn with their motion records, which are read for them: those `ids` names, or the task `group` keys (its progress). */
export function shownShots(data, { ids, group }) {
  if (group !== undefined) return data.groups.find((item) => item.key === group)?.shots ?? []
  const wanted = new Set(ids)
  return data.shots.filter((shot) => wanted.has(shot.id))
}

// "300 shots", or "18 of 300 shots" while the filters hide some.
function countText(page) {
  return page.shown === page.total ? plural(page.total, "shot") : `${page.shown} of ${plural(page.total, "shot")}`
}

/**
 * A task's progress (the group keyed `key`): each view it shot more than once, as a row of that
 * view across its shots, oldest first: a model's labelled render (right, from 20 degrees above) or
 * the same page's frame, v1 → vN, for the reader to see whether the work got better or worse.
 */
export function galleryProgress({ data, key, token, motions }) {
  const group = data.groups.find((item) => item.key === key)
  if (!group) return `<p class="empty">This task has no shots any more; reload the page.</p>`
  const context = shotContext(data, token, motions)
  const lines = progressLines(group)
  const title = group.task ? group.task.title : "Other screenshots"
  return `<h2>${escape(title)}</h2>
<p class="muted">Each row lines up one view across this task's shots, oldest to newest, v1 → vN. Open a picture to step through the versions with the arrow keys, or pick two to compare them.</p>
${lines.length ? lines.map((line) => `<section class="pline"><h3>${line.subject ? `<span class="mono">${escape(line.subject)}</span> · ` : ""}${escape(line.label)} <span class="muted">v1 → v${line.cells.length}, oldest to newest</span></h3>
<div class="prow">${line.cells.map((cell, index) => progressCell(cell, index, context)).join("")}</div></section>`).join("\n")
    : `<p class="empty">No view of this task was shot more than once yet.</p>`}`
}

const searchIndexes = new WeakMap()

/**
 * The ids of the shots a search finds: every word of `query` (case aside) in its task's title or
 * id, its question, what was seen in it, its checks, its page, model or project, who took it, or its
 * review round's findings.
 */
export function findShots(data, query) {
  const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12)
  if (!words.length) return []
  const index = searchIndexes.get(data) ?? data.groups.flatMap((group) => group.shots.map((shot) => {
    const findings = (data.reviews[group.task?.id] ?? []).filter((review) => review.id === shot.review?.id).map((review) => review.verdict?.findings ?? "").join("\n")
    const text = [group.task?.title, group.task?.id, shot.prompt, shot.question, shot.description, shot.agent, shot.url, shot.title, shot.id, shot.file, shot.model?.file, shot.project, shot.warning, findings,
      shot.plan?.plan, shot.plan?.camera, shot.purpose, shot.use?.state, shot.views?.[0] === "pose-0" ? "motion preview" : shot.views?.[0] === "draft-front" ? "draft preview" : "", ...(shot.use?.files ?? []), ...(Array.isArray(shot.labels) ? shot.labels : []),
      ...(shot.checks ?? []).flatMap((check) => [check.text, check.expect])].map((value) => typeof value === "string" ? value : "").join("\n").toLowerCase()
    return { id: shot.id, text }
  }))
  searchIndexes.set(data, index)
  return index.filter((item) => words.every((word) => item.text.includes(word))).map((item) => item.id)
}

// What drawing a shot needs: its pictures' addresses, its review, the motion read for it, and
// where it belongs (place: its task's group, its run of a review round, whether it is the latest of
// its view).
function shotContext(data, token, motions, model) {
  const image = (route, name) => `/${route}/${encodeURIComponent(name)}?t=${encodeURIComponent(token)}`
  const reviewOf = (shot) => data.reviews[shot.task?.id]?.find((review) => review.id === shot.review?.id)
  const place = new Map(data.groups.flatMap((group) => {
    const latest = latestPerView(group)
    return group.rounds.flatMap((run) => run.shots.map((shot) => [shot.id, { group, run, latest: latest.has(shot.id) }]))
  }))
  return { image, reviewOf, motions, place, files: model?.files, film: (id) => model?.byId.get(id) }
}

// What an empty list says: the Assets view's own words, else the filters'.
const NONE = { assets: "No stills, images or renders yet: storyboard stills appear here once workflow_storyboard draws them.", other: "No shots match these filters." }
function noneText(view) {
  return view === "assets" ? NONE.assets : NONE.other
}

// The Assets view's storyboard stills of one film (src/gallery-model.js storyboardStills): its cast's
// reference stills, then its shots' frames, each a picture served from its storyboard's folder.
function stillsSection(film, index, token) {
  const still = (item) => `<figure class="still"><a href="/still?t=${encodeURIComponent(token)}&amp;f=${encodeURIComponent(item.file)}" target="_blank" rel="noreferrer"><img loading="lazy" decoding="async" alt="${escape(item.label)}" src="/still?t=${encodeURIComponent(token)}&amp;f=${encodeURIComponent(item.file)}"></a><figcaption>${escape(item.label)}</figcaption></figure>`
  const row = (title, items) => items.length ? `<h3 class="row">${title} <span class="muted">${items.length}</span></h3><div class="stills">${items.map(still).join("")}</div>` : ""
  return `<section class="sec stillset" id="stills-${index}" data-s="stills-${index}"><header class="fh"><h2>${escape(film.plan)}</h2><div class="pills">${pill("storyboard", "")}</div></header>${row("Cast stills", film.cast)}${row("Storyboard frames", film.frames)}</section>`
}

// A film's section header in the Films view: at its first section, the film's name, how many of its
// storyboard's shots have a chosen take, and whether its storyboard is a draft; then the section's
// own title (a shot's number and beat, "Final cuts", "Unplaced takes").
function filmHead(section, model) {
  const film = section.film
  const top = !section.filmHead ? "" : film.plan ? filmTop(film, model)
    : `<header class="fh"><h2>Other</h2><div class="pills">${pill("made for no film", "")}</div></header>`
  const own = section.collapsed || section.key === "film-other" ? "" : `<h3 class="row">${escape(section.title)}${section.beat ? ` <span class="muted">${escape(section.beat)}</span>` : ""}</h3>`
  return `${top}${own}`
}

// A film's header, drawn once per film (at its first section).
function filmTop(film, model) {
  const entries = (model?.entries ?? []).filter((entry) => entry.film === film.plan)
  const chosen = new Set(entries.filter((entry) => entry.selection === "chosen").map((entry) => entry.number))
  const finals = entries.filter((entry) => entry.purpose === "final").length
  const previews = (film.board?.shots ?? []).flatMap((shot) => {
    const item = [shot.preview, shot.stages?.preview, shot.stages?.paint, shot.stages?.track]
      .find((stage) => stage && !stage.approvedAt && model.byId.has(stage.id))
    return item ? [`<button class="small" type="button" data-theater="${escape(item.id)}">Review shot ${shot.number}</button>`] : []
  })
  return `<header class="fh"><h2>${escape(film.plan)}</h2>${previews.join("")}<div class="pills">${film.board ? pill(`${chosen.size} of ${plural(film.board.shots.length, "shot")} chosen`, chosen.size === film.board.shots.length ? "ok" : "") : pill("no storyboard", "")}${finals ? pill(plural(finals, "final cut"), "acc") : ""}${film.draft ? `<span class="pill warn" title="${escape(film.draft)}">draft storyboard</span>` : ""}</div></header>`
}

function navLink(group, page, query) {
  const state = stateOf(group.task)
  const here = query.view !== "tasks" && query.group === group.key
  return `<a href="#${escape(group.key)}" data-g="${escape(group.key)}"${page.counts.task[group.key] ? here ? ` class="here"` : "" : ` class="dim"`}><span class="tt">${group.task ? escape(group.task.title) : "Other screenshots"}</span><span class="n">${group.count}</span>${state ? pill(state[0], state[1]) : group.task ? "" : pill("not for a task", "")}</a>`
}

// A task's section header "By task": its title, state, agent, shots, problems and progress, and its reviews.
function groupHead(group, data) {
  const reviews = group.task ? data.reviews[group.task.id] ?? [] : []
  const troubled = group.shots.filter((shot) => problemsOf(shot).length).length
  const state = stateOf(group.task)
  const lines = progressLines(group).length
  return `<header class="gh"><h2>${group.task ? escape(group.task.title) : "Other screenshots"}</h2>
<div class="pills">${state ? pill(state[0], state[1]) : ""}${group.task?.agent ? pill(group.task.agent, "", "who w-coder") : ""}${group.task ? `<span class="pill mono" title="${escape(group.task.id)}">${escape(String(group.task.id).slice(0, 13))}</span>` : pill("not taken for a task", "")}${pill(plural(group.count, "shot"), "")}${troubled ? pill(`${troubled} with problems`, "bad") : ""}${lines ? `<button class="small" type="button" data-progress="${escape(group.key)}">Progress · ${plural(lines, "view")}</button>` : ""}</div></header>
${reviews.length ? `<ol class="reviews">${reviews.map(review).join("")}</ol>` : ""}
`
}

// A task's state as a pill's words and tone; a state this page does not know shows as it is.
function stateOf(task) {
  if (!task?.state) return undefined
  return Object.hasOwn(STATES, String(task.state)) ? STATES[task.state] : [String(task.state), ""]
}

function review(item) {
  const verdict = item.verdict ? item.verdict.approved ? pill("approved", "ok") : pill("rejected", "bad") : pill("no verdict yet", "")
  return `<li><div class="rh">${verdict}<b>Review ${item.round ?? "?"}</b>${item.reviewer ? `<span class="muted">${escape(item.reviewer)}</span>` : ""}${item.verdict?.at ? `<time datetime="${iso(item.verdict.at)}">${stamp(item.verdict.at)}</time>` : ""}</div>
${item.verdict?.findings ? `<details class="more"><summary><span class="o">Findings</span><span class="c">Hide the findings</span></summary><div class="md">${markdown(item.verdict.findings)}</div></details>` : ""}</li>`
}

// A shot's card: its pictures, when and by whom, its task and review round, the question, its
// verdicts as pills and its top problems; everything else (what was seen, the checks, the page's
// report) behind "Show more".
function card(shot, context) {
  const problems = problemsOf(shot)
  const ratio = aspect(shot)
  const read = context.motions.get(shot.id)
  const cited = citedShots(context.reviewOf(shot)?.verdict?.findings).includes(shot.id)
  const clip = clipOf(shot)
  const poster = shot.sheetTimes ? shot.frames[1] ?? shot.frames[0] : shot.frames[0]
  const lead = shot.pending && !clip ? shot.frames.length - 1 : 0
  const frames = shot.frames.map((frame, index) => frameLink(shot, index, context, ratio, index !== lead || Boolean(clip)))
  const description = String(shot.description ?? "")
  const observation = description.replace(/^(?:Your model reads images:|Use workflow_image_view|(?:Preview only\. Check shape or motion\. )?Separate sampling noise)[^\n]*\n?/, "")
  const instructions = description.slice(0, description.length - observation.length).trim()
  const gist = gistOf(observation)
  const prompt = MADE.has(shot.kind) && typeof shot.prompt === "string" && shot.prompt.trim()
  const subject = Object.hasOwn(SUBJECTS, String(shot.subject)) ? SUBJECTS[shot.subject] : undefined
  const physical = problems.filter((problem) => problem[0] === "physical").length
  const film = context.film(shot.id)
  const versions = context.files?.get(film?.file)
  const history = versions > 1 ? `<button class="small" type="button" data-history="${escape(shot.id)}" title="Show the timeline for ${escape(film.file)}">${film.earlier ? "Earlier" : "Newest"} · ${versions} versions</button>` : ""
  const source = shot.editOf || shot.continues || shot.variationOf || shot.inputReference || shot.referenceFor
  const status = film?.purpose ?? film?.selection
  const pills = [
    shot.pending ? pill("In progress · unverified", "info") : "",
    shot.masked ? pill("Outside mask frozen", "info") : "",
    film?.repeated ? pill(shot.kind === "render" ? "Same model rendered again" : "Same file content", "info") : "",
    shot.motionPreview ? pill("Rough preview", "info") : status ? pill(...FILM[status]) : "",
    // A film's own word for a video (chosen, rejected, final cut…) says what "take, not in the project" would.
    shot.use && !(status && shot.use.state === "take") ? pill(...USES[shot.use.state]) : "",
    shot.plan?.camera ? pill(`${shot.plan.number ? `shot ${shot.plan.number} · ` : ""}${shot.plan.camera.trim().toLowerCase() === "static" ? "static camera" : shot.plan.camera}`.slice(0, 60), "info") : "",
    shot.kind === "render" && shot.views?.[0] === "pose-0" ? pill("Motion preview", "info") : "",
    shot.kind === "render" && shot.views?.[0] === "draft-front" ? pill("Draft preview · shape only", "info") : "",
    shot.warnings?.length ? pill(plural(shot.warnings.length, shot.kind === "render" ? "model warning" : "gateway warning"), "warn") : "",
    ...continuityPills(shot.continuity),
    shot.cuts?.some((line) => /jolt/.test(line)) ? pill(((count) => `${count} ${count === 1 ? "cut jolts" : "cuts jolt"}`)(shot.cuts.filter((line) => /jolt/.test(line)).length), "bad") : "",
    subject ? pill(subject[0], subject[1]) : "",
    ...(shot.checks ?? []).map((check) => pill(`image check: ${check.verdict}`, check.verdict === "matches" ? "ok" : check.verdict === "partly" ? "warn" : "bad")),
    shot.candidate?.commit ? pill(`Review candidate ${String(shot.candidate.commit).slice(0, 10)}`, "")
      : shot.task?.id && kindOf(shot) === "app" && !shot.review?.id ? pill("Task preview", "") : "",
    Array.isArray(shot.failedRequests) && shot.failedRequests.some((line) => typeof line === "string" && line.includes("expected an asset but received HTML")) ? pill("Asset URL returned HTML", "bad") : "",
    shot.journey?.visual ? pill(shot.journey.visual.failed ? "Visual check failed" : shot.journey.visual.approved ? "Baseline matched" : "Baseline preview",
      shot.journey.visual.failed ? "bad" : shot.journey.visual.approved ? "ok" : "info") : "",
    cited ? pill("cited in the review", "acc") : "",
    read ? pill(`motion ${read.ok ? read.overall : "unknown"}`, read.ok ? OUTCOMES[read.overall] ?? "" : "warn") : "",
    problems.length > physical ? pill(plural(problems.length - physical, "problem"), "bad") : "",
    shot.kind === "image" && !shot.checks?.length ? pill("No formal image check", "") : "",
    shot.recorded && !problems.length && !MADE.has(shot.kind) ? pill("no problems reported", "") : "",
    physical ? pill(plural(physical, "plausibility note"), "warn") : "",
    shot.diagnostic ? pill("diagnostic only", "bad") : "",
  ].join("")
  const place = context.place.get(shot.id)
  const choose = film?.number && film.selection !== "chosen" ? `<button class="small choose" type="button" data-choose="${escape(shot.id)}" data-plan="${escape(film.film)}" data-number="${film.number}" title="Choose this take for shot ${film.number}">Choose</button>` : ""
  return `<article class="shot${shot.use?.state === "take" && !film?.selection ? " take" : ""}${film?.selection ? ` ${film.selection}` : ""}" id="${escape(shot.id)}" ${dataset(shot, problems, place)}${ratio ? ` style="--ar:${ratio.width}/${ratio.height}"` : ""}>
${clip ? `<div class="lead clip"><video preload="none" playsinline src="${context.image("clip", clip)}"${ratio ? ` width="${ratio.width}" height="${ratio.height}"` : ""}></video><img src="${context.image("thumb", poster.name)}" alt="" loading="lazy" decoding="async"><button class="cplay" type="button" title="Play" aria-label="Play">▶</button>${clipLength(shot) ? `<span class="clen" title="Its length">${clipLength(shot)}</span>` : ""}<button class="small topen" type="button" data-theater="${escape(shot.id)}" title="Open in the theater: wide, frame by frame, with its review and actions">⤢ Theater</button></div>` : `<div class="lead">${frames[lead]}${shot.frames.length > 1 ? `<span class="badge">${shot.frames.length} frames</span>` : ""}</div>`}
${clip ? `<div class="strip">${frames.join("")}</div>` : shot.frames.length > 1 ? `<div class="strip">${(lead ? frames.slice(0, lead) : frames.slice(1)).join("")}</div>` : ""}
<div class="body">
${meta(shot)}
${film?.file ? `<div class="output"><b>${shot.referenceFor ? "Reference" : shot.kind === "render" ? "Model" : "Output"}</b> <code>${escape(film.file)}</code>${versions > 1 ? ` <strong>v${versions - film.newer}</strong>` : ""}</div>` : ""}
${source ? `<p class="sub">${shot.referenceFor ? "For model" : shot.editOf ? "Edited from" : shot.continues ? "Continues" : shot.variationOf ? "Variation of" : shot.kind === "render" ? "Built from" : "Start frame"} · <code>${escape(source)}</code></p>` : ""}
${shot.use?.state === "in-project" ? `<p class="use">In the project: ${shot.use.files.map((file) => `<span class="mono">${escape(file)}</span>`).join(", ")}</p>`
    : shot.use?.state === "replaced" ? `<p class="use muted">${escape(shot.use.file)} holds a later video now</p>` : ""}
${shot.kind === "video" && typeof shot.sound === "string" ? `<p class="sub">Sound asked: ${escape(shot.sound)}</p>` : ""}
<p class="ctx">${place.group.task ? `<a href="#${escape(place.group.key)}" data-g="${escape(place.group.key)}">${escape(place.group.task.title)}</a> · ` : ""}<span>${escape(place.run.label)}</span></p>
${shot.kind === "render" && shot.model ? `<p class="sub">${escape(renderStats(shot.model))}</p>` : ""}
${prompt || shot.question ? `<p class="ask" data-label="${prompt ? "Prompt" : "Review question"}">${escape(prompt || shot.question)}</p>` : ""}
${pills || choose || history ? `<div class="pills">${pills}${choose}${history}</div>` : ""}
${problems.length ? `<ul class="probs">${problems.slice(0, 3).map(problemItem).join("")}${problems.length > 3 ? `<li class="muted">and ${problems.length - 3} more</li>` : ""}</ul>` : ""}
${gist ? `<p class="gist">${inline(escape(gist))}</p>` : ""}
${read || shot.traceNote ? motionBlock(shot, read) : ""}
<details class="more"><summary><span class="o">Show more</span><span class="c">Show less</span></summary>
${prompt && shot.question && prompt !== shot.question ? `<p class="muted">Inspection request · ${escape(shot.question)}</p>` : ""}
${observation ? `<h4>Observation</h4><div class="md">${markdown(observation)}</div>` : shot.recorded ? "" : `<p class="muted">Saved before screenshots were recorded: nothing is known about it.</p>`}
${(shot.checks ?? []).map((check) => `<div class="check"><p>${pill(check.verdict, check.verdict === "matches" ? "ok" : check.verdict === "partly" ? "warn" : "bad")} Checked by ${escape(check.model)}</p><p class="muted">Must show: ${escape(check.expect)}</p><div class="md">${markdown(check.text)}</div></div>`).join("")}
${problems.length ? `<h4>Problems</h4><ul class="probs all">${problems.map(problemItem).join("")}</ul>` : !MADE.has(shot.kind) && shot.recorded ? `<p class="muted">The page reported no errors.</p>` : ""}
${shot.soundTable ? `<h4>Sound against picture</h4><pre class="sound">${escape(shot.soundTable)}</pre>` : ""}
${instructions ? `<h4>Agent instructions</h4><p class="muted">${escape(instructions)}</p>` : ""}
${facts(shot, cited)}
</details>
</div>
</article>`
}

// A shot not drawn yet: its id (so a link to it lands), its time and its size.
function stub(shot) {
  const ratio = aspect(shot)
  return `<article class="shot stub" id="${escape(shot.id)}"${ratio ? ` style="--ar:${ratio.width}/${ratio.height}"` : ""}><div class="lead"></div><div class="body">${shotTime(shot, true)}</div></article>`
}

// What a card is, for the page's styles (a wide video) and whoever reads it.
function dataset(shot, problems, place) {
  return `data-who="${whoOf(shot)}" data-kind="${kindOf(shot)}" data-p="${problems.length}" data-latest="${place.latest ? 1 : 0}" data-run="${escape(place.run.key)}"${MADE.has(shot.kind) ? ` data-made="1"` : ""}${isTest(shot) ? ` data-test="1"` : ""}`
}

// A shot's time: when it was made, with when it was recorded (its review ended) beside it when that
// differs by a minute or more.
function shotTime(shot, bare = false) {
  const made = madeAt(shot)
  // A placeholder's time stays small: a page draws hundreds of them.
  if (bare) return `<time datetime="${iso(made)}">${stamp(made)}</time>`
  const later = shot.at - made >= 60000 ? `; reviewed ${stamp(shot.at)}` : ""
  return `<time datetime="${iso(made)}" title="${Number.isFinite(shot.madeAt) ? "made" : "recorded"} ${stamp(made)}${later}">${stamp(made)}</time>`
}

// A video card's length as its record has it (the card's player fetches nothing before it is played,
// so it cannot show one): "3.04 s", "25.9 s", or "1:05" from a minute; undefined without one.
export function clipLength(shot) {
  const seconds = Number(shot.seconds)
  if (!(seconds > 0) || !Number.isFinite(seconds)) return undefined
  if (seconds >= 60) return `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}`
  return `${seconds.toFixed(seconds < 10 ? 2 : 1)} s`
}

// A video shot's clip (<id>.mp4 beside its frames, src/screenshots.js saveClip), which the card plays
// above its frames; undefined for any other shot or a record naming something else.
function clipOf(shot) {
  return shot.kind === "video" && shot.clip === `${shot.id}.mp4` ? shot.clip : undefined
}

function frameLink(shot, index, context, ratio, strip) {
  const name = shot.frames[index].name
  const label = frameLabel(shot, index, context.motions.get(shot.id))
  const size = ratio ? ` width="${ratio.width}" height="${ratio.height}"` : ""
  return `<a class="f" href="${context.image("shot", name)}" data-i="${index}" data-cap="${escape(label)}"><img src="${context.image("thumb", name)}"${size} alt="${escape(label)}" loading="lazy" decoding="async"${strip ? ' fetchpriority="low"' : ""}></a>`
}

function meta(shot) {
  const who = whoOf(shot)
  const size = shot.viewport && Number.isFinite(shot.viewport.width) && Number.isFinite(shot.viewport.height) ? `<span>${shot.viewport.width}×${shot.viewport.height}</span>` : ""
  const generator = shot.generator || (shot.kind === "video" && shot.engine) || shot.madeBy || shot.drawnBy
  const process = shot.kind === "render" && shot.job ? "Blender inspection" : KINDS[kindOf(shot)]
  return `<div class="meta">${shotTime(shot)}${pill(shot.agent ? `${shot.agent} · ${WHO[who].toLowerCase()}` : WHO[who], "", `who w-${who}`)}${generator ? pill(String(generator), "info") : ""}${pill(process, "")}${size}</div>`
}

// Where, how and with what the shot was taken: the details a reader looks up rather than reads.
function facts(shot, cited) {
  const rows = [
    // Only a web address becomes a link; anything else a record holds stays text.
    shot.url ? ["Page", `${/^https?:\/\//i.test(shot.url) ? `<a class="mono" href="${escape(shot.url)}" target="_blank" rel="noreferrer">${escape(shot.url)}</a>` : `<span class="mono">${escape(shot.url)}</span>`}${shot.title ? ` · ${escape(shot.title)}` : ""}`] : undefined,
    shot.candidate ? ["Candidate", `<span class="mono">${escape(String(shot.candidate.commit ?? "").slice(0, 10))}</span>${shot.serve?.command ? `, served by <code>${escape(shot.serve.command)}</code> in the review checkout` : ""}${cited ? " · cited in the review's findings" : ""}`] : undefined,
    shot.madeBy || shot.drawnBy ? ["Generator", escape(shot.madeBy ?? shot.drawnBy)] : undefined,
    typeof shot.job === "string" ? ["Job", `<code>${escape(shot.job)}</code>`] : undefined,
    shot.kind === "render" && Array.isArray(shot.views) && shot.views.length ? ["Views", escape(shot.views.join(", "))] : undefined,
    shot.kind === "render" && shot.blender ? ["Rendered", `${escape(shot.blender)}${shot.engine ? ` · ${escape(shot.engine)}` : ""}${Number.isInteger(shot.samples) ? ` · ${shot.adaptive ? "up to " : ""}${shot.samples} samples` : ""}${typeof shot.denoised === "boolean" ? shot.denoised ? " · shaded views denoised" : " · raw samples" : ""}${Number.isFinite(shot.seconds) ? ` · ${shot.seconds} s` : ""}`] : undefined,
    shot.project ? ["Project", `<span class="mono">${escape(shot.project)}</span>${shot.engine ? ` · ${escape(shot.engine)}` : ""}`] : undefined,
    shot.motion ? ["Frames", escape(shot.motion)] : undefined,
    shot.overlays?.note ? ["Overlays", escape(shot.overlays.note)] : undefined,
    Array.isArray(shot.restored) && shot.restored.length ? ["Restored", escape(`the server wrote ${plural(shot.restored.length, "path")} in the review checkout, put back: ${shot.restored.slice(0, 3).join(", ")}`)] : undefined,
    shot.checkout ? ["Checkout", escape(shot.checkout)] : undefined,
    ["Shot", `<a class="mono" href="#${escape(shot.id)}">${escape(shot.id)}</a>`],
  ].filter(Boolean)
  return `<dl class="facts">${rows.map((row) => `<dt>${row[0]}</dt><dd>${row[1]}</dd>`).join("")}</dl>`
}

function problemItem(problem) {
  return `<li><b>${problem[0]}</b>${inline(escape(problem[1]))}</li>`
}

// A motion record (src/motion.js) as the reader checks it: the overall result as checked on read
// (readShotMotion), a sparkline per signal and each expectation's verdict with its reason.
function motionBlock(shot, read) {
  if (!read) return `<div class="motion"><p class="muted">Motion: ${escape(shot.traceNote)}</p></div>`
  if (!read.ok) return `<div class="motion"><p>${pill("motion unknown", "warn")} <span class="muted">${escape(read.line)}</span></p></div>`
  const trace = shot.trace
  const signals = Object.entries(trace.signals ?? {}).slice(0, 12)
  return `<div class="motion">
<p class="muted">Scenario <b>${escape(trace.scenario?.name ?? "")}</b>${read.rejudged ? ", re-judged from its raw trace" : ""}${trace.mode ? ` · ${escape(trace.mode)} clock` : ""}</p>
${signals.length ? `<div class="sparks">${signals.map((entry) => sparkline(shot, entry[0], entry[1])).join("")}</div>` : ""}
${read.verdicts.length ? `<ul class="verdicts">${read.verdicts.slice(0, 16).map((verdict) => `<li>${pill(verdict.result, OUTCOMES[verdict.result] ?? "")}<b>${escape(verdict.id)}</b> <span class="muted">${escape([verdict.kind, verdict.reason, verdict.observed].filter((part) => typeof part === "string" && part).join(" · "))}</span>${verdict.criterion ? `<span class="crit">${escape(verdict.criterion)}</span>` : ""}</li>`).join("")}</ul>` : ""}
</div>`
}

/**
 * One signal of a motion record's envelope ([atMs, min, max] buckets, unknown runs [fromMs, toMs,
 * reason]) as an inline SVG over the scenario's time: the band between each bucket's least and
 * greatest value and the line between them, the applied steps as rules, unknown stretches shaded,
 * and a marker at each kept frame, which opens that frame.
 */
function sparkline(shot, name, signal) {
  const width = 240
  const height = 44
  const pad = 4
  const trace = shot.trace
  const buckets = (Array.isArray(signal.envelope) ? signal.envelope : []).filter((bucket) => Array.isArray(bucket) && bucket.slice(0, 3).every(Number.isFinite))
  const values = signal.type === "boolean" ? [0, 1] : buckets.flatMap((bucket) => [bucket[1], bucket[2]])
  const low = values.length ? Math.min(...values) : 0
  const high = values.length ? Math.max(...values) : 1
  const end = Math.max(Number.isFinite(trace.scenario?.endMs) ? trace.scenario.endMs : 0, ...buckets.map((bucket) => bucket[0]), 1)
  const x = (ms) => (pad + (width - 2 * pad) * Math.min(Math.max(ms / end, 0), 1)).toFixed(1)
  const y = (value) => (high === low ? height / 2 : height - pad - (height - 2 * pad) * (value - low) / (high - low)).toFixed(1)
  const band = buckets.length ? `<path class="band" d="M${buckets.map((bucket) => `${x(bucket[0])},${y(bucket[2])}`).join("L")}L${buckets.toReversed().map((bucket) => `${x(bucket[0])},${y(bucket[1])}`).join("L")}Z"/>` : ""
  const line = buckets.length ? `<polyline class="line" points="${buckets.map((bucket) => `${x(bucket[0])},${y((bucket[1] + bucket[2]) / 2)}`).join(" ")}"/>` : ""
  const unknown = (Array.isArray(signal.unknown) ? signal.unknown : []).filter((run) => Array.isArray(run) && Number.isFinite(run[0]) && Number.isFinite(run[1]))
    .map((run) => `<rect class="unk" x="${x(run[0])}" y="0" width="${Math.max(1, x(run[1]) - x(run[0])).toFixed(1)}" height="${height}"><title>unknown (${escape(run[2])}) ${run[0]}–${run[1]} ms</title></rect>`).join("")
  const steps = (trace.scenario?.steps ?? []).filter((step) => step.applied && Number.isFinite(step.appliedMs))
    .map((step) => `<line class="step" x1="${x(step.appliedMs)}" x2="${x(step.appliedMs)}" y1="0" y2="${height}"><title>${escape(step.name ?? "step")} at ${Math.round(step.appliedMs)} ms</title></line>`).join("")
  const markers = (Array.isArray(trace.frames) ? trace.frames : []).filter((frame) => Number.isFinite(frame?.atMs)).map((frame) => {
    const index = shot.frames.findIndex((item) => item.name === frame.frame)
    const value = frame.state?.[name]
    const dot = `<circle class="mk" cx="${x(frame.atMs)}" cy="${typeof value === "number" || typeof value === "boolean" ? y(Number(value)) : height / 2}" r="4"/>`
    const title = `<title>${(frame.atMs / 1000).toFixed(2)} s${value === undefined ? "" : `: ${escape(value)}`}${index >= 0 ? ` · frame ${index + 1}` : ""}</title>`
    return index >= 0 ? `<a class="mk" href="#${escape(shot.id)}/${index + 1}" data-i="${index}">${dot}${title}</a>` : `<g>${dot}${title}</g>`
  }).join("")
  const unit = typeof signal.unit === "string" && signal.unit ? ` ${signal.unit}` : ""
  const range = signal.type === "boolean" ? "false – true" : values.length ? `${number(low)} – ${number(high)}${unit}` : "no values kept"
  return `<figure class="spark"><figcaption><b>${escape(name)}</b> <span class="muted">${escape(range)}</span></figcaption><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escape(`${name}, ${range}, over ${Math.round(end)} ms`)}">${unknown}${steps}${band}${line}${markers}</svg></figure>`
}

function progressCell(cell, index, context) {
  const shot = cell.shot
  const name = shot.frames[cell.index].name
  const ratio = aspect(shot)
  const problems = problemsOf(shot).filter((problem) => problem[0] !== "physical").length
  const check = shot.checks?.at(-1)
  return `<figure class="pcell" data-src="${context.image("shot", name)}" data-thumb="${context.image("thumb", name)}" data-cap="${escape(`v${index + 1} · ${roundLabel(shot)}${shot.agent ? ` · ${shot.agent}` : ""} · ${frameLabel(shot, cell.index, context.motions.get(shot.id))}`)}" data-shot="${escape(shot.id)}" data-i="${cell.index}"${ratio ? ` style="--ar:${ratio.width}/${ratio.height}"` : ""}>
<button class="pimg" type="button" aria-label="Open v${index + 1}"><img src="${context.image("thumb", name)}"${ratio ? ` width="${ratio.width}" height="${ratio.height}"` : ""} alt="v${index + 1}" loading="lazy" decoding="async"></button>
<figcaption><b>v${index + 1}</b> <time datetime="${iso(shot.at)}">${stamp(shot.at)}</time><span class="muted">${escape(roundLabel(shot))}${shot.agent ? ` · ${escape(shot.agent)}` : ""}</span>
<span class="pills">${check ? pill(check.verdict, check.verdict === "matches" ? "ok" : "bad") : ""}${problems ? pill(plural(problems, "problem"), "bad") : ""}</span></figcaption>
<button class="pick small" type="button">Compare</button></figure>`
}

// The views a task shot more than once: per view (a model's or page's, and the frame's label),
// its frames across the task's shots, oldest first (the group's newest first, reversed).
function progressLines(group) {
  const lines = Map.groupBy(group.shots.toReversed().flatMap((shot) => shot.frames.map((_, index) => ({ shot, index, key: `${viewOf(shot)}\n${shot.views?.[index] ?? lineLabel(shot, index)}` }))), (cell) => cell.key)
  return [...lines.values()].filter((cells) => new Set(cells.map((cell) => cell.shot.id)).size > 1).map((cells) => {
    const shot = cells[0].shot
    return { subject: kindOf(shot) === "render" ? shot.model?.file ?? shot.title : placeOf(shot), label: lineLabel(cells.at(-1).shot, cells.at(-1).index), cells }
  })
}

// The first thing the describer said after its Subject line, for the card before "Show more".
function gistOf(description) {
  // "Your model reads images: read …" is the agent's note on where the pictures are: left behind "Show more".
  const line = String(description ?? "").split("\n").map((text) => text.trim()).find((text) => text && !/^\W*subject\W/i.test(text) && !/^(?:#|[-*•]\s)/.test(text) && !/^your model reads images\b/i.test(text))
  return line && line.length > 260 ? `${line.slice(0, 257).trimEnd()}…` : line
}

// A frame's caption: its labelled view, or its place among the shot's frames, what it shows (with
// or without overlays) and, for a motion frame of a record that checked out on read (read,
// readShotMotion's), when it shows and how it is bound, in the motion captions' words: a bracketed
// frame its request time, its bracket and any input it crosses. An unchecked record's timing is
// never shown.
function frameLabel(shot, index, read) {
  if (shot.labels?.[index] || shot.views?.[index]) return String(shot.labels?.[index] ?? shot.views[index])
  const name = shot.frames[index].name
  const motion = read?.ok ? shot.trace.frames.find((frame) => frame.frame === name) : undefined
  const scene = Array.isArray(shot.scene) && shot.scene.length ? shot.scene.includes(name) ? SCENE_ONLY : AS_SEEN : undefined
  const at = motion ? `${frameTime(motion, read.tickTimes, traceInputs(shot.trace))}; ${frameBinding(motion)}` : undefined
  return [shot.frames.length > 1 ? `frame ${index + 1} of ${shot.frames.length}` : "frame 1", scene, at].filter(Boolean).join(" · ")
}

// The part of a frame's caption that names the same view in another shot.
function lineLabel(shot, index) {
  if (shot.labels?.[index] || shot.views?.[index]) return String(shot.labels?.[index] ?? shot.views[index])
  const scene = Array.isArray(shot.scene) && shot.scene.length ? shot.scene.includes(shot.frames[index].name) ? SCENE_ONLY : AS_SEEN : ""
  return [shot.frames.length > 1 ? `frame ${index + 1}` : "", scene].filter(Boolean).join(" · ") || "the view"
}

// The shape a shot's pictures take on its card, held before they load: its first frame's own size
// (picture, from the image library), else the page's viewport; unknown, the card's 16:10.
function aspect(shot) {
  const size = [shot.picture, shot.viewport].find((item) => Number.isSafeInteger(item?.width) && Number.isSafeInteger(item?.height) && item.width > 0 && item.height > 0)
  return size ? { width: size.width, height: size.height } : undefined
}

/**
 * A light markdown subset of model text, every character escaped first: paragraphs, headings (#,
 * or a short line that ends in a colon), lists (-, *, •, 1.), ✓ and ✗ lines, **bold** and `code`;
 * a shot id links to its shot.
 */
function markdown(text) {
  const kind = (line) => !line.trim() ? "gap" : /^\s{0,3}#{1,6}\s/.test(line) ? "h" : /^\s*(?:[-*•]|\d+[.)])\s+/.test(line) ? /^\s*\d/.test(line) ? "ol" : "ul"
    : /^\s*[✓✗]/.test(line) ? "marks" : line.trim().length <= 80 && /:\**$/.test(line.trim()) ? "h" : "p"
  const blocks = escape(text).split("\n").reduce((list, line) => {
    const type = kind(line)
    const last = list.at(-1)
    // A blank line ends the paragraph or list before it.
    if (type === "gap" && last) last.closed = true
    if (type === "gap") return list
    if (last && last.type === type && type !== "h" && !last.closed) last.lines.push(line)
    else list.push({ type, lines: [line] })
    return list
  }, [])
  return blocks.map((block) => {
    if (block.type === "h") return `<h4>${inline(block.lines[0].replace(/^\s*#{1,6}\s+/, "").replace(/:(\*\*)?$/, "$1"))}</h4>`
    if (block.type === "ul" || block.type === "ol") return `<${block.type}>${block.lines.map((line) => `<li>${inline(line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, ""))}</li>`).join("")}</${block.type}>`
    if (block.type === "marks") return `<ul class="marks">${block.lines.map((line) => `<li>${inline(line.trim())}</li>`).join("")}</ul>`
    return `<p>${block.lines.map(inline).join("<br>")}</p>`
  }).join("")
}

// Inline marks of escaped text: `code`, **bold**, ✓ and ✗, and shot ids as links.
function inline(text) {
  return text.replace(/`([^`\n]+)`/g, "<code>$1</code>").replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/\bview-\d+-[0-9a-f]{8}\b/g, (id) => `<a href="#${id}">${id}</a>`)
    .replace(/^(\s*)✓/, '$1<span class="ok">✓</span>').replace(/^(\s*)✗/, '$1<span class="bad">✗</span>')
}

function pill(text, tone, extra = "") {
  return `<span class="pill${tone ? ` t-${tone}` : ""}${extra ? ` ${extra}` : ""}">${escape(text)}</span>`
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? "" : "s"}`
}

function number(value) {
  return Number.isInteger(value) ? String(value) : value.toPrecision(3).replace(/\.?0+$/, "")
}

function iso(at) {
  return Number.isFinite(at) ? new Date(at).toISOString() : ""
}

// The server's rendering of a time, until the page shows it in the reader's own zone.
function stamp(at) {
  return Number.isFinite(at) ? new Date(at).toISOString().slice(0, 16).replace("T", " ") : ""
}

function escape(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char])
}

// The shortcuts the list answers to (the script's keyMap); the theater, the picture viewer and the
// box/mask editor keep their own keys while open.
const KEYS_HTML = `<dialog id="keyhelp" class="kdlg" aria-labelledby="keyhelp-title"><h2 id="keyhelp-title">Keyboard shortcuts</h2><dl>
${[["/", "Search"], ["Esc", "Clear the search, then close"], ["j k", "Next, previous card (arrows once a card has focus)"], ["Enter", "Open the focused card"], ["c", "Choose the focused take"], ["f", "Filters (narrow windows)"], ["?", "This help"]].map((pair) => `<dt>${pair[0]}</dt><dd>${pair[1]}</dd>`).join("")}</dl>
<form method="dialog"><button class="small" type="submit">Close</button></form></dialog>`

const OVERLAYS = `<div id="viewer" class="viewer" hidden role="dialog" aria-modal="true" aria-label="Picture viewer">
<div id="stage" class="stage"><img id="vimg" alt=""><button id="vprev" class="nav prev" type="button" aria-label="Previous picture">‹</button><button id="vnext" class="nav next" type="button" aria-label="Next picture">›</button></div>
<aside class="vside">
<div class="vbar"><span id="vpos" class="muted"></span><span class="grow"></span><button id="vfit" class="small" type="button" title="Fit (0)">Fit</button><button id="vone" class="small" type="button" title="Actual size (1)">1:1</button><a id="vraw" class="small btn" target="_blank" rel="noopener">PNG</a><button id="vclose" class="small" type="button" aria-label="Close (Esc)">✕</button></div>
<p id="vcap" class="vcap"></p>
<div class="vbar"><button id="vup" class="small" type="button">↑ Previous shot</button><button id="vdown" class="small" type="button">Next shot ↓</button><button id="vpick" class="small" type="button">Compare</button><button id="vregion" class="small" type="button">Select area</button></div>
<div id="vstrip" class="vstrip"></div>
<div id="vinfo" class="vinfo"></div>
<p class="keys muted">← → pictures · ↑ ↓ shots · wheel or pinch to zoom · drag to pan · double-click for 1:1 · C to compare · Esc to close</p>
</aside></div>
<div id="compare" class="viewer compare" hidden role="dialog" aria-modal="true" aria-label="Compare two pictures">
<div class="cbar"><span class="cl"><b>A</b> <span id="cca"></span></span><span class="cl"><b>B</b> <span id="ccb"></span></span><span class="grow"></span><button id="cside" class="small" type="button" aria-pressed="true">Side by side</button><button id="cswipe" class="small" type="button" aria-pressed="false">Swipe</button><button id="cswap" class="small" type="button">Swap</button><button id="cclose" class="small" type="button" aria-label="Close (Esc)">✕</button></div>
<div id="cstage" class="cstage pair"><figure><img id="ca" alt="A"></figure><figure class="b"><img id="cb" alt="B"></figure><div class="cut" aria-hidden="true"></div></div>
<input id="cslider" type="range" min="0" max="100" value="50" aria-label="Swipe position" hidden>
</div>
<div id="sheet" class="sheet" hidden role="dialog" aria-modal="true" aria-label="Progress"><div class="sbar"><b>Progress</b><span class="grow"></span><button id="sclose" class="small" type="button" aria-label="Close (Esc)">✕</button></div><div id="sbody" class="sbody"></div></div>
<div id="tray" class="tray" hidden><span id="tcount"></span><button id="topen" class="small" type="button">Compare</button><button id="tclear" class="small" type="button">Clear</button></div>`

// The page's style, in the theme's custom properties only (no color of its own), over NurelCode's
// ground (src/web-look.js WEB_GROUNDS). A card's picture holds its shape (aspect) before and after
// it loads: min-height:0 keeps a picture of another shape from stretching it, so nothing moves under
// the reader as thumbnails arrive. Cards off screen skip layout and paint (content-visibility)
// and nothing moves but the viewer's picture, so a page of hundreds of shots scrolls without work.
const STYLE = `body{margin:0;font:14px/1.5 var(--sans);color:var(--text)}
a{color:var(--accent)}code,.mono{font-family:var(--mono);font-size:.92em}code{color:var(--accent);overflow-wrap:anywhere}.muted{color:var(--muted)}.ok{color:var(--success)}.bad{color:var(--error)}
button,select,input,.btn{font:inherit;font-size:13px;color:var(--text);background:var(--element);border:1px solid var(--border);border-radius:var(--radius);min-height:34px;padding:4px 10px;box-sizing:border-box}
button,.btn{cursor:pointer;display:inline-flex;align-items:center;gap:6px;text-decoration:none}button:hover,.btn:hover{border-color:var(--edge)}button.small,.btn.small{min-height:28px;padding:2px 9px;font-size:12px}
button[aria-pressed=true]{background:var(--primary);border-color:var(--primary);color:var(--bg)}select{max-width:190px;text-overflow:ellipsis}
input[type=checkbox]{width:15px;height:15px;min-height:0}
.top{position:sticky;top:0;z-index:10;display:flex;flex-wrap:wrap;align-items:center;gap:8px 16px;padding:8px 16px;background:linear-gradient(var(--element),var(--panel)) var(--bg);border-bottom:var(--frame) var(--border)}
[data-finish~=battlements] header.top{mask:none}
.bar{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;min-width:0}.brand{display:flex;align-items:center;gap:8px;font-weight:600;color:var(--text);text-decoration:none}.logo{color:var(--primary);font-family:var(--mono)}
.where{font-family:var(--mono);font-size:12px;color:var(--muted);max-width:28ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.count{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}
.fresh{background:var(--primary);border-color:var(--primary);color:var(--bg);font-weight:600;border-radius:999px;min-height:28px}
.date{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--muted)}.date input{width:10em;max-width:100%;box-sizing:border-box}
.filters{display:flex;flex:1 1 880px;flex-wrap:wrap;align-items:center;gap:6px}.filters input[type=search]{flex:1 1 200px;min-width:0;max-width:36rem}
.toggle{display:inline-flex;align-items:center;gap:6px;min-height:34px;padding:0 10px;box-sizing:border-box;font-size:13px;color:var(--text);white-space:nowrap;background:var(--element);border:1px solid var(--border);border-radius:var(--radius);cursor:pointer}.toggle:hover{border-color:var(--edge)}.toggle:has(:checked){border-color:var(--primary);color:var(--primary)}
.layout:has(.side[hidden]){grid-template-columns:minmax(0,1fr)}.layout{display:grid;grid-template-columns:250px minmax(0,1fr);gap:20px;max-width:1720px;margin:0 auto;padding:16px;box-sizing:border-box}
.side{position:sticky;top:calc(var(--head,60px) + 16px);align-self:start;max-height:calc(100vh - var(--head,60px) - 32px);overflow:auto;display:flex;flex-direction:column;gap:2px;padding:6px;background:var(--panel);border:var(--frame) var(--border);border-radius:var(--radius)}
.side a{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 8px;align-items:center;padding:6px 8px;border-radius:var(--radius);color:var(--text);text-decoration:none;font-size:13px}.side a:hover,.side a.here{background:var(--element)}.side a.here{box-shadow:inset 3px 0 0 var(--primary)}.side a.dim{opacity:.45}
.side .tt{overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}.side .n{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums}.side .pill{grid-column:1/-1;justify-self:start}
.group{margin:0 0 32px;scroll-margin-top:calc(var(--head,60px) + 12px)}
.gh{display:flex;flex-wrap:wrap;align-items:center;gap:6px 14px;padding:10px 14px;background:linear-gradient(var(--element),var(--panel));border:var(--frame) var(--border);border-radius:var(--radius)}
h2{margin:0;font-size:17px;line-height:1.3;overflow-wrap:anywhere}h4{margin:12px 0 4px;font-size:12px;letter-spacing:.04em;text-transform:uppercase;color:var(--secondary)}
.pills{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px}
.pill{--tone:var(--muted);display:inline-flex;align-items:center;padding:0 8px;border-radius:999px;font-size:12px;line-height:20px;white-space:nowrap;color:var(--tone);border:1px solid color-mix(in srgb,var(--tone) 50%,transparent);background:color-mix(in srgb,var(--tone) 12%,transparent);max-width:100%;overflow:hidden;text-overflow:ellipsis}
.shot.take,.shot.rejected{border-style:dashed}.shot.chosen{outline:2px solid var(--success);outline-offset:2px}.fh{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px 12px;margin:8px 0 6px}.fh h2{margin:0;font-size:18px}h3.row{margin:0 0 10px;font-size:15px;color:var(--secondary)}h3.row .muted{font-weight:400}details.drafts>summary{cursor:pointer;color:var(--secondary);margin:0 0 10px}.notyet{margin:0 0 14px;padding:14px;border:var(--frame) dashed var(--border);border-radius:var(--radius);text-align:center}.stills{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px;margin:0 0 14px}.still{margin:0}.still img{width:100%;aspect-ratio:16/9;object-fit:cover;border-radius:var(--radius);background:var(--element);display:block}.still figcaption{font-size:12px;color:var(--muted)}.pills .choose{margin-left:auto}.shot.take:hover,.shot.take:focus-within,.shot.rejected:hover,.shot.rejected:focus-within{border-style:solid}.use{margin:0;font-weight:600;color:var(--success);overflow-wrap:anywhere}.use.muted{color:var(--muted);font-weight:400}pre.sound{font-family:var(--mono);font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;margin:0}
.t-ok{--tone:var(--success)}.t-bad{--tone:var(--error)}.t-warn{--tone:var(--warning)}.t-info{--tone:var(--info)}.t-pri{--tone:var(--primary)}.t-acc{--tone:var(--accent)}
.w-main{--tone:var(--w-main)}.w-coder{--tone:var(--w-coder)}.w-reviewer{--tone:var(--w-reviewer)}.w-you{--tone:var(--w-you)}
.reviews{list-style:none;margin:8px 0 0;padding:0;display:grid;gap:6px}.reviews>li{padding:8px 12px;background:var(--panel);border:1px solid var(--border);border-radius:var(--radius)}.rh{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px}.rh time{font-size:12px;color:var(--muted)}
.seg{display:inline-flex}.seg button{border-radius:0;margin-left:-1px}.seg button:first-child{border-radius:var(--radius) 0 0 var(--radius);margin-left:0}.seg button:last-child{border-radius:0 var(--radius) var(--radius) 0}
.sec{margin:0 0 28px;scroll-margin-top:calc(var(--head,60px) + 12px)}.sec[data-more]{margin-top:-14px}.day{margin:0 0 10px;font-size:15px;color:var(--secondary)}.pager{display:flex;justify-content:center;padding:12px}body.busy #shots{opacity:.6;transition:opacity .2s .3s}
.group>.cards{margin-top:14px}.round{grid-column:1/-1;display:flex;align-items:center;gap:8px;margin:6px 0 -4px;font-size:13px;font-weight:600;color:var(--secondary)}.round::after{content:"";flex:1;border-top:1px solid color-mix(in srgb,var(--border) 60%,transparent)}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,370px),1fr));gap:14px;align-items:start}
.shot{display:flex;flex-direction:column;background:var(--panel);border:var(--frame) var(--border);border-radius:var(--radius);overflow:hidden;scroll-margin-top:calc(var(--head,60px) + 12px);content-visibility:auto;contain-intrinsic-size:auto 560px}.shot.near{content-visibility:visible}
.shot:target,.shot.hit{outline:2px solid var(--accent);outline-offset:2px}.gone .lead{display:none}.gone .body{color:var(--muted)}.stub .lead{background:linear-gradient(90deg,var(--element),var(--panel),var(--element))}.stub .body{min-height:150px}
.lead{position:relative;width:100%;aspect-ratio:var(--ar,16/10);min-height:0;max-height:clamp(240px,62svh,580px);background:var(--element)}.wide .lead.clip{max-height:none}
.lead .f,.lead img,.lead video{display:block;width:100%;height:100%;object-fit:contain}.lead .f,.lead video{position:absolute;inset:0}.lead video{background:var(--bg)}
.badge{position:absolute;right:8px;bottom:8px;padding:0 8px;border-radius:999px;font-size:12px;line-height:20px;background:var(--panel);color:var(--text);border:1px solid var(--border)}
.strip{display:flex;gap:4px;padding:4px;overflow-x:auto;background:var(--element);border-top:1px solid var(--border)}.strip img{display:block;height:54px;width:auto;aspect-ratio:var(--ar,16/10);object-fit:cover;border-radius:2px}
.f{cursor:zoom-in}.strip .f{flex:none;border:1px solid transparent;border-radius:3px}.strip .f:hover{border-color:var(--accent)}
.body{display:grid;gap:8px;padding:10px 12px 12px;min-width:0}.meta{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;font-size:12px;color:var(--muted)}.meta time{font-variant-numeric:tabular-nums}
.ask{margin:0;font-weight:500;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}.output{display:flex;align-items:baseline;gap:8px;min-width:0}.output code{overflow-wrap:anywhere}.output strong{margin-left:auto;color:var(--accent)}.gist::before{content:"Observation · "}.output b,.gist::before{font-size:12px;color:var(--muted)}.ask::before{content:attr(data-label) " · ";color:var(--muted);font-weight:400;font-size:12px}
.ctx{margin:0;font-size:12px;color:var(--muted);overflow-wrap:anywhere}.ctx a{color:var(--secondary);font-weight:600;text-decoration:none}.ctx a:hover{text-decoration:underline}body[data-view=tasks] main .ctx{display:none}
.sub,.gist{margin:0;font-size:13px;color:var(--muted);overflow-wrap:anywhere}.gist{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.shot:has(details.more[open]) :is(.ask,.gist){-webkit-line-clamp:unset}.shot:has(details.more[open]) .gist{display:none}
.probs{list-style:none;margin:0;padding:0;display:grid;gap:4px;font-size:13px}.probs li{overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.probs.all li{display:block}
.probs b{margin-right:6px;font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--error)}
details.more>summary{cursor:pointer;list-style:none;color:var(--accent);font-size:13px;width:max-content}details.more>summary::-webkit-details-marker{display:none}details.more>summary::before{content:"▸ "}details.more[open]>summary::before{content:"▾ "}
details.more .c,details.more[open] .o{display:none}details.more[open] .c{display:inline}
.md{font-size:13px;overflow-wrap:anywhere}.md p{margin:6px 0}.md ul,.md ol{margin:4px 0;padding-left:20px}.md li{margin:2px 0}.md .marks{list-style:none;padding-left:0}.md h4:first-child{margin-top:4px}
.check{margin:10px 0;padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius);background:var(--element)}.check p{margin:4px 0}
.facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 12px;margin:12px 0 0;font-size:12px}.facts dt{color:var(--muted)}.facts dd{margin:0;overflow-wrap:anywhere}
.motion{display:grid;gap:6px;padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius);background:var(--element)}.motion p{margin:0;font-size:12px}
.sparks{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:6px 10px}.spark{margin:0}.spark figcaption{font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.spark svg{display:block;width:100%;height:auto;background:var(--panel);border-radius:3px}.spark .band{fill:color-mix(in srgb,var(--primary) 28%,transparent)}.spark .line{fill:none;stroke:var(--primary);stroke-width:1.5}
.spark .unk{fill:color-mix(in srgb,var(--warning) 22%,transparent)}.spark .step{stroke:var(--muted);stroke-dasharray:2 2}.spark circle.mk{fill:var(--accent);stroke:var(--panel);stroke-width:1.5}.spark a.mk{cursor:zoom-in}.spark a.mk:hover circle{fill:var(--text)}
.verdicts{list-style:none;margin:0;padding:0;display:grid;gap:3px;font-size:12px}.verdicts li{display:flex;flex-wrap:wrap;align-items:center;gap:2px 6px}.verdicts .crit{flex-basis:100%;color:var(--muted);padding-left:4px}
.small{font-size:12px}.empty{padding:16px;color:var(--muted);background:var(--panel);border:var(--frame) var(--border);border-radius:var(--radius)}
body.locked{overflow:hidden}.grow{flex:1}
.viewer{position:fixed;inset:0;z-index:30;display:grid;grid-template-columns:minmax(0,1fr) 340px;background:var(--bg)}
.stage{position:relative;overflow:hidden;touch-action:none;cursor:grab;background:color-mix(in srgb,var(--element) 60%,var(--bg))}.stage:active{cursor:grabbing}
.stage img{position:absolute;left:0;top:0;max-width:none;transform-origin:0 0;user-select:none;-webkit-user-drag:none}
.nav{position:absolute;top:50%;translate:0 -50%;width:44px;height:64px;font-size:28px;justify-content:center;opacity:.75}.nav:hover{opacity:1}.prev{left:10px}.next{right:10px}
.vside{display:flex;flex-direction:column;gap:10px;padding:12px;overflow:auto;background:var(--panel);border-left:var(--frame) var(--border)}.vbar{display:flex;flex-wrap:wrap;align-items:center;gap:6px}.vcap{margin:0;font-weight:600;overflow-wrap:anywhere}
.vstrip{display:flex;gap:4px;overflow-x:auto;padding-bottom:4px}.vstrip button{flex:none;padding:0;min-height:0;border:2px solid transparent;background:none}.vstrip button[aria-current=true]{border-color:var(--primary)}.vstrip img{display:block;height:46px;width:auto;border-radius:2px}
.vinfo{display:grid;gap:8px;font-size:13px}.vinfo .ask{-webkit-line-clamp:unset}.keys{margin-top:auto;font-size:11px}
.compare{grid-template-columns:1fr;grid-template-rows:auto minmax(0,1fr) auto}.cbar{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;padding:8px 12px;background:var(--panel);border-bottom:var(--frame) var(--border)}.cl{font-size:13px;max-width:40ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cstage{position:relative;display:grid;gap:8px;padding:8px;min-height:0}.cstage figure{position:relative;margin:0;min-height:0}.cstage img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain}
.cstage.pair{grid-template-columns:1fr 1fr}.cstage.swipe{grid-template-columns:1fr;--cut:50%}.cstage.swipe figure{grid-area:1/1}.cstage.swipe .b{clip-path:inset(0 0 0 var(--cut))}
.cut{display:none}.cstage.swipe .cut{display:block;position:absolute;top:8px;bottom:8px;left:calc(8px + (100% - 16px) * var(--cut-n,.5));width:2px;background:var(--primary);pointer-events:none}.cstage.swipe{cursor:ew-resize;touch-action:none}
#cslider{margin:0 12px 10px;min-height:0;accent-color:var(--primary)}
.sheet{position:fixed;inset:0;z-index:20;display:flex;flex-direction:column;background:var(--bg)}.sbar{display:flex;align-items:center;gap:8px;padding:10px 16px;background:linear-gradient(var(--element),var(--panel));border-bottom:var(--frame) var(--border)}
.sbody{overflow:auto;padding:16px;display:grid;gap:18px;align-content:start}.sbody>p{margin:0}.pline h3{margin:0 0 8px;font-size:14px;overflow-wrap:anywhere}
.prow{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(220px,300px);gap:10px;overflow-x:auto;padding-bottom:6px}
.pcell{margin:0;display:grid;gap:4px;align-content:start;padding:6px;background:var(--panel);border:1px solid var(--border);border-radius:var(--radius)}.pcell.on{border-color:var(--primary);box-shadow:0 0 0 1px var(--primary)}
.pimg{padding:0;min-height:0;border:0;background:var(--element);aspect-ratio:var(--ar,16/10);cursor:zoom-in}.pimg img{display:block;width:100%;height:100%;object-fit:contain}.pcell figcaption{display:flex;flex-wrap:wrap;gap:2px 6px;align-items:center;font-size:12px}.pcell .pick{justify-self:start}
.tray{position:fixed;left:50%;bottom:16px;translate:-50% 0;z-index:25;display:flex;align-items:center;gap:8px;padding:6px 8px 6px 14px;font-size:13px;background:var(--panel);border:var(--frame) var(--edge);border-radius:999px;box-shadow:0 8px 24px -12px var(--bg)}
[data-finish~=stone] :is(.brand,h2),[data-finish~=parchment] :is(.brand,h2){font-family:ui-serif,Georgia,serif;letter-spacing:.02em}
[data-finish~=parchment] :is(.gh,.shot,.side){box-shadow:0 6px 18px -12px var(--muted)}
[data-finish~=crt] :is(.brand,h2),[data-finish~=neon] :is(.brand,.logo){text-shadow:0 0 8px color-mix(in srgb,var(--primary) 60%,transparent)}[data-finish~=neon] :is(.gh,.side){box-shadow:0 0 14px -4px var(--primary)}
@media (max-width:900px){.layout{grid-template-columns:minmax(0,1fr);padding:10px}.side{position:static;flex-direction:row;overflow-x:auto;max-height:none}.side a{flex:none;width:200px}
.top{padding:8px 10px;gap:6px}.viewer:not(.compare){grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto}.vside{max-height:42vh;border-left:0;border-top:var(--frame) var(--border)}.keys{display:none}.cstage.pair{grid-template-columns:1fr;grid-template-rows:1fr 1fr}}
@media (max-width:600px){.top{position:static}.group,.shot{scroll-margin-top:12px}}
.sr{position:absolute;width:1px;height:1px;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}.fbtn{display:none}.khelp{min-width:28px;justify-content:center}
.shot:focus{outline:none;box-shadow:0 0 0 3px var(--primary)}.shot:focus:not(:focus-visible){box-shadow:none}
.kdlg{max-width:min(92vw,420px);padding:14px 18px;color:var(--text);background:var(--panel);border:var(--frame) var(--edge);border-radius:var(--radius)}.kdlg::backdrop{background:color-mix(in srgb,var(--bg) 60%,transparent)}.kdlg h2{margin:0 0 8px;font-size:15px}.kdlg dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;margin:0 0 12px;font-size:13px}.kdlg dt{font-family:var(--mono)}.kdlg dd{margin:0}
@media (max-width:699px){.fbtn{display:inline-flex}.fbtn[aria-expanded=true]{border-color:var(--primary);color:var(--primary)}body:not(.fopen) :is(.filters,.side){display:none!important}.filters{flex-basis:100%;max-height:55dvh;overflow:auto}.filters select{max-width:none;flex:1 1 40%}.filters input[type=search]{flex-basis:100%;max-width:none}
.cards{grid-template-columns:minmax(0,1fr)}.layout{padding:8px max(8px,env(safe-area-inset-right)) max(8px,env(safe-area-inset-bottom)) max(8px,env(safe-area-inset-left))}.top{padding-left:max(10px,env(safe-area-inset-left));padding-right:max(10px,env(safe-area-inset-right))}.where{max-width:14ch}}
@media (pointer:coarse){.nav{width:52px;height:72px}button.small,.btn.small,button,select,input[type=search],input[type=date],.toggle,.side a{min-height:44px}.khelp{min-width:44px}input[type=checkbox]{width:22px;height:22px}}`

/*
 * The page's script; it carries no comments of its own, as every byte of it is sent with each page:
 * - Placeholders (article.stub) become cards (/cards) a batch at a time as they near the screen,
 *   and at once when a link, the viewer or compare needs one. While a batch loads, the observer
 *   drops queued cards scrolled past. Only newly appended placeholders need observing.
 * - The view (Newest first, Oldest first, By task) and the filters ask /list for their list, which
 *   replaces the one shown; cards already drawn of the same revision are kept, not fetched again.
 *   The query goes in the address (pushState; the search as typed, replaceState), and Back and
 *   Forward put the view, the controls and the list back. The view is also kept in localStorage per
 *   project for an address that names none. Outside "By task" a task's link filters to that task.
 * - Which answers count is src/gallery-model.js requestGate's rule: a /list answer only for the
 *   latest query asked, cards and later pages only for the list and data revision on the page; a
 *   newer revision met while filling the list asks for the list again where the reader is.
 * - A link to a shot (#<shot>, its frame or a compare) not in the list asks /list to place it
 *   (focus), then scrolls to it and marks it (.hit: a placeholder's card replaces the element
 *   :target matched). The cards around it are drawn and laid out in full first (.near: off screen,
 *   content-visibility sizes a card by a guess), so none of them changes size under it after the
 *   scroll. Times show in the reader's own zone, kept in a cookie for the server's days.
 * - Live events revalidate /data. Only replace the idle first page automatically. Offer updates
 *   to readers working elsewhere on the page, keeping their selection and position intact.
 * - The viewer steps through a shot's pictures and on to the next or previous shot shown (or a
 *   progress row's versions), zooms about the pointer (wheel, pinch, double-click) and pans; its
 *   address (#<shot>/<n>) opens it again. Compare shows two picked pictures side by side or with a
 *   swipe (#compare/<a>/<n>/<b>/<m>); the progress sheet loads a task's rows (#progress/<task>).
 */
const SCRIPT = `const $ = (id) => document.getElementById(id)
const expires = (signal) => AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : signal
const at = (route, extra) => route + "?t=" + encodeURIComponent(TOKEN) + (extra || "")
const SHOT = "view-\\\\d+-[0-9a-f]{8}"
const head = document.querySelector(".top")
new ResizeObserver(() => document.documentElement.style.setProperty("--head", head.offsetHeight + "px")).observe(head)
const clock = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
const localize = (box) => box.querySelectorAll("time[datetime]").forEach((node) => { if (node.dateTime) node.textContent = clock.format(new Date(node.dateTime)) })
localize(document)
const list = $("shots")
const loading = new Map()
const queue = new Set()
let filling = false
const fill = () => {
  if (filling || !queue.size) return
  filling = true
  requestAnimationFrame(() => {
    const next = [...queue].slice(0, 24)
    next.forEach((node) => { queue.delete(node); watch.unobserve(node) })
    hydrate(next.filter((node) => node.isConnected).map((node) => node.id)).finally(() => {
      filling = false
      fill()
    })
  })
}
const watch = new IntersectionObserver((entries) => {
  entries.forEach(({ target, isIntersecting }) => {
    if (isIntersecting && target.isConnected) queue.add(target)
    else queue.delete(target)
  })
  fill()
}, { rootMargin: "1600px 0px" })
const isStub = (id) => Boolean($(id) && $(id).classList.contains("stub"))
const hydrate = (ids) => {
  const wanted = ids.filter((id) => !loading.has(id) && isStub(id))
  if (wanted.length) {
    const ticket = gate.ticket()
    const signal = expires(ticket.signal)
    const done = fetch(at("/cards", "&ids=" + wanted.join(",")), { cache: "no-store", signal }).then((answer) => answer.ok ? answer.text().then((html) => ({ html, revision: answer.headers.get("x-gallery-revision") })) : Promise.reject(new Error("HTTP " + answer.status))).then((answer) => {
      if (!gate.fits(ticket, answer.revision)) { if (ticket.generation === gate.generation) stale(true); return }
      const box = document.createElement("template")
      box.innerHTML = answer.html
      box.content.querySelectorAll("article.shot").forEach((card) => {
        const old = $(card.id)
        if (!old || !old.classList.contains("stub")) return
        localize(card)
        old.replaceWith(card)
      })
      wanted.filter(isStub).forEach((id) => {
        $(id).classList.replace("stub", "gone")
        $(id).querySelector(".body").textContent = "NurelCode no longer keeps this shot. Reload the page for the current ones."
      })
    }).catch(() => { if (ticket.generation === gate.generation) setTimeout(() => wanted.filter(isStub).forEach((id) => watch.observe($(id))), 3000) }).finally(() => wanted.forEach((id) => { if (loading.get(id) === done) loading.delete(id) }))
    wanted.forEach((id) => loading.set(id, done))
  }
  return Promise.all(ids.map((id) => loading.get(id)))
}
const more = new IntersectionObserver((entries) => entries.forEach((entry) => { if (entry.isIntersecting) loadMore(entry.target) }), { rootMargin: "1600px 0px" })
const loadMore = (node) => {
  if (node.dataset.busy || !node.isConnected) return
  node.dataset.busy = "1"
  more.unobserve(node)
  const ticket = gate.ticket()
  fetch(at("/list", (showing ? "&" + showing : "") + "&cursor=" + node.dataset.next), { cache: "no-store", signal: expires(ticket.signal) }).then((answer) => answer.ok ? answer.json() : Promise.reject(new Error("HTTP " + answer.status))).then((answer) => {
    if (!gate.fits(ticket, answer.revision)) { if (ticket.generation === gate.generation) stale(true); return }
    draw(answer, true)
  }).catch(() => { if (ticket.generation === gate.generation) setTimeout(() => { if (node.isConnected) { delete node.dataset.busy; more.observe(node) } }, 3000) })
}
const plural = (n) => n + (n === 1 ? " shot" : " shots")
const observePage = (page) => {
  page.querySelectorAll("article.stub").forEach((node) => watch.observe(node))
  page.querySelectorAll(".pager").forEach((node) => more.observe(node))
  page.querySelectorAll("section.group").forEach((section) => spot.observe(section))
}
const draw = (answer, append) => {
  const box = document.createElement("template")
  box.innerHTML = answer.html
  box.content.querySelectorAll("article.stub").forEach((stub) => { const kept = gate.card(stub.id); if (kept) stub.replaceWith(kept) })
  localize(box.content)
  if (!append) {
    spot.disconnect()
    watch.disconnect()
    more.disconnect()
    queue.clear()
  }
  observePage(box.content)
  if (append) {
    list.querySelector(".pager")?.remove()
    box.content.querySelectorAll("section[data-more]").forEach((section) => {
      const there = $(section.id)
      if (!there || !list.contains(there) || there.dataset.s !== section.dataset.s) return
      there.querySelector(".cards").append(...section.querySelector(".cards").childNodes)
      spot.unobserve(section)
      section.remove()
    })
    list.append(box.content)
    return
  }
  list.replaceChildren(box.content)
  if (answer.home) document.body.dataset.home = answer.home
  const query = new URLSearchParams(answer.query)
  if (answer.controls) {
    newest = answer.controls.newest
    const side = document.querySelector(".side")
    const offset = side.scrollTop
    side.hidden = !answer.controls.nav
    side.innerHTML = answer.controls.nav
    side.scrollTop = offset
    for (const [key, options] of Object.entries(answer.controls.options)) $(key).innerHTML = options
  }
  $("fresh").hidden = true
  if (picks.length) tray()
  document.body.dataset.view = query.get("view") || document.body.dataset.home
  document.body.dataset.query = answer.query
  $("count").textContent = answer.shown === answer.total ? plural(answer.total) : answer.shown + " of " + plural(answer.total)
  $("none").hidden = !answer.total || answer.shown > 0 || list.querySelector(".stillset") !== null
  say(answer, query)
  $("none").textContent = document.body.dataset.view === "assets" ? ${JSON.stringify(NONE.assets)} : ${JSON.stringify(NONE.other)}
  document.querySelectorAll(".side a[data-g]").forEach((link) => {
    link.classList.toggle("dim", !answer.counts.task[link.dataset.g])
    link.classList.toggle("here", query.get("view") !== "tasks" && query.get("group") === link.dataset.g)
  })
}
let showing = document.body.dataset.query
const say = (answer, query) => {
  const hidden = query.get("show") === "made" && answer.counts && answer.counts.show ? answer.counts.show.views || 0 : 0
  $("live").textContent = "Showing " + (answer.shown === answer.total ? plural(answer.total) : answer.shown + " of " + plural(answer.total)) + (hidden ? ", " + hidden + (hidden === 1 ? " view" : " views") + " hidden" : "")
  if (answer.controls) {
    $("collapseHistory").setAttribute("aria-pressed", String(query.has("latest")))
    $("collapseHistory").textContent = query.has("latest") ? "Show history" : "Hide older versions"
    $("collapseHistory").hidden = Boolean(query.get("asset")) || !answer.controls.history
    $("empty").hidden = Boolean(answer.total)
    $("wide").parentElement.hidden = !answer.controls.wide
    $("tests").parentElement.hidden = !answer.controls.tests && !query.has("tests")
    $("tests").parentElement.querySelector("span").textContent = answer.controls.tests
  }
  const active = [...query.keys()].filter((key) => !["view", "order", "focus"].includes(key)).length
  $("resetFilters").hidden = !active
  $("fbtn").textContent = active ? "Filters (" + active + ")" : "Filters"
}
const fields = [["kind", "kind"], ["who", "who"], ["tk", "group"], ["from", "from"], ["through", "through"], ["version", "version"], ["asset", "asset"]]
const ask = () => {
  const p = new URLSearchParams()
  const order = document.querySelector("#order [aria-pressed=true]").dataset.order
  const view = ["tasks", "films", "assets"].includes(order) ? order : "timeline"
  if (view !== document.body.dataset.home) p.set("view", view)
  if (order === "oldest") p.set("order", "oldest")
  if ($("views").value !== "all") p.set("show", $("views").value)
  fields.forEach((pair) => { if ($(pair[0]).value) p.set(pair[1], $(pair[0]).value) })
  ;["problems", "latest", "tests"].forEach((id) => { if ($(id) && $(id).checked) p.set(id, "1") })
  if ($("q").value.trim()) p.set("q", $("q").value.trim())
  return p.toString()
}
const setControls = (p) => {
  const view = p.get("view") || document.body.dataset.home
  const order = ["tasks", "films", "assets"].includes(view) ? view : p.get("order") === "oldest" ? "oldest" : "newest"
  document.querySelectorAll("#order button").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.order === order)))
  $("views").value = p.get("show") || "all"
  fields.forEach((pair) => { $(pair[0]).value = p.get(pair[1]) || "" })
  ;["problems", "latest", "tests"].forEach((id) => { if ($(id)) $(id).checked = p.get(id) === "1" })
  $("asset").hidden = !p.get("asset")
  $("q").value = p.get("q") || ""
}
const load = (search, how, focus) => {
  const auto = how === "live"
  const ticket = auto ? gate.ticket() : gate.begin()
  if (!auto) {
    loading.clear()
    queue.clear()
    document.body.classList.add("busy")
  }
  return fetch(at("/list", (search ? "&" + search : "") + (focus ? "&focus=" + focus : "")), { cache: "no-store", signal: expires(ticket.signal) }).then((answer) => answer.ok ? answer.json() : Promise.reject(new Error("HTTP " + answer.status))).then((answer) => {
    if (ticket.generation !== gate.generation) return
    // A reader may open a viewer or start typing while the live list is in flight.
    if (auto && !canFollow()) return
    const current = auto ? gate.begin() : ticket
    if (auto) loading.clear()
    if (answer.revision === gate.revision) list.querySelectorAll("article.shot:not(.stub)").forEach((card) => gate.keep(card.id, card))
    if (!gate.accept(current, answer)) return undefined
    const home = document.body.dataset.home
    draw(answer, false)
    showing = answer.query
    const url = "?t=" + encodeURIComponent(TOKEN) + (answer.query ? "&" + answer.query : "")
    if (how === "push") history.pushState(null, "", url)
    if (how === "replace" || auto) history.replaceState(null, "", url + location.hash)
    // The server's home view may have changed: the same query then means another view.
    if (answer.query !== search || document.body.dataset.home !== home) setControls(new URLSearchParams(answer.query))
    return answer
  }).catch((error) => {
    if (!auto && ticket.generation === gate.generation) $("count").textContent = "The list could not load (" + error.message + "); change a filter to try again."
    return undefined
  }).finally(() => { if (ticket.generation === gate.generation) document.body.classList.remove("busy") })
}
const change = () => {
  clearTimeout(typing)
  return load(ask(), "push").then((answer) => { if (answer) scrollTo(0, 0) })
}
$("resetFilters").onclick = () => {
  const p = new URLSearchParams(ask())
  for (const key of [...p.keys()]) if (!["order", "view"].includes(key)) p.delete(key)
  setControls(p)
  change()
}
if ($("collapseHistory")) $("collapseHistory").onclick = () => {
  $("latest").checked = !$("latest").checked
  $("version").value = ""
  change()
}
$("asset").onclick = () => {
  $("asset").hidden = true
  $("asset").value = ""
  change()
}
list && list.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-history]")
  if (!button) return
  setControls(new URLSearchParams({ view: "timeline", asset: button.dataset.history, tests: "1" }))
  change()
})
let refreshing = false
const stale = (background = false) => {
  if (refreshing) return
  if (background && reviewing()) {
    $("fresh").hidden = false
    $("fresh").textContent = "Updated — refresh"
    return
  }
  refreshing = true
  const top = scrollY > 1 && shown().find((card) => card.getBoundingClientRect().bottom > 0)
  const id = top && top.id
  const offset = top && top.getBoundingClientRect().top
  load(showing, "replace", id).then((answer) => {
    if (answer && id && $(id)) scrollBy(0, $(id).getBoundingClientRect().top - offset)
  }).finally(() => { refreshing = false })
}
const remember = (value) => { try { if (value) localStorage.setItem("nurelcode.gallery.order:" + SCOPE, value); return localStorage.getItem("nurelcode.gallery.order:" + SCOPE) } catch { return null } }
$("order").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-order]")
  if (!button || button.getAttribute("aria-pressed") === "true") return
  document.querySelectorAll("#order button").forEach((other) => other.setAttribute("aria-pressed", String(other === button)))
  remember(button.dataset.order)
  change()
})
document.addEventListener("click", (event) => {
  const link = event.target.closest("a[data-g]")
  if (!link || event.button || event.metaKey || event.ctrlKey || event.shiftKey) return
  if (document.body.dataset.view === "tasks" && $(link.dataset.g)) return
  event.preventDefault()
  $("tk").value = $("tk").value === link.dataset.g ? "" : link.dataset.g
  change()
})
list && list.addEventListener("click", (event) => { const button = event.target.closest(".pager button"); if (button) loadMore(button.parentNode) })
// Choose a take for its shot (src/storyboard.js chooseTake): the list is drawn again once it is kept.
list && list.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-choose]")
  if (!button || button.disabled) return
  button.disabled = true
  button.textContent = "Choosing\u2026"
  fetch(at("/action"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "choose", id: button.dataset.choose, plan: button.dataset.plan, number: Number(button.dataset.number) }) })
    .then((answer) => answer.json()).then((done) => {
      if (!done.ok) throw new Error(done.message)
      stale()
    }).catch((error) => {
      button.disabled = false
      button.textContent = "Choose"
      button.title = "Not chosen: " + error.message
      $("count").textContent = "Not chosen: " + error.message
    })
})
let typing
$("q").addEventListener("input", () => {
  clearTimeout(typing)
  typing = setTimeout(() => load(ask(), "replace").then((answer) => { if (answer) scrollTo(0, 0) }), 200)
})
;["tk", "who", "kind", "problems", "latest", "views", "tests", "version", "from", "through"].filter((id) => $(id)).forEach((id) => $(id).addEventListener("change", () => {
  if ($("from").value && $("through").value && $("through").value < $("from").value) $(id === "from" ? "through" : "from").value = $(id).value
  change()
}))
addEventListener("popstate", () => {
  clearTimeout(typing)
  const p = new URLSearchParams(location.search)
  p.delete("t")
  if (p.toString() === showing) return
  setControls(p)
  load(p.toString(), "pop")
})
$("filters").hidden = false
$("order").hidden = !list
const spot = new IntersectionObserver((entries) => entries.forEach((entry) => {
  const link = document.querySelector(".side a[data-g='" + entry.target.dataset.g + "']")
  if (link && document.body.dataset.view === "tasks") link.classList.toggle("here", entry.isIntersecting)
}), { rootMargin: "-30% 0px -60% 0px" })
const reviewing = () => document.body.matches(".busy,.fopen,.locked") || picks.length
  || document.querySelector('dialog[open], [role="dialog"]:not([hidden]), main details[open], main :focus, .side :focus, main button[data-choose]:disabled, :active:is(button,a,input,select)')
  || document.activeElement?.matches("textarea, input:not([type=checkbox])")
  || (CSS.supports("selector(select:open)") && document.querySelector("select:open"))
  || [...list.querySelectorAll("video")].some((video) => !video.paused || video.currentTime > 0 && !video.ended)
  || $("q").value.trim() !== (new URLSearchParams(showing).get("q") || "")
  || document.getSelection()?.toString()
const canFollow = () => document.visibilityState === "visible" && scrollY <= 1 && !refreshing
  && (!location.hash || location.hash === "#top") && !reviewing()
let stream
let polling = false
let queued = false
let timer
const schedule = (delay) => {
  clearTimeout(timer)
  if (document.visibilityState === "visible") timer = setTimeout(poll, delay)
}
const poll = async () => {
  if (document.visibilityState !== "visible") return
  if (polling) { queued = true; return }
  polling = true
  const ticket = gate.ticket()
  try {
    const response = await fetch(at("/data"), { cache: "no-store", headers: { "if-none-match": gate.revision }, signal: expires(ticket.signal) })
    if (response.status !== 200) return
    const data = await response.json()
    if (ticket.generation !== gate.generation) { queued = true; return }
    const news = freshness(data, newest, gate.revision)
    if (!news.text) return
    if (canFollow()) {
      const answer = await load(showing, "live")
      if (answer || ticket.generation !== gate.generation) return
    }
    $("fresh").hidden = false
    $("fresh").textContent = news.text
  } catch {
    if (ticket.signal.aborted) queued = true
    // An interrupted stream or a sleeping laptop can resume without a page reload.
  } finally {
    polling = false
    schedule(queued ? 120 : stream?.readyState === 1 ? 30000 : 5000)
    queued = false
  }
}
const disconnect = () => {
  clearTimeout(timer)
  stream?.close()
  stream = undefined
}
const connect = () => {
  if (document.visibilityState !== "visible") return disconnect()
  if (stream) return
  $("count").title = "New captures appear automatically at the top. While reviewing, use the refresh button to return to the latest shots."
  schedule(5000)
  if (!window.EventSource) return void poll()
  stream = new EventSource(at("/events"))
  stream.onopen = () => poll()
  // Mark invalidations received during either /data or /list immediately.
  // A timer alone can be cleared by the in-flight request finishing first.
  stream.onmessage = () => { if (polling) queued = true; else schedule(120) }
  stream.onerror = () => schedule(5000)
}
document.addEventListener("visibilitychange", connect)
addEventListener("pagehide", disconnect)
addEventListener("pageshow", connect)
$("fresh").addEventListener("click", () => {
  load(showing, "replace").then((answer) => {
    if (!answer) return
    // Returning to the newest shots releases the viewer's deep link so the live list can follow again.
    if (location.hash) history.replaceState(null, "", location.pathname + location.search)
    scrollTo(0, 0)
  })
})
connect()
const V = { mode: "shot", items: [], k: 0, card: null, s: 1, fit: 1, x: 0, y: 0, w: 0, h: 0, fresh: true }
$("vregion").onclick = () => {
  const item = V.items[V.k]
  if (!item) return
  const name = decodeURIComponent(new URL(item.src, location.href).pathname.split("/").at(-1))
  openRegion({ id: item.shot, frame: name, src: item.src })
}
const viewer = $("viewer")
const sheet = $("sheet")
let sheetKey = ""
const stage = $("stage")
const vimg = $("vimg")
const place = () => { vimg.style.transform = "translate(" + V.x + "px," + V.y + "px) scale(" + V.s + ")" }
const fit = () => {
  if (!V.w) return
  const box = stage.getBoundingClientRect()
  V.fit = Math.min(box.width / V.w, box.height / V.h)
  V.s = V.fit
  V.x = (box.width - V.w * V.s) / 2
  V.y = (box.height - V.h * V.s) / 2
  place()
}
const zoom = (factor, px, py) => {
  if (!V.w) return
  const box = stage.getBoundingClientRect()
  const cx = px === undefined ? box.width / 2 : px
  const cy = py === undefined ? box.height / 2 : py
  const s = Math.min(Math.max(V.s * factor, Math.min(V.fit / 2, 1)), Math.max(V.fit, 1) * 12)
  V.x = cx - (cx - V.x) * s / V.s
  V.y = cy - (cy - V.y) * s / V.s
  V.s = s
  place()
}
vimg.addEventListener("load", () => {
  const w = vimg.naturalWidth
  const h = vimg.naturalHeight
  if (!V.fresh && V.w) { V.s *= V.w / w; V.fit *= V.w / w }
  V.w = w
  V.h = h
  vimg.style.width = w + "px"
  vimg.style.height = h + "px"
  if (V.fresh) { V.fresh = false; fit() } else place()
})
const itemOf = (card, link) => {
  const img = link.querySelector("img")
  const meta = card.querySelector(".meta")
  return { src: link.href, thumb: img ? img.getAttribute("src") : link.href, cap: link.dataset.cap || "", shot: card.id, i: Number(link.dataset.i), label: meta ? meta.textContent.trim() : "" }
}
const framesOf = (card) => [...card.querySelectorAll("a.f")].map((link) => itemOf(card, link)).sort((a, b) => a.i - b.i)
const shown = () => [...document.querySelectorAll("main article.shot:not([hidden])")].filter((card) => !card.closest("details:not([open])"))
const lock = () => document.body.classList.toggle("locked", !viewer.hidden || !$("compare").hidden || !sheet.hidden)
const show = () => {
  const item = V.items[V.k]
  if (!item) return
  V.fresh = true
  vimg.src = item.thumb
  const full = new Image()
  full.onload = () => { if (V.items[V.k] === item) vimg.src = item.src }
  full.src = item.src
  $("vraw").href = item.src
  $("vcap").textContent = item.cap
  const list = shown()
  $("vpos").textContent = (V.k + 1) + " / " + V.items.length + (V.mode === "shot" && V.card ? " \\u00b7 shot " + (list.indexOf(V.card) + 1) + " of " + list.length : "")
  $("vup").hidden = $("vdown").hidden = V.mode !== "shot"
  $("vpick").textContent = picks.some((pick) => pick.shot === item.shot && pick.i === item.i) ? "Picked \\u2713" : "Compare"
  $("vstrip").replaceChildren(...V.items.map((other, index) => {
    const button = document.createElement("button")
    button.type = "button"
    button.setAttribute("aria-current", String(index === V.k))
    button.setAttribute("aria-label", other.cap)
    const img = document.createElement("img")
    img.src = other.thumb
    img.alt = ""
    button.append(img)
    button.addEventListener("click", () => { V.k = index; show() })
    return button
  }))
  const box = $("vinfo")
  box.replaceChildren()
  const card = $(item.shot)
  if (card && !card.classList.contains("stub")) [".meta", ".ctx", ".ask", ".pills", "ul.all", "ul.probs"].forEach((selector) => {
    const node = card.querySelector(selector)
    if (node && !(selector === "ul.probs" && card.querySelector("ul.all"))) box.append(node.cloneNode(true))
  })
  const go = document.createElement("a")
  go.href = "#" + item.shot
  go.textContent = "Go to this shot"
  go.addEventListener("click", () => { closeViewer(); closeSheet() })
  box.append(go)
  history.replaceState(null, "", "#" + item.shot + "/" + (item.i + 1))
}
const openShot = (card, index) => {
  if (!card.querySelector("a.f")) return
  V.mode = "shot"
  V.card = card
  V.items = framesOf(card)
  V.k = Math.max(0, Math.min(index, V.items.length - 1))
  viewer.hidden = false
  lock()
  show()
  $("vclose").focus({ preventScroll: true })
}
const openLine = (items, index) => {
  V.mode = "line"
  V.card = null
  V.items = items
  V.k = index
  viewer.hidden = false
  lock()
  show()
  $("vclose").focus({ preventScroll: true })
}
const closeViewer = () => {
  if (viewer.hidden) return
  const item = V.items[V.k]
  viewer.hidden = true
  vimg.removeAttribute("src")
  lock()
  if (item) history.replaceState(null, "", sheet.hidden ? "#" + item.shot : "#progress/" + sheetKey)
}
const jump = (direction) => {
  if (V.mode !== "shot") return
  const list = shown()
  const next = list[list.indexOf(V.card) + direction]
  if (!next) return
  const id = next.id
  hydrate([id]).then(() => {
    const card = $(id)
    if (!card || !card.querySelector("a.f") || viewer.hidden) return
    card.scrollIntoView({ block: "nearest" })
    openShot(card, direction > 0 ? 0 : card.querySelectorAll("a.f").length - 1)
  })
}
const step = (direction) => {
  const k = V.k + direction
  if (k >= 0 && k < V.items.length) { V.k = k; show(); return }
  jump(direction)
}
stage.addEventListener("wheel", (event) => {
  event.preventDefault()
  const box = stage.getBoundingClientRect()
  zoom(Math.exp(-event.deltaY * (event.deltaMode ? 0.05 : 0.0015)), event.clientX - box.left, event.clientY - box.top)
}, { passive: false })
const touches = new Map()
let gesture = null
stage.addEventListener("pointerdown", (event) => {
  if (event.target.closest("button")) return
  stage.setPointerCapture(event.pointerId)
  touches.set(event.pointerId, { x: event.clientX, y: event.clientY })
  gesture = { x: event.clientX, zoomed: V.s > V.fit * 1.02, pinched: touches.size > 1 }
})
stage.addEventListener("pointermove", (event) => {
  const last = touches.get(event.pointerId)
  if (!last) return
  const box = stage.getBoundingClientRect()
  if (touches.size === 1) {
    V.x += event.clientX - last.x
    V.y += event.clientY - last.y
    touches.set(event.pointerId, { x: event.clientX, y: event.clientY })
    place()
    return
  }
  const other = [...touches].find((entry) => entry[0] !== event.pointerId)[1]
  const before = Math.hypot(last.x - other.x, last.y - other.y)
  const after = Math.hypot(event.clientX - other.x, event.clientY - other.y)
  touches.set(event.pointerId, { x: event.clientX, y: event.clientY })
  if (before > 0) zoom(after / before, (event.clientX + other.x) / 2 - box.left, (event.clientY + other.y) / 2 - box.top)
})
const lift = (event) => {
  if (!touches.delete(event.pointerId) || touches.size || !gesture) return
  if (gesture.pinched) { gesture = null; return }
  const dx = event.clientX - gesture.x
  if (!gesture.zoomed && event.pointerType !== "mouse" && Math.abs(dx) > 60) step(dx < 0 ? 1 : -1)
  else if (!gesture.zoomed && V.s <= V.fit * 1.02) fit()
  gesture = null
}
stage.addEventListener("pointerup", lift)
stage.addEventListener("pointercancel", lift)
stage.addEventListener("dblclick", (event) => {
  const box = stage.getBoundingClientRect()
  zoom(1 / V.s, event.clientX - box.left, event.clientY - box.top)
})
addEventListener("resize", () => { if (!viewer.hidden) fit() })
$("vprev").addEventListener("click", () => step(-1))
$("vnext").addEventListener("click", () => step(1))
$("vup").addEventListener("click", () => jump(-1))
$("vdown").addEventListener("click", () => jump(1))
$("vfit").addEventListener("click", fit)
$("vone").addEventListener("click", () => zoom(1 / V.s))
$("vclose").addEventListener("click", closeViewer)
$("vpick").addEventListener("click", () => { if (V.items[V.k]) pick(V.items[V.k]) })
let picks = []
const tray = () => {
  $("tray").hidden = !picks.length
  $("tcount").textContent = picks.length === 1 ? "1 picture picked: pick another to compare" : picks.length + " pictures picked"
  $("topen").hidden = picks.length < 2
  document.querySelectorAll(".pcell").forEach((cell) => cell.classList.toggle("on", picks.some((item) => item.shot === cell.dataset.shot && item.i === Number(cell.dataset.i))))
  if (!viewer.hidden && V.items[V.k]) $("vpick").textContent = picks.some((item) => item.shot === V.items[V.k].shot && item.i === V.items[V.k].i) ? "Picked \\u2713" : "Compare"
}
const pick = (item) => {
  const same = picks.findIndex((other) => other.shot === item.shot && other.i === item.i)
  if (same >= 0) picks.splice(same, 1)
  else picks = [...picks, item].slice(-2)
  tray()
  if (picks.length === 2 && same < 0) openCompare()
}
const cstage = $("cstage")
const mode = (swipe) => {
  cstage.className = "cstage " + (swipe ? "swipe" : "pair")
  $("cside").setAttribute("aria-pressed", String(!swipe))
  $("cswipe").setAttribute("aria-pressed", String(swipe))
  $("cslider").hidden = !swipe
}
const cut = (percent) => {
  const value = Math.max(0, Math.min(100, percent))
  cstage.style.setProperty("--cut", value + "%")
  cstage.style.setProperty("--cut-n", String(value / 100))
  $("cslider").value = String(value)
}
const openCompare = () => {
  if (picks.length < 2) return
  $("ca").src = picks[0].src
  $("cb").src = picks[1].src
  $("cca").textContent = picks[0].cap + (picks[0].label ? " \\u00b7 " + picks[0].label : "")
  $("ccb").textContent = picks[1].cap + (picks[1].label ? " \\u00b7 " + picks[1].label : "")
  $("compare").hidden = false
  lock()
  history.replaceState(null, "", "#compare/" + picks[0].shot + "/" + (picks[0].i + 1) + "/" + picks[1].shot + "/" + (picks[1].i + 1))
  $("cclose").focus({ preventScroll: true })
}
const closeCompare = () => {
  if ($("compare").hidden) return
  $("compare").hidden = true
  lock()
  if (!viewer.hidden) show()
  else history.replaceState(null, "", sheet.hidden ? location.pathname + location.search : "#progress/" + sheetKey)
}
$("cside").addEventListener("click", () => mode(false))
$("cswipe").addEventListener("click", () => mode(true))
$("cswap").addEventListener("click", () => { picks = [picks[1], picks[0]]; openCompare() })
$("cclose").addEventListener("click", closeCompare)
$("cslider").addEventListener("input", () => cut(Number($("cslider").value)))
cstage.addEventListener("pointermove", (event) => {
  if (!cstage.classList.contains("swipe") || !(event.buttons & 1)) return
  const box = cstage.getBoundingClientRect()
  cut((event.clientX - box.left - 8) / (box.width - 16) * 100)
})
cstage.addEventListener("pointerdown", (event) => {
  if (!cstage.classList.contains("swipe")) return
  cstage.setPointerCapture(event.pointerId)
  const box = cstage.getBoundingClientRect()
  cut((event.clientX - box.left - 8) / (box.width - 16) * 100)
})
$("topen").addEventListener("click", openCompare)
$("tclear").addEventListener("click", () => { picks = []; tray() })
const openSheet = (key) => {
  sheetKey = key
  sheet.hidden = false
  lock()
  $("sbody").textContent = "Loading\\u2026"
  history.replaceState(null, "", "#progress/" + key)
  fetch(at("/progress", "&g=" + encodeURIComponent(key)), { cache: "no-store" }).then((answer) => answer.text()).then((html) => {
    $("sbody").innerHTML = html
    localize($("sbody"))
    tray()
  }).catch(() => { $("sbody").textContent = "The progress could not load; try again." })
  $("sclose").focus({ preventScroll: true })
}
const closeSheet = () => {
  if (sheet.hidden) return
  sheet.hidden = true
  lock()
  history.replaceState(null, "", "#" + sheetKey)
}
$("sclose").addEventListener("click", closeSheet)
const cellItem = (cell) => ({ src: cell.dataset.src, thumb: cell.dataset.thumb, cap: cell.dataset.cap, shot: cell.dataset.shot, i: Number(cell.dataset.i), label: "" })
$("sbody").addEventListener("click", (event) => {
  const cell = event.target.closest(".pcell")
  if (!cell) return
  if (event.target.closest(".pick")) { pick(cellItem(cell)); return }
  if (event.target.closest(".pimg")) {
    const cells = [...cell.closest(".prow").querySelectorAll(".pcell")]
    openLine(cells.map(cellItem), cells.indexOf(cell))
  }
})
$("main").addEventListener("click", (event) => {
  const link = event.target.closest("a.f, a.mk")
  if (link && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
    event.preventDefault()
    openShot(link.closest("article"), Number(link.dataset.i))
    return
  }
  const progress = event.target.closest("[data-progress]")
  if (progress) openSheet(progress.dataset.progress)
})
document.addEventListener("keydown", (event) => {
  if (event.target.closest && event.target.closest("input, select, textarea") && event.key !== "Escape") return
  if (!$("compare").hidden) {
    if (event.key === "Escape") closeCompare()
    return
  }
  if (!viewer.hidden) {
    const keys = { ArrowLeft: () => step(-1), ArrowRight: () => step(1), ArrowUp: () => jump(-1), ArrowDown: () => jump(1), PageUp: () => jump(-1), PageDown: () => jump(1),
      Escape: closeViewer, "+": () => zoom(1.25), "=": () => zoom(1.25), "-": () => zoom(0.8), "0": fit, "1": () => zoom(1 / V.s), c: () => $("vpick").click(), C: () => $("vpick").click() }
    if (keys[event.key]) { event.preventDefault(); keys[event.key]() }
    return
  }
  if (!sheet.hidden) {
    if (event.key === "Escape") closeSheet()
    return
  }
  keyMap(event)
})
const keyhelp = $("keyhelp")
const filtersOpen = (open) => { document.body.classList.toggle("fopen", open); $("fbtn").setAttribute("aria-expanded", String(open)) }
$("fbtn").addEventListener("click", () => { const open = !document.body.classList.contains("fopen"); filtersOpen(open); if (open) $("q").focus() })
$("khelp").addEventListener("click", () => keyhelp.showModal())
const narrow = () => getComputedStyle($("fbtn")).display !== "none"
const cardOf = (node) => node && node.closest ? node.closest("main article.shot") : null
let cardMove = 0
const moveCard = (by) => {
  const cards = shown()
  if (!cards.length) return
  const here = cards.indexOf(cardOf(document.activeElement))
  const k = here < 0 ? Math.max(0, cards.findIndex((card) => card.getBoundingClientRect().bottom > (head.getBoundingClientRect().bottom || 0))) : Math.min(cards.length - 1, Math.max(0, here + by))
  const card = cards[k]
  const move = ++cardMove
  card.tabIndex = -1
  card.focus({ preventScroll: true })
  card.scrollIntoView({ block: "nearest" })
  if (card.classList.contains("stub")) hydrate([card.id]).then(() => { const drawn = $(card.id); if (move === cardMove && drawn && drawn !== card && document.activeElement === document.body) { drawn.tabIndex = -1; drawn.focus({ preventScroll: true }) } })
}
const openCard = (card) => {
  const play = card.querySelector("[data-theater]")
  if (play) return openTheater(play.dataset.theater)
  const link = card.querySelector("a.f")
  if (link) openShot(card, Number(link.dataset.i))
}
const keyMap = (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey) return
  const inField = event.target.closest && event.target.closest("input, select, textarea")
  if (event.key === "Escape") {
    if (keyhelp.open) return
    if (event.target === $("q") && $("q").value) { $("q").value = ""; clearTimeout(typing); load(ask(), "replace").then((answer) => { if (answer) scrollTo(0, 0) }); return }
    if (inField) { event.target.blur(); return }
    if (document.body.classList.contains("fopen")) { filtersOpen(false); $("fbtn").focus() }
    return
  }
  if (inField || keyhelp.open) return
  const card = cardOf(document.activeElement)
  const run = {
    "/": () => { if (narrow()) filtersOpen(true); $("q").focus(); $("q").select() },
    "?": () => keyhelp.showModal(),
    f: () => { if (!narrow()) return false; filtersOpen(!document.body.classList.contains("fopen")); if (document.body.classList.contains("fopen")) $("q").focus() },
    j: () => moveCard(1), k: () => moveCard(-1),
    ArrowDown: () => card ? moveCard(1) : false, ArrowRight: () => card ? moveCard(1) : false, ArrowUp: () => card ? moveCard(-1) : false, ArrowLeft: () => card ? moveCard(-1) : false,
    Enter: () => card && event.target === card ? openCard(card) : false,
    c: () => { const choose = card && card.querySelector("button[data-choose]:not(:disabled)"); if (!choose) return false; choose.click() },
  }[event.key]
  if (run && run() !== false) event.preventDefault()
}
const ensure = (ids) => (ids.some((id) => !$(id)) ? load(showing, "replace", ids.join(",")) : Promise.resolve()).then(() => hydrate(ids.filter((id) => $(id))))
const route = () => {
  const hash = decodeURIComponent(location.hash.slice(1))
  const frame = new RegExp("^(" + SHOT + ")/(\\\\d+)$").exec(hash)
  const pair = new RegExp("^compare/(" + SHOT + ")/(\\\\d+)/(" + SHOT + ")/(\\\\d+)$").exec(hash)
  if (frame) return ensure([frame[1]]).then(() => {
    const card = $(frame[1])
    if (!card || card.classList.contains("stub")) return
    card.scrollIntoView({ block: "center" })
    openShot(card, Number(frame[2]) - 1)
  })
  if (pair) return ensure([pair[1], pair[3]]).then(() => {
    const find = (id, n) => { const card = $(id); const link = card && card.querySelector("a.f[data-i='" + (Number(n) - 1) + "']"); return link ? itemOf(card, link) : undefined }
    picks = [find(pair[1], pair[2]), find(pair[3], pair[4])].filter(Boolean)
    tray()
    openCompare()
  })
  if (hash.startsWith("progress/")) return openSheet(hash.slice(9))
  if (new RegExp("^" + SHOT + "$").test(hash)) return ensure([hash]).then(() => {
    if (!$(hash)) return
    const list = shown()
    const k = list.indexOf($(hash))
    const near = k < 0 ? [hash] : list.slice(Math.max(0, k - 6), k + 7).map((card) => card.id)
    return hydrate(near).then(() => {
      if (!$(hash)) return
      document.querySelectorAll("article.hit, article.near").forEach((card) => card.classList.remove("hit", "near"))
      near.forEach((id) => { if ($(id)) $(id).classList.add("near") })
      $(hash).classList.add("hit")
      $(hash).scrollIntoView({ block: "center" })
    })
  })
}
addEventListener("hashchange", route)
if (list) observePage(list)
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
document.cookie = "gallery_tz=" + encodeURIComponent(zone) + "; path=/; SameSite=Strict"
const opened = new URLSearchParams(location.search)
const kept = remember()
if (FOCUS && !location.hash) history.replaceState(null, "", "?t=" + encodeURIComponent(TOKEN) + (showing ? "&" + showing : "") + "#" + FOCUS)
else if (opened.has("focus")) history.replaceState(null, "", "?t=" + encodeURIComponent(TOKEN) + (showing ? "&" + showing : "") + location.hash)
// A remembered order gives way to Films where the project opens on it.
if (list && !opened.has("asset") && kept && kept !== "newest" && document.body.dataset.home === "timeline" && !opened.has("view") && !opened.has("order")) {
  document.querySelectorAll("#order button").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.order === kept)))
  load(ask(), "replace").then(route)
} else if (list && zone !== document.body.dataset.zone) load(showing, "replace", FOCUS).then(route)
else route()
`
