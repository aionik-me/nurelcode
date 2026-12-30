import { test } from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { setTimeout as sleep } from "node:timers/promises"
import { openPage } from "../src/app-view.js"
import { mobileClient } from "../src/mobile/client.js"
import { voiceControls } from "../src/mobile/voice-controls.js"
import { voiceTurns } from "../src/voice/turn.js"
import { speechGate } from "../src/voice/speech-gate.js"
import { echoCanceller, echoPeak } from "../src/voice/echo.js"
import { liveVoice } from "../src/mobile/live-voice.js"
import { testBrowser } from "./fixtures/browser.js"

const browser = await testBrowser()

// Exercise the actual phone module and a regular browser in a temporary profile.
// The test host is local only. It never requests a microphone or a real voice.
async function phone(t, check) {
  const html = await readFile(new URL("../src/mobile/index.html", import.meta.url), "utf8")
  const css = await readFile(new URL("../src/mobile/style.css", import.meta.url), "utf8")
  const host = { sent: [], played: [], clips: [], state: "idle", last: { answerTo: "old" } }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost")
    const json = (value) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value))
    if (url.pathname === "/") return res.writeHead(200, { "Content-Type": "text/html" }).end(html)
    if (url.pathname === "/style.css") return res.writeHead(200, { "Content-Type": "text/css" })
      .end(":root{--primary:navy;--bg:white;--text:black;--muted:gray;--panel:white;--sans:sans-serif;--mono:monospace;--radius:12px}\n" + css)
    if (url.pathname === "/client.js") return res.writeHead(200, { "Content-Type": "text/javascript" })
      .end(`window.EventSource = undefined; (${mobileClient})(window, ${voiceControls}, (win, host) => (${liveVoice})(win, host, ${speechGate}, ${echoCanceller}, ${echoPeak}), ${voiceTurns})`)
    if (url.pathname === "/chat") {
      if (host.unchanged && req.headers["if-none-match"] === '"current"') {
        host.refreshed = true
        return res.writeHead(304).end()
      }
      res.setHeader("ETag", '"current"')
      const sessions = [{ id: "one", title: "Main", state: host.state }, { id: "two", title: "Next", state: "idle" }]
      const selected = url.searchParams.get("id") === "two" ? sessions[1] : sessions[0]
      return json({ project: "Example", sessions, selected, activity: host.activity,
        messages: [...host.includeSent ? host.sent.map((turn, index) => ({ id: "turn-" + (index + 1), role: "user", text: turn.text, at: 1 })) : [],
          { id: "current", role: "assistant", text: host.text || "Hello", at: 2, ...host.last }] })
    }
    const chunks = []
    for await (const piece of req) chunks.push(piece)
    const body = Buffer.concat(chunks)
    if (url.pathname === "/send") {
      host.sent.push(JSON.parse(body))
      return json({ receipt: "turn-" + host.sent.length })
    }
    if (url.pathname === "/voice/transcribe") {
      host.clips.push({ type: req.headers["content-type"], bytes: body.length })
      if (host.hold) return host.hold(res)
      return json({ text: host.transcript ?? "The new draft." })
    }
    if (url.pathname === "/voice/reply") {
      host.played.push(JSON.parse(body))
      if (host.hold) return host.hold(res)
      if (host.silent) return res.writeHead(204).end()
      // Silent 128 kb/s, 44.1 kHz MPEG-1 layer III frames with empty side information.
      const frame = Buffer.alloc(417)
      frame.set([0xff, 0xfb, 0x90, 0x64])
      return res.writeHead(200, { "Content-Type": "audio/mpeg" }).end(Buffer.concat(Array(90).fill(frame)))
    }
    return res.writeHead(404).end()
  }).listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  await openPage("http://127.0.0.1:" + server.address().port + "/", { browser, width: 390, height: 844, deadline: Date.now() + 30000 }, async (session) => {
    async function run(expression) {
      const reply = await session.page("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true })
      if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text)
      return reply.result.value
    }
    async function wait(condition) {
      const end = Date.now() + 5000
      while (!await run(condition)) {
        if (Date.now() > end) assert.fail(condition + " " + await run("document.body.innerText"))
        await sleep(25)
      }
    }
    await run("window.by = (id) => document.getElementById(id)")
    await wait("!by('voice').hidden && !by('app').hidden")
    await check({ host, run, wait, page: session.page })
  })
}

