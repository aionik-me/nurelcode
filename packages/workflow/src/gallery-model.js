import path from "node:path"

// The review gallery's model (src/gallery-server.js builds it once per revision of the gallery's
// data, src/gallery-page.js draws from it): what each shot is to the filters (kind, who, made or a
// view, a trial cut, its problems, its task and review round, the latest of its view), the
// gallery's query as it stands in the page's address, and the list a query shows: its sections
// (days in the timeline, tasks and their review rounds "By task"), the page of them drawn now and
// how many each filter's choices would show. Pure functions of their arguments, with
// requestGate, the page's own rule for which answers it takes, written here to be tested in node.

// How many shots a page of the list holds; a focused shot past it extends the first page to it.
export const PAGE = 72
// The shots after a focused one drawn with it, so the reader lands among cards, not at the end.
const AFTER_FOCUS = 12
const SHOT = /^view-\d+-[0-9a-f]{8}$/
const VIEWS = ["timeline", "tasks", "films", "assets"]
const ORDERS = ["newest", "oldest"]
const SHOWS = ["made", "views", "all"]
export const KINDS = { app: "App", render: "Blender", godot: "Godot", image: "Image", video: "Video" }
export const WHO = { main: "Main", coder: "Coder", reviewer: "Reviewer", you: "You" }
// What the project made (as against screenshots and views agents took to look at things).
export const MADE = new Set(["image", "video", "render"])
const NOTHING = /^\W*(?:none|nothing)\b/i
// The query of a page with nothing chosen; none of these values is written in its address.
export const DEFAULTS = Object.freeze({ view: "timeline", order: "newest", show: "all", kind: "", who: "", group: "", problems: false, latest: false, tests: false, from: "", through: "", version: "", asset: "", q: "" })

/**
 * The model of `data` (galleryData's): one entry per shot in the gallery's order (newest made
 * first), each with what the filters and sections read, the task groups by key and how many shots
 * are made, views and trial cuts. The timeline includes agent work from the first capture.
 */
export function galleryModel(data) {
  const films = filmStatus(data.shots, data.films ?? [])
  const place = new Map(data.groups.flatMap((group) => {
    const latest = latestPerView(group)
    return group.rounds.flatMap((run) => run.shots.map((shot) => [shot.id, { group: group.key, run: run.key, latest: latest.has(shot.id) }]))
  }))
  // Decide version order before filters. An old matching render stays old when a newer one is hidden.
  const files = new Map()
  const content = new Map()
  const entries = data.shots.map((shot) => {
    const file = shot.kind === "render" ? shot.model?.file ?? shot.file : MADE.has(shot.kind) ? shot.file : undefined
    const versions = typeof file === "string" && file ? files.get(file) ?? 0 : undefined
    const digest = shot.kind === "render" ? shot.model?.sha256 : shot.sha256
    const key = file && digest ? JSON.stringify([shot.kind, file, digest]) : undefined
    const repeated = key && content.has(key)
    if (key) content.set(key, shot.id)
    if (versions !== undefined) files.set(file, versions + 1)
    return { id: shot.id, at: shot.at, madeAt: madeAt(shot), kind: kindOf(shot), who: whoOf(shot), made: MADE.has(shot.kind), test: isTest(shot),
      problems: problemsOf(shot).length, ...versions !== undefined ? { file, earlier: versions > 0, newer: versions, ...(repeated ? { repeated: true } : {}) } : {},
      group: place.get(shot.id)?.group ?? "other", run: place.get(shot.id)?.run ?? shot.id, latest: place.get(shot.id)?.latest ?? true, ...films.byId.get(shot.id) }
  })
  const made = entries.filter((entry) => entry.made).length
  // The view a page opens on with none in its address: Films once a storyboard has a take of its shots.
  const home = films.list.some((film) => film.board && entries.some((entry) => entry.film === film.plan && entry.number && !entry.purpose)) ? "films" : DEFAULTS.view
  return { entries, files, byId: new Map(entries.map((entry) => [entry.id, entry])), groups: data.groups, films: films.list, made, views: entries.length - made, tests: entries.filter((entry) => entry.test).length, home }
}

