import assert from "node:assert/strict"
import { test } from "node:test"
import { converse } from "../src/voice/conversation.js"

test("Talk explains unclear turns, sends only words and returns to listening after a streamed answer", async () => {
  const turns = ["", "...", "How is the build?"]
  const phases = []
  const messages = []
  const audio = {
    listen({ show }) {
      show("Listening")
      if (turns.length) return Buffer.alloc(44)
    },
    async playStream(chunks, rate, options) {
      assert.equal(options.interruptible, true)
      assert.equal(rate, 24000)
      for await (const chunk of chunks) assert.equal(chunk.length, 256)
      phases.push("Played")
    },
    close() { phases.push("Closed") },
  }
  const speech = {
    transcribe: () => turns.shift(),
    reply: (text, signal, format, play) => play([Buffer.alloc(256)], 24000),
  }
  await converse({ audio, speech, signal: AbortSignal.timeout(3000), ready: () => true,
    send(text) { messages.push(text); return "turn" },
    answer: (id) => id === "turn" ? "The build is ready." : undefined,
    show: (phase) => phases.push(phase),
  })
  assert.deepEqual(messages, ["How is the build?"])
  assert.equal(phases.filter((phase) => phase.includes("No clear words")).length, 2)
  assert.deepEqual(phases.slice(-4), ["Speaking", "Played", "Listening · auto-send", "Closed"])
})

test("Talk stops repeated unclear captures without sending anything", async () => {
  let closed = false
  const reason = await converse({
    audio: { listen: () => Buffer.alloc(44), close() { closed = true } },
    speech: { transcribe: () => "" }, ready: () => true, signal: AbortSignal.timeout(2000),
    send: () => assert.fail("Unexpected turn"), show() {},
  })
  assert.match(reason, /No clear speech/)
  assert.ok(closed)
})

test("a slow answer gets one short cue during work, followed by only the spoken opening", async () => {
  const heard = []
  let listening = true
  await converse({
    ready: () => true, signal: AbortSignal.timeout(5000),
    audio: {
      listen() {
        if (!listening) return
        listening = false
        return Buffer.alloc(44)
      },
      play: async line => heard.push(line), close() {},
    },
    speech: { transcribe: () => "Check the release.", reply: async text => text },
    send: () => "turn",
    answer: () => heard.length ? "Which region should I use?\n\n| Region | Status |\n| East | Available |" : undefined,
    show() {},
  })
  assert.equal(heard.length, 2)
  assert.ok(heard[0].length > 3 && heard[0].length <= 24)
  assert.equal(heard[1], "Which region should I use?")
})

test("a fast answer never queues a holding message", async () => {
  const lines = []
  await converse({
    ready: () => true, signal: AbortSignal.timeout(2000),
    audio: { listen: () => lines.length ? undefined : Buffer.alloc(44), play() {}, close() {} },
    speech: { transcribe: () => "How long?", reply: async text => { lines.push(text); return Buffer.alloc(50) } },
    send: () => "turn", answer: () => "Two minutes.", show() {},
  })
  assert.deepEqual(lines, ["Two minutes."])
})

test("turning off acknowledgments keeps a slow turn silent until the answer", async () => {
  const lines = []
  const start = Date.now()
  await converse({
    ready: () => true, signal: AbortSignal.timeout(5000), acknowledgments: false,
    audio: { listen: () => lines.length ? undefined : Buffer.alloc(44), play() {}, close() {} },
    speech: { transcribe: () => "How long?", reply: async text => { lines.push(text); return Buffer.alloc(50) } },
    send: () => "turn", answer: () => Date.now() - start > 2200 ? "Two minutes." : undefined, show() {},
  })
  assert.deepEqual(lines, ["Two minutes."])
})

test("Talk waits past a long tool run with the microphone off and speaks only its own final answer", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10 })
  const events = []
  await converse({
    ready: () => true, signal: AbortSignal.timeout(3000),
    audio: {
      listen: () => events.length ? undefined : Buffer.alloc(44),
      releaseMic: true, pause() { events.push("released") },
      renew() { events.push("renewed") },
      play(text) { events.push(text) }, close() { events.push("closed") },
    },
    speech: { transcribe: () => "Check that.", reply: text => text },
    send() { events.push("sent"); return "turn" },
    answer(id) {
      assert.equal(id, "turn")
      if (Date.now() > 430000) return "The check passed."
      t.mock.timers.tick(110000)
    },
    show() {},
  })
  assert.match(events[3], /^[A-Za-z' ]{3,23}\.$/)
  assert.deepEqual(events.toSpliced(3, 1), ["released", "sent", "renewed", "renewed", "renewed", "renewed", "The check passed.", "closed"])
})