test("live voice sends bounded turns, waits for matching replies, skips audio and preserves the typed draft", { skip: !browser }, async (t) => {
  await phone(t, async ({ host, run, wait }) => {
    host.includeSent = true
    assert.equal(await run("by('auto-send').getAttribute('aria-pressed')"), "false")
    await run(`window.confirm = () => false
      by('auto-send').click()
      by('draft').value = 'Keep this draft.'
      by('live-conversation').click()`)
    assert.equal(await run("by('voice-stop').hidden"), true)
    await run(`window.confirm = () => true
      window.microphone = () => {
        window.track = { enabled: false, getSettings: () => ({ echoCancellation: false }), stop() { this.stopped = true } }
        return { getTracks: () => [track], getAudioTracks: () => [track] }
      }
      navigator.mediaDevices.getUserMedia = async () => microphone()
      window.AudioContext = class {
        currentTime = 0
        sampleRate = 48000
        state = 'running'
        async resume() { window.clock = this }
        async close() {}
        async decodeAudioData() {
          return new AudioBuffer({ length: 144000, sampleRate: this.sampleRate, numberOfChannels: 1 })
        }
        createBufferSource() { return { connect() {}, disconnect() {}, stop() {}, start(_, offset) { this.offset = offset; window.playing = this } } }
        createMediaStreamSource() { return { connect() {} } }
        createScriptProcessor() { return window.processor = { bufferSize: 4800, connect() {}, disconnect() {} } }
      }
      const nativeTimeout = window.setTimeout
      window.setTimeout = (callback, ms, ...args) => {
        if (ms === 22000) window.silence = callback
        return nativeTimeout(callback, ms, ...args)
      }
      window.signalAt = (i, amplitude) => amplitude * (Math.cos(i * Math.PI / 120)
        + (Math.floor(i / 960) % 2 ? 0.22 : 0.48) * Math.cos(i * Math.PI / 24))
      window.speak = (levels = [0.1, 0.05, 0.1, 0.08, 0.06], echo = false) => {
        let start = -1920
        for (const amplitude of [0, 0, ...levels, ...Array(12).fill(0)]) {
          const reference = echo && !window.stopped ? playing.buffer.getChannelData(0) : []
          const signal = Float32Array.from({ length: 4800 }, (_, i) => signalAt(i, amplitude) + 0.65 * (reference[start + i] ?? 0))
          processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => signal } })
          start += 4800
        }
      }
      window.playWithEcho = () => {
        window.stopped = false
        playing.stop = () => window.stopped = true
        const reference = playing.buffer.getChannelData(0)
        for (let i = 0; i < reference.length; i++) {
          const amplitude = [0.1, 0.05, 0.1, 0.08, 0.06][Math.floor(i / 4800) % 5]
          reference[i] = amplitude * (Math.sin(i * Math.PI / 100)
            + (Math.floor(i / 960) % 2 ? 0.18 : 0.42) * Math.sin(i * Math.PI / 20))
        }
      }
      by('live-conversation').click()`)
    await wait("window.track.enabled && Boolean(window.processor?.onaudioprocess)")
    assert.deepEqual(host.sent, [])
    await run("speak()")
    await wait("by('voice-note').textContent.includes('Waiting for Main')")
    assert.deepEqual(host.sent, [{ id: "one", text: "The new draft.", speak: true }])
    assert.equal(host.clips[0].type, "audio/wav")
    assert.ok(host.clips[0].bytes > 44 && host.clips[0].bytes < 56000)
    assert.equal(await run("track.enabled && !processor.onaudioprocess"), true)
    assert.deepEqual(host.played, [])
    host.last = { answerTo: "turn-1" }
    await run("dispatchEvent(new Event('online'))")
    await wait("Boolean(window.playing) && !by('skip-reply').hidden")
    assert.equal(await run("track.enabled && Boolean(processor.onaudioprocess)"), true)
    assert.match(await run("by('voice-note').textContent"), /Talk to interrupt/)
    // The browser reports no native echo cancellation. Delayed, attenuated
    // playback alone must not interrupt the reply or trigger an upload.
    await run("playWithEcho(); speak([], true)")
    assert.equal(await run("window.stopped"), false)
    assert.equal(host.clips.length, 1)
    await run("by('skip-reply').click()")
    await wait("window.track.enabled && Boolean(window.processor?.onaudioprocess)")
    await run("by('live-conversation').click(); by('live-conversation').click()")
    await wait("window.track.enabled && Boolean(window.processor?.onaudioprocess)")
    host.transcript = ""
    await run("speak()")
    await wait("by('voice-note').textContent.includes('No clear words')")
    assert.equal(host.sent.length, 1)
    await wait("window.track.enabled && Boolean(window.processor?.onaudioprocess)")
    host.transcript = "Second turn."
    await run("speak()")
    await wait("by('voice-note').textContent.includes('Waiting for Main')")
    assert.deepEqual(host.sent[1], { id: "one", text: "Second turn.", speak: true })
    assert.deepEqual(host.played, [{ id: "one", receipt: "turn-1" }])
    host.last = { answerTo: "turn-2", truncated: true, voiceComplete: true }
    await run("window.track.getSettings = () => ({echoCancellation:true}); window.playing = undefined; dispatchEvent(new Event('online'))")
    await wait("Boolean(window.playing) && !by('skip-reply').hidden")
    assert.equal(await run("track.enabled && by('voice-note').textContent.includes('Talk to interrupt')"), true)
    host.transcript = "Wait, one more thing."
    await run("playWithEcho(); speak([0.1, 0.05, 0.1, 0.08, 0.06, 0.1, 0.06, 0.1, 0.05], true)")
    await wait("window.stopped && by('voice-note').textContent.includes('Waiting for Main')")
    assert.equal(await run("track.enabled && !processor.onaudioprocess"), true)
    assert.deepEqual(host.sent[2], { id: "one", text: "Wait, one more thing.", speak: true })
    host.last = { answerTo: "turn-3" }
    await run("window.playing = undefined; dispatchEvent(new Event('online'))")
    await wait("Boolean(window.playing) && !by('skip-reply').hidden")
    // Brief sounds cannot cut the reply. Even a longer sound without any
    // speech after cutting playback must not cause an upload.
    await run("window.stopped = false; playing.stop = () => window.stopped = true; speak([0.12, 0.06, 0.12, 0.05])")
    assert.equal(await run("window.stopped"), false)
    await run("window.original = playing; clock.currentTime += 1.25; speak([0.12, 0.06, 0.12, 0.05, 0.1])")
    assert.equal(await run("window.stopped"), true)
    await wait("window.playing !== window.original && playing.offset === 1.25")
    assert.equal(await run("playing.buffer === original.buffer && by('voice-note').textContent.includes('Speaking')"), true)
    assert.equal(host.played.length, 3)
    await run("playing.onended()")
    await wait("by('voice-note').textContent.includes('Listening')")
    assert.equal(host.clips.length, 4)
    assert.equal(host.sent.length, 3)
    host.transcript = "நிச்சயம் செய்து விடு"
    await run("speak()")
    await wait("by('voice-note').textContent.includes('No clear words')")
    assert.equal(host.sent.length, 3)
    await wait("window.track.enabled && Boolean(window.processor?.onaudioprocess)")
    assert.equal(await run("!window.silence && track.enabled && by('composer').contains(by('live-conversation'))"), true)
    await run("by('live-conversation').click()")
    assert.equal(await run("track.stopped && by('voice-stop').hidden && by('draft').value === 'Keep this draft.'"), true)
    host.transcript = "An editable phrase."
    await run("by('auto-send').click(); by('live-conversation').click()")
    await wait("window.track.enabled && Boolean(window.processor?.onaudioprocess)")
    await run("speak()")
    await wait("by('draft').value === 'Keep this draft. An editable phrase.' && track.enabled")
    assert.equal(host.sent.length, 3)
    await run("by('voice-stop').click()")
    await run(`window.confirm = () => false
      navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("blocked", "NotAllowedError") }
      by('live-conversation').click()`)
    await wait("by('voice-note').textContent.includes('Microphone blocked')")
    await run(`navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { window.allow = resolve })
      by('live-conversation').click()`)
    await wait("typeof window.allow === 'function'")
    await run(`Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      document.dispatchEvent(new Event('visibilitychange'))
      window.allow(microphone())`)
    await wait("window.track.stopped && by('voice-stop').hidden")
    assert.equal(host.clips.length, 6)
    assert.deepEqual(host.played, ["turn-1", "turn-2", "turn-3"].map(receipt => ({ id: "one", receipt })))
  })
})

