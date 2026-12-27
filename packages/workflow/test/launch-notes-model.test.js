import { test } from "node:test"
import assert from "node:assert/strict"
import { checkWarnings, launchNotes, noteLine } from "../src/launch-choice.js"
import { launchSummary, notesNotice, notesToTell, notesView, toastWidth } from "../src/ui/launch-notes-model.js"
import { asciiText, cellWidth, wrapCells } from "../src/ui/cells.js"
import { ALLOW_ALL_NOTICE } from "../src/allow-all.js"

// A launch whose two servers are down: four agents' models on a Nurel Connect gateway, two
// optional image helpers' on an Ollama server.
function launch() {
  const registry = {
    main: "nurel/main",
    providers: {
      nurel: { kind: "nurel", baseURL: "http://192.168.231.21:8088/v1", models: { main: { id: "main" }, coder: { id: "coder" }, reviewer: { id: "reviewer" }, planner: { id: "planner" } } },
      ollama: { kind: "ollama", baseURL: "http://10.0.0.5:11434/v1", models: { vision: { id: "qwen2.5vl" }, describe: { id: "gemma3" }, spare: { id: "llama3" } } },
    },
    specialists: {
      "coder-1": { enabled: true, model: "nurel/coder" }, "coder-2": { enabled: true, model: "nurel/coder" },
      reviewer: { enabled: true, model: "nurel/reviewer" }, planner: { enabled: true, model: "nurel/planner" },
      "image-to-text": { enabled: true, optional: true, model: "ollama/vision" }, describer: { enabled: true, optional: true, model: "ollama/describe" },
    },
  }
  const gateway = "Cannot reach the nurel gateway at http://192.168.231.21:8088: ECONNREFUSED"
  const ollama = "Cannot reach http://10.0.0.5:11434/api/tags: ECONNREFUSED"
  return { registry, results: [...["nurel/main", "nurel/coder", "nurel/reviewer", "nurel/planner"].map((model) => ({ model, ok: false, error: gateway })),
    ...["ollama/vision", "ollama/describe"].map((model) => ({ model, ok: false, optional: true, error: ollama }))] }
}

// The two other notes of that launch: the project's and this session's, each with what to do.
const OTHERS = [
  { group: "project", text: "/Users/you/app/.nurel/workflow.json is no longer read: every project shares /Users/you/.config/nurelcode/workflow.json and keeps its own model choices there.",
    fix: "Choose this project's models again with /models or nurelcode model select, then remove that file." },
  { group: "session", text: "Running over SSH: a dropped connection ends this session, and coders it was running are marked interrupted on the next start, ready to resume.",
    fix: "From a Mac, nurelcode remote HOST keeps it running without tmux; or run nurelcode inside tmux or screen." },
]

function notes() {
  const { registry, results } = launch()
  return [...checkWarnings(registry, results), ...OTHERS]
}

// The rows a message takes in a toast of width, broken at spaces as the runtime's toast breaks it.
const rows = (message, width) => message.split("\n").reduce((count, line) => count + wrapCells(line, width).length, 0)