test("live drafts never submit or supersede the final answer, and the mic stays open", async () => {
  const events = []
  const late = Promise.withResolvers()
  let turns = 0
  const audio = {
    async listen({ preview, show }) {
      if (turns++) return
      show("Speech detected", () => {})
      preview(Buffer.from("first"))
      await new Promise(resolve => setImmediate(resolve))
      preview(Buffer.from("late"))
      preview(Buffer.from("overlapping"))
      return Buffer.from("final")
    },
    pause: () => assert.fail("Continuous mode must keep the device open"),
    play: line => events.push(line),
    close() {},
  }
  const speech = {
    async transcribe({ bytes }, signal, options) {
      events.push(bytes.toString())
      if (bytes.toString() === "late") return late.promise
      if (options.preview) return "temporary"
      late.resolve("stale")
      return "actual request"
    },
    reply: text => text,
  }
  await converse({ audio, speech, ready: () => true, signal: AbortSignal.timeout(3000),
    send: text => { events.push("sent " + text); return "id" },
    answer: () => "No secrets leaked, but the deployment is still pending.\n\nThe credential checks are in the table.",
    show(phase, skip, finish, caption) {
      if (["Preparing reply", "Speaking"].includes(phase)) assert.equal(caption, undefined)
      if (phase === "You · draft") {
        assert.equal(typeof finish, "function")
        events.push(caption)
      }
    },
  })
  assert.deepEqual(events, ["first", "temporary", "late", "final", "sent actual request", "No sensitive data leaked, but the deployment is still pending."])
})

test("disabling captions sends no preview and private values stay out of playback", async () => {
  const played = []
  await converse({
    captions: false, signal: AbortSignal.timeout(2000), ready: () => true,
    audio: { listen({ preview }) {
      assert.equal(preview, undefined)
      if (!played.length) return Buffer.alloc(44)
    }, play: line => played.push(line), close() {} },
    speech: { transcribe: () => "Check status", reply: text => text },
    send: () => "id", answer: () => "The access token is example.\n\nMore details.",
    show() {},
  })
  assert.deepEqual(played, ["Please review the written reply in private."])
})

test("slow turns rotate short acknowledgments once per turn without delaying quick answers", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 })
  const heard = []
  let turn = 0
  await converse({ ready: () => true, signal: AbortSignal.timeout(5000),
    audio: { listen: () => turn < 3 ? Buffer.alloc(44) : undefined, play: line => heard.push(line), close() {} },
    speech: { transcribe: () => "How is that going?", reply: text => text },
    send: () => ++turn, answer(id) {
      t.mock.timers.tick(2000)
      if (heard.length >= 2 * id - 1) return "It's ready."
    }, show() {},
  })
  assert.deepEqual(heard.filter((_, i) => i % 2), Array(3).fill("It's ready."))
  assert.equal(new Set(heard.filter((_, i) => !(i % 2))).size, 3)
})

test("a transient voice outage never resends a turn, uses local speech once and returns to Connect", async () => {
  const requests = []
  const heard = []
  const notices = []
  let count = 0
  await converse({ signal: AbortSignal.timeout(3000), ready: () => true,
    audio: { listen: () => count < 3 ? Buffer.alloc(44) : undefined, close() {},
      speakLocal: async line => heard.push("local " + line), play: line => heard.push("remote " + line) },
    speech: {
      async transcribe() {
        if (++count === 1) throw Object.assign(new Error(), { transient: true, voiceStage: "transcriptions" })
        return "question " + count
      },
      async reply(line) {
        if (count === 2) throw Object.assign(new Error(), { transient: true, voiceStage: "speech", status: 502 })
        return line
      },
    },
    send: text => requests.push(text), answer: id => id === 1 ? "Doing well." : "All good.",
    show() {}, notice: text => notices.push(text),
  })
  assert.deepEqual(requests, ["question 2", "question 3"])
  assert.deepEqual(heard, ["local Doing well.", "remote All good."])
  assert.equal(notices.length, 1)
  assert.match(notices[0], /Nothing sent/)
})