/**
 * The query in `params` (URLSearchParams of the page's or /list's address): each value the
 * gallery knows, anything else ignored as its default. `cursor` (where a later page starts) and
 * `focus` (a shot to place on the first page) travel with a request but never in its address.
 * `home` is the view an address with none opens on (the model's home).
 */
export function parseQuery(params, home = DEFAULTS.view) {
  const get = (name) => String(params.get(name) ?? "")
  const flag = (name) => ["1", "true", "on"].includes(get(name))
  const date = (key) => {
    const value = get(key)
    return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().startsWith(value) ? value : ""
  }
  const cursor = Number(get("cursor"))
  return { view: VIEWS.includes(get("view")) ? get("view") : VIEWS.includes(home) ? home : DEFAULTS.view, order: ORDERS.includes(get("order")) ? get("order") : DEFAULTS.order,
    show: SHOWS.includes(get("show")) ? get("show") : DEFAULTS.show, kind: Object.hasOwn(KINDS, get("kind")) ? get("kind") : "", who: Object.hasOwn(WHO, get("who")) ? get("who") : "",
    group: get("group").slice(0, 200), problems: flag("problems"), latest: flag("latest"), tests: flag("tests"),
    from: date("from"), through: date("through"), version: ["current", "earlier"].includes(get("version")) ? get("version") : "",
    asset: SHOT.test(get("asset")) ? get("asset") : "", q: get("q").trim().slice(0, 200),
    cursor: Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0, focus: get("focus").split(",").filter((id) => SHOT.test(id)).slice(0, 4).join(",") }
}

/**
 * The query as its address writes it: only what differs from DEFAULTS (the view from `home`, so
 * Timeline is written when the page opens on Films), in one order, flags as 1.
 */
export function queryString(query, home = DEFAULTS.view) {
  const defaults = { ...DEFAULTS, view: home }
  return Object.keys(DEFAULTS).filter((key) => query[key] !== undefined && query[key] !== defaults[key])
    .map((key) => `${key}=${typeof query[key] === "boolean" ? "1" : encodeURIComponent(query[key])}`).join("&")
}

function inRange(model, query, zone) {
  if (!query.from && !query.through) return model.entries
  const day = dayOf(zone)
  return model.entries.filter((entry) => {
    const key = day(entry.madeAt)
    return (!query.from || key >= query.from) && (!query.through || key <= query.through)
  })
}

/**
 * The model's entries `query` shows, in its order: `hits` (the ids a search found) when it
 * searched. Kind and capture type both apply, even after the last matching item expires.
 */
export function filterModel(model, query, hits, entries = inRange(model, query, "UTC")) {
  return ordered(entries.filter((entry) => FILTERS.every((filter) => filter.keep(entry, query, model, hits))), query)
}

// Each filter, by the facet it counts under.
const FILTERS = [
  { name: "show", keep: (entry, query) => query.show === "all" || (query.show === "views" ? !entry.made : entry.made) },
  { name: "kind", keep: (entry, query) => !query.kind || entry.kind === query.kind },
  { name: "who", keep: (entry, query) => !query.who || entry.who === query.who },
  { name: "group", keep: (entry, query) => !query.group || entry.group === query.group },
  { name: "version", keep: (entry, query) => !query.version || entry.file && entry.earlier === (query.version === "earlier") },
  { name: "asset", keep: (entry, query, model) => !query.asset || entry.file && entry.file === model.byId.get(query.asset)?.file },
  { name: "tests", keep: (entry, query) => query.tests || !entry.test },
  { name: "problems", keep: (entry, query) => !query.problems || entry.problems > 0 },
  { name: "latest", keep: (entry, query) => !query.latest || entry.latest },
  { name: "q", keep: (entry, query, model, hits) => !query.q || Boolean(hits?.has(entry.id)) },
]

/**
 * How many shots each choice of a facet would show with every other filter as it is: { kind: {
 * video: 3, … }, who, task, show: { made, views, all } }, for the chips' counts and the side
 * list's dimmed tasks.
 */
