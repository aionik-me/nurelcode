import { agentLook, agentTitle } from "../appearance.js"
import { AGENT_PACKS, MEMBER_PACKS, PACKS, roleAvatar } from "./avatars.js"
import { cellWidth, truncateCells } from "./cells.js"
import { councilCards, memberLook } from "./council-model.js"

// The avatar picker's view model (src/ui/avatar-picker.jsx), and the team the Themes list
// previews: main, every coder and every code reviewer (the avatar their role wears), each agent
// on the team, then each council member. A row's options are what it may wear, its default first:
// an agent any pack but the council's, a member the council's and the extra packs, either the
// user's avatar files. Each option says how it draws (pack, and custom for a file), so the picker
// shows the choices themselves. chosen holds the picker's choices still being saved, by key; cast
// is the theme's, which a default stands for where it names one.
const ACTIVITY = { coder: "writing", reviewer: "reviewing" }

export function avatarTargets({ looks = {}, specialists = [], council = [], avatars = new Map(), chosen = new Map(), cast }) {
  const files = [...avatars.keys()].filter((name) => !PACKS.includes(name))
  // The council as it would be seated with these choices, by member name: each member's look comes
  // from councilCards, which shares the automatic packs out among the members left without one.
  const seat = (choices) => councilCards({ rows: council.map((card) => choices.has(card.name)
    ? { ...card, pack: undefined, avatar: choices.get(card.name) ?? null, avatarChosen: choices.get(card.name) !== undefined }
    : { ...card, pack: undefined }), cast })
  const pending = new Map([...chosen].filter((entry) => entry[0].startsWith("council:")).map(([key, avatar]) => [key.slice("council:".length), avatar]))
  const seated = seat(pending)
  // The looks as saved with the agents' and roles' choices still being saved; a cleared avatar leaves no key.
  const without = (look, field) => Object.fromEntries(Object.entries(look ?? {}).filter((entry) => entry[0] !== field && entry[1] !== undefined))
  const shown = { ...looks, ...Object.fromEntries([...chosen].filter((entry) => !entry[0].startsWith("council:")).map(([key, avatar]) => [key, without({ ...looks[key], avatar })])) }
  const agent = (key, item, fields) => {
    const choice = shown[key]?.avatar
    // An agent without an avatar of its own wears its role's, else the theme's for its role, else the role's pack.
    const fallback = agentLook({ ...shown, [key]: without(shown[key], "avatar") }, item).avatar
    const draw = (avatar) => ({ pack: PACKS.includes(avatar) ? avatar : roleAvatar(item, cast), custom: PACKS.includes(avatar) ? undefined : avatars.get(avatar) })
    const source = fallback !== undefined ? "as its role" : roleAvatar(item, cast) !== roleAvatar(item) ? "theme" : key === "nurel" || fields.kind === "role" ? "default" : "as its role"
    const options = [undefined, ...AGENT_PACKS, ...files].map((value) => ({ choice: value, ...draw(value ?? fallback),
      label: value === undefined ? `${source} · ${fallback ?? roleAvatar(item, cast)}` : label(value) }))
    const look = agentLook(shown, item)
    return { key, kind: "agent", choice, options, icon: look.icon, color: look.color, activity: ACTIVITY[item.role] ?? "thinking", ...draw(choice ?? fallback), ...fields }
  }
  // A member's automatic pack is the one it is seated in once its own is cleared, so the default
  // option shows exactly what clearing it saves.
  const member = (card, index) => {
    const auto = memberLook(seat(new Map(pending).set(card.name, null))[index], avatars)
    const draw = (avatar) => avatar === undefined ? auto : memberLook({ ...seated[index], avatar }, avatars)
    const options = [undefined, ...MEMBER_PACKS, ...files].map((value) => ({ choice: value, ...draw(value),
      label: value === undefined ? `${cast?.council?.includes(auto.pack) ? "theme" : "auto"} · ${auto.pack}` : label(value) }))
    return { key: `council:${card.name}`, kind: "council", name: card.name, title: agentTitle(card.name), tag: "council", choice: seated[index].avatar ?? undefined, options,
      activity: "thinking", ...memberLook(seated[index], avatars) }
  }
  return [
    agent("nurel", { id: "nurel", main: true }, { title: "Main", tag: "coordinator" }),
    agent("@coder", { id: "@coder", kind: "agent", role: "coder" }, { kind: "role", title: "Coders", tag: "every coder" }),
    agent("@reviewer", { id: "@reviewer", kind: "agent", role: "reviewer" }, { kind: "role", title: "Reviewers", tag: "every code reviewer" }),
    ...specialists.filter((item) => item.enabled).map((item) => agent(item.id, item, { title: agentTitle(item.id),
      tag: item.kind !== "agent" ? item.kind : { primary: "chat", coder: "coder" }[item.role] ?? "code reviewer" })),
    ...council.map(member),
  ]
}

