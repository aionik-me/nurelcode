import { test } from "node:test"
import assert from "node:assert/strict"
import { graphRows, sequenceRows } from "../src/ui/comms-view.js"
import { missionGraph } from "../src/ui/mission-model.js"
import { cellWidth } from "../src/ui/cells.js"

const glyphs = { border: { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│", lt: "├", rt: "┤" }, line: "━", dash: "┅", head: "▶", back: "◀",
  lane: "┃", packet: "◆", ellipsis: "…", ascii: false, spinner: ["⠋", "⠙"] }
const plainGlyphs = { border: { tl: "+", tr: "+", bl: "+", br: "+", h: "-", v: "|", lt: "+", rt: "+" }, line: "=", dash: ".", head: ">", back: "<",
  lane: "|", packet: "*", ellipsis: "...", ascii: true, spinner: ["|", "/"] }
const palette = { background: "#000000", faint: "#333333", border: "#444444", borderActive: "#888888", text: "#ffffff", muted: "#999999",
  kinds: { task: "#00ff00", review: "#ff00ff", findings: "#ffaa00", approved: "#00ffaa", result: "#00aaff", mail: "#00ffff", merge: "#00ff00", vision: "#00aaff" } }
const agents = [
  { id: "nurel", icon: "◆", color: "#75e6a5", group: "lead", activity: "thinking", task: "planning", model: "GLM", pack: "orb" },
  { id: "coder-a", icon: "⚒", color: "#e6be7a", group: "middle", activity: "writing", task: "T12", model: "GLM", pack: "bot" },
  { id: "coder-b", icon: "✎", color: "#7ad9ca", group: "middle", activity: "reading", task: "T13", model: "GLM", pack: "bot" },
  { id: "muse-review", icon: "✦", color: "#a1e8c2", group: "side", activity: "reviewing", task: "T11", model: "muse", pack: "critter" },
]
const events = [
  { source: "log:a:1", at: "2026-10-14T14:02:11Z", from: "nurel", to: "coder-a", kind: "task", label: "task T12" },
  { source: "log:a:2", at: "2026-10-14T14:09:40Z", from: "coder-a", to: "muse-review", kind: "review", label: "review T12" },
  { source: "log:a:3", at: "2026-10-14T14:11:02Z", from: "muse-review", to: "coder-a", kind: "findings", label: "2 findings" },
]
const links = [{ a: "coder-a", b: "nurel", heat: 0.5, last: events[0] }, { a: "coder-a", b: "muse-review", heat: 1, last: events[2] }]
const text = (rows) => rows.map((row) => row.map((run) => run.text).join(""))
// Every cell of the drawing with its glyph, color and boldness.
const cells = (rows) => rows.map((row) => row.flatMap((run) => [...run.text].map((glyph) => ({ glyph, fg: run.fg, bold: run.bold }))))
const inside = (region, x, y) => x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height
// A link icon's own cell: its region also holds a cell either side and any count of links stacked on it.
const iconAt = (graph, region) => {
  const row = cells(graph.rows)[region.y]
  const x = region.x + row.slice(region.x, region.x + region.width).findIndex((cell) => cell.glyph === region.glyph)
  return { ...row[x], x, y: region.y }
}
const linkIcons = (graph) => graph.regions.filter((region) => region.kind === "message")
const linkOf = (last) => ({ a: [last.from, last.to].sort()[0], b: [last.from, last.to].sort()[1], heat: 1, last })
// A crowded middle column: five coders on long tasks beside the coordinator and a reviewer.
const team = [agents[0], ...["a", "b", "c", "d", "e"].map((name) => ({ ...agents[1], id: `coder-${name}`, title: `Coder ${name.toUpperCase()}`, taskID: `T-${name}`,
  task: "Live-script P5b r3 (rebase relaunch): verbatim approved", taskTitle: "Live-script P5b r3 (rebase relaunch): verbatim approved" })), agents[3]]

test("the graph fills exactly its area and shows every agent node, but no message text", () => {
  const rows = graphRows({ width: 100, height: 21, agents, links, events, latestAge: 99, tick: 4, glyphs, palette }).rows
  assert.equal(rows.length, 21)
  for (const line of text(rows)) assert.equal(cellWidth(line), 100)
  const all = text(rows).join("\n")
  for (const agent of agents) assert.ok(all.includes(agent.id), agent.id)
  for (const event of events) assert.ok(!all.includes(event.label), event.label)
})

test("each link that carried something gets one icon for its kind in the kind's color, the newest bold, named for the pointer", () => {
  const graph = graphRows({ width: 100, height: 21, agents, links, events, latestAge: 99, tick: 4, glyphs, palette })
  const icons = linkIcons(graph).map((region) => ({ ...iconAt(graph, region), event: region.event, title: region.title }))
  // The newest link chooses its place first. The task's coder is writing, so its icon is bold too.
  assert.deepEqual(icons.map((icon) => [icon.glyph, icon.fg, icon.bold, icon.event]), [["✗", palette.kinds.findings, true, events[2]], ["▶", palette.kinds.task, true, events[0]]])
  assert.deepEqual(icons.map((icon) => icon.title), ["review findings · muse-review → coder-a · 2 findings", "task, in progress · nurel → coder-a · task T12"])
  // The same links without a last message draw no icons, only their lines.
  const bare = cells(graphRows({ width: 100, height: 21, agents, links: links.map((link) => ({ ...link, last: undefined })), events, latestAge: 99, tick: 4, glyphs, palette }).rows)
  for (const icon of icons) {
    assert.match(bare[icon.y][icon.x].glyph, /^[─│╭╮╰╯]$/, "the icon sits on its link")
    assert.equal(graph.regions.find((region) => inside(region, icon.x, icon.y)).kind, "message", "an icon is the first region under it")
  }
})

test("a link's icon says what it last carried, in the design's glyphs or ASCII", () => {
  const expected = { task: ["▶", ">"], vision: ["▶", ">"], review: ["◎", "o"], test: ["⧗", "%"], findings: ["✗", "x"], approved: ["✓", "v"], merge: ["⊕", "&"],
    mail: ["✉", "@"], result: ["ℹ", "i"], other: ["●", "#"] }
  for (const [kind, shapes] of Object.entries(expected)) [glyphs, plainGlyphs].forEach((set, i) => {
    const last = { ...events[0], kind }
    const graph = graphRows({ width: 100, height: 21, agents, links: [linkOf(last)], events: [last], latestAge: 99, tick: 0, glyphs: set, palette })
    assert.deepEqual(linkIcons(graph).map((region) => [region.glyph, iconAt(graph, region).glyph]), [[shapes[i], shapes[i]]], `${kind}, ${set.ascii ? "ASCII" : "design"}`)
  })
})

test("a team task's icons open the task, its review included; messages and calls open the message", () => {
  const opened = (kind, extra = {}) => linkIcons(graphRows({ width: 100, height: 21, agents, links: [linkOf({ ...events[1], kind, task: "T12", ...extra })], events: [], latestAge: 99, tick: 0, glyphs, palette }))[0].taskID
  for (const kind of ["task", "review", "test", "findings", "approved", "merge"]) assert.equal(opened(kind), "T12", kind)
  for (const kind of ["mail", "result", "vision"]) assert.equal(opened(kind), undefined, kind)
  assert.equal(opened("task", { task: undefined }), undefined, "a call outside the team's tasks")
})

test("an icon blinks with the clock while its work goes on, and is steady once it is done or nothing animates", () => {
  const look = (last, extra = {}) => [0, 4].map((tick) => {
    const graph = graphRows({ width: 100, height: 21, agents, links: [linkOf(last)], events: [], latestAge: 99, tick, glyphs, palette, animating: true, ...extra })
    const region = linkIcons(graph)[0]
    return { ...iconAt(graph, region), active: region.active }
  })
  const task = { ...events[0], task: "T12" }
  const [on, off] = look(task)
  assert.ok(on.active && on.bold && on.fg === palette.kinds.task, "a task its coder works on, bright")
  assert.ok(off.glyph === on.glyph && !off.bold && off.fg !== on.fg, "then dim, the same glyph")
  const steady = (states, why) => {
    const [first, second] = states
    assert.deepEqual([first.fg, first.bold], [second.fg, second.bold], why)
  }
  steady(look(task, { animating: false }), "nothing animates: steady and bright")
  assert.ok(look(task, { animating: false })[1].bold)
  // A team task's state decides over its coder's activity.
  assert.ok(look(task, { tasks: [{ id: "T12", state: "running" }] })[0].active)
  steady(look(task, { tasks: [{ id: "T12", state: "waiting-review" }] }), "a task handed to review")
  assert.ok(look({ ...events[1], kind: "test", task: "T12" }, { tasks: [{ id: "T12", state: "testing" }] })[0].active, "a test run under way")
  steady(look({ ...events[1], kind: "test", task: "T12" }, { tasks: [{ id: "T12", state: "ready" }] }), "a finished test run")
  // Without a team task, the receiver's work decides; what was answered or delivered is done.
  steady(look(task, { agents: agents.map((agent) => agent.id === "coder-a" ? { ...agent, activity: "idle" } : agent) }), "an idle receiver")
  for (const kind of ["result", "approved", "findings", "mail", "merge"]) steady(look({ ...events[0], kind }), kind)
})

test("icons never sit on a node: only in the gaps between columns, and apart or stacked as +N when they collide", () => {
  const pairs = [...team.slice(1, 6).map((agent) => ["nurel", agent.id]), ...team.slice(1, 6).map((agent) => [agent.id, "muse-review"]), ["nurel", "muse-review"]]
  const said = pairs.map(([from, to], i) => ({ source: `log:b:${i}`, at: new Date(Date.parse("2026-10-14T14:00:00Z") + i * 1000).toISOString(), from, to, kind: ["task", "review", "mail", "result"][i % 4], label: `item ${i}` }))
  const three = [agents[0], agents[1], agents[3]]
  const trio = said.slice(0, 3).map((event, i) => ({ ...event, from: [["nurel", "coder-a"], ["coder-a", "muse-review"], ["nurel", "muse-review"]][i][0], to: [["nurel", "coder-a"], ["coder-a", "muse-review"], ["nurel", "muse-review"]][i][1] }))
  const cases = [...[60, 76, 100].map((width) => ({ width, height: 22, agents: team, events: said })), ...[42, 46, 50, 60].map((width) => ({ width, height: 12, agents: three, events: trio }))]
  const stacked = cases.flatMap((item) => {
    const graph = graphRows({ ...item, links: item.events.map(linkOf), latestAge: 99, tick: 0, glyphs, palette })
    const nodes = graph.regions.filter((region) => region.kind === "agent")
    const icons = linkIcons(graph)
    const bare = cells(graphRows({ ...item, links: item.events.map((event) => ({ ...linkOf(event), last: undefined })), latestAge: 99, tick: 0, glyphs, palette }).rows)
    for (const region of icons) {
      const icon = iconAt(graph, region)
      for (let x = region.x; x < region.x + region.width; x++) assert.ok(!nodes.some((node) => inside(node, x, region.y)), `width ${item.width}: ${region.title} stays off the nodes`)
      assert.match(bare[icon.y][icon.x].glyph, /^[─│╭╮╰╯]$/, "on its link")
      if (region.more.length) assert.match(text(graph.rows)[region.y].slice(region.x, region.x + region.width), new RegExp(`\\+${region.more.length}${region.glyph}|${region.glyph}\\+${region.more.length}|\\+${region.glyph}|${region.glyph}\\+`), "its count beside it")
    }
    assert.ok(icons.every((a) => icons.every((b) => a === b || iconAt(graph, a).y !== iconAt(graph, b).y || Math.abs(iconAt(graph, a).x - iconAt(graph, b).x) > 2)), "icons on a row keep apart")
    assert.equal(icons.length + icons.reduce((sum, region) => sum + region.more.length, 0), item.events.length, `width ${item.width}: every link is shown or counted`)
    return icons.filter((region) => region.more.length)
  })
  assert.ok(stacked.length, "a gap without room stacks icons")
  assert.ok(stacked.every((region) => region.more.every((event) => Date.parse(event.at) < Date.parse(region.event.at))), "the newest shows, older ones count")
})

test("icons of links that share a stretch sit apart, on the cells only their own link uses", () => {
  const graph = graphRows({ width: 100, height: 21, agents, links: [{ a: "coder-a", b: "nurel", heat: 1, last: events[0] }, { a: "coder-b", b: "nurel", heat: 1, last: { ...events[0], source: "log:a:0" } }], events, latestAge: 99, tick: 4, glyphs, palette })
  const spots = graph.regions.filter((region) => region.kind === "message").map((region) => `${region.x},${region.y}`)
  assert.equal(new Set(spots).size, 2)
})

test("while the newest message travels, its packet is on the link", () => {
  const rows = graphRows({ width: 100, height: 21, agents, links, events, latestAge: 6, tick: 4, glyphs, palette }).rows
  assert.ok(text(rows).join("").includes("◆"))
})

test("the sequence view keeps one lane per agent, newest at the bottom with its time", () => {
  const rows = sequenceRows({ width: 100, height: 12, agents, events, latestAge: 99, tick: 0, glyphs, palette })
  assert.equal(rows.length, 12)
  for (const line of text(rows)) assert.equal(cellWidth(line), 100)
  const lines = text(rows)
  for (const agent of agents) assert.ok(lines[0].includes(agent.id), agent.id)
  const findings = lines.findIndex((line) => line.includes("2 findings"))
  const task = lines.findIndex((line) => line.includes("task T12"))
  assert.ok(findings > task, "newer messages are lower")
  assert.ok(lines[findings].includes(new Date(events[2].at).toTimeString().slice(0, 8)), "local time of the message")
})

test("an empty stream says so instead of drawing nothing", () => {
  assert.ok(text(graphRows({ width: 60, height: 10, agents, links: [], events: [], latestAge: 0, tick: 0, glyphs, palette }).rows).join("").includes("No messages between agents yet"))
  assert.ok(text(sequenceRows({ width: 60, height: 10, agents, events: [], latestAge: 0, tick: 0, glyphs, palette })).join("").includes("No messages between agents yet"))
})

test("unknown actors inside an admitted message still get a lane", () => {
  const rows = sequenceRows({ width: 100, height: 8, agents, events: [{ source: "log:a:9", at: "2026-10-14T14:20:00Z", from: "nurel", to: "ghost", kind: "mail", label: "hello" }], latestAge: 99, tick: 0, glyphs, palette })
  assert.ok(text(rows)[0].includes("ghost"))
})

test("graph geometry is reused across ticks and recomputed when the agents or size change", () => {
  const input = { width: 60, height: 10, agents, links: [], events: [], latestAge: 0, glyphs, palette }
  const first = text(graphRows({ ...input, tick: 0 }).rows)
  assert.deepEqual(text(graphRows({ ...input, tick: 1 }).rows).map((line) => line.length), first.map((line) => line.length))
  const moved = text(graphRows({ ...input, tick: 2, agents: agents.slice(0, 1) }).rows)
  assert.notDeepEqual(moved, first, "a smaller agent set lays out again")
  assert.equal(text(graphRows({ ...input, tick: 3, width: 70 }).rows)[0].length, 70)
})

test("an ASCII design gets only ASCII from both views, whatever the names and labels", () => {
  const named = agents.map((agent) => ({ ...agent, title: `${agent.id} ✓ revisión`, task: "ünïcode → task", taskTitle: "ünïcode → task" }))
  const said = [...events, { source: "log:a:4", at: "2026-10-14T14:12:00Z", from: "nurel", to: "ghöst", kind: "mail", label: "→ ✓ done" }]
  const input = { width: 70, height: 16, agents: named, links, events: said, latestAge: 2, tick: 3, glyphs: plainGlyphs, palette }
  for (const rows of [graphRows(input).rows, sequenceRows(input)]) assert.match(text(rows).join(""), /^[\x20-\x7e]*$/)
  const graph = graphRows({ ...input, events, latestAge: 99 })
  assert.deepEqual(linkIcons(graph).map((region) => iconAt(graph, region).glyph), ["x", ">"], "ASCII icons for the findings and the task")
  assert.ok(linkIcons(graph).every((region) => /^[\x20-\x7e]*$/.test(region.title)), "and ASCII titles")
  const crowded = text(graphRows({ ...input, agents: team, height: 12, links: [], events: [] }).rows).at(-1)
  assert.match(crowded, /v \d+ below|v\d+/, "an ASCII scroll hint")
})

test("a roomy graph keeps the full avatar; nodes show the name, the state and a word or two of the task, not the model", () => {
  const titled = agents.map((agent) => ({ ...agent, model: "Pennyroyal coordinator", taskTitle: "Fix login: flow and the retry banner", taskID: `T-${agent.id}` }))
  const graph = graphRows({ width: 180, height: 28, agents: titled, links: [], events: [], latestAge: 0, tick: 0, glyphs, palette })
  const rows = text(graph.rows)
  assert.ok(rows.some((row) => row.includes("╭───╮")), "the bot avatar")
  assert.ok(rows.some((row) => /writing Fix login\s/.test(row)), "the state and the first two words of the title")
  assert.ok(!rows.join("").includes("Pennyroyal") && !rows.join("").includes("retry"), "no model and no full title")
  assert.ok(graph.regions.filter((region) => region.kind === "agent").every((region) => region.height === 5))
  assert.match(rows.at(-1), /No messages between agents yet/)
  assert.doesNotMatch(rows.at(-1), /[╭╮╰╯│─]/, "no node reaches the bottom line")
})

test("a crowded column gets two-line nodes with a short, clickable task label, and nodes open their agent", () => {
  const graph = graphRows({ width: 100, height: 22, agents: team, links: [], events: [{ ...events[0], to: "ghost" }], latestAge: 99, tick: 0, glyphs, palette })
  const rows = text(graph.rows)
  const nodes = graph.regions.filter((region) => region.kind === "agent")
  assert.deepEqual(nodes.map((region) => region.agentID).sort(), team.map((agent) => agent.id).sort(), "every agent fits; a stranger has no agent region")
  assert.ok(nodes.every((region) => region.height === 4))
  assert.ok(nodes.every((region) => region.width < 30), "only as wide as the content needs")
  assert.ok(rows.some((row) => row.includes("writing Live-script ")), "a word or two of the task")
  assert.ok(!rows.join("").includes("relaunch"), "never the whole title")
  const tasks = graph.regions.filter((region) => region.kind === "task")
  assert.equal(tasks.length, 5, "only agents with a task get a task region")
  for (const region of tasks) {
    assert.equal(rows[region.y].slice(region.x, region.x + region.width), "Live-script")
    const node = nodes.find((item) => inside(item, region.x, region.y))
    assert.equal(region.taskID, team.find((agent) => agent.id === node.agentID).taskID)
    assert.equal(graph.regions.find((item) => inside(item, region.x, region.y)), region, "the task comes before its node")
  }
})

test("when the state and the short task do not both fit, the task keeps its words and the state gives way", () => {
  // Mission control's comms box at 140 columns: a bot avatar leaves the state and task 16 cells.
  const coder = { ...agents[1], id: "backend", activity: "thinking", taskTitle: "WATCH-TASK", taskID: "T-watch" }
  const graph = graphRows({ width: 93, height: 24, agents: [{ ...agents[0], activity: "writing", task: "" }, coder], links: [], events: [], latestAge: 0, tick: 0, glyphs, palette })
  const rows = text(graph.rows)
  const task = graph.regions.find((region) => region.kind === "task")
  assert.equal(rows[task.y].slice(task.x, task.x + task.width), "WATCH-TASK", "the whole task")
  assert.doesNotMatch(rows[task.y], /thinking/, "without the state")
  assert.ok(rows.some((row) => row.includes(" writing ")), "an agent without a task keeps its state")
})

test("a column with more agents than fit scrolls instead of hiding them, with hints above and below", () => {
  const input = { width: 100, height: 14, agents: team, links: [], events, latestAge: 99, tick: 0, glyphs, palette }
  const top = graphRows(input)
  assert.deepEqual(top.scroll, { max: 2, page: 3 })
  assert.ok(text(top.rows).join("").includes("Coder A") && !text(top.rows).join("").includes("Coder E"))
  assert.match(text(top.rows).at(-1), /▼ 2 below/)
  assert.doesNotMatch(text(top.rows).at(-1), /above|more/)
  const middle = text(graphRows({ ...input, scroll: 1 }).rows)
  assert.match(middle.at(-1), /▲ 1 above {2}▼ 1 below|▲1 ▼1/)
  const bottom = graphRows({ ...input, scroll: 9 })
  assert.deepEqual(text(bottom.rows), text(graphRows({ ...input, scroll: 2 }).rows), "an offset past the end shows the last agents")
  assert.ok(text(bottom.rows).join("").includes("Coder E") && !text(bottom.rows).join("").includes("Coder B"))
  assert.match(text(bottom.rows).at(-1), /▲ 2 above/)
  assert.ok(text(bottom.rows).join("").includes("nurel") && text(bottom.rows).join("").includes("muse-review"), "a column that fits does not move")
  assert.equal(graphRows({ ...input, agents }).scroll.max, 0, "nothing to scroll when every column fits")
})

test("a link fades after its last message and is gone, with its icon, ten minutes later", () => {
  const at = Date.parse(events.at(-1).at)
  const input = { width: 100, height: 21, agents, links: links.map((link) => ({ ...link, last: events.at(-1) })), events, latestAge: 99, tick: 4, glyphs, palette }
  const recent = graphRows({ ...input, now: at + 3 * 60000 })
  assert.match(text(recent.rows).join("\n"), /─{4,}/, "a recent link is drawn")
  assert.equal(recent.regions.filter((region) => region.kind === "message").length, 2)
  const stale = graphRows({ ...input, now: at + 11 * 60000 })
  assert.ok(!stale.regions.some((region) => region.kind === "message"), "no icon for an exchange that ended long ago")
  assert.deepEqual(stale.rows, graphRows({ ...input, links: [], events: [{ ...events.at(-1), label: "" }], now: at + 11 * 60000 }).rows, "drawn as if there were no links")
})

test("a node whose card names a state shows it in place of the activity: a task an earlier session holds reads paused", () => {
  const draw = (agent) => text(graphRows({ width: 100, height: 21, agents: [agent], links: [], events: [], latestAge: 99, tick: 4, glyphs, palette }).rows).join("\n")
  const held = { ...agents[1], activity: "idle", task: "", stateLabel: "paused" }
  assert.match(draw(held), /paused/)
  assert.doesNotMatch(draw(held), /idle|thinking/)
  assert.match(draw({ ...held, stateLabel: undefined }), /idle/)
})

test("expanded Comms fits a crowded team, with link and task clicks on the visible cells", () => {
  const input = { width: 100, height: 14, agents: team, links, events, latestAge: 99, tick: 0, glyphs, palette, fit: true }
  const graph = graphRows(input)
  assert.equal(graph.scroll.max, 0)
  const rows = text(graph.rows)
  const nodes = graph.regions.filter((region) => region.kind === "agent")
  assert.equal(nodes.length, team.length)
  for (const node of nodes) {
    const agent = team.find((agent) => agent.id === node.agentID)
    assert.ok(rows[node.y].slice(node.x, node.x + node.width).includes(agent.title ?? agent.id))
  }
  for (const region of graph.regions.filter((area) => area.kind === "task"))
    assert.equal(rows[region.y].slice(region.x, region.x + region.width), "Live-script")
  assert.equal(graph.regions.filter((area) => area.kind === "task").length, 5)
  assert.equal(linkIcons(graph).length, 2)
  for (const region of linkIcons(graph)) assert.equal(iconAt(graph, region).glyph, region.glyph)
  const tiny = graphRows({ ...input, width: 34, height: 5, scroll: 9 })
  assert.equal(tiny.scroll.max, 1)
  assert.ok(tiny.regions.some((area) => area.agentID === "coder-e"))
  assert.ok(text(tiny.rows).every((line) => cellWidth(line) === 34))
})

test("sequence history shows the previous page without replaying an old packet", () => {
  const input = { width: 100, height: 6, agents, events, latestAge: 0, tick: 0, glyphs, palette }
  const older = text(sequenceRows({ ...input, offset: 1 })).join("\n")
  assert.match(older, /task T12/)
  assert.match(older, /review T12/)
  assert.doesNotMatch(older, /2 findings/)
  const latest = text(sequenceRows({ ...input, latestAge: 99 })).join("\n")
  assert.doesNotMatch(latest, /task T12/)
  assert.match(latest, /2 findings/)
})

test("current assignments drive the graph across review, testing and merge even without new traffic", () => {
  const now = Date.parse(events.at(-1).at) + 30000
  const roster = [{ ...agents[0], main: true }, ...agents.slice(1)]
  const task = { id: "T12", agent: "coder-a", title: "Exports", state: "running", phase: "executing", runner: "active" }
  const draw = (change, view = {}, width = 100) => {
    const model = missionGraph({ tasks: [{ ...task, ...change }], ...view }, roster, links, false, now)
    const graph = graphRows({ ...model, width, height: 21, events, latestAge: 0, tick: 4, glyphs, palette, scoped: true, now })
    assert.ok(text(graph.rows).every((line) => cellWidth(line) === width))
    return linkIcons(graph)
  }
  const active = (change, view, width) => draw(change, view, width).filter((icon) => icon.active).map((icon) => [icon.event.kind, icon.taskID, icon.event.to])
  assert.deepEqual(active({}), [["task", "T12", "coder-a"]])
  assert.deepEqual(active({ state: "reviewing", review: { agent: "muse-review", runner: "active" } }), [["review", "T12", "muse-review"]])
  const testing = { state: "testing", review: { test: { gate: { state: "running" } } } }
  assert.deepEqual(active(testing, {}, 74), [["test", "T12", "coder-a"]])
  assert.deepEqual(active({ state: "ready" }), [])
  assert.deepEqual(active({ state: "merged" }), [])
  assert.ok(draw({ state: "merged" }).every((icon) => icon.glyph === "○" && icon.title.includes("history")))
  for (const change of [{ runner: "idle" }, { phase: "stopped" }, { issues: ["unknown"] }, { state: "testing", review: { test: { gate: { state: "waiting" } } } }])
    assert.deepEqual(active(change), [])
  for (const view of [{ pause: true }, { unavailable: 1 }, { error: "read failed" }, { observedAt: now - 91000 }])
    assert.deepEqual(active({}, view), [])
})

test("idle agents fold together, stay out of history links and reopen without losing assignment or mail targets", () => {
  const now = Date.parse(events.at(-1).at) + 500
  const idle = ["b", "c", "d"].map((name) => ({ ...agents[2], id: "coder-" + name, activity: "idle", task: "" }))
  const roster = [{ ...agents[0], main: true }, agents[1], ...idle]
  const view = { tasks: [{ id: "T12", agent: "coder-a", title: "Exports", state: "queued" }] }
  const mail = { ...events.at(-1), kind: "mail", from: "nurel", to: "coder-b", urgent: true }
  const inputs = { width: 100, height: 21, events: [mail], latestAge: 0, tick: 4, glyphs, palette, scoped: true, now }
  const folded = missionGraph(view, roster, [linkOf(mail)], false, now)
  assert.equal(folded.idle, 3)
  assert.equal(folded.agents.length, 2)
  const graph = graphRows({ ...inputs, ...folded })
  assert.equal(linkIcons(graph)[0].taskID, "T12")
  assert.doesNotMatch(text(graph.rows).join(""), /coder-b/)
  const expanded = missionGraph(view, roster, [linkOf(mail)], true, now)
  assert.equal(expanded.agents.length, 5)
  const message = linkIcons(graphRows({ ...inputs, ...expanded })).find((icon) => icon.event.urgent)
  assert.equal(message.glyph, "✉")
  assert.equal(message.active, false)
})