test("a server that is down is one note naming every model on it and who uses each, with what to do, and one line in the terminal", () => {
  const { registry, results } = launch()
  const checked = checkWarnings(registry, results)
  assert.deepEqual(checked.map((note) => [note.group, note.server, note.models]), [
    ["models", "192.168.231.21:8088", ["nurel/main", "nurel/coder", "nurel/reviewer", "nurel/planner"]],
    ["models", "10.0.0.5:11434", ["ollama/vision", "ollama/describe"]]])
  assert.equal(checked[0].text, "nurel/main (used by main), nurel/coder (used by coder-1, coder-2), nurel/reviewer (used by reviewer) and nurel/planner (used by planner) cannot be used: Cannot reach the nurel gateway at http://192.168.231.21:8088: ECONNREFUSED.")
  assert.equal(checked[0].fix, "Switch main's model with /models. The other agents wait until it answers again; move them in /agents or /council, for example to @coder or @reviewer on your gateway, or start that server.")
  assert.equal(noteLine(checked[1]), "Optional ollama/vision and ollama/describe are unavailable (Cannot reach http://10.0.0.5:11434/api/tags: ECONNREFUSED); their tools will report errors until that server is running.")
  assert.equal(noteLine(checked[0]), `${checked[0].text} ${checked[0].fix}`, "the terminal reads what happened, then what to do")
  // Models on one server that fail for different reasons are told apart; one alone reads as it always did.
  const apart = checkWarnings(registry, [{ model: "nurel/main", ok: false, error: "main is offline on the gateway" }, { model: "nurel/coder", ok: false, error: "coder is not offered to this key" }])
  assert.deepEqual(apart.map(noteLine), [
    "nurel/main (used by main) cannot be used: main is offline on the gateway. Switch models with /models once the session is open, or start that server.",
    "nurel/coder (used by coder-1, coder-2) cannot be used: coder is not offered to this key. Those agents wait until it answers again; move them in /agents or /council, for example to @coder or @reviewer on your gateway, or start that server."])
  // Offered models down together, and usable models with the same note, are one note each.
  const offered = checkWarnings(registry, [
    { model: "ollama/spare", ok: false, optional: true, metadataOnly: true, error: "down" },
    { model: "nurel/main", ok: true, warning: "Server advertises 4 slots and 2 are configured." }, { model: "nurel/coder", ok: true, warning: "Server advertises 4 slots and 2 are configured." }])
  assert.deepEqual(offered, [
    { group: "models", server: "10.0.0.5:11434", models: ["ollama/spare"], text: "Offered ollama/spare is unavailable (down).", fix: "Choose another /models entry or start its server." },
    { group: "models", text: "nurel/main and nurel/coder: Server advertises 4 slots and 2 are configured." }])
  assert.deepEqual(launchNotes("session", [undefined, "Allow-all", false]), [{ group: "session", text: "Allow-all" }], "a part with nothing to say adds no note")
})

test("the launch's toast says in three rows at most which models cannot serve where and how many other notes there are, and that /notes lists them", () => {
  const all = notes()
  assert.equal(toastWidth(80), 54, "the runtime's toast is 60 columns at most, less its border and padding")
  assert.equal(launchSummary(all, toastWidth(80)), "6 models unavailable: 4 on 192.168.231.21:8088, 2 on 10.0.0.5:11434 · 2 other notes\n/notes shows them in full")
  // A narrower terminal names the servers' count instead of the servers.
  assert.equal(launchSummary(all, toastWidth(50)), "6 models unavailable on 2 servers · 2 other notes\n/notes shows them in full")
  for (const columns of [40, 50, 66, 80, 120, 240]) assert.ok(rows(launchSummary(all, toastWidth(columns)), toastWidth(columns)) <= 3, `${columns} columns`)
  const { registry, results } = launch()
  assert.equal(launchSummary(checkWarnings(registry, results.slice(0, 1)), 54), "nurel/main unavailable on 192.168.231.21:8088\n/notes shows it in full")
  // Notes short enough are the toast themselves.
  assert.equal(launchSummary(launchNotes("session", [ALLOW_ALL_NOTICE]), 54), ALLOW_ALL_NOTICE)
  // One long note is begun, the rest one command away; several without models are counted by what they are about.
  const long = launchNotes("models", ["Tuning suggested for fixture-review: it now runs a model the team has not run before. Run nurelcode tune --model ollama/review (it reads runs recorded with nurelcode run --record .nurel/records/NAME); nurelcode tune show lists suggestions."])
  const begun = launchSummary(long, 54)
  assert.match(begun, /^Tuning suggested for fixture-review: it now runs a model [^\n]*…\n\/notes shows it in full$/)
  assert.equal(rows(begun, 54), 3)
  assert.equal(launchSummary([...OTHERS, ...launchNotes("session", ["Automatic compaction is off: a session that fills its context stops on a cut-off reply until you run /compact."])], 54),
    "3 launch notes: 1 on this project, 2 on this session\n/notes shows them in full")
})