const label = (value) => PACKS.includes(value) ? value : `${value} (yours)`

// The picker's columns in a dialog this many cells wide: its padding, the text beside each avatar
// (narrower and truncated in a narrow dialog) and how many neighbouring options fit after it.
const AVATAR = 7
export function pickerLayout(dialog) {
  const pad = dialog >= 60 ? 4 : 1
  const room = dialog - pad * 2
  const text = Math.max(10, Math.min(30, room - AVATAR - 2))
  return { pad, room, text, gallery: Math.max(0, Math.min(5, Math.floor((room - AVATAR - text - 2) / (AVATAR + 2)))) }
}

// The rows the Themes list previews: main, the roles and the council; agents follow their role.
export function previewTeam(targets) {
  return targets.filter((row) => row.kind !== "agent" || row.key === "nurel")
}

// The option step places away from the row's current one, around its list; a choice the row no
// longer offers (an avatar file since removed) counts as its default.
export function stepChoice(row, step) {
  const at = Math.max(0, row.options.findIndex((option) => option.choice === row.choice))
  return row.options[(((at + step) % row.options.length) + row.options.length) % row.options.length].choice
}

// What the picker draws, so a click lands on what it shows: room rows from first, moved only as
// far as it takes to show the row selected (by key, so a list that changes keeps it; the first row
// once it is gone). Selecting a row already drawn moves nothing, so the row clicked stays under the
// pointer; a list that kept the selection centred scrolled it away.
export function pickerRows(rows, key, first, room) {
  const at = Math.max(0, rows.findIndex((row) => row.key === key))
  const start = shown(first, at, room, rows.length)
  return { at, first: start, rows: rows.slice(start, start + room) }
}

// The options the selected row shows beside it, room of them, the current one marked. They hold
// still while the current one is among them, so an option clicked stays where it was clicked; a
// row newly selected starts with its current option in the middle.
export function optionStrip(row, room, previous) {
  const at = Math.max(0, row.options.findIndex((option) => option.choice === row.choice))
  const count = Math.min(room, row.options.length)
  const first = shown(previous?.key === row.key ? previous.first : at - Math.floor(count / 2), at, count, row.options.length)
  return { key: row.key, first, options: row.options.slice(first, first + count).map((option, index) => ({ ...option, current: first + index === at })) }
}

// The option line under a row's title, width cells: the back arrow, the current option's name and
// the forward arrow, each in cells of its own. The arrows keep their cells whatever the name, which
// is centred between them and cut with the ellipsis, so they can be clicked again and again.
// INDENT puts the line under the title, past the selection marker.
const INDENT = 2
const ARROW = 2
export function optionLine(name, width, glyphs) {
  const field = Math.max(0, width - INDENT - ARROW * 2)
  const text = truncateCells(name, field, glyphs.ellipsis)
  const before = Math.floor((field - cellWidth(text)) / 2)
  return {
    back: { column: INDENT, width: ARROW, text: `${glyphs.back} ` },
    name: { column: INDENT + ARROW, width: field, text: " ".repeat(before) + text + " ".repeat(field - cellWidth(text) - before) },
    head: { column: INDENT + ARROW + field, width: ARROW, text: ` ${glyphs.head}` },
  }
}

// The first of room items, in a list of count, that shows the item at, moved as little as it can from first.
const shown = (first, at, room, count) => Math.max(0, Math.min(at, count - room, Math.max(first, at - room + 1)))
