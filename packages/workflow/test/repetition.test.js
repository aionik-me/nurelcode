import { test } from "node:test"
import assert from "node:assert/strict"
import { REPETITION_ERROR, TAIL_CHARS, repetitionDetector, repetitionGuard, stopMessage, stopSummary } from "../src/repetition.js"
import { gatewayOutage } from "../src/gateway-outage.js"
import { retainReasoning } from "../src/generation-runtime.js"
import { retriedWords } from "../src/engine/index.js"
import { degenerate, deltas, gdscriptProse, quotedCalls, testTitles } from "./fixtures/repetition-corpus.js"
import { replyStream } from "../src/reply-stream.js"

// Coder 3's live reply on flashnext (beta.97): 423,427 characters of reasoning that became one chain of
// clauses, each opening a parenthesis it never closed, with fresh words in each, so no phrase repeats.
const WORDS = ("props hangar massing roof truss facade apron gantry beam deck column plinth canopy louvre mullion spandrel soffit parapet cladding bracing footing "
  + "slab joist rafter purlin girder arch vault dome spire lintel corbel bay nave aisle transept buttress pier pilaster cornice frieze architrave capital shaft "
  + "pediment tympanum keystone voussoir impost abutment pendentive drum lantern oculus coffer rib tracery transom sill jamb reveal turret gatehouse runway taxiway").split(" ")
function chain(length, seed = 42) {
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const word = () => WORDS[Math.floor(random() * WORDS.length)]
  const shapes = [() => `(the ${word()}'s `, () => `(the ${word()} of the ${word()}, `, () => `(which the ${word()} `, () => `(the ${word()} and ${word()} `, () => `(its ${word()} `]
  const pieces = ["Let me place the props relative to the hangar. The position of "]
  while (pieces.join("").length < length) pieces.push(shapes[Math.floor(random() * shapes.length)]())
  return pieces
}
const trips = (pieces, channel = "reasoning") => {
  const detect = repetitionDetector(channel)
  const at = pieces.findIndex((piece) => detect(piece))
  return at < 0 ? undefined : pieces.slice(0, at + 1).join("").length
}

