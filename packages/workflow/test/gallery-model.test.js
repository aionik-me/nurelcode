import { test } from "node:test"
import assert from "node:assert/strict"
import { DEFAULTS, PAGE, facets, freshness, filterModel, galleryModel, listPage, madeAt, parseQuery, queryString, requestGate, sections, storyboardStills, takesOf } from "../src/gallery-model.js"
import { groupShots } from "../src/screenshots.js"

// Shots as galleryData gives them (newest made first), grouped as it groups them.
function data(shots) {
  const ordered = shots.toSorted((a, b) => madeAt(b) - madeAt(a) || b.at - a.at)
  return { shots: ordered, groups: groupShots(ordered), reviews: {} }
}

const id = (n) => `view-${1793500000000 + n}-${String(n).padStart(8, "0")}`
const task = { id: `task-${"a".repeat(32)}`, title: "Chase", agent: "coder-a" }

test("a query in an address keeps what the gallery knows, ignores the rest, and writes back only what differs from the defaults", () => {
  const query = parseQuery(new URLSearchParams("view=tasks&order=sideways&show=all&kind=video&who=nobody&problems=1&tests=true&latest=no&q=%20car%20&cursor=-4&focus=../etc"))
  assert.deepEqual(query, { ...DEFAULTS, view: "tasks", show: "all", kind: "video", problems: true, tests: true, q: "car", cursor: 0, focus: "" })
  assert.equal(queryString(query), "view=tasks&kind=video&problems=1&tests=1&q=car")
  assert.equal(queryString(parseQuery(new URLSearchParams(""))), "", "defaults are never written")
  assert.equal(queryString(parseQuery(new URLSearchParams("group=a%26b"))), "group=a%26b")
})

test("mixed projects show agent captures with outputs by default, trial cuts on request and counts per filter", () => {
  const shots = [
    { id: id(1), at: 1793500000001, kind: "video", agent: "coder-a", task, file: "takes/a.mp4", recorded: true },
    { id: id(2), at: 1793500000002, kind: "video", agent: "nurel", file: "videos/test-cut.mp4", recorded: true },
    { id: id(3), at: 1793500000003, kind: "image", agent: "nurel", recorded: true, pageErrors: ["boom"] },
    { id: id(4), at: 1793500000004, source: "agent", agent: "nurel", url: "http://localhost/", recorded: true },
  ]
  const model = galleryModel(data(shots))
  assert.deepEqual([model.made, model.views, model.tests], [3, 1, 1])
  const ids = (query) => filterModel(model, { ...DEFAULTS, ...query }).map((entry) => entry.id)
  assert.deepEqual(ids({}), [id(4), id(3), id(1)], "captures and outputs, no trial cut")
  assert.deepEqual(ids({ show: "made" }), [id(3), id(1)])
  assert.deepEqual(ids({ show: "made", kind: "app" }), [])
  assert.equal(queryString(parseQuery(new URLSearchParams("show=made"))), "show=made")
  assert.equal(filterModel(galleryModel(data([shots[3]])), { ...DEFAULTS, show: "made" }).length, 0)
  assert.deepEqual(ids({ show: "all", tests: true }), [id(4), id(3), id(2), id(1)])
  assert.deepEqual(ids({ show: "views" }), [id(4)])
  assert.deepEqual(ids({ kind: "app" }), [id(4)], "a kind chosen shows that kind, views too")
  assert.deepEqual(ids({ order: "oldest" }), [id(1), id(3), id(4)])
  assert.deepEqual(ids({ problems: true }), [id(3)])
  assert.deepEqual(ids({ who: "coder" }), [id(1)])
  assert.deepEqual(ids({ group: task.id }), [id(1)])
  assert.deepEqual(filterModel(model, { ...DEFAULTS, q: "x" }, new Set([id(1)])).map((entry) => entry.id), [id(1)], "a search keeps its hits")
  const counts = facets(model, { ...DEFAULTS, kind: "video" })
  assert.deepEqual(counts.kind, { app: 1, image: 1, video: 1 }, "each kind counted as if it were chosen (a kind chosen shows views too)")
  assert.deepEqual(counts.show, { made: 1, views: 0, all: 1 }, "the trial cut stays hidden")
  assert.deepEqual(counts.task, { [task.id]: 1 })
})

