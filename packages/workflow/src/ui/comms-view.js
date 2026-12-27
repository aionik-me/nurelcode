import { createCanvas } from "./canvas.js"
import { cellWidth, truncateCells, asciiText } from "./cells.js"
import { avatarFrame, miniGlyph, oneCell, ACTIVITIES } from "./avatars.js"
import { symbolFor } from "./glyph-tiers.js"
import { mix, toneRuns } from "./paint.js"

// Agent-to-agent traffic drawn on a cell canvas: a graph (agents as nodes, links brightening
// with traffic and carrying an icon for what they last carried, the newest message travelling
// its link) and a sequence diagram (one lane per agent, newest at the bottom). Pure: the caller
// passes resolved colors, the clock tick and the scroll offset; the graph also returns where
// its icons, tasks and nodes are, for the caller's clicks and hover.
const TRAVEL = 18
const TRAIL = 6
const NODE_HEIGHT = 5
const TASK_ROOM = 14
export const TASK_KIND = "task"
const STATE_ROOM = Math.max(...ACTIVITIES.map((name) => name.length))
const EMPTY = "No messages between agents yet in this session"
const DASHED = ["review", "mail", "vision"]
// A link fades over ten minutes after its last message, then goes.
const FADE = 10 * 60 * 1000
// A link's icon by what it last carried, with the ASCII design's glyph and what the icon is
// called when the pointer is on it. Every glyph is one cell and never an emoji picture.
const ICONS = {
  task: { glyph: "▶", ascii: ">", name: "task" }, vision: { glyph: "▶", ascii: ">", name: "vision task" },
  review: { glyph: "◎", ascii: "o", name: "review" }, test: { glyph: "⧗", ascii: "%", name: "test run" },
  findings: { glyph: "✗", ascii: "x", name: "review findings" }, approved: { glyph: "✓", ascii: "v", name: "review approved" },
  merge: { glyph: "⊕", ascii: "&", name: "merge" }, mail: { glyph: "✉", ascii: "@", name: "message" }, result: { glyph: "ℹ", ascii: "i", name: "result" },
}
const OTHER = { glyph: "●", ascii: "#", name: "message" }
// The kinds whose work goes on after they arrive, and the team task states while it does. A
// call (a native task or vision request) runs until its result replaces it on the link.
const UNDER_WAY = { task: ["queued", "running", "fixing"], vision: [], review: ["waiting-review", "reviewing"], test: ["testing"] }
// Kinds about a team task open the task, its review included; the rest open their message.
const ABOUT_TASK = ["task", "review", "test", "findings", "approved", "merge"]
// Clock ticks per blink phase: half a second on, half off at full motion.
const BLINK = 4