test("automatic Talk never dispatches an unexpected script, noise labels or echoed speech", async () => {
  for (const bad of ["நிச்சயம் செய்து விடு", "[BLANK_AUDIO]", "x", "Yes yes yes yes yes", "The guide is below.", "Is below."]) {
    const transcript = ["What needs fixing?", bad, "Stop."]
    const sent = []
    const captions = []
    await converse({
      signal: AbortSignal.timeout(2500), ready: () => true,
      audio: { async listen({ preview }) {
        if (!transcript.length) return
        preview(Buffer.alloc(44))
        await new Promise(resolve => setImmediate(resolve))
        return Buffer.alloc(44)
      }, play() {}, close() {} },
      speech: {
        async transcribe(_, signal, options) { return options.preview ? transcript[0] : transcript.shift() },
        reply: text => text,
      },
      send(text) { sent.push(text); return sent.length },
      answer: () => "The build is ready. The guide is below.",
      show(phase, skip, finish, caption) { if (caption) captions.push(caption) },
    })
    assert.deepEqual(sent, ["What needs fixing?", "Stop."])
    assert.ok(!captions.includes(bad))
  }
})

test("a fresh voice conversation can start in another language", async () => {
  const { voiceTurns } = await import("../src/voice/turn.js")
  for (const text of ["வணக்கம்", "こんにちは", "Привет", "مرحبا", "你好"]) {
    const turns = voiceTurns()
    assert.ok(turns.accepts("Hello", true))
    assert.ok(turns.accepts(text))
    assert.ok(turns.accepts(text))
    assert.ok(turns.accepts("42"))
  }
})

test("Talk routes only a completed leading BTW to the side, speaks that answer and keeps follow-ups there", async () => {
  const turns = ["Ask about BTW here.", "Review it, by the way.", "BTWish label", "By the wayside.", "By the way, what changed?", "Explain that."]
  const sent = []
  const spoken = []
  const phases = []
  let opened = 0
  await converse({
    ready: () => true, signal: AbortSignal.timeout(5000),
    audio: {
      async listen({ preview }) {
        if (!turns.length) return
        preview(Buffer.alloc(44))
        await Promise.resolve()
        return Buffer.alloc(44)
      },
      play() {}, close() {},
    },
    speech: {
      transcribe: async (clip, signal, options) => options.preview ? "BTW open a side chat" : turns.shift(),
      reply(line) { spoken.push(line); return Buffer.alloc(44) },
    },
    openSide() { opened++ },
    send(text) { sent.push(text); return opened ? "side" : "main" },
    answer: receipt => receipt === "main" ? "Here is the main answer." : "Here is the side answer.",
    show: phase => phases.push(phase),
  })
  assert.equal(opened, 1)
  assert.deepEqual(sent, ["Ask about BTW here.", "Review it, by the way.", "BTWish label", "By the wayside.", "what changed?", "Explain that."])
  assert.deepEqual(phases.filter(phase => phase.startsWith("Sending")), [...Array(4).fill("Sending to Main"), "Sending to /btw", "Sending to /btw"])
  assert.deepEqual(spoken, [...Array(4).fill("Here is the main answer."), "Here is the side answer.", "Here is the side answer."])
})

test("a spoken prefix alone opens BTW without sending it, and a focused panel never opens a second panel", async () => {
  for (const target of ["Main", "/btw"]) {
    const turns = ["  B.T.W.", "BTW: How is it going?"]
    const sent = []
    let opened = 0
    await converse({
      target, ready: () => true, signal: AbortSignal.timeout(2500),
      audio: { listen: () => turns.length ? Buffer.alloc(44) : undefined, close() {} },
      speech: { transcribe: () => turns.shift(), reply() {} },
      openSide() { opened++ }, show() {},
      send(text) { sent.push(text); return "receipt" },
      answer: () => "Everything looks good.",
    })
    assert.equal(opened, target === "Main" ? 1 : 0)
    assert.deepEqual(sent, ["How is it going?"])
  }
})