test("hold to talk releases into a draft or sends one turn, and cancels on drag or lost touch", { skip: !browser }, async (t) => {
  await phone(t, async ({ host, run, wait, page }) => {
    await run(`window.ctx = new AudioContext()
      window.makeStream = () => {
        const destination = ctx.createMediaStreamDestination()
        const source = ctx.createConstantSource()
        source.offset.value = 0
        source.connect(destination)
        source.start()
        window.track = destination.stream.getTracks()[0]
        return destination.stream
      }
      navigator.mediaDevices.getUserMedia = async () => makeStream()
      window.confirm = () => false
      by("draft").value = "Keep this."`)
    const press = async (status = "Recording") => {
      const point = await run(`(() => {
        const rect = by('hold-to-talk').getBoundingClientRect()
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
      })()`)
      await page("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 })
      await wait(`by('voice-note').textContent.includes('${status}')`)
      return point
    }
    const release = point => page("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 })
    const first = await press()
    await sleep(180)
    assert.deepEqual(host.clips, [])
    await release(first)
    await wait("by('draft').value === 'Keep this. The new draft.'")
    assert.deepEqual(host.sent, [])
    assert.equal(await run("track.readyState === 'live' && !track.enabled && by('hold-to-talk').textContent.includes('muted')"), true)
    await run("window.firstTrack = track")
    const again = await press()
    assert.equal(await run("track === firstTrack && track.enabled"), true)
    await sleep(180)
    await release(again)
    await wait("by('draft').value === 'Keep this. The new draft. The new draft.'")
    assert.equal(await run("track === firstTrack && !track.enabled && by('voice-stop').textContent === 'End Talk'"), true)
    await run("by('voice-stop').click()")
    assert.equal(await run("track.readyState"), "ended")
    await run("navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {window.allow = resolve})")
    await release(await press("Waiting for microphone"))
    await run("allow(makeStream()); navigator.mediaDevices.getUserMedia = async () => makeStream()")
    await wait("track.readyState === 'ended'")
    await run("by('auto-send').click()")
    const drag = await press()
    await page("Input.dispatchMouseEvent", { type: "mouseMoved", x: drag.x, y: drag.y - 100, buttons: 1 })
    await release(drag)
    await wait("track.readyState === 'ended'")
    const cancelled = await press()
    await run("by('hold-to-talk').dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 }))")
    await release(cancelled)
    await wait("track.readyState === 'ended'")
    const declined = await press()
    await sleep(180)
    await release(declined)
    await wait("by('voice-note').textContent.includes('cancelled')")
    assert.equal(host.clips.length, 2)
    assert.deepEqual(host.sent, [])
    await run("window.confirm = () => true")
    host.includeSent = true
    host.transcript = "Send this."
    const second = await press()
    await sleep(180)
    await release(second)
    await wait("by('voice-note').textContent.includes('Waiting for Main')")
    assert.deepEqual(host.sent, [{ id: "one", text: "Send this.", speak: true }])
    assert.equal(await run("by('draft').value"), "Keep this. The new draft. The new draft.")
    host.last = { answerTo: "turn-1" }
    await run("dispatchEvent(new Event('online'))")
    await wait("by('voice-note').textContent.includes('Speaking summary')")
    assert.deepEqual(host.played, [{ id: "one", receipt: "turn-1" }])
    await run("by('auto-send').click(); by('hold-to-talk').focus()")
    assert.equal(await run("document.activeElement.id"), "hold-to-talk")
    const tap = async () => {
      await page("Input.dispatchKeyEvent", { type: "rawKeyDown", key: " ", code: "Space", windowsVirtualKeyCode: 32 })
      await page("Input.dispatchKeyEvent", { type: "keyUp", key: " ", code: "Space", windowsVirtualKeyCode: 32 })
    }
    await tap()
    await wait("by('hold-to-talk').textContent === 'Finish'")
    await sleep(180)
    await tap()
    await wait("by('draft').value === 'Keep this. The new draft. The new draft. Send this.'")
    assert.equal(host.sent.length, 1)
    assert.equal(host.clips.length, 4)
    // Accelerate only the recorder limit. A late pointer release cannot
    // submit it, even if auto-send is on and the first upload fails.
    await run(`by("auto-send").click()
      const timer = window.setTimeout.bind(window)
      window.setTimeout = (fn, ms, ...args) => timer(fn, ms === 118000 ? 300 : ms, ...args)`)
    host.hold = res => res.writeHead(503).end()
    const limited = await press()
    await wait("by('play-reply').textContent === 'Retry to draft'")
    await release(limited)
    host.hold = undefined
    host.transcript = "Recovered words."
    await run("by('play-reply').click()")
    await wait("by('draft').value.endsWith('Send this. Recovered words.')")
    assert.equal(host.sent.length, 1)
    assert.equal(host.clips.at(-2).bytes, host.clips.at(-1).bytes)
    await run("dispatchEvent(new Event('blur'))")
    assert.equal(await run("track.readyState"), "ended")
    await run("ctx.close()")
  })
})

test("microphone denial leaves typing and explicit file dictation usable at phone sizes", { skip: !browser }, async (t) => {
  await phone(t, async ({ host, run, wait, page }) => {
    await run(`navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("No", "NotAllowedError") }
      by("draft").value = "Keep this."
      by("draft").dispatchEvent(new Event("input"))
      by("dictate").click()`)
    await wait("by('dictate-label').textContent === 'Choose audio'")
    assert.equal(await run("by('draft').disabled || by('draft').readOnly || by('send').disabled"), false)
    for (const [width, height] of [[320, 568], [390, 844], [667, 360], [1024, 768]]) {
      await page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false })
      await wait("window.innerWidth === " + width)
      assert.equal(await run(`document.documentElement.scrollWidth <= innerWidth && by("messages").clientHeight > 0 &&
        ["send","draft","dictate","read-replies","live-conversation"].every(id => {
          const rect = by(id).getBoundingClientRect()
          return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight
        })`), true, width + "px phone layout")
    }
    await run(`HTMLInputElement.prototype.click = function () {
        const data = new DataTransfer()
        data.items.add(new File(["voice clip"], "voice.wav", { type: "audio/x-wav" }))
        this.files = data.files
        this.dispatchEvent(new Event("change"))
      }
      by("dictate").click()`)
    await wait("by('draft').value === 'Keep this. The new draft.'")
    assert.deepEqual(host.clips, [{ type: "audio/wav", bytes: 10 }])
    assert.deepEqual(host.sent, [])
    assert.equal(await run("by('send').disabled"), false)
    host.transcript = ""
    await run("by('dictate').click()")
    await wait("by('voice-note').textContent.includes('No speech')")
    assert.equal(await run("by('draft').value"), "Keep this. The new draft.")
  })
})