export function graphRows(input) {
  const { width, height, agents, links, events, latestAge, tick, glyphs, palette, now, scroll = 0, tasks = [], animating = false } = shown(input)
  const canvas = createCanvas(width, height, palette.background)
  const age = (event) => now - Date.parse(event?.at)
  const known = new Set(agents.map((agent) => agent.id))
  const strangers = input.scoped ? [] : [...new Set(events.flatMap((event) => [event.from, event.to]))].filter((id) => id && !known.has(id))
    .map((id) => ({ id, icon: "?", color: palette.muted, group: "side", activity: "idle", task: "", model: "", pack: "glyph" }))
  const everyone = [...agents, ...strangers]
  // Nodes keep the full avatar while every column fits at its height; a crowded graph draws
  // the one-cell avatar so each node takes two lines.
  const largest = Math.max(1, ...["lead", "middle", "side"].map((group) => everyone.filter((agent) => agent.group === group).length))
  const available = Math.floor((height - 1) / largest)
  // In the expanded view, fall back to a single line per agent before paging.
  const compact = (input.fit && available < 4) || width < 42 || height < 5
  const nodeHeight = compact ? 1 : available < NODE_HEIGHT ? 4 : NODE_HEIGHT
  // Wide enough for the name, and for the longest state with the short task, beside the avatar,
  // up to a third of the width less room for the links between the columns. The state is
  // measured at its longest so a node does not change size as its agent changes activity.
  const content = compact ? width : Math.max(0, ...everyone.map((agent) => 5 + (nodeHeight === NODE_HEIGHT ? cellWidth(avatarFrame(agent.pack, agent.activity, 0, { ascii: glyphs.ascii, tier: glyphs.tier, fit: glyphs.fit, icon: agent.icon, custom: agent.custom }).rows[0]) : 1)
    + Math.max(cellWidth(agent.title ?? agent.id), STATE_ROOM + 1 + cellWidth(shortTask(agent, glyphs.ellipsis)))))
  const nodeWidth = Math.max(width >= 42 ? 12 : 1, Math.min(content, Math.floor((width - 12) / 3)))
  const shape = layout(everyone, { width, height, nodeWidth, nodeHeight, scroll })
  const nodes = new Map(everyone.filter((agent) => shape.places.has(agent.id)).map((agent) => [agent.id, { ...shape.places.get(agent.id), agent }]))
  const pathBetween = (a, b) => {
    if (!shape.paths.has(`${a}\u0000${b}`)) shape.paths.set(`${a}\u0000${b}`, linkPath(shape.places.get(a), shape.places.get(b), nodeWidth, Math.floor(nodeHeight / 2)))
    return shape.paths.get(`${a}\u0000${b}`)
  }
  const drawn = links.flatMap((link) => {
    const fresh = Number.isFinite(age(link.last)) ? 1 - age(link.last) / FADE : 1
    const cells = fresh > 0 ? pathBetween(link.a, link.b) : undefined
    if (!cells) return []
    cells.forEach(([x, y], i) => canvas.put(x, y, turn(cells, i, glyphs.border), mix(palette.faint, palette.borderActive, (link.heat ?? 0) * fresh)))
    return link.last ? [{ cells, fresh, event: link.last }] : []
  })
  const latest = input.scoped ? drawn.find((link) => !link.event.history && link.event.source === events.at(-1)?.source)?.event
    : Number.isFinite(age(events.at(-1))) && age(events.at(-1)) >= FADE ? undefined : events.at(-1)
  const travel = latest ? travelling(pathBetween(latest.from, latest.to), latestAge, palette.kinds[latest.kind] ?? palette.text) : undefined
  if (travel) travel.cells.slice(Math.max(0, travel.head - TRAIL), travel.head + 1).forEach(([x, y], i, trail) => {
    const index = Math.max(0, travel.head - TRAIL) + i
    const head = i === trail.length - 1
    canvas.put(x, y, head && travel.moving ? glyphs.packet : turn(travel.cells, index, glyphs.border), mix(palette.faint, travel.color, (i + 1) / trail.length), head)
  })
  const areas = [...nodes.values()].flatMap(({ x, y, agent }) => drawNode(canvas, { x, y, agent, nodeWidth, nodeHeight, talking: latest && (latest.from === agent.id || latest.to === agent.id), tick, glyphs, palette }))
    .filter((region) => region.kind !== "agent" || known.has(region.agentID))
  const states = new Map(tasks.map((task) => [task.id, task.state]))
  const icons = placeIcons(drawn, shape.gaps).map((icon) => drawIcon(canvas, icon, { latest, everyone, glyphs, palette,
    states, now, dim: animating && Math.floor(tick / BLINK) % 2 === 1 }))
  if (!events.length && !drawn.length) canvas.put(Math.max(0, Math.floor((width - cellWidth(EMPTY)) / 2)), height - 1, truncateCells(EMPTY, width, glyphs.ellipsis), palette.muted)
  shape.hints.forEach((hint) => {
    const [up, down] = [symbolFor(glyphs, "▲", "^"), symbolFor(glyphs, "▼", "v")]
    const long = ` ${[hint.above && `${up} ${hint.above} above`, hint.below && `${down} ${hint.below} below`].filter(Boolean).join("  ")} `
    canvas.put(hint.x, hint.y, cellWidth(long) <= nodeWidth ? long : ` ${[hint.above && `${up}${hint.above}`, hint.below && `${down}${hint.below}`].filter(Boolean).join(" ")} `, palette.muted)
  })
  // Hit regions, the most specific first: a link icon, a node's task, then the node.
  return { rows: canvas.rows(), regions: [...icons, ...areas.filter((region) => region.kind === TASK_KIND), ...areas.filter((region) => region.kind === "agent")], scroll: { max: shape.max, page: shape.page } }
}