test("draft dictation inserts only completed words and cannot send, play, or forward a noise label", async () => {
  const words = ["[Keyboard clacking] (fan running)", "Mouse clicks.", "Yes.", "By the way, check that."]
  const drafts = []
  let side = false
  await converse({
    ready: () => true, signal: AbortSignal.timeout(2000),
    audio: { listen: () => words.length ? Buffer.alloc(44) : undefined, close() {} },
    speech: { transcribe: () => words.shift() },
    openSide() { side = true },
    insert(text) { drafts.push({ side, text }) },
    send: () => assert.fail("Draft was sent"), answer: () => assert.fail("Draft requested a reply"),
    show: phase => assert.doesNotMatch(phase, /Sending|Speaking|auto-send/i),
  })
  assert.deepEqual(drafts, [{ side: false, text: "Yes." }, { side: true, text: "check that." }])
})

test("a dropped PCM stream keeps Talk listening without replay or repeat submission", async () => {
  const prompts = ["Check the build", "Check the tests"]
  const sent = []
  const notices = []
  let plays = 0
  await converse({
    signal: AbortSignal.timeout(3000), ready: () => true, show() {}, notice: text => notices.push(text),
    audio: {
      listen: () => prompts.length ? Buffer.alloc(44) : undefined,
      async playStream() { if (++plays === 1) throw new Error("stream lost") },
      speakLocal: () => assert.fail("partial answer replayed"), close() {},
    },
    speech: { transcribe: () => prompts.shift(), reply: (text, signal, format, play) => play([], 24000) },
    send(text) { sent.push(text); return sent.length }, answer: () => "It passed.",
  })
  assert.deepEqual(sent, ["Check the build", "Check the tests"])
  assert.equal(plays, 2)
  assert.equal(notices.length, 1)
  assert.match(notices[0], /interrupted/)
})

test("a visible answer suppresses a holding cue even before the turn is complete", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 })
  const heard = []
  await converse({
    ready: () => true, signal: AbortSignal.timeout(3000), show() {},
    audio: { listen: () => heard.length ? undefined : Buffer.alloc(44), play: text => heard.push(text), close() {} },
    speech: { transcribe: () => "Check status", reply: text => text },
    send: () => "turn", started: receipt => receipt === "turn",
    answer() {
      t.mock.timers.tick(2000)
      if (Date.now() > 6000) return "The check passed."
    },
  })
  assert.deepEqual(heard, ["The check passed."])
})

test("text arriving during cue synthesis cancels only that cue and plays the final answer once", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 })
  const heard = []
  const stop = new AbortController()
  let writing = false
  let cancelled = false
  const final = "The preview is ready."
  await converse({
    ready: () => true, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(3000)]), show() {},
    audio: { listen: () => heard.length ? undefined : Buffer.alloc(44), play: text => heard.push(text), close() {} },
    speech: { transcribe: () => "Check the preview", reply(text, signal) {
      if (text === final) return text
      writing = true
      return new Promise((resolve, reject) => signal.addEventListener("abort", () => {
        cancelled = true
        reject(signal.reason)
      }, { once: true }))
    } },
    send: () => "turn", started: () => writing,
    answer() {
      t.mock.timers.tick(3500)
      if (cancelled) return final
    },
  })
  assert.equal(stop.signal.aborted, false)
  assert.deepEqual(heard, [final])
})

test("push-to-talk records exactly one turn and respects Auto-send", async () => {
  for (const automatic of [true, false]) {
    const events = []
    await converse({
      manual: true, signal: AbortSignal.timeout(2000), ready: () => true,
      audio: {
        async listen(options) {
          assert.equal(options.manual, true)
          assert.equal(typeof options.preview, "function")
          events.push("record")
          return Buffer.alloc(640)
        },
        play() { events.push("reply") },
        close() { events.push("close") },
      },
      show() {},
      speech: { transcribe: () => "Check the project.", reply: text => text },
      insert: automatic ? undefined : () => events.push("draft"),
      send() { events.push("send"); return "receipt" },
      answer: () => "Everything is ready.",
    })
    assert.deepEqual(events, automatic ? ["record", "send", "reply", "close"] : ["record", "draft", "close"])
  }
})