test("explicit stop creates only a draft and cancelled recording or upload cannot write into another chat", { skip: !browser, timeout: 15000 }, async (t) => {
  await phone(t, async ({ host, run, wait }) => {
    // Supply a silent local media track. Chromium performs the actual recording.
    await run(`(async () => {
      window.ctx = new AudioContext()
      await ctx.resume()
      window.makeStream = () => {
        const destination = ctx.createMediaStreamDestination()
        const source = ctx.createConstantSource()
        source.offset.value = 0
        source.connect(destination)
        source.start()
        window.lastTrack = destination.stream.getTracks()[0]
        return destination.stream
      }
      navigator.mediaDevices.getUserMedia = async () => makeStream()
      by("dictate").click()
    })()`)
    await wait("by('dictate-label').textContent === 'Finish'")
    assert.equal(await run("by('send').disabled"), true)
    await sleep(200)
    await run("by('dictate').click()")
    await wait("by('draft').value === 'The new draft.'")
    assert.equal(await run("lastTrack.readyState"), "ended")
    assert.equal(host.clips.length, 1)
    assert.ok(host.clips[0].bytes > 0)
    assert.deepEqual(host.sent, [])
    await run(`by("draft").value = ""
      navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {window.allow = resolve})
      by("dictate").click()
      by("voice-stop").click()
      allow(makeStream())`)
    await wait("lastTrack.readyState === 'ended'")
    assert.equal(host.clips.length, 1)
    const pending = Promise.withResolvers()
    host.hold = pending.resolve
    await run("navigator.mediaDevices.getUserMedia = async () => makeStream(); by('dictate').click()")
    await wait("by('dictate-label').textContent === 'Finish'")
    await sleep(200)
    await run("by('dictate').click()")
    await wait("by('voice-note').textContent.includes('Transcribing')")
    const response = await pending.promise
    const closed = once(response, "close", { signal: AbortSignal.timeout(3000) })
    await run("by('sessions').value = 'two'; by('sessions').onchange()")
    await wait("by('sessions').value === 'two' && !by('dictate').disabled")
    await closed
    assert.equal(response.writableEnded, false)
    assert.equal(await run("by('draft').value"), "")
    assert.deepEqual(host.sent, [])
    await run("ctx.close()")
  })
})