export function sequenceRows(input) {
  const { width, height, agents, events, latestAge, tick, glyphs, palette } = shown(input)
  const canvas = createCanvas(width, height, palette.background)
  const end = events.length - (input.offset ?? 0)
  const visible = events.slice(Math.max(0, end - Math.max(1, Math.floor((height - 2) / 2))), end)
  const known = new Map(agents.map((agent) => [agent.id, agent]))
  const actors = [...new Set([...agents.map((agent) => agent.id), ...visible.flatMap((event) => [event.from, event.to]).filter(Boolean)])]
  const timeWidth = 10
  const room = width - timeWidth - 2
  const spacing = Math.max(12, Math.min(22, Math.floor(room / Math.max(1, actors.length))))
  const lanes = actors.slice(0, Math.max(1, Math.floor(room / spacing)))
  const laneX = (id) => lanes.includes(id) ? 3 + lanes.indexOf(id) * spacing : undefined
  for (const id of lanes) {
    const agent = known.get(id)
    const x = laneX(id)
    canvas.put(x - 1, 0, `${agent?.icon ?? "?"} ${truncateCells(agent?.title ?? id, spacing - 4, glyphs.ellipsis)}`, agent?.color ?? palette.muted, true)
    for (let row = 1; row < height; row++) {
      const pulse = agent && !["idle", "off"].includes(agent.activity) && (Math.floor(tick / 2) + row) % 6 === 0
      canvas.put(x, row, glyphs.lane, pulse ? agent.color : palette.faint)
    }
  }
  if (actors.length > lanes.length) canvas.put(room - 2, 0, `+${actors.length - lanes.length}`, palette.muted)
  if (!visible.length) {
    canvas.put(2, Math.floor(height / 2), truncateCells(EMPTY, width - 4, glyphs.ellipsis), palette.muted)
    return canvas.rows()
  }
  visible.forEach((event, i) => drawArrow(canvas, { event, row: 2 + i * 2, from: laneX(event.from), to: laneX(event.to), latest: end === events.length && i === visible.length - 1, latestAge, room, width, timeWidth, glyphs, palette, titleOf: (id) => known.get(id)?.title ?? id }))
  return canvas.rows()
}

// The canvas draws names, tasks, labels and icons as given, so an ASCII design gets them
// spelled in ASCII first.
function shown(input) {
  if (!input.glyphs.ascii) return input
  return { ...input,
    agents: input.agents.map((agent) => ({ ...agent, title: asciiText(agent.title ?? agent.id), task: asciiText(agent.task ?? ""), taskTitle: asciiText(agent.taskTitle ?? ""), model: asciiText(agent.model ?? ""), icon: oneCell(agent.icon, true) })),
    events: input.events.map((event) => ({ ...event, from: asciiText(event.from), to: asciiText(event.to), label: asciiText(event.label) })) }
}

// Node places and link paths change only with the size, the node size, the scroll offset and
// the set of agents, so one layout serves every tick until one of those changes.
const geometry = { key: undefined, value: undefined }
function layout(agents, size) {
  const key = [size.width, size.height, size.nodeWidth, size.nodeHeight, size.scroll, ...agents.map((agent) => `${agent.id}:${agent.group}`)].join("\u0000")
  if (geometry.key !== key) geometry.value = { ...placeNodes(agents, size), paths: new Map() }
  geometry.key = key
  return geometry.value
}

// Columns: the coordinator and chat agents on the left, coders in the middle, reviewers and
// helpers on the right; as many nodes per column as fit above the bottom line, which carries
// the scroll hints and the empty notice. A column with more agents shows the window the
// scroll offset selects; max is the furthest offset any column can use. The gaps between the
// columns, where no node can be, are where link icons go.
function placeNodes(agents, { width, height: full, nodeWidth, nodeHeight, scroll }) {
  const height = Math.max(nodeHeight, full - 1)
  const columns = { lead: 1, middle: Math.floor((width - nodeWidth) / 2), side: width - nodeWidth - 1 }
  const fit = Math.max(1, Math.floor(height / nodeHeight))
  const places = new Map()
  const hints = []
  const counts = Object.entries(columns).map(([group, x]) => {
    const members = agents.filter((agent) => agent.group === group)
    const first = Math.max(0, Math.min(scroll, members.length - fit))
    members.slice(first, first + fit).forEach((agent, i, shown) => {
      places.set(agent.id, { x, y: Math.min(height - nodeHeight, Math.max(0, Math.round((i + 0.5) * height / shown.length - nodeHeight / 2))) })
    })
    if (members.length > fit) hints.push({ x, y: full - 1, above: first, below: members.length - fit - first })
    return members.length
  })
  return { places, hints, max: Math.max(0, ...counts.map((count) => count - fit)), page: fit,
    gaps: [[columns.lead + nodeWidth, columns.middle - 1], [columns.middle + nodeWidth, columns.side - 1]] }
}

