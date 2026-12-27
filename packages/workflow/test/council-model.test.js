import { test } from "node:test"
import assert from "node:assert/strict"
import { councilCards, councilBoard, councilSummary, councilLayout, currentConsultation, activeConsultation, councilMissionCards, memberLook, memberSeats, memberMessages, memberProgress, turnError, btwView, btwStep, btwKey, BTW_KEPT, COUNCIL_CARD_HEIGHT } from "../src/ui/council-model.js"
import { sessionUsage } from "../src/usage.js"
import { memberLabel } from "../src/council-board.js"
import { cellWidth } from "../src/ui/cells.js"

const row = (name, extra = {}) => ({ name, enabled: true, description: `${name} checks things`, model: "main40/coordinator", modelName: "GLM-5.3", destination: "lan:8000",
  effort: "default", avatar: null, color: null, forkContext: false, start: "cold", spendCap: null, revision: "{}", ...extra })
const seat = (name, letter, status = "ready", extra = {}) => ({ name, letter, start: "cold", status, sessionID: `ses_${name}`, note: null, sandbox: null, ...extra })
const consultation = (id, phase, members, extra = {}) => ({ id, kind: "council", phase, members, requests: [], result: null, question: `Question ${id}`, origin: "user", urgency: "normal", createdAt: 1000, ...extra })

test("cards follow the newest running consultation: labels, thinking, waiting and failed members", () => {
  const rows = [row("skeptic"), row("glimmer"), row("sage"), row("scout", { enabled: false })]
  const older = consultation("council-00000001", "reported", [seat("skeptic", "A"), seat("glimmer", "B")], { createdAt: 1000,
    result: { members: [{ name: "skeptic", reported: true, verdict: "object" }, { name: "glimmer", reported: false, verdict: null }], agreement: { object: 1 }, objections: [], unverified: false } })
  const running = consultation("council-00000002", "discussion", [seat("glimmer", "A", "ready"), seat("sage", "B", "failed", { note: "could not start: refused" })], { createdAt: 2000 })
  const side = { ...consultation("btw-00000003", "opening", [seat("skeptic", "A", "creating")]), kind: "btw", createdAt: 3000 }
  const cards = Object.fromEntries(councilCards({ rows, consultations: [older, running, side] }).map((card) => [card.name, card]))
  assert.equal(cards.glimmer.status, "thinking")
  assert.equal(cards.glimmer.activity, "thinking")
  assert.equal(cards.sage.activity, "error")
  assert.equal(cards.skeptic.activity, "idle", "a reported member rests")
  assert.equal(cards.glimmer.label, "A", "its label in the running consultation, not the older one")
  assert.equal(cards.glimmer.consultation, "council-00000002")
  assert.equal(cards.sage.status, "failed")
  assert.equal(cards.sage.note, "could not start: refused")
  assert.equal(cards.sage.stateColor, "error")
  assert.equal(cards.skeptic.status, "reported", "a /btw consultation is not the council's")
  assert.equal(cards.skeptic.label, "", "no label outside a running consultation")
  assert.equal(cards.scout.status, "off")
  assert.equal(cards.scout.revision, "{}", "the row's fields stay on the card for the actions")

  const waiting = councilCards({ rows, consultations: [{ ...running, phase: "waiting" }] })
  assert.equal(waiting.find((card) => card.name === "glimmer").status, "waiting")
  assert.equal(waiting.find((card) => card.name === "skeptic").status, "idle", "a member in no consultation is idle")
})

test("an ended consultation shows reported only for members that reported, and failed for a failed one", () => {
  const rows = [row("skeptic"), row("glimmer"), row("sage")]
  const ended = consultation("council-00000001", "reported", [seat("skeptic", "A"), seat("glimmer", "B"), seat("sage", "C", "unknown")], {
    result: { members: [{ name: "skeptic", reported: true, verdict: "support" }, { name: "glimmer", reported: false, verdict: null }], agreement: { support: 1 }, objections: [], unverified: false } })
  const statuses = councilCards({ rows, consultations: [ended] }).map((card) => card.status)
  assert.deepEqual(statuses, ["reported", "idle", "failed"])
  const failed = councilCards({ rows, consultations: [{ ...ended, phase: "failed" }] }).map((card) => card.status)
  assert.deepEqual(failed, ["failed", "failed", "failed"])
  assert.equal(councilCards({ rows: [row("skeptic", { enabled: false })], consultations: [{ ...ended, phase: "opening" }] })[0].status, "thinking",
    "a member disabled mid-consultation still shows its work there")
})