export function facets(model, query, hits, entries = inRange(model, query, "UTC")) {
  const counts = { kind: {}, who: {}, task: {}, show: { made: 0, views: 0, all: 0 } }
  const add = (bucket, key) => { bucket[key] = (bucket[key] ?? 0) + 1 }
  // An entry failing just one filter contributes to that filter's alternatives only.
  for (const entry of entries) {
    let missed
    for (const filter of FILTERS) {
      if (filter.keep(entry, query, model, hits)) continue
      if (missed) {
        missed = "multiple"
        break
      }
      missed = filter.name
    }
    if (!missed || missed === "kind") add(counts.kind, entry.kind)
    if (!missed || missed === "who") add(counts.who, entry.who)
    if (!missed || missed === "group") add(counts.task, entry.group)
    if (!missed || missed === "show") {
      counts.show.all++
      counts.show[entry.made ? "made" : "views"]++
    }
  }
  return counts
}

/**
 * The sections of `entries` (filterModel's) for the query's view: "By task", one per task in the
 * gallery's order of tasks, its shots newest first under a divider per run of a review round
 * (marks: shot id → the round's label, at the first shot of each run shown); the timeline, one per
 * day of when each was made in the reader's time zone `zone` (an IANA name), titled Today,
 * Yesterday or the date as of `now`.
 */
export function sections(model, entries, query, { zone = "UTC", now = Date.now() } = {}) {
  if (query.view === "tasks") {
    const shown = new Set(entries.map((entry) => entry.id))
    return model.groups.flatMap((group) => {
      const runs = group.rounds.map((run) => ({ label: run.label, ids: run.shots.map((shot) => shot.id).filter((id) => shown.has(id)) })).filter((run) => run.ids.length)
      const ids = runs.flatMap((run) => run.ids)
      return ids.length ? [{ key: group.key, group, ids: query.order === "oldest" ? ids.toReversed() : ids, marks: query.order === "oldest" ? {} : Object.fromEntries(runs.map((run) => [run.ids[0], run.label])) }] : []
    })
  }
  if (query.view === "films") return filmSections(model, entries, query)
  if (query.view === "assets") return assetSections(entries)
  const day = dayOf(zone)
  const title = new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", day: "numeric", month: "short", year: "numeric" })
  const today = day(now)
  const yesterday = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10)
  const days = Map.groupBy(entries, (entry) => day(entry.madeAt))
  return [...days].map(([key, list]) => ({ key: `day-${key}`, title: key === today ? "Today" : key === yesterday ? "Yesterday" : title.format(list[0].madeAt), ids: list.map((entry) => entry.id), marks: {} }))
}

/**
 * What each shot is to a film, from the shots (galleryData's, newest made first) and the films
 * (galleryData's: { plan, board, choices } per plan). Resolves { byId: id → { film, number,
 * purpose, selection }, list: the films, the latest made first }. `purpose` is what a video was made
 * for: "final" (a compose's cut), "test" (a trial cut) or "draft" (a storyboard's stills), none for a
 * take. `selection` is a take's alone: "chosen" (the plan's choices name it, or, for a shot with no
 * choice, the project holds it) or "rejected" (another take of a shot was chosen after it was made,
 * or a take from the same request is the one in the project); a take made after the choice is
 * neither. A purpose never becomes a selection, so a test cut is never an ordinary take. A cut's
 * film is its clips' takes' film.
 */