// One icon per link that carried something, on a cell of the link in a gap between the columns,
// so never on a node, and apart from the other icons. Links from one node share their first
// stretch, so a cell only this link uses comes first, then one not beside a node, then the
// middle of the link. The newest link chooses first; one left without room joins the icon in
// its way, which counts it as +N.
function placeIcons(links, gaps) {
  const crossings = links.flatMap((link) => link.cells).reduce((counts, [x, y]) => counts.set(`${x},${y}`, (counts.get(`${x},${y}`) ?? 0) + 1), new Map())
  // Two cells either side on a row keep the icons' click regions and counts apart; a row
  // apart on a column keeps them from reading as one mark.
  const near = (spot, icon) => (spot.y === icon.y && Math.abs(spot.x - icon.x) <= 2) || (spot.x === icon.x && Math.abs(spot.y - icon.y) <= 1)
  return links.toSorted((a, b) => (Date.parse(b.event.at) || 0) - (Date.parse(a.event.at) || 0)).reduce((placed, link) => {
    const middle = Math.floor(link.cells.length / 2)
    const spots = link.cells.flatMap(([x, y], i) => {
      const gap = gaps.find(([from, to]) => x >= from && x <= to)
      return gap ? [{ x, y, gap, rank: Math.abs(i - middle) + link.cells.length * ((crossings.get(`${x},${y}`) > 1 ? 2 : 0) + (x === gap[0] || x === gap[1] ? 1 : 0)) }] : []
    }).sort((a, b) => a.rank - b.rank)
    const spot = spots.find((item) => !placed.some((icon) => near(item, icon)))
    if (spot) return [...placed, { ...spot, link, more: [] }]
    spots.map((item) => placed.find((icon) => near(item, icon))).find(Boolean)?.more.push(link)
    return placed
  }, [])
}

// A link's icon in its kind's color, the newest bold. One whose work is under way blinks with
// the clock between bold and dim, and stays bold while nothing animates. The count of links
// stacked on it follows it, or comes before it at the end of a gap. Returns its hit region: the
// icon, its count and a cell either side within the gap, with what it opens and its title.
function drawIcon(canvas, icon, { latest, everyone, states, now, dim, glyphs, palette }) {
  const event = icon.link.event
  const look = ICONS[event.kind] ?? OTHER
  const glyph = event.history && event.kind !== "mail" ? symbolFor(glyphs, "○", ".") : symbolFor(glyphs, look.glyph, look.ascii)
  const color = palette.kinds[event.kind] ?? palette.text
  const receiver = everyone.find((agent) => agent.id === event.to)
  // A team task's state says whether its work goes on; a call or a task the view does not know
  // goes on while its receiver works.
  const state = event.phase === undefined && event.task ? states.get(event.task) : undefined
  const active = event.active ?? (Object.hasOwn(UNDER_WAY, event.kind) && (state ? UNDER_WAY[event.kind].includes(state) : Boolean(receiver) && !["idle", "off", "error"].includes(receiver.activity)))
  const age = Math.max(0, Math.floor((now - Date.parse(event.at)) / 1000))
  const history = event.history ? `history ${age < 60 ? age + "s" : Math.floor(age / 60) + "m"} ago` : ""
  const newest = latest !== undefined && event.source === latest.source
  canvas.put(icon.x, icon.y, glyph, active ? (dim ? mix(palette.faint, color, 0.3) : color) : newest ? color : mix(palette.faint, color, 0.5 + 0.5 * icon.link.fresh), newest || (active && !dim))
  // A gap too narrow for the count beside the icon gets a bare +.
  const count = [`+${icon.more.length}`, "+"].find((text) => icon.more.length && (icon.x + text.length <= icon.gap[1] || icon.x - text.length >= icon.gap[0])) ?? ""
  const after = icon.x + count.length <= icon.gap[1]
  if (count) canvas.put(after ? icon.x + 1 : icon.x - count.length, icon.y, count, palette.muted)
  const from = Math.max(icon.gap[0], icon.x - 1 - (after ? 0 : count.length))
  const to = Math.min(icon.gap[1], icon.x + 1 + (after ? count.length : 0))
  const name = (id) => everyone.find((agent) => agent.id === id)?.title ?? id
  const [dot, arrow] = [symbolFor(glyphs, "·", "-"), symbolFor(glyphs, "→", "->")]
  return { x: from, y: icon.y, width: to - from + 1, height: 1, kind: "message", event, glyph, color, active, more: icon.more.map((link) => link.event),
    title: [history && event.kind !== "mail" && history, `${look.name}${active ? ", in progress" : ""}`, `${name(event.from)} ${arrow} ${name(event.to)}`, event.label ?? event.kind,
      event.kind === "mail" && history].filter(Boolean).join(` ${dot} `),
    ...(event.task && ABOUT_TASK.includes(event.kind) ? { taskID: event.task } : {}) }
}