test("hiding the page cancels reply work, disables speech and restores typing and voice after an unchanged refresh", { skip: !browser, timeout: 15000 }, async (t) => {
  await phone(t, async ({ host, run, wait }) => {
    const pending = Promise.withResolvers()
    host.hold = pending.resolve
    host.last = { answerTo: "turn-1" }
    await run(`by("read-replies").click()
      by("draft").value = "Speak once."
      by("draft").dispatchEvent(new Event("input"))
      by("composer").requestSubmit()`)
    const response = await pending.promise
    const closed = once(response, "close", { signal: AbortSignal.timeout(3000) })
    host.unchanged = true
    await run(`Object.defineProperty(document, "hidden", { value: true, configurable: true })
      document.dispatchEvent(new Event("visibilitychange"))`)
    await closed
    assert.equal(response.writableEnded, false)
    assert.equal(await run("by('read-replies').getAttribute('aria-pressed')"), "false")
    assert.equal(await run("by('voice-stop').hidden && by('dictate').disabled"), true)
    await run(`delete document.hidden
      document.dispatchEvent(new Event("visibilitychange"))`)
    await wait("!by('dictate').disabled && !by('draft').disabled && !by('read-replies').disabled")
    const end = Date.now() + 3000
    while (!host.refreshed && Date.now() < end) await sleep(20)
    assert.equal(host.refreshed, true)
    assert.deepEqual(host.played, [{ id: "one", receipt: "turn-1" }])
  })
})