test("in Launch notes the servers that cannot serve lead their group, ahead of the launch's other notes on models", () => {
  const { registry, results } = launch()
  const tuning = launchNotes("models", ["Tuning suggested for fixture-review: the team started using it (ollama/review)."])
  const view = notesView([...tuning, ...checkWarnings(registry, results.slice(4))], { columns: 80, rows: 24 })
  assert.deepEqual(view.lines.map((line) => line.text), ["Models and servers", "10.0.0.5:11434 · 2 models unavailable",
    "  Optional ollama/vision and ollama/describe are unavailable (Cannot",
    "  reach http://10.0.0.5:11434/api/tags: ECONNREFUSED); their tools will",
    "  report errors until that server is running.",
    "• Tuning suggested for fixture-review: the team started using it",
    "  (ollama/review)."])
})

test("Launch notes lists every note in full by group, wrapped to an 80x24 terminal with its title, keys and ok in view", () => {
  const all = notes()
  const view = notesView(all, { columns: 80, rows: 24 })
  // The runtime opens the dialog 6 rows down with a row of padding; our title, a gap, the notes,
  // a gap, the keys and our padding: the last of them is the terminal's last row.
  assert.deepEqual([view.width, view.height, 6 + 1 + 2 + view.height + 3], [72, 12, 24])
  assert.ok(view.lines.every((line) => cellWidth(line.text) <= view.width), "no line runs under the scrollbar or wraps again")
  assert.deepEqual(view.lines.slice(0, 10).map((line) => [line.tone ?? "", line.text]), [
    ["primary", "Models and servers"],
    ["warning", "192.168.231.21:8088 · 4 models unavailable"],
    ["text", "  nurel/main (used by main), nurel/coder (used by coder-1, coder-2),"],
    ["text", "  nurel/reviewer (used by reviewer) and nurel/planner (used by planner)"],
    ["text", "  cannot be used: Cannot reach the nurel gateway at"],
    ["text", "  http://192.168.231.21:8088: ECONNREFUSED."],
    ["textMuted", "  → Switch main's model with /models. The other agents wait until it"],
    ["textMuted", "    answers again; move them in /agents or /council, for example to"],
    ["textMuted", "    @coder or @reviewer on your gateway, or start that server."],
    ["warning", "10.0.0.5:11434 · 2 models unavailable"]])
  assert.deepEqual(view.lines.filter((line) => line.bold).map((line) => line.text), ["Models and servers", "192.168.231.21:8088 · 4 models unavailable", "10.0.0.5:11434 · 2 models unavailable", "Project", "This session"])
  assert.deepEqual(view.lines.slice(-7).map((line) => line.text), ["", "This session", "• Running over SSH: a dropped connection ends this session, and coders",
    "  it was running are marked interrupted on the next start, ready to", "  resume.", "  → From a Mac, nurelcode remote HOST keeps it running without tmux; or", "    run nurelcode inside tmux or screen."])
  // Nothing is cut: every word of every note and of what to do is there.
  const shown = view.lines.map((line) => line.text.replace(/^\s*[•→]?\s*/, "")).join(" ")
  for (const note of all) for (const part of [note.text, note.fix].filter(Boolean)) assert.ok(shown.includes(part), part)
  assert.equal(view.footer, "4 notes · ↑↓ PgUp PgDn scroll")
})

test("on a wide terminal the notes take the dialog's widest size; an ASCII design spells its markers out, and short notes need no scrolling", () => {
  const all = notes()
  const wide = notesView(all, { columns: 200, rows: 60 })
  assert.deepEqual([wide.width, wide.height], [110, 30])
  assert.ok(wide.lines.every((line) => cellWidth(line.text) <= 110))
  assert.equal(wide.lines[2].text, "  nurel/main (used by main), nurel/coder (used by coder-1, coder-2), nurel/reviewer (used by reviewer) and")
  assert.equal(wide.footer, "4 notes", "all of it shows: no scroll keys to offer")
  const ascii = notesView(all, { columns: 80, rows: 24, glyph: asciiText })
  assert.ok(ascii.lines.every((line) => /^[\x20-\x7e]*$/.test(line.text) && cellWidth(line.text) <= ascii.width))
  assert.deepEqual(ascii.lines.slice(6, 8).map((line) => line.text), ["  -> Switch main's model with /models. The other agents wait until it", "     answers again; move them in /agents or /council, for example to"])
  assert.equal(ascii.lines.find((line) => line.text.startsWith("* ")).text.slice(0, 20), "* /Users/you/app/.nu")
  assert.equal(ascii.footer, "4 notes - ^v PgUp PgDn scroll")
  // A short terminal still shows a row of notes between the title and the keys.
  assert.equal(notesView(all, { columns: 60, rows: 12 }).height, 3)
})