test("reasoning that degenerates into a chain of parentheses it never closes stops within a few hundred characters", async () => {
  const tripped = trips(chain(423427))
  assert.ok(tripped !== undefined, "the live chain stops")
  assert.ok(tripped < 1200, `it stopped after ${tripped} characters, not 423,427`)
  // Through the request path's guard: the stream fails with the guard's own error, which is no outage.
  const events = chain(20000).map((piece) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: piece } }] })}\n\n`).join("")
  const controller = new AbortController()
  const guarded = replyStream(new Response(events, { headers: { "content-type": "text/event-stream" } }), { abort: controller, observers: [repetitionGuard()] })
  await assert.rejects(guarded.text(), (error) => error.message.startsWith(`${REPETITION_ERROR}: reasoning opened 24 parentheses within `))
  assert.equal(controller.signal.aborted, true)
  assert.equal(gatewayOutage(REPETITION_ERROR), undefined, "a repetition stop is not continued as a model outage")
})

test("long reasoning that nests, quotes code or lists in parentheses runs on", () => {
  const seeded = (seed) => () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
  const random = seeded(7)
  const word = () => WORDS[Math.floor(random() * WORDS.length)]
  // Prose that nests parentheses up to four deep and closes them, for 200,000 characters.
  const prose = Array.from({ length: 4000 }, (_, index) => {
    const depth = 1 + index % 4
    return `The ${word()} carries the ${word()} ${"(".repeat(depth)}that is, the ${word()} next to the ${word()}${")".repeat(depth)}, so the ${word()} stays level. `
  })
  assert.equal(trips(prose), undefined, "nested, closed parentheses")
  // Code a model reasons about: deep calls that close as they go, and a Lisp form nested ten deep.
  const code = Array.from({ length: 3000 }, (_, index) => `const v${index} = f(g(h(i(j(k(l(m(${index}, n(o(p(${index}))))))))))); `)
  assert.equal(trips(code), undefined, "deep calls that close")
  const lisp = Array.from({ length: 2000 }, (_, index) => `(defun f${index} (x) (let ((a (car x)) (b (cdr x))) (if (null a) (list (cons b (f${index} (rest a)))) (g (h (i (j (k a))))))))\n`)
  assert.equal(trips(lisp), undefined, "a Lisp form ten deep")
  // Enumerations and smileys that leave parentheses unbalanced, spread through long reasoning.
  const loose = Array.from({ length: 3000 }, (_, index) => `${index % 7 === 0 ? "1) " : ""}The ${word()} beside the ${word()} ${index % 50 === 0 ? ":( " : ""}needs a second look. `)
  assert.equal(trips(loose), undefined, "an occasional unclosed parenthesis")
  // The answer channel is left alone: a nested chain there is the user's to judge.
  assert.equal(trips(chain(20000), "text"), undefined)
})

test("varied reasoning that quotes calls runs on, and every degenerate loop still stops, each by its check", () => {
  const run = (text, channel = "reasoning") => {
    const detect = repetitionDetector(channel)
    const pieces = deltas(text)
    for (const [index, piece] of pieces.entries()) {
      const stop = detect(piece)
      if (stop) return { ...stop, at: pieces.slice(0, index + 1).join("").length }
    }
    return undefined
  }
  for (const [name, text] of Object.entries({ "quoted calls": quotedCalls(), "quoted calls, 200K": quotedCalls(200000, 3), "test titles": testTitles(), "GDScript in prose": gdscriptProse() })) {
    assert.ok(text.length >= 30000)
    assert.equal(run(text), undefined, `${name} runs on as reasoning`)
    assert.equal(run(text, "text"), undefined, `${name} runs on as text`)
  }
  // Eight more draws of the Godot coder's reasoning: the old check stopped each within 2,000 characters.
  for (let seed = 1; seed <= 8; seed++) assert.equal(run(quotedCalls(40000, seed * 97)), undefined, `quoted calls, seed ${seed}`)
  const expected = {
    "a sentence quoting a call, repeated": "short", "let-me sentences": "sentences", "a parenthesis chain": "nesting", "an identical line": "short",
    "one coordinate repeated": "short", "a table border": "cycle", "a paragraph repeated": "short", "two quoted calls alternating": "short",
  }
  for (const [name, text] of Object.entries(degenerate())) {
    const stop = run(text)
    assert.equal(stop?.check, expected[name], `${name} stops by ${expected[name]}`)
    assert.ok(stop.at < 9000, `${name} stops within 9,000 characters (${stop.at})`)
  }
  // A call's parenthesis closes as code does, and a clause opened after it still counts.
  const mixed = repetitionDetector()
  assert.equal(["`t.num(` ", ...Array.from({ length: 30 }, (_, index) => `(the ${WORDS[index]} `)].map((piece) => mixed(piece)).find(Boolean)?.check, "nesting")
})

test("a stop says which check fired, its counts and the repeated unit, in the error and to onStop", async () => {
  const stops = []
  const loop = "cz=357, ".repeat(3000)
  const events = deltas(`Checking the arena bounds with token sk-live${"a".repeat(24)} first. ${loop}`).map((piece) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: piece } }] })}\n\n`).join("")
  const controller = new AbortController()
  const guarded = replyStream(new Response(events, { headers: { "content-type": "text/event-stream" } }), { abort: controller, observers: [repetitionGuard((stop) => stops.push(stop))] })
  const error = await guarded.text().then(() => undefined, (failure) => failure)
  assert.equal(error.name, "NurelRepetitionError")
  assert.match(error.message, /^NurelCode repetition guard stopped this generation: reasoning cycled through \d+ distinct words over its last 384, one six-word phrase \d+ times \("cz 357 cz 357 cz 357"\)\. No automatic retry; review the last completed action before continuing\.$/)
  assert.equal(retriedWords(error.message), false, "the runtime does not send the request again")
  assert.equal(gatewayOutage(error.message), undefined)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(stops.length, 1)
  assert.equal(stops[0].channel, "reasoning")
  assert.equal(stops[0].check, "short")
  assert.ok(stops[0].chars > 1000 && stops[0].chars < 3000)
  assert.equal(stops[0].unit, "cz 357 cz 357 cz 357", "the six words the check counted")
  assert.ok(stops[0].tail.startsWith("Checking the arena bounds with token <redacted> first. cz=357, cz=357"), "the stream so far, a credential in it redacted")
  assert.equal(stops[0].tail.length, stops[0].chars - "sk-live".length - 24 + "<redacted>".length)
  // A longer stream keeps its last TAIL_CHARS; a verbatim cycle names its period and the unit itself.
  const border = []
  const bordered = deltas(degenerate()["a table border"]).map((piece) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: piece } }] })}\n\n`).join("")
  const cycled = await replyStream(new Response(bordered, { headers: { "content-type": "text/event-stream" } }), { abort: new AbortController(), observers: [repetitionGuard((stop) => border.push(stop))] }).text().then(() => undefined, (failure) => failure)
  assert.match(cycled.message, /^NurelCode repetition guard stopped this generation: reasoning repeated a 4-character phrase \d+ times \("(?:┬───|───┬|──┬─|─┬──)"\)\./)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(border[0].tail.length, TAIL_CHARS)
  assert.ok(border[0].chars > 8000 && border[0].repeats * 4 <= border[0].chars)
  // Each check in words; a count that would read as a retried status keeps the excerpt out, then the counts.
  const cycle = { check: "cycle", channel: "reasoning", period: 23, repeats: 14, unit: "`t.num(` reads `t.n`, so" }
  assert.equal(stopMessage(cycle), `${REPETITION_ERROR}: reasoning repeated a 23-character phrase 14 times ("\`t.num(\` reads \`t.n\`, so"). No automatic retry; review the last completed action before continuing.`)
  assert.equal(stopSummary({ check: "nesting", channel: "reasoning", open: 24, span: 812, unit: "(the a (the b" }), 'reasoning opened 24 parentheses within 812 characters without closing one ("(the a (the b")')
  assert.match(stopSummary({ check: "ratio", channel: "text", words: 4096, ratio: 0.013, limit: 0.02, repeats: 9, unit: "x" }), /^text repeated itself: only 1% of its last 4096 six-word phrases were new \(it stops below 2%\), one 9 times/)
  assert.match(stopSummary({ check: "sentences", channel: "reasoning", sentences: 32, distinct: 4, repeats: 8, unit: "let me run" }), /kept to 4 short "let me" sentences over its last 32, one 8 times \("let me run"\)/)
  assert.equal(stopMessage({ ...cycle, unit: "server error 502" }), `${REPETITION_ERROR}: reasoning repeated a 23-character phrase 14 times. No automatic retry; review the last completed action before continuing.`)
  assert.equal(stopMessage({ ...cycle, repeats: 500 }), `${REPETITION_ERROR}: reasoning repeated a short phrase. No automatic retry; review the last completed action before continuing.`)
  assert.equal(stopSummary({ ...cycle, unit: "x".repeat(300) }).length < 200, true, "the excerpt is clipped")
})

test("a credential the retained window cut through stays out of the tail", async () => {
  // A fake 3,000-character token under a key: the window the guard keeps (twice TAIL_CHARS once the
  // stream outgrows it) starts inside "api_key", so the token alone runs on into the stop's tail.
  const prose = Array.from({ length: 400 }, (_, index) => `word${index} `).join("").slice(0, 2100)
  const clauses = Array.from({ length: 24 }, (_, index) => `(the distinct${index} clause `).join("")
  const looped = (`{"api_key": "${"K".repeat(3000)}"} ${clauses}`).padEnd(4101, "z")
  const events = [prose, looped].map((piece) => `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: piece } }] })}\n\n`).join("")
  const stops = []
  const error = await replyStream(new Response(events, { headers: { "content-type": "text/event-stream" } }), { abort: new AbortController(), observers: [repetitionGuard((stop) => stops.push(stop))] })
    .text().then(() => undefined, (failure) => failure)
  assert.equal(error.name, "NurelRepetitionError")
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(stops[0].chars, 2100 + 4101)
  assert.ok(stops[0].tail.length <= TAIL_CHARS && looped.endsWith(stops[0].tail), "the stream's end")
  assert.ok(!stops[0].tail.includes("KKKKKKKK") && !stops[0].unit.includes("KKKKKKKK"))
})

test("a stored stop of either wording keeps its reasoning and text out of the next request", () => {
  const old = "NurelCode repetition guard stopped this generation. No automatic retry; review the last completed action before continuing."
  for (const message of [old, stopMessage({ check: "cycle", channel: "reasoning", period: 4, repeats: 40, unit: "┬───" })]) {
    const [, stopped] = retainReasoning([
      { info: { role: "user", model: { providerID: "p", modelID: "m" } }, parts: [{ type: "text", text: "Go." }] },
      { info: { role: "assistant", error: { name: "UnknownError", data: { message } } }, parts: [{ type: "reasoning", text: "┬───┬───" }, { type: "text", text: "┬───" }, { type: "tool", tool: "read" }] },
    ], {})
    assert.deepEqual(stopped.parts.map((part) => part.type), ["tool"], message)
  }
})

test("a retry's reasoning is checked on its own: a replaced attempt's open clauses never count toward the next one's", async () => {
  const frame = (text) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: text }, finish_reason: null }] })}\n\n`
  const old = Array.from({ length: 13 }, (_, index) => `(examining earlier item${index} `).join("")
  const fresh = Array.from({ length: 13 }, (_, index) => `(considering renewed detail${index} `).join("")
  const source = (parts) => new Response(new ReadableStream({ pull(controller) {
    const next = parts.shift()
    if (next === undefined) return controller.close()
    controller.enqueue(new TextEncoder().encode(next))
  } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
  const read = (response, observers) => replyStream(response, { observers }).text().then(() => "passed", (error) => error.name)
  assert.equal(await read(source([frame(old), "data: [DONE]\n\n"]), [repetitionGuard()]), "passed", "the first attempt alone")
  assert.equal(await read(source([frame(fresh), "data: [DONE]\n\n"]), [repetitionGuard()]), "passed", "the retry alone")
  assert.equal(await read(source([frame(old + fresh), "data: [DONE]\n\n"]), [repetitionGuard()]), "NurelRepetitionError", "both in one attempt trip the nesting check")
  const replaced = { attempts: 1 }
  const retry = (ctx) => ({ async read(events) {
    if (!events.some((event) => event.data === "REPLACE")) return
    replaced.attempts += 1
    await ctx.replace(async () => source([frame(fresh), "data: [DONE]\n\n"]))
    return []
  } })
  assert.equal(await read(source([frame(old), "data: REPLACE\n\n"]), [retry, repetitionGuard()]), "passed", "the retry starts the guard afresh")
  assert.equal(replaced.attempts, 2)
})