test("a record without madeAt is placed by when it was recorded", () => {
  const model = galleryModel(data([
    { id: id(1), at: 1793500005000, kind: "image", madeAt: 1793500000000 },
    { id: id(2), at: 1793500003000, kind: "image" },
  ]))
  assert.deepEqual(model.entries.map((entry) => [entry.id, entry.madeAt]), [[id(2), 1793500003000], [id(1), 1793500000000]])
})

test("the timeline's days split at midnight in the reader's zone, titled Today, Yesterday or the date", () => {
  // 22:30 and 23:30 UTC on 14 November, 00:30 UTC on 15 November; Tokyo is 9 hours ahead.
  const at = (text) => Date.parse(text)
  const shots = [at("2026-11-14T22:30:00Z"), at("2026-11-14T23:30:00Z"), at("2026-11-15T00:30:00Z"), at("2026-11-10T12:00:00Z")]
    .map((time, n) => ({ id: `view-${time}-${String(n).padStart(8, "0")}`, at: time, kind: "image" }))
  const model = galleryModel(data(shots))
  const days = (zone) => sections(model, filterModel(model, DEFAULTS), DEFAULTS, { zone, now: at("2026-11-15T12:00:00Z") }).map((section) => [section.key, section.title, section.ids.length])
  assert.deepEqual(days("UTC"), [["day-2026-11-15", "Today", 1], ["day-2026-11-14", "Yesterday", 2], ["day-2026-11-10", "Tue, 10 Nov 2026", 1]])
  assert.deepEqual(days("Asia/Tokyo"), [["day-2026-11-15", "Today", 3], ["day-2026-11-10", "Tue, 10 Nov 2026", 1]], "all three fall on the 15th in Tokyo")
  assert.deepEqual(days("America/Los_Angeles"), [["day-2026-11-14", "Yesterday", 3], ["day-2026-11-10", "Tue, 10 Nov 2026", 1]])
})

test("a page of the list cuts its sections at the cursor, and a focused shot past the first page extends it", () => {
  const shots = Array.from({ length: PAGE * 2 + 5 }, (_, n) => ({ id: id(n), at: 1793500000000 + n, kind: "image" }))
  const model = galleryModel(data(shots))
  const first = listPage(model, DEFAULTS)
  assert.deepEqual([first.ids.length, first.next, first.sections.length, first.sections[0].first], [PAGE, PAGE, 1, true])
  const second = listPage(model, { ...DEFAULTS, cursor: PAGE })
  assert.deepEqual([second.ids[0], second.next, second.sections[0].first], [id(PAGE * 2 + 4 - PAGE), PAGE * 2, false])
  const focused = listPage(model, { ...DEFAULTS, focus: id(0) })
  assert.deepEqual([focused.focus, focused.ids.at(-1), focused.next], [id(0), id(0), null], "the oldest shot, last of all, is placed")
  assert.equal(listPage(model, { ...DEFAULTS, focus: id(9999) }).focus, "", "a shot the gallery does not have is no focus")
})

test("the page takes a list answer only for its latest query: a late answer for filter A after filter B is dropped, counts and address with it", () => {
  const gate = requestGate('"r1"')
  const a = gate.begin()
  const b = gate.begin()
  assert.equal(a.signal.aborted, true, "asking for B aborts A")
  assert.equal(b.signal.aborted, false)
  assert.equal(gate.accept(b, { revision: '"r1"' }), true, "B's answer is drawn")
  assert.equal(gate.accept(a, { revision: '"r1"' }), false, "A's late answer is not, nor its counts or its history entry")
  assert.equal(gate.generation, 2)
  // Even when A's answer arrives first, B asked later: A's answer is still outdated.
  const c = gate.begin()
  const d = gate.begin()
  assert.equal(gate.accept(c, { revision: '"r1"' }), false)
  assert.equal(gate.accept(d, { revision: '"r1"' }), true)
})