export function filmStatus(shots, films) {
  const plans = new Map(films.map((film) => [film.plan, film]))
  const filmOf = (shot) => typeof shot.plan?.plan === "string" && shot.plan.plan.trim() ? shot.plan.plan.trim() : undefined
  const byFile = new Map(shots.filter((shot) => shot.kind === "video" && filmOf(shot) && typeof shot.file === "string").map((shot) => [shot.file, filmOf(shot)]))
  const status = new Map(shots.map((shot) => {
    const purpose = ["final", "test", "draft"].includes(shot.purpose) ? shot.purpose : typeof shot.storyboard === "string" ? "draft" : isTest(shot) ? "test" : undefined
    const cut = Array.isArray(shot.clips) ? shot.clips.map((clip) => byFile.get(clip?.file)).find(Boolean) : undefined
    const film = filmOf(shot) ?? (typeof shot.storyboard === "string" ? shot.storyboard.trim() : undefined) ?? cut
    const number = Number.isSafeInteger(shot.plan?.number) ? shot.plan.number : undefined
    return [shot.id, film ? { film, ...(number && !purpose ? { number } : {}), ...(purpose ? { purpose } : {}) } : purpose ? { purpose } : {}]
  }))
  const takes = shots.filter((shot) => shot.kind === "video" && status.get(shot.id).film && !status.get(shot.id).purpose)
  const present = new Set(shots.map((shot) => shot.id))
  // File placement alone should never settle a take still under review.
  const eligible = (shot) => !shot.continuity ? !shot.job : shot.continuity.checked === "checked"
    && !shot.continuity.findings.some((item) => item.status === "open" && item.severity === "major")
  const inProject = new Set(takes.filter((shot) => shot.use?.state === "in-project" && eligible(shot)))
  const chosenRequests = new Set([...inProject].map((shot) => shot.request))
  takes.forEach((shot) => {
    const own = status.get(shot.id)
    const choice = own.number ? plans.get(own.film)?.choices?.shots?.[own.number] : undefined
    if (choice && present.has(choice.id)) {
      if (choice.id === shot.id && (!choice.auto || eligible(shot))) own.selection = "chosen"
      else if (!choice.auto && madeAt(shot) <= choice.at) own.selection = "rejected"
      return
    }
    if (inProject.has(shot)) own.selection = "chosen"
    else if (shot.request && chosenRequests.has(shot.request)) own.selection = "rejected"
  })
  // Each film: its storyboard's, and any plan only its takes name, the latest made first.
  const latest = new Map()
  shots.forEach((shot) => { const film = status.get(shot.id).film; if (film && !latest.has(film)) latest.set(film, madeAt(shot)) })
  const list = [...new Set([...films.map((film) => film.plan), ...latest.keys()])].map((plan) => ({ plan, board: plans.get(plan)?.board, draft: plans.get(plan)?.draft, latest: Math.max(latest.get(plan) ?? 0, plans.get(plan)?.board?.updated ?? 0) }))
    .toSorted((a, b) => b.latest - a.latest)
  return { byId: status, list }
}

// The Films view: per film, the latest made first, its final cuts, a row per shot in its
// storyboard's order (the chosen take first, then the newest, the rejected last), the takes of no
// shot on its storyboard, its trial cuts, and its storyboard's stills (collapsed); then whatever
// was made for no film. A section says filmHead where its film's sections begin.
function filmSections(model, entries, query = {}) {
  // A search or filter narrows what is shown, so a shot with no take is no answer to it.
  const narrowed = Boolean(query.show === "views" || query.q || query.kind || query.who || query.problems || query.group || query.from || query.through || query.asset || query.version || query.latest)
  const byFilm = Map.groupBy(entries, (entry) => entry.film ?? "")
  const rank = { chosen: 0, take: 1, rejected: 2 }
  // entries are in the query's order already.
  const ids = (list) => list.map((entry) => entry.id)
  // Every film shot with a take in the model, whatever the filters show.
  const made = new Set(model.entries.filter((entry) => entry.film && entry.number && !entry.purpose).map((entry) => `${entry.film}\n${entry.number}`))
  const films = model.films.flatMap((film, index) => {
    const own = byFilm.get(film.plan) ?? []
    const numbers = film.board ? film.board.shots.map((shot) => shot.number) : [...new Set(own.filter((entry) => entry.number && !entry.purpose).map((entry) => entry.number))].sort((a, b) => a - b)
    const takes = own.filter((entry) => !entry.purpose)
    const key = `film-${index}`
    const list = [
      { key: `${key}-final`, title: "Final cuts", ids: ids(own.filter((entry) => entry.purpose === "final")) },
      ...numbers.map((number) => ({ key: `${key}-shot-${number}`, title: `Shot ${number}`, number, beat: film.board?.shots.find((shot) => shot.number === number)?.beat,
        ids: ids(takes.filter((entry) => entry.number === number).toSorted((a, b) => rank[a.selection ?? "take"] - rank[b.selection ?? "take"])),
        // A storyboard's shot with no take at all yet keeps its row, empty: "not made yet".
        ...film.board && !narrowed && !made.has(`${film.plan}\n${number}`) ? { empty: true } : {} })),
      { key: `${key}-unplaced`, title: "Unplaced takes", ids: ids(takes.filter((entry) => !numbers.includes(entry.number))) },
      { key: `${key}-test`, title: "Test cuts", ids: ids(own.filter((entry) => entry.purpose === "test")) },
      { key: `${key}-draft`, title: "Storyboard drafts", collapsed: true, ids: ids(own.filter((entry) => entry.purpose === "draft")) },
    ].filter((section) => section.ids.length || section.empty)
    return list.map((section, at) => ({ ...section, film, marks: {}, ...(at === 0 ? { filmHead: true } : {}) }))
  })
  const other = byFilm.get("") ?? []
  return [...films, ...other.length ? [{ key: "film-other", title: "Other", filmHead: true, film: { plan: "" }, ids: ids(other), marks: {} }] : []]
}