test("Launch notes says when there is nothing to note, and that the checks' notes are still to come while they run", () => {
  assert.deepEqual(notesView([], { columns: 80, rows: 24 }).lines, [{ text: "Nothing to note for this launch.", tone: "textMuted" }])
  assert.deepEqual(notesView([], { columns: 80, rows: 24, checking: true }).lines.map((line) => line.text), ["The launch's checks still run; what they find joins this list."])
  const checking = notesView(OTHERS, { columns: 80, rows: 24, checking: true })
  assert.deepEqual(checking.lines.slice(-2).map((line) => line.text), ["", "The launch's checks still run; what they find joins this list."])
  assert.equal(notesView([], { columns: 80, rows: 24 }).footer, "0 notes")
})

test("the sidebar counts the launch's notes in amber while one asks something of the user, muted while all say how the session runs; Launch notes lists them all", () => {
  // Allow-all is the mode the user launched in: its note is the session's context, as the launch makes it.
  const allowAll = launchNotes("session", [ALLOW_ALL_NOTICE], "context")
  assert.deepEqual(allowAll, [{ group: "session", kind: "context", text: ALLOW_ALL_NOTICE }])
  assert.deepEqual(notesNotice(allowAll), { text: "1 launch note · /notes", color: "textMuted" })
  // A server that cannot serve, an optional model that cannot, or a project problem asks something:
  // amber, counting every note /notes lists, the context too.
  const { registry, results } = launch()
  const [down, optional] = checkWarnings(registry, results)
  assert.deepEqual(notesNotice([...allowAll, down]), { text: "2 launch notes · /notes", color: "warning" })
  assert.deepEqual(notesNotice([optional]), { text: "1 launch note · /notes", color: "warning" })
  assert.deepEqual(notesNotice([...allowAll, OTHERS[0]]), { text: "2 launch notes · /notes", color: "warning" })
  // Session notes that are not the user's own choice still ask something (here, how to keep it running).
  assert.deepEqual(notesNotice([...allowAll, OTHERS[1]]), { text: "2 launch notes · /notes", color: "warning" })
  assert.equal(notesNotice([]), undefined, "no notes, no line")
  // Launch notes lists the context note in full with the rest.
  const view = notesView([down, ...allowAll], { columns: 80, rows: 24 })
  assert.deepEqual(view.lines.slice(-4).map((line) => [line.tone ?? "", line.text]), [["", ""], ["primary", "This session"],
    ["text", "• Allow-all: main runs without permission prompts this session (coders"], ["text", "  keep their limits)"]])
  assert.match(view.footer, /^2 notes\b/)
})

test("a session is told its launch notes once: a UI attached to it again (a remote session's reconnect) says only new ones", () => {
  const down = { group: "models", text: "glm on gpu40 does not answer.", fix: "/models switches main." }
  const project = { group: "project", text: "The project has no git repository." }
  const first = notesToTell({}, "ses_a", [down, project])
  assert.equal(first.tell, true)
  const reconnect = notesToTell(first.told, "ses_a", [project, down])
  assert.equal(reconnect.tell, false, "the same notes, after a reconnect, are not said again")
  const gone = { group: "models", text: "qwen on gpu41 does not answer." }
  assert.equal(notesToTell(reconnect.told, "ses_a", [down, project, gone]).tell, true, "a new one is")
  assert.equal(notesToTell(reconnect.told, "ses_b", [down, project]).tell, true, "another session is told its own")
  const many = Array.from({ length: 30 }, (_, index) => `ses_${index}`).reduce((told, key) => notesToTell(told, key, [down]).told, {})
  assert.ok(Object.keys(many).length <= 20, "only the latest sessions are kept")
  assert.ok(Object.hasOwn(many, "ses_29"))
})