// From the right edge of the left node to the left edge of the right node, turning just
// before the target; between two nodes of one column, out to the right and back.
function linkPath(a, b, nodeWidth, center) {
  if (!a || !b || a === b) return undefined
  if (a.x === b.x) {
    const start = [a.x + nodeWidth, a.y + center]
    const end = [b.x + nodeWidth, b.y + center]
    return route([start, [start[0] + 2, start[1]], [start[0] + 2, end[1]], end])
  }
  const [left, right] = a.x < b.x ? [a, b] : [b, a]
  const start = [left.x + nodeWidth, left.y + center]
  const end = [right.x - 1, right.y + center]
  const bend = Math.max(start[0] + 1, end[0] - 2)
  const cells = route([start, [bend, start[1]], [bend, end[1]], end])
  return a.x < b.x ? cells : cells.reverse()
}

function route(points) {
  return points.slice(1).flatMap(([bx, by], i) => {
    const [ax, ay] = points[i]
    const steps = Math.max(Math.abs(bx - ax), Math.abs(by - ay))
    return Array.from({ length: steps + (i === 0 ? 1 : 0) }, (_, k) => {
      const step = i === 0 ? k : k + 1
      return [ax + Math.sign(bx - ax) * step, ay + Math.sign(by - ay) * step]
    })
  })
}

// The line glyph for a path cell, from where its neighbours lie.
function turn(cells, i, border) {
  const [x, y] = cells[i]
  const sides = [cells[i - 1], cells[i + 1]].filter(Boolean).map(([px, py]) => px < x ? "L" : px > x ? "R" : py < y ? "U" : "D").sort().join("")
  return { LR: border.h, DU: border.v, DR: border.tl, DL: border.tr, RU: border.bl, LU: border.br }[sides] ?? (/[LR]/.test(sides) ? border.h : border.v)
}

function travelling(cells, age, color) {
  if (!cells?.length) return undefined
  const progress = Math.min(1, age / TRAVEL)
  return { cells, head: Math.round((cells.length - 1) * progress), moving: progress < 1, color }
}

