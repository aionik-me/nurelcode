import { test } from "node:test"
import assert from "node:assert/strict"
import { teamPanel } from "../src/team-panel.js"
import { cellWidth } from "../src/ui/cells.js"
import { WATCH_MESSAGES, watchTarget, watchMessages, watchState, watchLines, toolSummary, watchRows, watchWindow, watchScroll, watchHeader, watchReply, watchReadDue } from "../src/ui/watch-model.js"

const status = {
  main: { id: "nurel" },
  specialists: [
    { id: "thinker", kind: "agent", role: "primary", enabled: true },
    { id: "coder-a", kind: "agent", role: "coder", enabled: true },
    { id: "coder-b", kind: "agent", role: "coder", enabled: true },
    { id: "code-review", kind: "agent", role: "reviewer", enabled: true },
    { id: "explorer", kind: "agent", role: "reviewer", enabled: true },
    { id: "image-to-text", kind: "vision", enabled: true },
  ],
}
const running = { id: "task-a", agent: "coder-a", title: "Login form", state: "reviewing", sessionID: "ses_coder_a",
  review: { id: "review-1", agent: "code-review", sessionID: "ses_review_1" } }
const queued = { id: "task-b", agent: "coder-b", title: "API", state: "queued", sessionID: null, review: null }

test("each card reads its agent's own session, and only team coders and reviewers take mail", () => {
  const target = (id, extra = {}) => watchTarget({ id, status, sessionID: "ses_main", tasks: [running, queued], ...extra })
  assert.deepEqual([target("nurel").kind, target("nurel").sessionID, target("nurel").mail, target("nurel").local], ["main", "ses_main", undefined, true])
  assert.match(target("nurel").refusal, /Main is this chat/)
  assert.deepEqual([target("thinker").kind, target("thinker").sessionID, target("thinker").mail], ["chat", "ses_main", undefined])
  assert.match(target("thinker").refusal, /Tab/)
  const coder = target("coder-a")
  assert.deepEqual([coder.kind, coder.sessionID, coder.mail, coder.local, coder.task], ["coder", "ses_coder_a", { to: "task-a" }, false, { id: "task-a", title: "Login form", state: "reviewing" }])
  const reviewer = target("code-review")
  assert.deepEqual([reviewer.kind, reviewer.sessionID, reviewer.mail, reviewer.local], ["reviewer", "ses_review_1", { to: "review-1" }, false])
  const waiting = target("coder-b")
  assert.equal(waiting.sessionID, undefined)
  assert.deepEqual(waiting.mail, { to: "task-b" }, "a queued task already has a mailbox")
  assert.match(waiting.empty, /Its task is queued/)
})

test("a coder without an active task shows its latest session read-only, and an idle reviewer falls back to main's child sessions", () => {
  const merged = { ...running, state: "merged" }
  const coder = watchTarget({ id: "coder-a", status, tasks: [merged] })
  assert.deepEqual([coder.sessionID, coder.mail], ["ses_coder_a", undefined])
  assert.match(coder.refusal, /no active task/)
  assert.match(watchTarget({ id: "coder-a", status, tasks: [] }).empty, /No task yet/)
  const testing = watchTarget({ id: "code-review", status, tasks: [{ ...running, state: "testing" }] })
  assert.deepEqual([testing.kind, testing.mail], ["reviewer", undefined])
  assert.match(testing.refusal, /only while it reviews/)
  const helper = watchTarget({ id: "explorer", status, tasks: [running], children: { explorer: ["ses_old", "ses_busy", "ses_new"] }, busy: (id) => id === "ses_busy" })
  assert.deepEqual([helper.kind, helper.sessionID, helper.mail, helper.local], ["helper", "ses_busy", undefined, true])
  assert.equal(watchTarget({ id: "explorer", status, children: { explorer: ["ses_old", "ses_new"] } }).sessionID, "ses_new")
  assert.match(watchTarget({ id: "explorer", status }).empty, /has not started/)
  assert.match(watchTarget({ id: "image-to-text", status }).empty, /without a session/)
  const held = watchTarget({ id: "coder-a", status, tasks: [{ id: "task-h", agent: "coder-a", title: "Old work", state: "running", heldBy: "ses_earlier" }] })
  assert.deepEqual([held.sessionID, held.mail], [undefined, undefined])
  assert.match(held.empty, /earlier main session holds/)
  const orphan = watchTarget({ id: "gone-coder", status, tasks: [{ ...queued, agent: "gone-coder", state: "running", sessionID: "ses_gone" }] })
  assert.deepEqual([orphan.kind, orphan.sessionID, orphan.mail], ["coder", "ses_gone", { to: "task-b" }], "a task of a coder no longer configured still has an owner")
})