test("cards and more pages are taken only for the list and revision on the page: a data revision arriving during hydration drops them and the cards kept from before", () => {
  const gate = requestGate('"r1"')
  const list = gate.begin()
  assert.equal(gate.accept(list, { revision: '"r1"' }), true)
  gate.keep("view-1-00000001", "card drawn at r1")
  const hydrating = gate.ticket()
  assert.equal(gate.fits(hydrating, '"r1"'), true, "cards of the page's revision fill it")
  // The data changed while cards were on their way: they come back drawn from r2.
  assert.equal(gate.fits(hydrating, '"r2"'), false, "cards of another revision are not put in the list of r1")
  assert.equal(gate.card("view-1-00000001"), "card drawn at r1", "until a list of the new revision arrives")
  const refreshed = gate.begin()
  assert.equal(hydrating.signal.aborted, true, "a new query aborts the hydration of the old list")
  assert.equal(gate.fits(hydrating, '"r1"'), false, "and its late cards are not reinserted")
  assert.equal(gate.accept(refreshed, { revision: '"r2"' }), true)
  assert.equal(gate.revision, '"r2"')
  assert.equal(gate.card("view-1-00000001"), undefined, "cards kept from r1 are dropped")
  assert.equal(gate.fits(gate.ticket(), '"r2"'), true)
})

test("the gate's source runs on its own, as the page embeds it", () => {
  const gate = new Function(`return (${requestGate.toString()})`)()('"r"')
  assert.equal(gate.accept(gate.begin(), { revision: '"r"' }), true)
})

test("a poll whose revision changed with no newer shot offers an update, not silence", () => {
  const ids = ["view-2000-00000002", "view-1000-00000001"]
  assert.deepEqual(freshness({ etag: '"r1"', ids }, 2000, '"r1"'), { fresh: 0, text: "" }, "nothing changed")
  assert.deepEqual(freshness({ etag: '"r2"', ids }, 2000, '"r1"'), { fresh: 0, text: "Updated — refresh" }, "a status changed under the same shots")
  assert.deepEqual(freshness({ etag: '"r2"', ids: ["view-3000-00000003", ...ids] }, 2000, '"r1"'), { fresh: 1, text: "1 new shot — refresh" })
  const embedded = new Function(`return (${freshness.toString()})`)()
  assert.equal(embedded({ etag: '"r2"', ids }, 2000, '"r1"').text, "Updated — refresh", "as the page runs it")
})

test("a focus of two shots reaches the farther, and one hidden by the filters clears them", () => {
  const shots = Array.from({ length: 200 }, (_, n) => ({ id: id(n), at: 1793500000000 + n, kind: "image" }))
  const model = galleryModel(data(shots))
  const page = listPage(model, { ...DEFAULTS, focus: `${id(100)},${id(0)}` })
  assert.deepEqual([page.focus, page.focused, page.ids.includes(id(100)), page.ids.at(-1)], [id(100), [id(100), id(0)], true, id(0)])
  assert.equal(parseQuery(new URLSearchParams(`focus=${id(1)},nope,${id(2)}`)).focus, `${id(1)},${id(2)}`)
})