// The name beside the avatar, then the state and a word or two of the task; returns the
// node's hit regions: the task label, when the agent has a task, and the whole node.
function drawNode(canvas, { x, y, agent, nodeWidth, nodeHeight, talking, tick, glyphs, palette }) {
  const working = !["idle", "off"].includes(agent.activity)
  if (nodeHeight === 1) {
    const name = truncateCells(agent.title ?? agent.id, Math.max(0, nodeWidth - 2), glyphs.ellipsis)
    const start = 3 + cellWidth(name)
    const label = truncateCells(shortTask(agent, glyphs.ellipsis), Math.max(0, nodeWidth - start), glyphs.ellipsis)
    canvas.put(x, y, " ".repeat(nodeWidth), palette.background)
    canvas.put(x, y, miniGlyph(agent.activity, tick, { ...glyphs, icon: agent.icon }), agent.color)
    canvas.put(x + 2, y, name, talking || working ? agent.color : palette.text, true)
    canvas.put(x + start, y, label, agent.color)
    const node = { x, y, width: nodeWidth, height: 1, kind: "agent", agentID: agent.id }
    return agent.taskID && label ? [{ x: x + start, y, width: cellWidth(label), height: 1, kind: TASK_KIND, taskID: agent.taskID }, node] : [node]
  }
  canvas.box(x, y, nodeWidth, nodeHeight, glyphs, talking ? agent.color : working ? mix(palette.border, agent.color, 0.6) : palette.border)
  for (let row = 1; row < nodeHeight - 1; row++) canvas.put(x + 1, y + row, " ".repeat(nodeWidth - 2), palette.background)
  const frame = nodeHeight === NODE_HEIGHT ? avatarFrame(agent.pack, agent.activity, tick, { ascii: glyphs.ascii, tier: glyphs.tier, fit: glyphs.fit, icon: agent.icon, custom: agent.custom })
    : { rows: [miniGlyph(agent.activity, tick, { ascii: glyphs.ascii, tier: glyphs.tier, fit: glyphs.fit, icon: agent.icon, spinner: glyphs.spinner })], tones: ["b"] }
  const tones = { d: mix(palette.muted, agent.color, 0.35), b: agent.color, h: mix(agent.color, palette.text, 0.3) }
  frame.rows.forEach((row, i) => toneRuns(row, frame.tones[i]).reduce((column, run) => {
    canvas.put(column, y + 1 + i, run.text, tones[run.tone], run.tone === "h")
    return column + cellWidth(run.text)
  }, x + 2))
  const tx = x + 3 + cellWidth(frame.rows[0])
  const room = Math.max(1, nodeWidth - (tx - x) - 2)
  canvas.put(tx, y + 1, truncateCells(agent.title ?? agent.id, room, glyphs.ellipsis), palette.text, true)
  // The task matters more than the state, which the avatar and the border also show: when both
  // do not fit, the state gives way.
  const short = shortTask(agent, glyphs.ellipsis)
  // The word the agent's card says, so the graph and the card never disagree (stopped, not error),
  // including a state no activity shows: a task an earlier session holds is paused.
  const word = agent.stateLabel ?? agent.statusText ?? agent.activity ?? ""
  const state = short && cellWidth(word) + 1 + cellWidth(short) > room ? "" : truncateCells(word, room, glyphs.ellipsis)
  canvas.put(tx, y + 2, state, agent.stateColor ?? palette.muted)
  const lx = state ? tx + cellWidth(state) + 1 : tx
  const label = truncateCells(short, room - (lx - tx), glyphs.ellipsis)
  canvas.put(lx, y + 2, label, agent.color)
  const node = { x, y, width: nodeWidth, height: nodeHeight, kind: "agent", agentID: agent.id }
  return agent.taskID && label ? [{ x: lx, y: y + 2, width: cellWidth(label), height: 1, kind: TASK_KIND, taskID: agent.taskID }, node] : [node]
}

// The first word or two of the task's title, without trailing punctuation.
function shortTask(agent, ellipsis) {
  const words = (agent.taskTitle || agent.task || "").split(/\s+/).map((word) => word.replace(/[:;,.]+$/, "")).filter(Boolean)
  return truncateCells(cellWidth(words.slice(0, 2).join(" ")) <= TASK_ROOM ? words.slice(0, 2).join(" ") : words[0] ?? "", TASK_ROOM, ellipsis)
}

function drawArrow(canvas, { event, row, from, to, latest, latestAge, room, width, timeWidth, glyphs, palette, titleOf }) {
  const color = palette.kinds[event.kind] ?? palette.text
  const time = localTime(event.at)
  canvas.put(width - timeWidth + 1, row, time.padStart(8), latest ? color : palette.faint, latest)
  if (from === undefined || to === undefined || from === to) {
    canvas.put(2, row, truncateCells(`${titleOf(event.from)} ${symbolFor(glyphs, "→", "->")} ${titleOf(event.to)}: ${event.label}`, room - 2, glyphs.ellipsis), palette.muted)
    return
  }
  const right = to > from
  const span = Math.abs(to - from)
  const progress = latest ? Math.min(1, latestAge / TRAVEL) : 1
  const reveal = Math.round(span * progress)
  const fill = DASHED.includes(event.kind) ? glyphs.dash : glyphs.line
  canvas.put(from, row, right ? glyphs.border.lt : glyphs.border.rt, color, true)
  for (let k = 1; k < span && k <= reveal; k++) canvas.put(right ? from + k : from - k, row, fill, color)
  if (progress < 1) {
    canvas.put(right ? from + reveal : from - reveal, row, glyphs.packet, color, true)
    return
  }
  canvas.put(right ? to - 1 : to + 1, row, right ? glyphs.head : glyphs.back, color, true)
  const label = truncateCells(` ${event.label}${event.intent === "question" ? " ?" : ""} `, Math.max(4, span - 3), glyphs.ellipsis)
  canvas.put(Math.min(from, to) + Math.max(2, Math.floor((span - cellWidth(label)) / 2)), row, label, latest ? palette.text : palette.muted, latest)
}

function localTime(at) {
  const date = new Date(at)
  return Number.isFinite(date.getTime()) ? date.toTimeString().slice(0, 8) : ""
}
