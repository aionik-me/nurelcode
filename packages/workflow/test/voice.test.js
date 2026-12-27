import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { openPage } from "../src/app-view.js"
import { startVoice } from "../src/voice/server.js"
import { connectVoice } from "../src/voice-connect.js"
import { testBrowser } from "./fixtures/browser.js"
import { commandHelp } from "../src/help.js"

test("voice help includes dictation, playback and remote access", () => {
  for (const key of ["talk", "voice", "speech", "dictation"]) {
    const guide = commandHelp([key], "")
    assert.match(guide, /\/talk/)
    assert.match(guide, /\/voice/)
    assert.match(guide, /SSH/)
    assert.match(guide, /Read aloud/)
  }
})

async function start(t) {
  const state = { drafts: [], active: true, reply: "The bridge is ready." }
  const voice = await startVoice({
    active: () => state.active,
    latest: () => state.reply,
    insert: (text) => state.drafts.push(text),
    connect: connectVoice({ providers: {} }),
  })
  t.after(voice.close)
  return { ...voice, state }
}

test("voice scopes draft insertion to the current terminal and never repeats a retried draft", async (t) => {
  const voice = await start(t)
  const url = new URL(voice.url)
  const call = (route, body, headers) => fetch(url.origin + route, { method: "POST", body: JSON.stringify(body),
    headers: { authorization: "Bearer " + url.hash.slice(1), "content-type": "application/json", ...headers } })
  const entry = { id: randomUUID(), text: "Turn on fog and play again." }
  assert.equal((await call("/reply", {}, { authorization: "" })).status, 403)
  assert.equal((await call("/insert", entry, { origin: "https://example.org" })).status, 403)
  assert.equal((await call("/insert", { ...entry, text: "bad\u001bcontrol" })).status, 400)
  assert.equal((await call("/insert", { ...entry, text: "a".repeat(16385) })).status, 400)
  assert.equal((await call("/insert", { ...entry, text: "a".repeat(100001) })).status, 413)
  assert.equal((await call("/insert", entry, { "content-type": "text/plain" })).status, 415)
  assert.deepEqual(await (await call("/capabilities")).json(), {})
  assert.equal((await call("/speak", entry)).status, 422)
  assert.equal((await call("/insert", entry)).status, 200)
  assert.equal((await call("/insert", entry)).status, 200)
  voice.state.reply = "R".repeat(17000)
  const read = await (await call("/reply")).json()
  assert.equal(read.text.length, 16384)
  assert.equal(read.truncated, true)
  voice.state.active = false
  assert.equal((await call("/reply")).status, 410)
  assert.equal((await call("/insert", { ...entry, id: randomUUID() })).status, 410)
  assert.deepEqual(voice.state.drafts, [entry.text])
})

const browser = await testBrowser()
test("voice browser keeps the reply separate from the unsent draft, including on a narrow screen", { skip: !browser }, async (t) => {
  const voice = await start(t)
  const report = await openPage(voice.url, { browser, width: 375, height: 760, deadline: Date.now() + 30000 }, async (session) => {
    const response = await session.page("Runtime.evaluate", { userGesture: true, awaitPromise: true, returnByValue: true,
      expression: `(async () => {
        const by = (id) => document.getElementById(id)
        const input = by("text")
        const wait = async () => {
          for (let i = 0; i < 100 && input.readOnly; i++) await new Promise((resolve) => setTimeout(resolve, 20))
        }
        input.value = "Review the landing animation"
        input.dispatchEvent(new Event("input"))
        by("listen").click()
        by("latest").click()
        await wait()
        const reply = input.value
        by("draft").click()
        const draft = input.value
        by("insert").click()
        await wait()
        return [location.hash, document.documentElement.scrollWidth <= innerWidth, reply, draft, input.value, by("status").textContent]
      })()` })
    assert.equal(response.exceptionDetails, undefined)
    assert.deepEqual(response.result.value.slice(0, 5), ["", true, voice.state.reply, "Review the landing animation", ""])
    assert.match(response.result.value[5], /Added to your terminal draft/)
    return session.report
  })
  assert.deepEqual(voice.state.drafts, ["Review the landing animation"])
  assert.deepEqual(report.pageErrors, [])
})