test("films: shot rows in storyboard order, the chosen take first and the takes it was chosen over rejected, the in-project fallback, final cuts on top, tests hidden, drafts collapsed, unplaced and other", () => {
  const board = { version: 1, plan: "Harbor", cast: [], shots: [{ number: 2, beat: "The jump" }, { number: 1, beat: "The start" }, { number: 3, beat: "The end" }], updated: 1 }
  const take = (n, fields) => ({ id: id(n), at: 1793500000000 + n, madeAt: 1793500000000 + n, kind: "video", recorded: true, file: `takes/t${n}.mp4`, ...fields })
  const shots = [
    take(1, { plan: { plan: "Harbor", number: 1 }, request: "r1", take: "A" }),
    take(2, { plan: { plan: "Harbor", number: 1 }, request: "r1", take: "B" }),
    // Made after the choice: neither chosen nor rejected.
    take(9, { plan: { plan: "Harbor", number: 1 } }),
    // No choice for shot 2: the take in the project is chosen, its sibling from the same request rejected.
    take(3, { plan: { plan: "Harbor", number: 2 }, request: "r2", use: { state: "in-project", files: ["site/b.mp4"] } }),
    take(4, { plan: { plan: "Harbor", number: 2 }, request: "r2" }),
    // No number, or a number the storyboard does not have: unplaced. No batch and no madeAt either.
    { id: id(5), at: 1793500000005, kind: "video", recorded: true, plan: { plan: "Harbor" } },
    take(6, { plan: { plan: "Harbor", number: 7 } }),
    // A test cut the choices name anyway stays a test cut; a final cut joins its clips' film.
    take(7, { plan: { plan: "Harbor", number: 3 }, purpose: "test" }),
    take(8, { purpose: "final", clips: [{ file: "takes/t2.mp4" }], file: "site/film.mp4" }),
    { id: id(10), at: 1793500000010, kind: "image", recorded: true, storyboard: "Harbor", title: "Storyboard: Harbor" },
    // Made for no film, without batch or madeAt.
    { id: id(11), at: 1793500000011, kind: "video", recorded: true, file: "loose.mp4" },
  ]
  const choices = { version: 1, plan: "Harbor", shots: { 1: { id: id(2), at: 1793500000005 }, 3: { id: id(7), at: 1793500000020 } } }
  const model = galleryModel({ ...data(shots), films: [{ plan: "Harbor", board, choices }] })
  const status = (n) => { const entry = model.byId.get(id(n)); return [entry.film, entry.number, entry.purpose, entry.selection] }
  assert.deepEqual(status(2), ["Harbor", 1, undefined, "chosen"])
  assert.deepEqual(status(1), ["Harbor", 1, undefined, "rejected"])
  assert.deepEqual(status(9), ["Harbor", 1, undefined, undefined], "a take made after the choice is not rejected")
  assert.deepEqual([status(3)[3], status(4)[3]], ["chosen", "rejected"], "in the project, without a choice")
  assert.deepEqual(status(7), ["Harbor", undefined, "test", undefined], "a purpose never becomes a selection")
  assert.deepEqual(status(8), ["Harbor", undefined, "final", undefined])
  assert.deepEqual(status(10), ["Harbor", undefined, "draft", undefined])
  assert.deepEqual(status(11), [undefined, undefined, undefined, undefined])
  const list = (query) => listPage(model, { ...DEFAULTS, view: "films", ...query }).sections.map((section) => [section.title, section.ids.map((shot) => shots.findIndex((item) => item.id === shot) + 1)])
  assert.deepEqual(list({}), [["Final cuts", [9]], ["Shot 2", [4, 5]], ["Shot 1", [2, 3, 1]], ["Shot 3", []], ["Unplaced takes", [7, 6]], ["Storyboard drafts", [10]], ["Other", [11]]],
    "final cuts first, storyboard order, the chosen take first, test cuts hidden, shot 3 (only a test cut) not made yet")
  assert.deepEqual(list({ tests: true }).map((row) => row[0]), ["Final cuts", "Shot 2", "Shot 1", "Shot 3", "Unplaced takes", "Test cuts", "Storyboard drafts", "Other"])
  const page = listPage(model, { ...DEFAULTS, view: "films" })
  assert.equal(page.sections.find((section) => section.title === "Shot 3").empty, true)
  assert.deepEqual(page.sections.map((section) => Boolean(section.filmHead)), [true, false, false, false, false, false, true], "a header where each film begins")
  assert.equal(page.sections.find((section) => section.title === "Storyboard drafts").collapsed, true)
  assert.equal(parseQuery(new URLSearchParams("view=films")).view, "films")
})