test("holding Option buffers the latest caption during setup and only release can submit", async () => {
  const { waitForSpeech } = await import("../src/voice/shortcut.js")
  for (const automatic of [true, false]) {
    const signal = AbortSignal.timeout(3000)
    const release = Promise.withResolvers()
    const caption = Promise.withResolvers()
    const events = []
    let capture
    const pending = waitForSpeech({
      async listen(options) {
        if (capture) return
        capture = options
        options.show("Hold right Option to talk")
        return release.promise
      },
      play() { events.push("reply") },
      close() {},
    }, signal, true, phase => events.push(phase))
    assert.deepEqual(events, ["Hold right Option to talk"])
    capture.show("Opening microphone")
    capture.preview(Buffer.from("early"))
    capture.preview(Buffer.from("The harbor"))
    const turn = converse({
      audio: await pending, signal, ready: () => true, manual: true, hold: true,
      show(phase, skip, finish, text) { if (text) caption.resolve(text) },
      speech: { transcribe: async ({ bytes }) => bytes.toString(), reply: text => text },
      insert: automatic ? undefined : text => events.push("draft " + text),
      send(text) { events.push("send " + text); return "receipt" },
      answer: () => "All done.",
    })
    assert.equal(await caption.promise, "The harbor")
    assert.equal(events.length, 1)
    release.resolve(Buffer.from("The harbor is ready."))
    await turn
    assert.deepEqual(events.slice(1), automatic ? ["send The harbor is ready.", "reply"] : ["draft The harbor is ready."])
  }
})

test("forced stops and transcription failures retain the recording without a chat post", async () => {
  const bytes = Buffer.alloc(640)
  for (const offline of [false, true]) {
    let recovered
    await converse({
      signal: AbortSignal.timeout(3000), ready: () => true, manual: true, hold: true,
      audio: { listen: async () => ({ bytes, draftOnly: "Limit reached" }), close() {} },
      show() {}, speech: { async transcribe() {
        if (offline) throw new Error("offline")
        return "The complete instruction."
      } },
      recover(item) { recovered = item },
      send() { assert.fail("incomplete speech sent") },
    })
    if (offline) assert.equal(recovered.bytes, bytes)
    else assert.equal(recovered.text, "The complete instruction.")
  }
})

test("right Option cuts a spoken reply and captures the very same press", async () => {
  const messages = []
  const playing = Promise.withResolvers()
  let count = 0
  let cut = false
  const signal = AbortSignal.timeout(3000)
  await converse({
    signal, manual: true, hold: true, ready: () => true,
    audio: {
      interruptHold: true,
      async listen({ show }) {
        count++
        if (count === 1) return Buffer.from("First task")
        if (count > 2) return
        show("Hold right Option to talk")
        await playing.promise
        show("Opening microphone")
        return Buffer.from("New direction")
      },
      async play(bytes, options) {
        if (messages.length > 1) return
        playing.resolve()
        await new Promise(resolve => options.signal.addEventListener("abort", resolve, { once: true }))
        cut = true
      },
      close() {},
    },
    show() {}, speech: { transcribe: async ({ bytes }) => bytes.toString(), reply: text => text },
    send(text) { messages.push(text); return "receipt" },
    answer: () => "Everything is ready.",
  })
  assert.equal(cut, true)
  assert.equal(signal.aborted, false)
  assert.deepEqual(messages, ["First task", "New direction"])
})

test("a muted Talk button waits for a press and can interrupt a spoken reply without closing capture", async () => {
  const stop = new AbortController()
  let presses = 0
  const events = []
  const end = converse({
    manual: true, signal: stop.signal, ready: () => true,
    audio: {
      warm: true,
      listen({ manual }) {
        assert.equal(manual, true)
        events.push("record")
        return ++presses === 1 ? undefined : Buffer.alloc(640)
      },
      play(bytes, { signal }) {
        events.push("play")
        if (presses === 2) return new Promise((resolve, reject) => signal.addEventListener("abort", () => {
          events.push("interrupt")
          reject(signal.reason)
        }, { once: true }))
      },
      close() { events.push("close") },
    },
    show(phase, skip, finish, text, resume) {
      if (phase === "Muted · mic ready") {
        events.push("mute")
        if (presses === 1) setImmediate(resume)
        else stop.abort()
      }
      if (phase === "Speaking" && presses === 2) setImmediate(resume)
    },
    speech: { transcribe: () => "Check task " + presses, reply: text => text },
    send(text) { events.push(text); return "receipt" },
    answer: () => "Everything is ready.",
  })
  await assert.rejects(end, { name: "AbortError" })
  assert.deepEqual(events, ["record", "mute", "record", "Check task 2", "play", "interrupt", "record", "Check task 3", "play", "mute", "close"])
})