test("browser recognition stays off until explicitly selected when Connect is unavailable", { skip: !browser }, async (t) => {
  const bootstrap = await start(t)
  const voice = await start(t)
  await openPage(bootstrap.url, { browser, deadline: Date.now() + 30000 }, async (session) => {
    await session.page("Page.addScriptToEvaluateOnNewDocument", { source: `
      window.recognitions = 0
      window.SpeechRecognition = class {
        constructor() { window.recognitions++ }
        start() {}
        stop() {
          this.onresult({ resultIndex: 0, results: [{ 0: { transcript: "Browser draft" }, isFinal: true }] })
          this.onend()
        }
        abort() {}
      }
    ` })
    await session.page("Page.navigate", { url: voice.url })
    const response = await session.page("Runtime.evaluate", { userGesture: true, awaitPromise: true, returnByValue: true,
      expression: `(async () => {
        const by = (id) => document.getElementById(id)
        for (let i = 0; i < 250 && !by("status")?.textContent.includes("Connected"); i++) await new Promise((resolve) => setTimeout(resolve, 20))
        const provider = by("provider")
        const record = by("record")
        record.click()
        const initial = [provider.value, record.hidden, record.disabled, window.recognitions]
        provider.value = "browser"
        provider.dispatchEvent(new Event("change"))
        const optedIn = [record.hidden, record.disabled, by("privacy").textContent]
        record.click()
        record.click()
        for (let i = 0; i < 100 && by("text").readOnly; i++) await new Promise((resolve) => setTimeout(resolve, 20))
        by("listen").click()
        by("draft").click()
        return [initial, optedIn, window.recognitions, by("text").value, provider.value]
      })()` })
    assert.equal(response.exceptionDetails, undefined, response.exceptionDetails?.exception?.description)
    const result = response.result.value
    assert.deepEqual(result[0], ["keyboard", true, true, 0])
    assert.deepEqual(result[1].slice(0, 2), [false, false])
    assert.match(result[1][2], /may send audio/)
    assert.deepEqual(result.slice(2), [1, "Browser draft", "browser"])
    assert.deepEqual(session.report.externalOrigins ?? [], [])
  })
})

test("browser discards canceled audio, transcribes a confirmed recording and plays complete speech chunks", { skip: !browser }, async (t) => {
  const recordings = []
  const lines = []
  const voice = await startVoice({
    active: () => true,
    connect: {
      async capabilities() {
        return { speech: { voices: ["one"], maxChars: 10 }, transcription: { formats: ["audio/webm"], maxBytes: 800000 } }
      },
      async transcribe({ bytes, mime }) {
        recordings.push({ mime, header: bytes.toString("hex", 0, 4) })
        return "Test voice draft"
      },
      async speak({ text }) {
        lines.push(text)
        return Buffer.from("524946462c00000057415645666d7420100000000100010080bb0000007701000200100064617461080000000000ffff01000000", "hex")
      },
    },
  })
  t.after(voice.close)
  const fakeMic = { launch: (flags) => ({ command: browser, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", ...flags] }) }
  const report = await openPage(voice.url, { browser: fakeMic, deadline: Date.now() + 30000 }, async (session) => {
    const response = await session.page("Runtime.evaluate", { userGesture: true, awaitPromise: true, returnByValue: true,
      expression: `(async () => {
        const by = (id) => document.getElementById(id)
        const wait = async (status) => {
          for (let i = 0; i < 250; i++) {
            if (by("status").textContent.includes(status)) return
            await new Promise((resolve) => setTimeout(resolve, 20))
          }
          throw new Error("Expected " + status + ", got " + by("status").textContent)
        }
        await wait("Connected")
        if (by("provider").value !== "connect" || by("record").disabled) throw new Error("Expected local Connect WebM input")
        by("record").click()
        await wait("Recording")
        for (let i = 0; i < 100 && by("inputs").hidden; i++) await new Promise(resolve => setTimeout(resolve, 20))
        if (by("inputs").hidden || !by("microphone").disabled) throw new Error("Expected a locked input picker during recording")
        by("cancel").click()
        if (by("microphone").disabled) throw new Error("Input picker stayed locked after cancel")
        by("microphone").selectedIndex = 1
        if (!by("microphone").value) throw new Error("Missing named input")
        by("record").click()
        await wait("Recording")
        await new Promise((resolve) => setTimeout(resolve, 550))
        by("record").click()
        await wait("Check the wording")
        by("listen").click()
        by("provider").value = "connect:one"
        by("provider").dispatchEvent(new Event("change"))
        by("text").value = "123456789🌎 more text"
        by("text").dispatchEvent(new Event("input"))
        by("play").click()
        await wait("Playback complete")
        by("draft").click()
        return by("text").value
      })()` })
    assert.equal(response.exceptionDetails, undefined, response.exceptionDetails?.exception?.description)
    assert.equal(response.result.value, "Test voice draft")
    await session.page("Runtime.evaluate", { userGesture: true, awaitPromise: true, expression: `
      (async () => {
        document.getElementById("record").click()
        for (let i = 0; i < 100 && !document.getElementById("status").textContent.includes("Recording"); i++) await new Promise((resolve) => setTimeout(resolve, 20))
      })()` })
    voice.close()
    const closed = await session.page("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: `
      (async () => {
        const by = (id) => document.getElementById(id)
        for (let i = 0; i < 100 && !by("end").disabled; i++) await new Promise((resolve) => setTimeout(resolve, 20))
        return [by("status").textContent, by("text").value, by("record").disabled]
      })()` })
    assert.match(closed.result.value[0], /Copy your draft/)
    assert.deepEqual(closed.result.value.slice(1), ["Test voice draft", true])
    return session.report
  })
  assert.deepEqual(recordings, [{ mime: "audio/webm", header: "1a45dfa3" }])
  assert.deepEqual(lines, ["123456789🌎", "more text"])
  assert.deepEqual(report.pageErrors, [])
})