test("labels beyond Z stay distinct on cards and on the board", () => {
  const names = Array.from({ length: 30 }, (_, index) => `m${index}`)
  const running = consultation("council-0000000a", "opening", names.map((name, index) => seat(name, memberLabel(index))))
  const cards = councilCards({ rows: names.map((name) => row(name)), consultations: [running] })
  assert.deepEqual(cards.slice(24, 30).map((card) => card.label), ["Y", "Z", "AA", "AB", "AC", "AD"])
  assert.equal(new Set(cards.map((card) => card.label)).size, 30)
  const board = councilBoard(running, [{ seq: 1, member: "m27", kind: "opening", text: "Run the tests", verdict: "concerns" }])
  assert.equal(board[0].who, "AB m27")
})

test("the board lists posts in seq order, marks verdict changes and names main and investigations", () => {
  const record = consultation("council-0000000b", "discussion", [seat("skeptic", "A"), seat("glimmer", "B")])
  const posts = [
    { seq: 3, member: "skeptic", kind: "discussion", text: "Still broken after the fix\nsee the log", verdict: "object", askLetter: "B" },
    { seq: 1, member: "skeptic", kind: "opening", text: "The canvas stays blank", verdict: "concerns" },
    { seq: 2, member: "glimmer", kind: "opening", text: "Looks fine", verdict: "support", request: { scope: "tests", question: "Run the e2e suite" } },
    { seq: 4, member: "glimmer", kind: "discussion", pass: true },
    { seq: 5, member: null, kind: "investigation", answers: "req-1", text: "Answer to req-1: 3 of 40 fail" },
    { seq: 6, member: null, kind: "investigation", answers: "req-2", declined: true, text: "Main declined req-2: out of scope" },
    { seq: 7, member: "skeptic", kind: "discussion", text: "Agreed", verdict: "object" },
  ]
  const board = councilBoard(record, posts, 20)
  assert.deepEqual(board.map((item) => item.seq), [1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual(board.map((item) => item.who), ["A skeptic", "B glimmer", "A skeptic", "B glimmer", "Investigation", "Main", "A skeptic"])
  assert.deepEqual(board.map((item) => item.changed), [false, false, true, false, false, false, false])
  assert.equal(board[2].previous, "concerns")
  assert.equal(board[2].ask, "B")
  assert.equal(board[2].text, "Still broken after …", "one line, clipped to the width")
  assert.ok(board.every((item) => cellWidth(item.text) <= 20))
  assert.equal(board[1].request, "Run the e2e suite")
  assert.equal(board[3].pass, true)
  assert.equal(board[3].text, "passes")
  assert.equal(board[4].answers, "req-1")
  assert.equal(board[5].declined, true)
  assert.deepEqual(councilBoard(undefined, posts), [])
})

test("the summary lists council consultations newest first with agreement, objections, verification and age", () => {
  const now = 10 * 3600 * 1000
  const summary = councilSummary([
    consultation("council-00000001", "reported", [], { createdAt: now - 2 * 3600 * 1000, question: "Is the login flow done?\nCheck it",
      result: { agreement: { support: 2, object: 1 }, objections: ["obj-00000001", "obj-00000002"], unverified: true, members: [] } }),
    consultation("council-00000002", "discussion", [], { createdAt: now - 90 * 1000 }),
    { ...consultation("btw-00000003", "reported", []), kind: "btw", createdAt: now },
  ], now, 12)
  assert.deepEqual(summary.map((item) => item.id), ["council-00000002", "council-00000001"])
  assert.deepEqual(summary[1], { id: "council-00000001", question: "Is the logi…", phase: "reported", active: false, origin: "user",
    agreement: "2 support · 1 object", objections: 2, unverified: true, age: "2h" })
  assert.equal(summary[0].active, true)
  assert.equal(summary[0].agreement, "")
  assert.equal(summary[0].age, "1m")
})

test("the shown consultation is the picked one, else the newest running, else the newest", () => {
  const ended = consultation("council-00000001", "reported", [], { createdAt: 3000 })
  const running = consultation("council-00000002", "closing", [], { createdAt: 2000 })
  const side = { ...consultation("btw-00000003", "opening", []), kind: "btw", createdAt: 4000 }
  assert.equal(currentConsultation([ended, running, side]).id, "council-00000002")
  assert.equal(currentConsultation([ended, running], "council-00000001").id, "council-00000001")
  assert.equal(currentConsultation([ended, running], "council-gone").id, "council-00000002")
  assert.equal(currentConsultation([ended]).id, "council-00000001")
  assert.equal(currentConsultation([]), undefined)
  assert.equal(activeConsultation([ended, side]), undefined)
  assert.equal(activeConsultation([ended, running]).id, "council-00000002")
})

test("the layout fits 80x24, 160x46 and 239x66", () => {
  assert.deepEqual(councilLayout(80, 24), { mode: "narrow", cardsPerRow: 2, cardRows: 1, boardWidth: 80, sideWidth: 0, tabs: ["members", "board", "objections", "past"] })
  assert.deepEqual(councilLayout(160, 46), { mode: "wide", cardsPerRow: 3, cardRows: 3, boardWidth: 109, sideWidth: 50, tabs: [] })
  assert.deepEqual(councilLayout(239, 66), { mode: "wide", cardsPerRow: 4, cardRows: 3, boardWidth: 167, sideWidth: 71, tabs: [] })
  assert.equal(councilLayout(120, 40).mode, "medium")
  assert.equal(councilLayout(160, 24).mode, "narrow", "a short terminal uses tabs")
  for (const [width, height] of [[80, 24], [160, 46], [239, 66], [120, 40], [100, 30], [60, 20]]) {
    const layout = councilLayout(width, height)
    assert.equal(layout.boardWidth + (layout.sideWidth ? layout.sideWidth + 1 : 0), width, `${width}x${height} uses the whole width`)
    assert.ok(layout.cardsPerRow * 34 + (layout.cardsPerRow - 1) * 2 <= layout.boardWidth || layout.cardsPerRow === 1, `${width}x${height} cards are at least 34 wide`)
    const board = height - 3 - 1 - (layout.mode === "narrow" ? 1 : 1 + layout.cardRows * COUNCIL_CARD_HEIGHT)
    assert.ok(board >= 12 || layout.mode === "narrow" || layout.cardRows === 1, `${width}x${height} leaves the board 12 rows`)
  }
})

test("Mission control gets enabled members as council cards with their own look", () => {
  const cards = councilCards({ rows: [row("skeptic", { avatar: "critter", color: "accent", start: "fork" }), row("glimmer", { avatar: "owl" }), row("scout", { enabled: false })],
    consultations: [consultation("council-00000001", "discussion", [seat("skeptic", "A"), seat("glimmer", "B", "failed", { note: "registration failed" })])] })
  const owl = { name: "owl", width: 5, height: 3, states: {} }
  const mission = councilMissionCards(cards, { avatars: new Map([["owl", owl]]) })
  assert.deepEqual(mission.map((card) => card.id), ["council:skeptic", "council:glimmer"])
  assert.ok(mission.every((card) => card.role === "COUNCIL" && card.group === "council"))
  // A member saved on a pack the team's roles wear (the reviewers' cat) is drawn in a council pack.
  assert.deepEqual([mission[0].pack, mission[0].color, mission[0].activity, mission[0].statusText, mission[0].where], ["sage", "accent", "thinking", "A · thinking", "lan:8000 · fork"])
  assert.deepEqual([mission[1].pack, mission[1].custom, mission[1].color, mission[1].activity, mission[1].problem], ["gear", owl, "success", "error", "registration failed"])
  assert.deepEqual(memberLook(row("plain")), { pack: "sage", custom: undefined, icon: "❖", color: "success" })
  // Members without a pack of their own take the council packs no other member shows, in turn.
  const packs = councilCards({ rows: [row("a", { avatar: "gear" }), row("b"), row("c"), row("d", { avatar: "my-face" }), row("e")] }).map((card) => memberLook(card).pack)
  assert.deepEqual(packs, ["gear", "sage", "flask", "sage", "gear"])
})

test("a member wears an extra pack chosen for it, and the others still take council packs", () => {
  const packs = councilCards({ rows: [row("a", { avatar: "knight" }), row("b"), row("c", { avatar: "saucer" }), row("d", { avatar: "bot" })] }).map((card) => memberLook(card).pack)
  assert.deepEqual(packs, ["knight", "sage", "saucer", "gear"])
})

test("the /btw panel shows the request's progress and only the fork's reply to its own turn", () => {
  const request = { version: 1, id: "creq-0a1b2c3d", kind: "btw", question: "Why is the canvas blank?", urgency: "background", owner: "ses_main", createdAt: 1000, status: "pending" }
  assert.deepEqual(btwView({ request }), { status: "waiting", label: "waiting for the server", answer: "", sessionID: null, consultation: null })
  assert.equal(btwView({ request: { ...request, status: "refused", reason: "main's server has no free opening" } }).label, "refused: main's server has no free opening")

  const consultation = { id: "btw-0a1b2c3d", kind: "btw", phase: "opening", members: [seat("btw", "A", "ready", { sessionID: "ses_fork" })], result: null }
  const parts = { msg_old: [{ type: "text", text: "Main's last answer, copied by the fork" }],
    msg_step1: [{ type: "reasoning", text: "thinking" }, { type: "text", text: "Checking the renderer." }], msg_step2: [{ type: "text", text: "The draw loop never starts.", synthetic: false }, { type: "text", text: "hidden", synthetic: true }] }
  const messages = [{ id: "msg_old", role: "assistant", parentID: "msg_main" }, { id: "msg_turn", role: "user" },
    { id: "msg_step1", role: "assistant", parentID: "msg_turn" }, { id: "msg_step2", role: "assistant", parentID: "msg_turn" }]
  const answering = btwView({ request: { ...request, consultation: consultation.id }, consultation, turn: { messageID: "msg_turn" }, messages, partsOf: (id) => parts[id] ?? [] })
  assert.equal(answering.status, "answering")
  assert.equal(answering.sessionID, "ses_fork")
  assert.equal(answering.answer, "Checking the renderer.\n\nThe draw loop never starts.")
  assert.equal(btwView({ request, consultation, messages, partsOf: (id) => parts[id] ?? [] }).answer, "", "without the turn, the copied history is never the answer")

  const reported = btwView({ request, consultation: { ...consultation, phase: "reported", result: { answer: "Final answer" } } })
  assert.deepEqual([reported.status, reported.answer], ["answered", "Final answer"])
  assert.equal(btwView({ request, consultation: { ...consultation, phase: "failed", endedReason: "no council member could start" } }).label, "refused: no council member could start")
})

test("a member disabled while seated in a running consultation stays visible with its live status, marked off after it", () => {
  const rows = [row("skeptic", { enabled: false }), row("glimmer", { enabled: false }), row("sage", { enabled: false }), row("scout", { enabled: false })]
  const running = consultation("council-00000001", "discussion", [seat("skeptic", "A", "ready"), seat("glimmer", "B", "failed"), seat("sage", "C", "unknown")])
  const ended = consultation("council-00000000", "reported", [seat("scout", "A")], { createdAt: 500, result: { members: [{ name: "scout", reported: true, verdict: "support" }] } })
  const cards = councilCards({ rows, consultations: [running, ended] })
  assert.deepEqual(cards.map((card) => [card.name, card.status, card.offAfter]), [["skeptic", "thinking", true], ["glimmer", "failed", false], ["sage", "failed", false], ["scout", "off", false]])
  const waiting = councilCards({ rows, consultations: [{ ...running, phase: "waiting" }] })
  assert.deepEqual([waiting[0].status, waiting[0].offAfter], ["waiting", true])
  const mission = councilMissionCards(cards)
  assert.deepEqual(mission.map((card) => card.id), ["council:skeptic"], "only seated, working members stay; disabled ones seated nowhere active are hidden")
  assert.equal(mission[0].statusText, "A · thinking · off after this consultation")
  assert.equal(mission[0].activity, "thinking")
})

test("the /btw panel: unpinned, a question replaces the last; pinned, questions join it and it outlasts other screens; closing closes every question", () => {
  const ask = (id) => ({ type: "ask", request: { id, question: `Q ${id}` }, focus: false })
  const ids = (step) => step.panel?.entries.map((request) => request.id)
  const first = btwStep(undefined, ask("creq-00000001"))
  assert.deepEqual([ids(first), first.panel.pinned, first.panel.focused, first.closed], [["creq-00000001"], false, false, []], "an inline question docks it without the keys")
  const follow = btwStep(first.panel, { ...ask("creq-00000002"), focus: true, followUp: true })
  assert.deepEqual([ids(follow), follow.panel.pinned, follow.closed], [["creq-00000001", "creq-00000002"], false, []])
  const replaced = btwStep(first.panel, { ...ask("creq-00000002"), focus: true })
  assert.deepEqual([ids(replaced), replaced.panel.focused, replaced.closed.map((request) => request.id)], [["creq-00000002"], true, ["creq-00000001"]])
  assert.deepEqual(btwStep(replaced.panel, ask("creq-00000002")), { panel: replaced.panel, closed: [] }, "the same request shown twice is one question")
  const pinned = btwStep(replaced.panel, { type: "pin" }).panel
  const joined = btwStep(pinned, ask("creq-00000003"))
  assert.deepEqual([ids(joined), joined.panel.pinned, joined.closed], [["creq-00000002", "creq-00000003"], true, []], "pinned, a follow-up goes into the same panel")
  const covered = btwStep({ ...joined.panel, focused: true }, { type: "covered" })
  assert.deepEqual([ids(covered), covered.panel.focused, covered.closed], [["creq-00000002", "creq-00000003"], false, []], "a pinned panel waits under a full-screen view, without the keys")
  const gone = btwStep(replaced.panel, { type: "covered" })
  assert.deepEqual([gone.panel, gone.closed.map((request) => request.id)], [undefined, ["creq-00000002"]], "an unpinned one closes")
  assert.deepEqual(btwStep(covered.panel, { type: "focus" }).panel.focused, true)
  assert.deepEqual(btwStep({ ...covered.panel, focused: true }, { type: "leave" }).panel.focused, false)
  const closed = btwStep(covered.panel, { type: "close" })
  assert.deepEqual([closed.panel, closed.closed.map((request) => request.id)], [undefined, ["creq-00000002", "creq-00000003"]])
  assert.deepEqual(btwStep(undefined, { type: "close" }), { panel: undefined, closed: [] })
  const full = Array.from({ length: BTW_KEPT }, (_, index) => `creq-1${String(index).padStart(7, "0")}`).reduce((panel, id) => btwStep(panel, ask(id)).panel, pinned)
  const overflow = btwStep(full, ask("creq-ffffffff"))
  assert.equal(overflow.panel.entries.length, BTW_KEPT)
  assert.deepEqual([overflow.panel.entries.at(-1).id, overflow.closed.length], ["creq-ffffffff", 1], "a pinned panel keeps the newest questions")
})

test("the /btw panel takes no key unless focused, and never Ctrl, Meta or Super combinations (Ctrl+V pastes an image) or the runtime's leader", () => {
  const key = (name, modifiers = {}) => ({ name, ctrl: false, meta: false, super: false, shift: false, ...modifiers })
  const focused = { focused: true, dialog: false, leader: false, afterLeader: false }
  for (const event of [key("v", { ctrl: true }), key("v", { meta: true }), key("v", { super: true }), key("c", { ctrl: true }), key("x", { ctrl: true }), key("z", { ctrl: true }), key("left", { meta: true })])
    assert.deepEqual(btwKey(event, focused), { take: false }, JSON.stringify(event))
  for (const name of ["a", "s", "x", "escape", "return", "v", "space"]) {
    assert.deepEqual(btwKey(key(name), { ...focused, focused: false }), { take: false }, `unfocused, ${name} stays the chat's`)
    assert.deepEqual(btwKey(key(name), { ...focused, dialog: true }), { take: false }, `under a dialog, ${name} is the dialog's`)
  }
  assert.deepEqual(btwKey(key("x", { ctrl: true }), { ...focused, leader: true }), { take: false }, "the leader goes to the runtime")
  assert.deepEqual(btwKey(key("w"), { ...focused, afterLeader: true }), { take: false }, "so Ctrl+X W reaches the runtime's toggle")
  assert.deepEqual(btwKey(key("t"), focused), { take: true, action: "talk" })
  assert.deepEqual(btwKey(key("s"), focused), { take: true, action: "send" })
  assert.deepEqual(btwKey(key("escape"), focused), { take: true, action: "close" }, "Esc closes the panel and never interrupts main")
  assert.deepEqual(btwKey(key("pageup"), focused), { take: true, scroll: -10 })
  assert.deepEqual(btwKey(key("tab"), focused), { take: true, action: undefined }, "an unused plain key stays out of the runtime's commands")
  assert.deepEqual(btwKey(key("P", { shift: true }), focused), { take: true, action: undefined })
})

// Where a seat's model runs, as the council engine snapshots it: a llama.cpp server with slots.
const placed = (alias, slot) => ({ model: { reference: `bench/${alias}`, providerID: "bench", alias,
  provider: { kind: "openai-compatible", baseURL: "http://bench.invalid:8031/v1", contextSource: "llama.cpp", apiKeyEnv: "BENCH_KEY",
    models: { [alias]: { id: `fixture-${alias}`, name: `Bench ${alias}`, context: 262144, slot } } } } })
const tokens = (input, output, read = 0) => ({ input, output, reasoning: 0, cache: { read, write: 0 } })

test("a seated member is measured from its own seat as an agent is; a fork counts only the replies to its turns", () => {
  const running = consultation("council-00000005", "discussion", [
    seat("sage", "A", "ready", { snapshot: placed("council", 0), agent: "council" }),
    seat("skeptic", "B", "ready", { start: "fork", agent: "nurel", sessionID: "ses_fork", snapshot: placed("fork", 1) }),
    seat("ghost", "C", "ready", { start: "fork", removed: true })])
  const turns = { [running.id]: [{ n: 2, member: "skeptic", kind: "opening", status: "dispatched", messageID: "msg_fork_turn" }, { n: 1, member: "sage", kind: "opening", status: "dispatched", messageID: "msg_sage_turn" }] }
  const cards = councilCards({ rows: [row("sage"), row("skeptic", { start: "fork" }), row("ghost")], consultations: [running], turns })
  const seats = memberSeats(cards, [running], turns)
  assert.deepEqual(seats.map((item) => [item.id, item.sessionID, item.agent, item.reference, item.context, item.slotsURL, item.slotsKeyEnv, item.slot, item.status, item.turns.map((turn) => turn.n)]), [
    ["council:sage", "ses_sage", "council", "bench/council", 262144, "http://bench.invalid:8031/slots", "BENCH_KEY", 0, "running", [1]],
    ["council:skeptic", "ses_fork", "nurel", "bench/fork", 262144, "http://bench.invalid:8031/slots", "BENCH_KEY", 1, "running", [2]]], "a fork seat removed with its consultation has no session to read")
  const plain = consultation("council-00000004", "discussion", [seat("sage", "A")])
  assert.deepEqual(memberSeats(councilCards({ rows: [row("sage")], consultations: [plain] }), [plain]).map((item) => [item.reference, item.slotsURL, item.agent]),
    [["main40/coordinator", undefined, "council"]], "a seat recorded without its snapshot runs the member's own model")

  const fork = [{ id: "msg_main_copy", role: "assistant", parentID: "msg_main", providerID: "bench", modelID: "fork", tokens: tokens(200000, 900) },
    { id: "msg_fork_turn", role: "user" }, { id: "msg_fork_reply", role: "assistant", parentID: "msg_fork_turn", providerID: "bench", modelID: "fork", tokens: tokens(50000, 300) }]
  const cold = [{ id: "msg_sage_turn", role: "user" }, { id: "msg_sage_reply", role: "assistant", parentID: "msg_sage_turn", providerID: "bench", modelID: "council", tokens: tokens(100000, 800, 12000) }]
  assert.deepEqual(memberMessages(seats[1], fork).map((message) => message.id), ["msg_fork_reply"], "main's copied history is never the fork's own")
  assert.deepEqual(memberMessages(seats[1], fork.slice(0, 2)), [], "before its first reply a fork holds nothing of its own")
  assert.equal(memberMessages(seats[0], cold), cold, "a cold seat's session is all its own")
  const usage = (item, messages) => sessionUsage(memberMessages(item, messages), [], item.reference, item.context)
  const live = {
    sage: { context: 262144, usage: usage(seats[0], cold), slot: { phase: "prompt", read: 12288, reused: 0, rate: 900 }, timing: { firstByteMs: 1234 } },
    skeptic: { context: 262144, usage: usage(seats[1], fork), slot: { phase: "generating", tokens: 300, rate: 38 }, part: { type: "text" }, series: [30, 36, 38] },
  }
  const mission = Object.fromEntries(councilMissionCards(cards, { live }).map((card) => [card.id, card]))
  const sage = mission["council:sage"]
  const skeptic = mission["council:skeptic"]
  assert.deepEqual([sage.activity, sage.reading, sage.tps, sage.ctx.text], ["reading", { read: "12K", rate: 900 }, undefined, "43% 110.2K/256K"], "its server reading its prompt, and the context its seat holds")
  assert.equal(sage.lastTurn, "Last turn 109.4K in · 800 out · first byte 1.2 s")
  assert.deepEqual([skeptic.activity, skeptic.tps, skeptic.ctx.text, skeptic.series], ["writing", 38, "19% 49.1K/256K", [30, 36, 38]], "the fork's own reply, not main's 76%")
  assert.equal(mission["council:ghost"].ctx, undefined, "nothing measured shows as —")
})

test("a member's card says what it does and what the board waits for, and what went wrong", () => {
  const now = 10 * 60000
  const running = consultation("council-00000006", "discussion", [seat("sage", "A"), seat("skeptic", "B"), seat("owl", "C", "failed", { note: "could not start: refused" })],
    { settings: { postsPerMember: 3 }, board: { posts: { sage: 1, skeptic: 0 }, bonus: 0 }, updatedAt: now - 90000 })
  const turn = (n, member, kind, status, extra = {}) => ({ n, member, kind, status, reminder: false, messageID: `msg_${n}`, createdAt: now - 200000, ...extra })
  const opened = [turn(1, "sage", "opening", "posted"), turn(2, "skeptic", "opening", "posted"), turn(3, "sage", "discussion", "posted")]
  const turns = [...opened, turn(4, "skeptic", "discussion", "dispatched", { dispatchedAt: now - 80000 })]
  const progress = (name, list = turns, extra = {}) => memberProgress({ consultation: running, name, turns: list, now, ...extra })
  assert.deepEqual(progress("skeptic"), { running: true, text: "discussion 1/3 · 1m", detail: "discussion 1 of 3 turn, running 1m", problem: "", notice: "" })
  assert.deepEqual(progress("sage"), { text: "waits for B skeptic · 1m", detail: "waits for B skeptic's discussion post · 1m", problem: "", notice: "" })
  assert.deepEqual(progress("owl"), { text: "failed", detail: "could not take part: could not start: refused", problem: "could not start: refused", notice: "" })
  assert.equal(progress("skeptic", turns, { error: "workflow_council_post: It is not your turn on the board; stop now" }).notice,
    "last call: workflow_council_post: It is not your turn on the board; stop now", "a refused call in its open turn")
  assert.equal(progress("skeptic", [...opened, turn(4, "skeptic", "discussion", "claimed")]).text, "discussion 1/3 · queued")

  const failed = progress("skeptic", [...opened, turn(4, "skeptic", "discussion", "failed", { error: "server error 500: out of memory" })])
  assert.deepEqual(failed, { text: "discussion 1/3 failed", detail: "no turn open; the board last moved 1m ago", problem: "discussion 1/3 failed: server error 500: out of memory", notice: "" })
  assert.equal(progress("sage", [...opened, turn(4, "skeptic", "discussion", "failed")]).text, "waits for the next turn · 1m", "a stalled board shows how long it has not moved")
  assert.equal(progress("skeptic", [...opened, turn(4, "skeptic", "discussion", "interrupted")]).notice, "discussion 1/3 interrupted")
  assert.equal(progress("skeptic", [...opened, turn(4, "skeptic", "discussion", "no-post")]).notice, "", "a discussion turn without a post is a pass")

  const opening = { ...running, phase: "opening", board: null }
  const reminder = [turn(1, "sage", "opening", "posted"), turn(2, "skeptic", "opening", "no-post"), turn(3, "skeptic", "opening", "dispatched", { reminder: true, dispatchedAt: now - 30000 })]
  assert.deepEqual(memberProgress({ consultation: opening, name: "skeptic", turns: reminder, now }),
    { running: true, text: "opening reminder · 30s", detail: "opening turn, running 30s · reminder sent", problem: "", notice: "" })
  const parallel = [turn(1, "sage", "opening", "dispatched", { dispatchedAt: now - 45000 }), turn(2, "skeptic", "opening", "dispatched", { dispatchedAt: now - 20000 }), turn(3, "owl", "opening", "posted")]
  assert.equal(memberProgress({ consultation: { ...opening, members: [...opening.members.slice(0, 2), seat("owl", "C")] }, name: "owl", turns: parallel, now }).text, "waits for A, B · 45s")
  assert.equal(memberProgress({ consultation: opening, name: "sage", turns: [], now }).text, "starting")

  const waiting = { ...running, phase: "waiting", waitingSince: now - 120000, requests: [{ id: "req-1", status: "open" }] }
  assert.equal(memberProgress({ consultation: waiting, name: "sage", turns: opened, now }).detail, "waits for main's answer to a request · 2m")
  assert.equal(memberProgress({ consultation: { ...running, reason: "its driver stopped: the lease went stale" }, name: "sage", turns, now }).notice, "its driver stopped: the lease went stale",
    "a reason the server wrote leads")

  const cards = Object.fromEntries(councilCards({ rows: [row("sage"), row("skeptic")], consultations: [running], turns: { [running.id]: turns } }).map((card) => [card.name, card]))
  assert.deepEqual([cards.skeptic.status, cards.sage.status, cards.sage.activity], ["thinking", "idle", "idle"], "one member speaks at a time; the one whose turn it is not waits")
  assert.equal(councilCards({ rows: [row("sage")], consultations: [running] })[0].status, "thinking", "before its turns are read, a seated member counts as at work")
  const mission = Object.fromEntries(councilMissionCards(Object.values(cards), { consultations: [running], turns: { [running.id]: turns }, now }).map((card) => [card.id, card]))
  assert.equal(mission["council:sage"].statusText, "A · waits for B skeptic · 1m")
  assert.equal(mission["council:skeptic"].statusText, "B · discussion 1/3 · 1m")
  assert.equal(mission["council:skeptic"].progress.detail, "discussion 1 of 3 turn, running 1m")
  assert.deepEqual([mission["council:skeptic"].restartable, mission["council:sage"].restartable], [true, false], "only the member whose turn runs has one to restart")
})

test("a turn's last error is a reply's server error, else a refused or failed tool call", () => {
  const parts = { msg_a: [{ type: "tool", tool: "bash", state: { status: "completed" } }, { type: "tool", tool: "workflow_council_post", state: { status: "error", error: "It is not your turn on the board; stop now" } }] }
  const partsOf = (id) => parts[id] ?? []
  assert.equal(turnError([{ id: "msg_a" }], partsOf), "workflow_council_post: It is not your turn on the board; stop now")
  assert.equal(turnError([{ id: "msg_a" }, { id: "msg_b", error: { name: "APIError", data: { message: "server error 500" } } }], partsOf), "server error 500")
  assert.equal(turnError([{ id: "msg_b", error: { name: "MessageAbortedError" } }], partsOf), "MessageAbortedError")
  assert.equal(turnError([{ id: "msg_b" }], partsOf), undefined)
})