// The Assets view: the images and renders made, each file's current version (its newest) first,
// newest first, and every earlier version of a file collapsed under "Earlier versions".
function assetSections(entries) {
  const own = entries.filter((entry) => entry.made && entry.kind !== "video")
  const inOrder = (kind) => own.filter((entry) => !entry.earlier && entry.kind === kind).map((entry) => entry.id)
  return [
    { key: "assets-images", title: "Images", ids: inOrder("image"), marks: {} },
    { key: "assets-renders", title: "Renders", ids: inOrder("render"), marks: {} },
    { key: "assets-earlier", title: "Earlier versions", collapsed: own.some((entry) => !entry.earlier), ids: own.filter((entry) => entry.earlier).map((entry) => entry.id), marks: {} },
  ].filter((section) => section.ids.length)
}

/**
 * The stills each film's storyboard keeps in its folder (src/storyboard.js stillsFolder): its cast's
 * reference stills and its shots' first and last frames, as project-relative paths with what each
 * is. Films with none are left out.
 */
export function storyboardStills(model) {
  const file = (value) => typeof value === "string" && value.trim() ? value : undefined
  return model.films.filter((film) => film.board).map((film) => ({ plan: film.plan,
    cast: (Array.isArray(film.board.cast) ? film.board.cast : []).filter((member) => file(member?.still)).map((member) => ({ label: String(member.name ?? ""), file: member.still })),
    frames: film.board.shots.flatMap((shot) => ["start", "end"].filter((which) => file(shot.frames?.[which])).map((which) => ({ label: `Shot ${shot.number} ${which === "start" ? "first" : "last"} frame`, file: shot.frames[which] }))) }))
    .filter((film) => film.cast.length || film.frames.length)
}

/**
 * The takes of the film shot `id` is a take of, for the theater: its film and number, its selection,
 * and the shot's takes in the Films view's order (the chosen first, then the newest, the rejected
 * last). Undefined for anything that is not a take of a numbered shot.
 */
export function takesOf(model, id) {
  const entry = model.byId.get(id)
  if (!entry?.film || !entry.number || entry.purpose) return undefined
  const rank = { chosen: 0, take: 1, rejected: 2 }
  const takes = model.entries.filter((other) => other.film === entry.film && other.number === entry.number && !other.purpose)
    .toSorted((a, b) => rank[a.selection ?? "take"] - rank[b.selection ?? "take"])
  return { plan: entry.film, number: entry.number, ...(entry.selection ? { selection: entry.selection } : {}), takes: takes.map((take) => take.id) }
}

/**
 * One page of the list `query` asks for: its sections cut to the shots from query.cursor on, up
 * to PAGE of them (each section says whether it begins on this page: `first`), the cursor of the
 * next page or null, how many shots the query shows of the model's, the facets, and the query
 * itself as its address writes it. A first page asked to focus a shot reaches to it; a shot the
 * filters hide is shown under no filter at all (the view and order kept), which the answer's query
 * then says. `hits` is a search's ids for query.q.
 */