test("a council member reads its seat of the consultation its card names", () => {
  const council = [{ name: "skeptic", consultation: "cons-2" }]
  const consultations = [{ id: "cons-1", members: [{ name: "skeptic", sessionID: "ses_old" }] }, { id: "cons-2", members: [{ name: "skeptic", sessionID: "ses_seat" }] }]
  const member = watchTarget({ id: "council:skeptic", status, council, consultations })
  assert.deepEqual([member.kind, member.title, member.sessionID, member.mail], ["council", "skeptic", "ses_seat", undefined])
  assert.equal(watchTarget({ id: "council:skeptic", status, council: [{ name: "skeptic", consultation: null }], consultations }).sessionID, undefined)
  // A seat forked from main is removed when its consultation ends; there is nothing to read.
  const removed = watchTarget({ id: "council:skeptic", status, council, consultations: [{ id: "cons-2", members: [{ name: "skeptic", sessionID: "ses_seat", start: "fork", released: true, removed: true }] }] })
  assert.deepEqual([removed.kind, removed.sessionID], ["council", undefined])
  assert.match(removed.empty, /seat in cons-2 was a fork of main's chat, removed when the consultation ended/)
})

test("a session the runtime does not have is missing; any other failed read is an error", () => {
  assert.deepEqual(watchReply({ data: [{ info: { id: "m1" }, parts: [] }] }), { messages: [{ info: { id: "m1" }, parts: [] }] })
  const notFound = { name: "NotFoundError", data: { message: "Session not found: ses_gone" } }
  assert.deepEqual(watchReply({ error: notFound, response: { status: 404 } }), { error: "Session not found: ses_gone", missing: true })
  assert.deepEqual(watchReply({ error: notFound }), { error: "Session not found: ses_gone", missing: true })
  assert.deepEqual(watchReply({ error: { data: { message: "busy" } }, response: { status: 500 } }), { error: "busy" })
  assert.deepEqual(watchReply({ data: null }), { error: "no messages returned" })
})

test("live parts the terminal UI streams replace the saved ones, which hold no text until a part ends", () => {
  const user = { info: { id: "msg_1", role: "user", time: { created: 1 } }, parts: [{ id: "prt_1", type: "text", text: "Go" }] }
  const saved = { info: { id: "msg_2", role: "assistant", time: { created: 2 } }, parts: [{ id: "prt_2", type: "reasoning", text: "", time: { start: 2 } }, { id: "prt_3", type: "tool", tool: "read", state: { status: "running" } }] }
  const streamed = { info: { id: "msg_2", role: "assistant", time: { created: 2 } }, parts: [{ id: "prt_2", type: "reasoning", text: "Checking the form", time: { start: 2 } }] }
  const newer = { info: { id: "msg_3", role: "assistant", time: { created: 3 } }, parts: [{ id: "prt_4", type: "text", text: "Done" }] }
  const merged = watchMessages([user, saved], [streamed, newer])
  assert.deepEqual(merged.map((message) => message.info.id), ["msg_1", "msg_2", "msg_3"])
  assert.deepEqual(merged[1].parts.map((part) => [part.id, part.text ?? part.state.status]), [["prt_2", "Checking the form"], ["prt_3", "running"]])
  const many = Array.from({ length: 20 }, (_, index) => ({ info: { id: `msg_${String(index).padStart(2, "0")}`, role: "assistant" }, parts: [] }))
  assert.equal(watchMessages(many, []).length, WATCH_MESSAGES)
  assert.equal(watchMessages(many, []).at(-1).info.id, "msg_19")
})

test("the session state comes from a native status where one is held, else from the newest message", () => {
  const user = { info: { id: "m1", role: "user" } }
  const working = { info: { id: "m2", role: "assistant", time: { created: 1 } } }
  const finished = { info: { id: "m2", role: "assistant", time: { created: 1, completed: 2 } } }
  assert.equal(watchState([], undefined), "empty")
  assert.equal(watchState([user], undefined), "waiting")
  assert.equal(watchState([user, working], undefined), "working")
  assert.equal(watchState([user, finished], undefined), "idle")
  assert.equal(watchState([user, { info: { ...working.info, error: { name: "MessageAbortedError" } } }], undefined), "idle")
  assert.equal(watchState([user, finished], "busy"), "working")
  assert.equal(watchState([user], "idle"), "idle")
})

test("the tail shows prompts briefly, reasoning and text as written, one line per tool call and the user's mail in time order", () => {
  const now = 100000
  const messages = [
    { info: { id: "m1", role: "user", time: { created: 1000 } }, parts: [{ id: "p1", type: "text", text: `Build the form\n\n\n${Array.from({ length: 9 }, (_, i) => `rule ${i}`).join("\n")}` }] },
    { info: { id: "m2", role: "assistant", time: { created: 2000, completed: 3000 } }, parts: [
      { id: "p2", type: "step-start" },
      { id: "p3", type: "reasoning", text: "Need the schema\tfirst", time: { start: 2000, end: 2500 } },
      { id: "p4", type: "tool", tool: "read", state: { status: "completed", input: { filePath: "/w/.nurel/worktrees/task-abc/src/form.js", offset: 10 } } },
      { id: "p5", type: "tool", tool: "bash", state: { status: "error", input: { command: "npm test", description: "Run tests" }, error: "exit 1\nmore" } },
      { id: "p6", type: "patch", files: ["a", "b"] },
    ] },
    { info: { id: "m3", role: "assistant", time: { created: 90000 } }, parts: [{ id: "p7", type: "reasoning", text: "", time: { start: 88000 } }, { id: "p8", type: "text", text: "", time: { start: 0 } }] },
    { info: { id: "m4", role: "assistant", time: { created: 95000 }, error: { name: "APIError", data: { message: "server went away" } } }, parts: [] },
  ]
  const lines = watchLines(messages, { now, sent: [{ at: 50000, text: "Use the new helper\nplease" }] })
  assert.deepEqual(lines.map((line) => [line.kind, line.kind === "tool" ? `${line.name} | ${line.summary} | ${line.label}` : line.text]), [
    ["user", "› Build the form"], ["user", "  "], ["user", "  rule 0"], ["user", "  rule 1"], ["user", "  rule 2"], ["user", "  rule 3"], ["user", "  … 5 more lines"],
    ["reasoning", "Need the schema  first"],
    ["tool", "read | src/form.js · offset 10 | done"],
    ["tool", "bash | npm test · Run tests | failed: exit 1 more"],
    ["note", "changed 2 files"],
    ["sent", "You, by urgent team mail: Use the new helper"], ["sent", "  please"],
    ["reasoning", "thinking… 12s"], ["text", "writing… 100s"],
    ["error", "stopped: server went away"],
  ])
  assert.equal(new Set(lines.map((line) => line.key)).size, lines.length, "every line has its own key")
})

test("a reply a model outage ended reads as the outage, not as the agent stopping", () => {
  const failure = "NurelCode: the request reached a model behind the nurel gateway and failed there (upstream_error); no reply came back, so no tool of it ran."
  const lines = watchLines([{ info: { id: "m1", role: "assistant", time: { created: 1, completed: 2 }, error: { name: "APIError", data: { message: failure } } }, parts: [] }])
  assert.deepEqual(lines.map((line) => [line.kind, line.text]), [["note", `model outage: ${failure}`]])
})

test("the tail stays bounded: long parts keep their end and only the newest lines are kept", () => {
  const long = "x".repeat(20000) + "\nlast line"
  const [first, ...rest] = watchLines([{ info: { id: "m1", role: "assistant", time: { created: 1, completed: 2 } }, parts: [{ id: "p1", type: "text", text: long }] }])
  assert.ok(first.text.startsWith("…") && first.text.length < 7000)
  assert.equal(rest.at(-1).text, "last line")
  const many = watchLines([{ info: { id: "m1", role: "assistant", time: { created: 1, completed: 2 } },
    parts: Array.from({ length: 900 }, (_, index) => ({ id: `p${String(index).padStart(3, "0")}`, type: "tool", tool: "read", state: { status: "completed", input: { filePath: `f${index}` } } })) }])
  assert.equal(many.length, 400)
  assert.equal(many.at(-1).summary, "f899")
})

test("a tool summary names the leading fields, with paths relative to the project or worktree", () => {
  assert.equal(toolSummary({ command: "cd /p/.nurel/reviews/review-1/ && npm test", description: "Test" }), "cd && npm test · Test")
  assert.equal(toolSummary({ filePath: "/p/src/a.js" }, "/p"), "src/a.js")
  assert.equal(toolSummary({ todos: [1, 2, 3] }), "3 todos")
  assert.equal(toolSummary({ to: "task-1", intent: "request", body: "line one\nline two" }), "task-1 · request")
  assert.equal(toolSummary({ limit: 5, ok: true, nested: { a: 1 } }), "limit 5 · ok true")
  assert.equal(toolSummary(undefined), "")
  assert.equal(toolSummary({ command: "cp a/.nurel/worktrees/t/b/.nurel/reviews/r/c.js d" }), "cp c.js d", "a word loses everything up to its last worktree path")
})

test("a long one-line value is summarized at once", () => {
  // A minified file written in one line: matching worktree paths from every position took minutes,
  // work that grows with the square of the line. Timed against an eighth of the line, alternately
  // (the fastest of three each), the whole takes about 8 times as long, and that matching 64 times.
  const line = (rows) => JSON.stringify({ rows: Array.from({ length: rows }, (_, n) => ({ id: n, path: `/srv/data/${n}/item.json` })) })
  const [content, eighth] = [line(6000), line(750)]
  assert.equal(toolSummary({ filePath: "/p/data.json", content }, "/p"), `data.json · ${content}`.slice(0, 400))
  const timed = (value) => {
    const started = performance.now()
    toolSummary({ filePath: "/p/data.json", content: value }, "/p")
    return performance.now() - started
  }
  const runs = [0, 1, 2].map(() => [timed(eighth), timed(content)])
  const [part, whole] = [0, 1].map((side) => Math.min(...runs.map((run) => run[side])))
  assert.ok(whole < 24 * part, `${content.length} characters took ${whole.toFixed(1)} ms, ${eighth.length} took ${part.toFixed(1)} ms`)
})

test("a message the view cannot lay out shows as one line and the rest of the session still shows", () => {
  const odd = { info: { id: "m1", role: "assistant", time: { created: 1, completed: 2 } }, parts: [{ id: "p1", get type() { throw new Error("unknown shape") } }] }
  const fine = { info: { id: "m2", role: "assistant", time: { created: 3, completed: 4 } }, parts: [{ id: "p2", type: "text", text: "still here" }] }
  assert.deepEqual(watchLines([odd, fine]).map((line) => [line.kind, line.text]), [["error", "(could not render this message)"], ["text", "still here"]])
})

test("rows wrap text to the width and cut a tool call to one row", () => {
  const tool = { key: "t", kind: "tool", name: "read", summary: "a/very/long/path/to/some/file.js", status: "running", label: "running" }
  const rows = watchRows([{ key: "a:0", kind: "text", text: "one two three four" }, tool], 12)
  assert.deepEqual(rows.slice(0, 2).map((row) => [row.key, row.piece, row.text]), [["a:0", 0, "one two"], ["a:0", 1, "three four"]])
  assert.deepEqual([rows[2].head, rows[2].summary, rows[2].tail], ["▸ read", "", " · ru…"], "a narrow row keeps the status before the summary")
  const [wide] = watchRows([tool], 30)
  assert.deepEqual([wide.head, wide.summary, wide.tail], ["▸ read", " a/very/long/…", " · running"])
  assert.equal(cellWidth(wide.head + wide.summary + wide.tail), 30)
})

test("long replies lay out in time proportional to their length", () => {
  // Eight replies with long paragraphs, as main writes them: each refresh of the live view lays
  // them all out, and measuring each row again for every word took seconds.
  const paragraph = "Checked the fixture evidence and the next step follows from it; nothing here is live. ".repeat(70)
  const messages = Array.from({ length: WATCH_MESSAGES }, (_, index) => ({ info: { id: `m${index}`, role: "assistant", time: { created: index, completed: index + 1 } },
    parts: [{ id: `p${index}a`, type: "reasoning", text: paragraph }, { id: `p${index}b`, type: "text", text: paragraph }] }))
  const lines = watchLines(messages)
  const rows = watchRows(lines, 136)
  // That cost grows with the row a word joins, so laying the replies out in 136-cell rows is timed
  // against 8-cell rows, alternately (the fastest of five each).
  const timed = (width) => {
    const started = performance.now()
    watchRows(lines, width)
    return performance.now() - started
  }
  const runs = Array.from({ length: 5 }, () => [timed(136), timed(8)])
  const [wide, narrow] = [0, 1].map((side) => Math.min(...runs.map((run) => run[side])))
  assert.ok(wide < 12 * narrow, `136-cell rows took ${wide.toFixed(1)} ms, 8-cell rows ${narrow.toFixed(1)} ms`)
  assert.ok(rows.length > 400 && rows.every((row) => cellWidth(row.text) <= 136))
})

test("the view follows the newest rows until scrolled up, then holds still and says new output arrived", () => {
  const rows = (count) => Array.from({ length: count }, (_, index) => ({ key: `r${index}`, piece: 0 }))
  assert.deepEqual(watchWindow(rows(10), 4), { start: 6, end: 10, below: 0, fresh: false })
  assert.equal(watchScroll(rows(3), 4, undefined, -1), undefined, "nothing to scroll while everything fits")
  const anchor = watchScroll(rows(10), 4, undefined, -2)
  assert.deepEqual(watchWindow(rows(10), 4, anchor), { start: 4, end: 8, below: 2, fresh: false })
  assert.deepEqual(watchWindow(rows(15), 4, anchor), { start: 4, end: 8, below: 7, fresh: true }, "new rows do not move the view")
  assert.equal(watchScroll(rows(15), 4, anchor, 100), undefined, "reaching the newest rows follows again")
  assert.equal(watchWindow(rows(15).slice(6), 4, anchor).start, 0, "an anchor that left the kept tail shows the oldest kept row")
  assert.equal(watchWindow(rows(10), 4, watchScroll(rows(10), 4, anchor, -Infinity)).start, 0)
  const wrapped = [{ key: "a", piece: 0 }, { key: "a", piece: 1 }, { key: "b", piece: 0 }, ...rows(6)]
  assert.equal(watchWindow(wrapped, 3, { key: "a", piece: 4, newest: "r5:0" }).start, 0, "a piece lost to a narrower wrap keeps its line")
})

test("the heading names the agent, its task and how far its session has got", () => {
  const card = { icon: "◆", title: "coder a", role: "CODER", statusText: "running", model: "GLM", where: "lan · slot 2" }
  const target = { title: "coder a", sessionID: "ses_1", task: { title: "Login form", state: "running" } }
  assert.deepEqual(watchHeader({ card, target, state: "working" }), { title: "◆ coder a · CODER", summary: "running · Login form (running) · GLM · lan · slot 2", state: "working" })
  assert.equal(watchHeader({ target: { title: "x" }, state: "empty" }).state, "no session yet")
  assert.equal(watchHeader({ target: { title: "x" }, state: "empty" }).title, "x")
})

test("Mission, Watch and the review mailbox stay on the running review across other assignments", () => {
  const id = "code-review"
  const other = { ...queued, review: { agent: id, id: "review-2", sessionID: "ses_other" } }
  for (const task of [
    { ...other, state: "waiting-review" },
    { ...other, state: "testing" },
    { ...other, state: "ready", review: { ...other.review, approvalID: "saved", sessionID: null } },
    { ...other, state: "reviewing", heldBy: "ses_other_main" },
    { ...other, state: "reviewing", review: { ...other.review, sessionID: null } },
  ]) {
    const tasks = [task, running]
    const card = teamPanel(status, tasks).flatMap((group) => group.items).find((entry) => entry.id === id)
    const target = watchTarget({ id, status, tasks })
    assert.deepEqual([card.task.id, target.task.id, target.sessionID, target.mail?.to], [running.id, running.id, "ses_review_1", "review-1"], task.state)
  }
})

test("a prior review cannot hide a working child session or stand in for a pending assignment", () => {
  const id = "code-review"
  const prior = { ...running, state: "approved" }
  const waiting = { ...queued, state: "waiting-review", review: { agent: id, id: "review-2", sessionID: null } }
  const target = watchTarget({ id, status, tasks: [prior], children: { [id]: ["ses_busy"] }, busy: () => true })
  assert.deepEqual([target.kind, target.sessionID, target.mail], ["helper", "ses_busy", undefined])
  const pending = watchTarget({ id, status, tasks: [prior, waiting] })
  assert.deepEqual([pending.task.id, pending.sessionID, pending.mail], [waiting.id, undefined, undefined])
  assert.equal(watchTarget({ id, status, tasks: [{ ...running, heldBy: "ses_other_main" }] }).sessionID, undefined)
})

test("a missing active session retries slowly while a removed seat stays quiet", () => {
  const target = watchTarget({ id: "code-review", status, tasks: [running] })
  const shot = { sessionID: target.sessionID, at: 5000, missing: true }
  assert.equal(watchReadDue(target, shot, 6000), false)
  assert.equal(watchReadDue(target, shot, 8000), true)
  assert.equal(watchReadDue({ ...target, sessionID: "ses_next" }, shot, 6000), true)
  assert.equal(watchReadDue({ kind: "council", sessionID: target.sessionID }, shot, 90000), false)
  assert.equal(watchReadDue({ ...target, sessionID: undefined }, shot, 90000), false)
})

test("the independent goal audit opens read-only on the reviewer's card", () => {
  const id = "code-review"
  const current = { ...status, audit: { agent: id, sessionID: "ses_verification" } }
  const tasks = [{ ...running, state: "testing" }]
  const card = teamPanel(current, tasks).flatMap((group) => group.items).find((entry) => entry.id === id)
  assert.equal(card.label, "verifying goal")
  const target = watchTarget({ id, status: current, tasks })
  assert.deepEqual([target.kind, target.sessionID, target.mail], ["audit", "ses_verification", undefined])
  assert.equal(watchTarget({ id: "explorer", status: current, tasks }).sessionID, undefined)
  assert.match(watchHeader({ target }).summary, /Independent goal verification/)
})

test("a busy session awaiting output keeps real text without implying active reasoning", () => {
  const card = { awaitingOutput: true }
  assert.equal(watchHeader({ card, target: { sessionID: "s" }, state: "working" }).state, "waiting for the model")
  const parts = [{ id: "a", type: "text", text: "Plan" }, { id: "b", type: "reasoning", text: "" }]
  assert.deepEqual(watchLines([{ info: { role: "assistant" }, parts }], card).map((line) => line.text), ["Plan"])
})