test("a project opens on Films once a storyboard's shot has a take, else on the timeline; a view in the address always wins and Timeline is then written", () => {
  const board = { version: 1, plan: "Harbor", cast: [], shots: [{ number: 1, beat: "The pier" }, { number: 2, beat: "The boat" }], updated: 1 }
  const take = { id: id(1), at: 1793500000001, kind: "video", recorded: true, plan: { plan: "Harbor", number: 1 } }
  const still = { id: id(2), at: 1793500000002, kind: "image", recorded: true }
  assert.equal(galleryModel({ ...data([take, still]), films: [{ plan: "Harbor", board, choices: { shots: {} } }] }).home, "films")
  assert.equal(galleryModel({ ...data([still]), films: [{ plan: "Harbor", board, choices: { shots: {} } }] }).home, "timeline", "a storyboard with no take yet")
  assert.equal(galleryModel({ ...data([take, still]), films: [] }).home, "timeline", "takes of a plan with no storyboard")
  assert.equal(galleryModel({ ...data([{ ...take, purpose: "test" }]), films: [{ plan: "Harbor", board, choices: { shots: {} } }] }).home, "timeline", "a test cut is not a take")
  assert.equal(parseQuery(new URLSearchParams(""), "films").view, "films")
  assert.equal(parseQuery(new URLSearchParams("view=timeline"), "films").view, "timeline", "the address wins")
  assert.equal(parseQuery(new URLSearchParams("view=assets"), "films").view, "assets")
  assert.equal(queryString({ ...DEFAULTS, view: "timeline" }, "films"), "view=timeline")
  assert.equal(queryString({ ...DEFAULTS, view: "films" }, "films"), "")
  const model = galleryModel({ ...data([take, still]), films: [{ plan: "Harbor", board, choices: { shots: {} } }] })
  assert.equal(listPage(model, parseQuery(new URLSearchParams(""), model.home)).query, "")
  assert.equal(listPage(model, parseQuery(new URLSearchParams("view=timeline"), model.home)).query, "view=timeline")
})

test("a storyboard shot with no take yet keeps an empty row, on the page its place falls on, and none once a filter narrows the list", () => {
  const board = { version: 1, plan: "Harbor", cast: [], shots: [1, 2, 3].map((number) => ({ number, beat: `Beat ${number}` })), updated: 1 }
  const takes = Array.from({ length: 5 }, (_, n) => ({ id: id(n), at: 1793500000000 + n, kind: "video", recorded: true, plan: { plan: "Harbor", number: n < 3 ? 1 : 3 } }))
  const model = galleryModel({ ...data(takes), films: [{ plan: "Harbor", board, choices: { shots: {} } }] })
  const rows = (page) => page.sections.map((section) => [section.title, section.ids.length, Boolean(section.empty)])
  assert.deepEqual(rows(listPage(model, { ...DEFAULTS, view: "films" })), [["Shot 1", 3, false], ["Shot 2", 0, true], ["Shot 3", 2, false]])
  // Pages of two: shot 2's empty row lands once, on the page after shot 1's takes.
  const first = listPage(model, { ...DEFAULTS, view: "films" }, { size: 2 })
  const second = listPage(model, { ...DEFAULTS, view: "films", cursor: first.next }, { size: 2 })
  const third = listPage(model, { ...DEFAULTS, view: "films", cursor: second.next }, { size: 2 })
  assert.deepEqual([rows(first), rows(second), rows(third)], [[["Shot 1", 2, false]], [["Shot 1", 1, false], ["Shot 2", 0, true], ["Shot 3", 1, false]], [["Shot 3", 1, false]]])
  for (const narrow of [{ kind: "image" }, { q: "pier" }, { who: "user" }, { problems: true }, { group: "task-x" }]) {
    assert.ok(!listPage(model, { ...DEFAULTS, view: "films", ...narrow }).sections.some((section) => section.empty), `no "not made yet" row under ${JSON.stringify(narrow)}`)
  }
  assert.ok(listPage(model, { ...DEFAULTS, view: "films", order: "oldest" }).sections.some((section) => section.empty), "an order narrows nothing")
})