export function listPage(model, asked, { hits, zone, now, size = PAGE } = {}) {
  // focus may name up to four shots (a compare's two): the page reaches the farthest of them.
  const focused = String(asked.focus ?? "").split(",").filter((id) => model.byId.has(id))
  const range = inRange(model, asked, zone ?? "UTC")
  const matches = filterModel(model, asked, hits, range)
  const hidden = focused.some((id) => !matches.some((entry) => entry.id === id))
  const query = hidden ? { ...DEFAULTS, view: asked.view, order: asked.order, show: "all", tests: true, cursor: 0, focus: asked.focus } : asked
  const entries = hidden ? filterModel(model, query, hits) : matches
  const all = sections(model, entries, query, { zone, now })
  const order = all.flatMap((section) => section.ids)
  const focus = focused[0] ?? ""
  const start = focus ? 0 : query.cursor || 0
  const end = Math.min(order.length, Math.max(start + size, ...focused.map((id) => order.indexOf(id) + 1 + AFTER_FOCUS)))
  const page = all.reduce((state, section) => {
    const from = Math.max(start - state.at, 0)
    const to = Math.min(end - state.at, section.ids.length)
    // An empty row (a shot not made yet) is drawn on the page its place falls on.
    if (from < to || (section.empty && state.at >= start && (state.at < end || end === order.length))) state.list.push({ ...section, ids: section.ids.slice(from, to), first: from === 0 })
    state.at += section.ids.length
    return state
  }, { at: 0, list: [] }).list
  return { sections: page, ids: order.slice(start, end), cursor: start, next: end < order.length ? end : null, shown: order.length, total: model.entries.length,
    focus, focused, counts: facets(model, query, hits, hidden ? model.entries : range), query: queryString(query, model.home),
    ...query.view === "assets" && start === 0 && !query.q && !query.from && !query.through && !query.asset && !query.version && !query.who && !query.group && !query.problems && !query.latest && query.show !== "views" && ["", "image"].includes(query.kind) ? { stills: storyboardStills(model) } : {} }
}

/**
 * The page's rule for which answers it takes (its script runs this function's source): a query's
 * /list answer only while it is the latest query asked (begin aborts the one before, and its
 * generation outdates it), and a page of cards or of more list only for the generation and
 * revision of the list on the page, from that same revision of the gallery's data. A list answer
 * of a new revision drops the cards kept from the old one. `revision` is the page's first.
 */
export function requestGate(revision) {
  const state = { generation: 0, revision, controller: new AbortController(), cards: new Map() }
  return {
    get revision() { return state.revision },
    get generation() { return state.generation },
    begin() {
      state.controller.abort()
      state.controller = new AbortController()
      state.generation += 1
      return { generation: state.generation, revision: state.revision, signal: state.controller.signal }
    },
    ticket: () => ({ generation: state.generation, revision: state.revision, signal: state.controller.signal }),
    accept(ticket, answer) {
      if (ticket.generation !== state.generation) return false
      if (answer.revision !== state.revision) state.cards.clear()
      state.revision = answer.revision
      return true
    },
    fits: (ticket, revision) => ticket.generation === state.generation && ticket.revision === state.revision && revision === state.revision,
    keep(id, card) {
      state.cards.delete(id)
      state.cards.set(id, card)
      if (state.cards.size > 144) state.cards.delete(state.cards.keys().next().value)
    },
    card: (id) => state.cards.get(id),
  }
}

/**
 * What the page's poll of /data (`data`: { etag, ids }) tells the reader (its script runs this
 * function's source): how many shots are newer than the newest it drew (`newest`, ms), and the
 * pill's words: "N new shots — refresh", or "Updated — refresh" when only what is drawn changed
 * (a status, a check, a choice: a revision other than the page's `revision`); none while current.
 */
export function freshness(data, newest, revision) {
  const fresh = data.ids.filter((id) => Number(id.split("-")[1]) > newest).length
  if (fresh) return { fresh, text: fresh + (fresh === 1 ? " new shot" : " new shots") + " \u2014 refresh" }
  return { fresh: 0, text: data.etag !== revision ? "Updated \u2014 refresh" : "" }
}

/** When a shot was made (asked for), else when it was recorded. */
export function madeAt(shot) {
  return Number.isFinite(shot.madeAt) ? shot.madeAt : shot.at
}