test("voice follows only a locally submitted Main receipt and revokes playback on interruption", { skip: !browser }, async (t) => {
  await phone(t, async ({ host, run, wait }) => {
    await run(`window.attempts = 0
      const play = HTMLMediaElement.prototype.play
      HTMLMediaElement.prototype.play = async function () {
        if (++window.attempts === 1) throw new DOMException("Tap", "NotAllowedError")
        window.audio = this
        return play.call(this)
      }
      window.sendText = text => {
        by("draft").value = text
        by("draft").dispatchEvent(new Event("input"))
        by("composer").requestSubmit()
      }
      sendText("First")`)
    await wait("by('draft').value === '' && !by('draft').disabled")
    assert.deepEqual(host.sent, [{ id: "one", text: "First" }])
    host.last = { answerTo: "turn-1" }
    await run("by('read-replies').click(); dispatchEvent(new Event('online'))")
    await sleep(60)
    assert.deepEqual(host.played, [])
    host.state = "busy"
    host.last = { answerTo: "turn-2" }
    await run("sendText('Second')")
    await wait("by('draft').value === '' && !by('draft').disabled")
    assert.deepEqual(host.sent[1], { id: "one", text: "Second", speak: true })
    assert.deepEqual(host.played, [])
    host.state = "idle"
    for (const last of [{ agent: "peer", answerTo: "turn-2" }, { answerTo: "elsewhere" }, { truncated: true, answerTo: "turn-2" }]) {
      host.last = last
      host.text = JSON.stringify(last)
      await run("dispatchEvent(new Event('online'))")
      await wait("by('messages').innerText.includes(" + JSON.stringify(host.text) + ")")
      assert.deepEqual(host.played, [])
    }
    host.last = { answerTo: "turn-2" }
    await run("dispatchEvent(new Event('online'))")
    await wait("!by('play-reply').hidden")
    await run("by('play-reply').click(); dispatchEvent(new Event('online'))")
    await wait("window.attempts === 2 && audio.currentTime > 0")
    assert.deepEqual(host.played, [{ id: "one", receipt: "turn-2" }])
    await run("window.audioURL = audio.src; by('voice-stop').click()")
    assert.equal(await run("audio.paused && !audio.src"), true)
    assert.equal(await run("fetch(audioURL).then(() => false, () => true)"), true)
    assert.equal(await run("by('read-replies').getAttribute('aria-pressed')"), "true")
    await run("dispatchEvent(new Event('pagehide'))")
    assert.equal(await run("by('read-replies').getAttribute('aria-pressed')"), "false")
    await run("dispatchEvent(new Event('online'))")
    await sleep(60)
    assert.equal(host.played.length, 1)
  })
})