test("the theater's takes of a shot: its film and number, its selection, the chosen first; nothing for a cut or a loose video", () => {
  const board = { version: 1, plan: "Harbor", cast: [], shots: [{ number: 1 }], updated: 1 }
  const shots = [1, 2, 3].map((n) => ({ id: id(n), at: 1793500000000 + n, madeAt: 1793500000000 + n, kind: "video", recorded: true, plan: { plan: "Harbor", number: 1 } }))
  shots.push({ id: id(4), at: 1793500000004, kind: "video", recorded: true, purpose: "final", file: "film.mp4" }, { id: id(5), at: 1793500000005, kind: "video", recorded: true })
  const model = galleryModel({ ...data(shots), films: [{ plan: "Harbor", board, choices: { shots: { 1: { id: id(1), at: 1793500000002.5 } } } }] })
  assert.deepEqual(takesOf(model, id(2)), { plan: "Harbor", number: 1, selection: "rejected", takes: [id(1), id(3), id(2)] })
  assert.deepEqual(takesOf(model, id(1)).selection, "chosen")
  assert.equal(takesOf(model, id(4)), undefined)
  assert.equal(takesOf(model, id(5)), undefined)
  assert.equal(takesOf(model, "view-1-nope"), undefined)
})

test("the Assets view: images and renders, each file's current version first and its earlier versions collapsed, and the storyboards' stills on the first page", () => {
  const shot = (n, fields) => ({ id: id(n), at: 1793500000000 + n, madeAt: 1793500000000 + n, recorded: true, ...fields })
  const shots = [shot(1, { kind: "image", file: "art/hero.png" }), shot(2, { kind: "image", file: "art/hero.png" }), shot(3, { kind: "image" }), shot(4, { kind: "render", file: "ship.blend" }),
    shot(5, { kind: "video", file: "a.mp4" }), shot(6, { url: "http://x/" })]
  const board = { version: 1, plan: "Harbor", cast: [{ name: "Mara", still: ".nurel/storyboards/harbor/cast-mara.png" }, { name: "Nobody" }],
    shots: [{ number: 1, frames: { start: ".nurel/storyboards/harbor/s1.png", end: ".nurel/storyboards/harbor/s1e.png" } }, { number: 2, frames: {} }], updated: 1 }
  const model = galleryModel({ ...data(shots), films: [{ plan: "Harbor", board, choices: { shots: {} } }, { plan: "Bare", board: { ...board, plan: "Bare", cast: [], shots: [] } }] })
  const page = listPage(model, { ...DEFAULTS, view: "assets" })
  assert.deepEqual(page.sections.map((section) => [section.title, section.ids, Boolean(section.collapsed)]), [["Images", [id(3), id(2)], false], ["Renders", [id(4)], false], ["Earlier versions", [id(1)], true]])
  assert.deepEqual(page.stills, [{ plan: "Harbor", cast: [{ label: "Mara", file: ".nurel/storyboards/harbor/cast-mara.png" }],
    frames: [{ label: "Shot 1 first frame", file: ".nurel/storyboards/harbor/s1.png" }, { label: "Shot 1 last frame", file: ".nurel/storyboards/harbor/s1e.png" }] }])
  assert.deepEqual(storyboardStills(model), page.stills)
  assert.equal(listPage(model, { ...DEFAULTS, view: "assets", kind: "render" }).stills, undefined, "stills are images: a render filter hides them")
  assert.equal(listPage(model, { ...DEFAULTS, view: "assets", cursor: 2 }).stills, undefined, "only on the first page")
  assert.equal(listPage(model, { ...DEFAULTS }).stills, undefined)
})

test("a final cut's automatic choice marks its own take chosen and no other take rejected; the user's choice still does", () => {
  const board = { version: 1, plan: "Harbor", cast: [], shots: [{ number: 1 }], updated: 1 }
  const shots = [1, 2, 3].map((n) => ({ id: id(n), at: 1793500000000 + n, madeAt: 1793500000000 + n, kind: "video", recorded: true, plan: { plan: "Harbor", number: 1 } }))
  const selections = (choice) => {
    const model = galleryModel({ ...data(shots), films: [{ plan: "Harbor", board, choices: { shots: { 1: choice } } }] })
    return [1, 2, 3].map((n) => model.byId.get(id(n)).selection)
  }
  assert.deepEqual(selections({ id: id(2), at: 1793500000009, auto: true }), [undefined, "chosen", undefined])
  assert.deepEqual(selections({ id: id(2), at: 1793500000009 }), ["rejected", "chosen", "rejected"])
})