export function kindOf(shot) {
  if (shot.kind === "render") return "render"
  if (shot.kind === "image" || shot.kind === "video") return shot.kind
  return shot.source === "godot" || shot.godot ? "godot" : "app"
}

export function whoOf(shot) {
  if (shot.role === "coder" || shot.role === "reviewer") return shot.role
  if (shot.source === "review") return "reviewer"
  if (shot.source === "services") return "you"
  return shot.agent && shot.agent === shot.task?.agent ? "coder" : "main"
}

// A trial cut: recorded as one, or, in a record from before purposes, a video saved as test-*.
export function isTest(shot) {
  return shot.purpose === "test" || (!shot.purpose && shot.kind === "video" && /^test[-_.]/i.test(path.basename(String(shot.file ?? ""))))
}

/**
 * What else is wrong with a shot, the most certain first: [kind, text] for each exception, console
 * error and failed request the page reported, its warning, each miss of an image check (its ✗ lines),
 * and what the describer listed besides the answer (app-shot.js asks for "Other problems" and, for
 * a scene, its physical plausibility).
 */
export function problemsOf(shot) {
  const list = (value) => Array.isArray(value) ? value.map(String) : []
  return [
    ...list(shot.pageErrors).map((text) => ["exception", text]),
    ...list(shot.consoleErrors).map((text) => ["console", text]),
    ...list(shot.failedRequests).map((text) => ["request", text]),
    ...typeof shot.warning === "string" && shot.warning ? [["warning", shot.warning]] : [],
    ...(shot.checks ?? []).filter((check) => check.verdict !== "matches").flatMap((check) => {
      const misses = String(check.text ?? "").split("\n").filter((line) => line.trim().startsWith("✗")).map((line) => ["check", line.trim().replace(/^✗\s*/, "")])
      return misses.length ? misses : [["check", `${check.verdict}: ${check.expect}`]]
    }),
    ...described(shot.description),
  ]
}

function described(description) {
  return String(description ?? "").split("\n").reduce((state, line) => {
    const heading = /^[#*_\s]*(other problems|physical)[^:\n]*:[*_\s]*(.*)$/i.exec(line)
    const item = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/.exec(line)
    if (heading) {
      const kind = heading[1].toLowerCase() === "physical" ? "physical" : "seen"
      const rest = heading[2].trim()
      if (rest && !NOTHING.test(rest)) state.items.push([kind, rest])
      return { kind, items: state.items }
    }
    if (state.kind && item && !NOTHING.test(item[1])) state.items.push([state.kind, item[1]])
    if (state.kind && !item && line.trim()) return { kind: undefined, items: state.items }
    return state
  }, { kind: undefined, items: [] }).items
}

// The newest shot of each view in a task (its group's shots are newest first): what "latest per view" keeps.
export function latestPerView(group) {
  return new Set([...Map.groupBy(group.shots, viewOf).values()].map((shots) => shots[0].id))
}

// Which view a shot shows: a model's file, or a page's path and query (a review checkout serves
// the same page at another port), within its project. Anonymous media have no file identity.
export function viewOf(shot) {
  const kind = kindOf(shot)
  if (kind === "render") return `render ${shot.model?.file ?? shot.title ?? ""}`
  if (kind === "image" || kind === "video") return `${kind} ${shot.file || shot.id}`
  return `${kind} ${shot.project ?? ""} ${placeOf(shot)}`
}

export function placeOf(shot) {
  const address = String(shot.requested ?? shot.url ?? "")
  const url = URL.canParse(address) ? new URL(address) : undefined
  return url ? `${url.pathname}${url.search}` : address
}

/** Whether `zone` names a time zone this runtime knows (else the gallery groups days in UTC). */
export function knownZone(zone) {
  if (typeof zone !== "string" || !zone || zone.length > 64) return false
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone })
    return true
  } catch {
    return false
  }
}

// A time's day in `zone` as YYYY-MM-DD.
function dayOf(zone) {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" })
  return (at) => format.format(new Date(at))
}

function ordered(entries, query) {
  return query.order === "oldest" ? entries.toReversed() : entries
}