test("gallery date ranges use local creation dates including DST and keep older Blender renders in history", () => {
  const render = (i, madeAt) => ({ id: id(i), kind: "render", at: 1800000000000 + i, madeAt: Date.parse(madeAt), model: { file: "models/courier.glb" } })
  const model = galleryModel(data([render(1, "2026-03-08T05:55:00Z"), render(2, "2026-03-08T06:00:00Z"), render(3, "2026-03-09T04:59:00Z"), render(4, "2026-03-09T05:00:00Z")]))
  const options = { zone: "America/Chicago", now: Date.parse("2026-03-09T05:30:00Z") }
  const range = parseQuery(new URLSearchParams("from=2026-03-08&through=2026-03-08"))
  const page = listPage(model, range, options)
  assert.deepEqual(page.ids, [id(3), id(2)])
  assert.equal(page.sections[0].title, "Yesterday")
  assert.equal(page.counts.kind.render, 2)
  assert.equal(page.query, "from=2026-03-08&through=2026-03-08")
  assert.deepEqual(listPage(model, { ...range, version: "current" }, options).ids, [])
  assert.deepEqual(listPage(model, { ...range, view: "assets" }, options).sections.map((section) => section.title), ["Earlier versions"])
  assert.deepEqual(listPage(model, { ...DEFAULTS, asset: id(2), version: "earlier", order: "oldest" }).ids, [id(1), id(2), id(3)])
  assert.deepEqual(listPage(model, { ...DEFAULTS, asset: id(999) }).ids, [])
  assert.equal(queryString(parseQuery(new URLSearchParams("from=2026-02-30&through=today&version=no&asset=etc"))), "")
})

test("the browser keeps at most two pages of detached cards and clears them on a new revision", () => {
  const gate = requestGate("a")
  for (let index = 0; index <= PAGE * 2; index++) gate.keep(id(index), index)
  assert.equal(gate.card(id(0)), undefined)
  assert.equal(gate.card(id(1)), 1)
  gate.accept(gate.begin(), { revision: "b" })
  assert.equal(gate.card(id(1)), undefined)
})

test("project files under review cannot automatically choose a disputed take or reject its alternatives", () => {
  const selection = (continuity, auto) => {
    const takes = [1, 2].map((n) => ({ id: id(n), kind: "video", job: "clip", at: n, plan: { plan: "Dance", number: 1 }, request: "spin",
      ...n === 1 ? { use: { state: "in-project" }, continuity } : {} }))
    const choices = auto === undefined ? undefined : { shots: { 1: { id: id(1), at: 3, auto } } }
    const model = galleryModel({ ...data(takes), films: [{ plan: "Dance", choices }] })
    return takes.map((take) => model.byId.get(take.id).selection)
  }
  const disputed = { checked: "checked", findings: [{ severity: "major", status: "open" }] }
  for (const continuity of [undefined, { checked: "pending" }, { checked: "unreviewed" }, disputed]) {
    assert.deepEqual(selection(continuity), [undefined, undefined])
    assert.deepEqual(selection(continuity, true), [undefined, undefined])
  }
  assert.deepEqual(selection(disputed, false), ["chosen", "rejected"])
  assert.deepEqual(selection({ checked: "checked", findings: [{ severity: "major", status: "accepted" }] }), ["chosen", "rejected"])
})

test("latest per view groups same-file outputs within a task and distinguishes byte-identical reruns", () => {
  const shot = (n, file, sha256) => ({ id: id(n), at: 1793500000000 + n, task, kind: "image", file, sha256 })
  const model = galleryModel(data([shot(1, "a.png", "A"), shot(2, "a.png", "B"), shot(3, "a.png", "A"),
    shot(4, "b.png", "A"), shot(5), shot(6)]))
  assert.deepEqual(filterModel(model, { ...DEFAULTS, latest: true }).map((item) => item.id), [6, 5, 4, 3].map(id))
  assert.equal(model.byId.get(id(1)).repeated, true)
  assert.equal(model.byId.get(id(2)).repeated, undefined)
  assert.equal(model.byId.get(id(3)).repeated, undefined)
  assert.equal(model.byId.get(id(1)).newer, 2)
})
