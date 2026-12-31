import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { keyStore } from "../src/keys.js"
import { connectVoice } from "../src/voice-connect.js"

const wav = Buffer.from("524946462c00000057415645666d7420100000000100010080bb0000007701000200100064617461080000000000ffff01000000", "hex")
const speech = { model: "@fixture-voice", voices: [{ id: "one" }, { id: "two" }], max_chars: 12, quality: ["draft", "standard"], response_formats: ["wav"] }
const transcription = { model: "fixture-ears", input_formats: ["webm", "audio/mp4", "other"], max_bytes: 60 }
const recording = { bytes: Buffer.from("1a45dfa380", "hex"), mime: "audio/webm;codecs=opus" }

async function gateway(t) {
  const state = { requests: [], speech, transcription, wav, mime: "audio/wav", text: " Hello. " }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    state.requests.push({ path: request.url, method: request.method, headers: request.headers, body })
    const json = (value) => value ? response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value)) : response.writeHead(404).end()
    if (request.url === "/v1/audio/speech/capabilities") return json(state.speech)
    if (request.url === "/v1/audio/transcriptions/capabilities") return json(state.transcription)
    if (state.redirect) return response.writeHead(307, { location: "/elsewhere" }).end()
    if (state.busy) {
      state.busy--
      return response.writeHead(state.status ?? 503, { "retry-after": state.after ?? "0.01",
        ...(state.dispatched !== undefined && { "x-nurel-dispatched": String(state.dispatched) }) }).end("private error")
    }
    if (request.url === "/v1/audio/speech" && state.stream) return state.stream(response)
    if (request.url === "/v1/audio/speech") return response.writeHead(200, { "content-type": state.mime }).end(state.wav)
    if (request.url === "/v1/audio/transcriptions") return json({ text: state.text })
    response.writeHead(404).end()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  const env = { TEST_VOICE_KEY: "fixture-secret", NUREL_PROJECT_SCOPE: randomUUID() }
  const provider = { kind: "nurel", baseURL: `http://127.0.0.1:${server.address().port}/v1/`, apiKeyEnv: "TEST_VOICE_KEY" }
  const registry = { main: "home/main", providers: { home: provider } }
  return { state, env, registry, voice: connectVoice(registry, { env }) }
}

test("voice discovery is lazy, scoped, coalesced and exposes only usable controls", async (t) => {
  const { state, voice, registry, env } = await gateway(t)
  state.speech = { ...speech, voices: [...speech.voices, { id: "one" }, { id: "hidden", available: false }, { id: env.TEST_VOICE_KEY },
    { id: "https://example.invalid" }, { id: "bad\nname" }], url: "https://example.invalid" }
  assert.equal(state.requests.length, 0)
  const expected = { speech: { voices: ["one", "two"], maxChars: 12 }, transcription: { formats: ["audio/webm", "audio/mp4"], maxBytes: 60 } }
  assert.deepEqual(await Promise.all([voice.capabilities(), connectVoice(registry, { env }).capabilities()]), [expected, expected])
  assert.equal(state.requests.length, 2)
  assert.ok(state.requests.every((entry) => entry.method === "GET" && !entry.body.length))
  state.transcription = undefined
  assert.deepEqual(await voice.capabilities(), { speech: expected.speech })
  await assert.rejects(voice.transcribe(recording), /unavailable/)
  state.speech = { ...speech, response_formats: ["mp3"] }
  assert.deepEqual(await voice.capabilities(), {})
  const other = connectVoice(registry, { env: { ...env, NUREL_PROJECT_SCOPE: randomUUID() } })
  const account = connectVoice(registry, { env: { ...env, TEST_VOICE_KEY: "different" } })
  const before = state.requests.length
  await Promise.all([voice.capabilities(), other.capabilities(), account.capabilities()])
  assert.equal(state.requests.length - before, 6)
  assert.ok(state.requests.every((entry) => entry.method === "GET"))
})

test("speech honors advertised IDs, limits, account and project on the wire, including one safe retry", async (t) => {
  const { state, voice, env } = await gateway(t)
  await assert.rejects(voice.speak({ text: "wrong", voice: "missing" }), /available/)
  await assert.rejects(voice.speak({ text: "x".repeat(13) }), /12/)
  state.busy = 1
  state.dispatched = false
  state.mime = "audio/wave"
  const text = "😀".repeat(12)
  assert.deepEqual(await voice.speak({ text, voice: "two" }), wav)
  const posts = state.requests.filter((entry) => entry.method === "POST")
  assert.equal(posts.length, 2)
  assert.deepEqual(posts[0].body, posts[1].body)
  assert.deepEqual(JSON.parse(posts[0].body), { model: speech.model, input: text, voice: "two", response_format: "wav", quality: "standard" })
  for (const entry of state.requests) {
    assert.equal(entry.headers.authorization, "Bearer " + env.TEST_VOICE_KEY)
    assert.equal(entry.headers["x-nurel-project"], env.NUREL_PROJECT_SCOPE)
    assert.equal(entry.headers["x-nurel-agent"], `nurelcode-${process.pid}/${entry.method === "GET" ? "metadata" : "voice"}`)
  }
  state.busy = 1
  state.dispatched = true
  await assert.rejects(voice.speak({ text: "private" }), { message: "Connect is busy. Try again or use a device voice." })
})

test("an ambiguous busy response never resubmits audio or speech", async (t) => {
  const { state, voice } = await gateway(t)
  state.busy = 4
  await assert.rejects(voice.transcribe(recording), /busy/)
  await assert.rejects(voice.speak({ text: "private" }), /busy/)
  assert.equal(state.requests.filter((request) => request.method === "POST").length, 2)
})

test("a full queue has one bounded retry and a pending wait can be cancelled", async (t) => {
  const { state, voice, registry, env } = await gateway(t)
  Object.assign(state, { busy: 3, status: 429, dispatched: false })
  await assert.rejects(voice.speak({ text: "hello" }), /busy/)
  assert.equal(state.busy, 1)
  state.after = "15"
  await assert.rejects(voice.speak({ text: "hello" }), /busy/)
  Object.assign(state, { busy: 2, after: "5" })
  const stop = new AbortController()
  const cancellable = connectVoice(registry, { env, transport: async (url, init) => {
    const response = await fetch(url, init)
    if (response.status === 429) setTimeout(() => stop.abort(), 10)
    return response
  } })
  await assert.rejects(cancellable.speak({ text: "hello" }, stop.signal), { name: "AbortError" })
  assert.equal(state.busy, 1)
})

test("transcription requires a current offer, limits multipart audio, and returns only transcript text", async (t) => {
  const { state, voice } = await gateway(t)
  await assert.rejects(voice.transcribe({ ...recording, bytes: Buffer.alloc(61) }), /large/)
  await assert.rejects(voice.transcribe({ ...recording, mime: "audio/aac" }), /format/)
  assert.equal(await voice.transcribe(recording), "Hello.")
  const posts = state.requests.filter((entry) => entry.method === "POST")
  assert.equal(posts.length, 1)
  const data = await new Response(posts[0].body, { headers: posts[0].headers }).formData()
  assert.deepEqual([...data.keys()], ["model", "file"])
  assert.equal(data.get("model"), transcription.model)
  assert.equal(data.get("file").type, "audio/webm")
  assert.equal(data.get("file").name, "recording.webm")
  assert.deepEqual(Buffer.from(await data.get("file").arrayBuffer()), recording.bytes)
  state.text = "bad\x1b[1m"
  await assert.rejects(voice.transcribe(recording), /usable transcript/)
  state.transcription = { ...transcription, available: false }
  await assert.rejects(voice.transcribe(recording), /unavailable/)
  state.transcription = { ...transcription, response_formats: {} }
  assert.equal((await voice.capabilities()).transcription, undefined)
})

test("voice refuses redirects, disguised HTML, malformed audio and stale voices without exposing gateway errors", async (t) => {
  const { state, voice } = await gateway(t)
  state.redirect = true
  await assert.rejects(voice.speak({ text: "hello" }), { message: "Could not reach Connect for voice." })
  assert.ok(state.requests.every((entry) => entry.path.startsWith("/v1/audio/")))
  state.redirect = false
  state.mime = "text/html"
  await assert.rejects(voice.speak({ text: "hello" }), /WAV/)
  state.mime = "audio/x-wav"
  for (const bytes of [Buffer.from("<html>private</html>"), wav.subarray(0, -1), Buffer.from(wav).fill(0, 24, 28), Buffer.from(wav).fill(0, 40, 44)]) {
    state.wav = bytes
    await assert.rejects(voice.speak({ text: "hello" }), { message: "Connect did not return valid WAV audio." })
  }
  state.speech = { ...speech, status: "offline" }
  await assert.rejects(voice.speak({ text: "hello" }), /unavailable/)
  assert.equal(state.requests.at(-1).method, "GET")
})

test("voice requires an unambiguous authenticated gateway, stops on cancellation and never crosses scopes", async (t) => {
  const { state, registry, env, voice } = await gateway(t)
  const home = registry.providers.home
  const cloud = { ...home, kind: "openai-compatible" }
  for (const providers of [{ cloud }, { a: home, b: home }, { home: { ...home, baseURL: home.baseURL + "?token=hidden" } }])
    assert.deepEqual(await connectVoice({ providers }, { env }).capabilities(), {})
  for (const NUREL_PROJECT_SCOPE of [undefined, "invalid"])
    assert.deepEqual(await connectVoice(registry, { env: { ...env, NUREL_PROJECT_SCOPE } }).capabilities(), {})
  await assert.rejects(voice.speak({ text: "hello" }, AbortSignal.abort()), { name: "AbortError" })
  assert.equal(state.requests.length, 0)
  const changed = connectVoice(registry, { env, transport: async (url, init) => {
    const response = await fetch(url, init)
    env.TEST_VOICE_KEY = "rotated"
    return response
  } })
  await assert.rejects(changed.transcribe(recording), /changed/)
  assert.deepEqual(state.requests.map((item) => item.method), ["GET"])
})

test("voice follows key store changes and refuses missing credentials before discovery", async (t) => {
  const { registry, state } = await gateway(t)
  const home = await mkdtemp(path.join(tmpdir(), "voice-store-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  const env = { HOME: home, NURELCODE_KEY_STORE: "file", NUREL_PROJECT_SCOPE: randomUUID() }
  const voice = connectVoice(registry, { env })
  assert.deepEqual(await voice.capabilities(), {})
  assert.equal(state.requests.length, 0)
  const store = keyStore({ env })
  for (const key of ["initial", "updated"]) {
    await store.set("TEST_VOICE_KEY", key)
    await voice.capabilities()
    assert.equal(state.requests.at(-1).headers.authorization, "Bearer " + key)
  }
})

test("terminal playback aggregates resident models, honors buffered caps and pins explicit voices", async (t) => {
  const { state, voice } = await gateway(t)
  const first = { ...speech, resident: true, voices: [{ id: "one" }, { id: "shared" }], max_chars_buffered: 5 }
  const second = { ...speech, model: "@other-voice", resident: true, voices: [{ id: "two" }, { id: "shared" }] }
  state.speech = { ...speech, available: false, models: [
    first, second, { ...speech, model: "@not-loaded", resident: false, voices: [{ id: "unready" }] },
    { ...speech, model: "@unknown", voices: [{ id: "unknown" }] },
    { ...speech, model: "@mp3-only", resident: true, voices: [{ id: "mp3" }], response_formats: ["mp3"] },
  ] }
  assert.deepEqual((await voice.capabilities()).speech, { voices: ["one", "two"], maxChars: 5 })
  await assert.rejects(voice.speak({ text: "hello!", voice: "one" }), /up to 5/)
  for (const id of ["unready", "shared", "unknown", "mp3"])
    await assert.rejects(voice.speak({ text: "hi", voice: id }), /available/)
  assert.equal(state.requests.filter((entry) => entry.method === "POST").length, 0)
  await voice.speak({ text: "😀".repeat(6), voice: "two" })
  assert.equal(JSON.parse(state.requests.at(-1).body).model, second.model)

  const reused = { ...second, voices: [{ id: "one" }, { id: "two" }] }
  state.speech.models = [reused, first]
  await voice.speak({ text: "hello", voice: "one" })
  assert.equal(JSON.parse(state.requests.at(-1).body).model, first.model)

  state.speech.models = [reused]
  assert.deepEqual((await voice.capabilities()).speech.voices, ["two"])
  await assert.rejects(voice.speak({ text: "still pinned", voice: "one" }), /available/)
  assert.equal(state.requests.at(-1).method, "GET")
})

test("spoken replies use resident MP3 models, prefer an interactive offer and validate the entire response", async (t) => {
  const { state, voice } = await gateway(t)
  const fallback = { model: "@fallback", resident: true, response_formats: ["mp3"], max_chars: 15 }
  const preferred = { ...fallback, model: "@preferred", interactive: true, max_chars_buffered: 5 }
  state.speech = { ...speech, models: [{ ...preferred, resident: false }, fallback, preferred] }
  // An MPEG 1 Layer III frame at 128 kbps and 44.1 kHz is 417 bytes here.
  const frame = Buffer.alloc(417)
  frame.set([0xff, 0xfb, 0x90, 0xc0])
  const mp3 = Buffer.concat([Buffer.from("49443304000000000000", "hex"), frame, frame])
  state.wav = mp3
  state.mime = "audio/mpeg"
  assert.deepEqual(await voice.reply("hello"), mp3)
  assert.deepEqual(JSON.parse(state.requests.at(-1).body), {
    model: preferred.model, input: "hello", response_format: "mp3", stream: false,
  })
  await voice.reply("hello!")
  assert.equal(JSON.parse(state.requests.at(-1).body).model, fallback.model)
  await assert.rejects(voice.reply("x".repeat(16)), /up to 15/)
  assert.equal(state.requests.at(-1).method, "GET")
  state.busy = 1
  state.dispatched = true
  const before = state.requests.filter((entry) => entry.method === "POST").length
  await assert.rejects(voice.reply("hello"), /busy/)
  assert.equal(state.requests.filter((entry) => entry.method === "POST").length, before + 1)
  for (const invalid of [Buffer.from("<html>private</html>"), mp3.subarray(0, -1), Buffer.concat([mp3, wav])]) {
    state.wav = invalid
    await assert.rejects(voice.reply("hello"), /valid MP3/)
  }
  state.wav = mp3
  state.mime = "audio/wav"
  await assert.rejects(voice.reply("hello"), /valid MP3/)
})

test("mobile dictation accepts advertised AAC and FLAC and requires explicit permission for silence", async (t) => {
  const { state, voice } = await gateway(t)
  state.transcription = { ...transcription, resident: true, input_formats: ["aac", "audio/flac"] }
  assert.deepEqual((await voice.capabilities()).transcription.formats, ["audio/aac", "audio/flac"])
  state.text = " \t\n "
  for (const format of ["aac", "flac"]) {
    const clip = { ...recording, mime: `audio/${format}` }
    await assert.rejects(voice.transcribe(clip), /usable transcript/)
    assert.equal(await voice.transcribe(clip, undefined, { allowSilence: true }), "")
    const post = state.requests.at(-1)
    const data = await new Response(post.body, { headers: post.headers }).formData()
    assert.equal(data.get("file").type, clip.mime)
    assert.equal(data.get("file").name, `recording.${format}`)
  }
  const clip = { ...recording, mime: "audio/flac" }
  for (const text of [null, "\0", "\x1b", " ".repeat(16385)]) {
    state.text = text
    await assert.rejects(voice.transcribe(clip, undefined, { allowSilence: true }), /usable transcript/)
  }
  state.transcription.resident = false
  await assert.rejects(voice.transcribe(clip, undefined, { allowSilence: true }), /unavailable/)
})

test("Talk streams before EOF at the actual PCM rate and keeps WAV for buffered players", { timeout: 5000 }, async (t) => {
  const { voice, state } = await gateway(t)
  state.speech = { ...speech, streaming: true, stream_formats: ["audio"], sample_rate: 48000, response_formats: ["wav", "pcm"] }
  const first = Promise.withResolvers()
  state.stream = async (response) => {
    response.writeHead(200, { "content-type": "audio/pcm", "x-nurel-sample-rate": "24000" })
    response.write(Buffer.alloc(257, 1))
    await first.promise
    response.end(Buffer.alloc(255, 2))
  }
  const received = []
  await voice.reply("Hello.", undefined, "wav", async (chunks, rate) => {
    assert.equal(rate, 24000)
    for await (const chunk of chunks) {
      received.push(chunk)
      first.resolve()
    }
  })
  assert.deepEqual(Buffer.concat(received), Buffer.concat([Buffer.alloc(257, 1), Buffer.alloc(255, 2)]))
  const request = JSON.parse(state.requests.at(-1).body)
  assert.equal(request.stream, true)
  assert.equal(request.response_format, "pcm")
  state.stream = undefined
  assert.deepEqual(await voice.reply("Hello.", undefined, "wav"), wav)
  assert.equal(JSON.parse(state.requests.at(-1).body).response_format, "wav")
})

test("Talk rejects wrong formats, invalid stream rates and truncated PCM without replay", async (t) => {
  const { voice, state } = await gateway(t)
  state.speech = { ...speech, streaming: true, stream_formats: ["audio"], response_formats: ["wav", "pcm"] }
  for (const [type, rate] of [["audio/wav", 24000], ["audio/pcm", 0], ["audio/pcm", 24000]]) {
    state.stream = (response) => response.writeHead(200, { "content-type": type, "x-nurel-sample-rate": rate }).end(Buffer.alloc(3))
    await assert.rejects(voice.reply("Hello.", undefined, "wav", async (chunks) => {
      for await (const chunk of chunks) assert.equal(chunk.length, 3)
    }), /stream/)
  }
  assert.equal(state.requests.filter((item) => item.method === "POST").length, 3)
})

test("voice samples use the advertised voice, show clean descriptions and reject a changed engine", async t => {
  const { registry, state, env } = await gateway(t)
  state.speech = { ...speech, voices: [{ id: "warm", description: "Warm\nvoice" }, { id: "soft", description: "Soft" }] }
  const service = connectVoice(registry, { env })
  const choices = await service.choices()
  assert.deepEqual(choices.map(item => item.description), ["Warm voice", "Soft"])
  await service.speak({ ...choices[1], text: "Hello." })
  assert.equal(JSON.parse(state.requests.at(-1).body).voice, "soft")
  state.speech.model = "replacement"
  await assert.rejects(service.speak({ ...choices[0], text: "Hello." }), /available Connect voice/)
  assert.equal(state.requests.filter(request => request.method === "POST").length, 1)
})

test("saved voices follow the selected model on streaming, WAV and phone replies, with Auto for a changed offer", async (t) => {
  const { registry, state, env } = await gateway(t)
  const home = await mkdtemp(path.join(tmpdir(), "nc-voice-settings-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  env.XDG_CONFIG_HOME = home
  const { saveVoicePreferences, voicePreferences } = await import("../src/voice/preferences.js")
  assert.deepEqual(await voicePreferences(env), { acknowledgments: true })
  for (const pushToTalk of ["option", "button", "invalid"]) {
    await saveVoicePreferences({ pushToTalk }, env)
    assert.equal((await voicePreferences(env)).pushToTalk, pushToTalk === "invalid" ? undefined : pushToTalk)
  }
  const fast = { ...speech, model: "fast", resident: true, interactive: true, voices: [{ id: "auto" }] }
  const narrator = { ...speech, model: "reader", resident: true, response_formats: ["wav", "pcm", "mp3"], streaming: true, stream_formats: ["audio"] }
  state.speech = { models: [fast, narrator] }
  const options = await connectVoice(registry, { env }).choices()
  assert.deepEqual(options.map(item => item.voice), ["auto", "one", "two"])
  await saveVoicePreferences({ ...options[2], acknowledgments: false }, env)
  const preference = await voicePreferences(env)
  assert.deepEqual(preference, { model: "reader", voice: "two", acknowledgments: false })
  await saveVoicePreferences({ ...preference, autoSend: true }, env)
  assert.deepEqual(await voicePreferences(env), { ...preference, autoSend: true })
  await saveVoicePreferences({ ...preference, draftReplies: false }, env)
  assert.deepEqual(await voicePreferences(env), { ...preference, draftReplies: false })
  await saveVoicePreferences({ ...preference, autoSend: "false" }, env)
  assert.deepEqual(await voicePreferences(env), preference)
  const selected = connectVoice(registry, { env, preference })
  await selected.reply("Hello.", undefined, "wav")
  const last = () => JSON.parse(state.requests.at(-1).body)
  assert.equal(last().model, "reader")
  assert.equal(last().voice, "two")
  state.stream = (response) => response.writeHead(200, { "content-type": "audio/pcm", "x-nurel-sample-rate": 24000 }).end(Buffer.alloc(8))
  await selected.reply("Hello.", undefined, "wav", async chunks => {
    for await (const chunk of chunks) assert.equal(chunk.length, 8)
  })
  assert.equal(last().voice, "two")
  state.stream = undefined
  // The fixture returns WAV, so an MP3 request must fail after choosing the right voice.
  await assert.rejects(selected.reply("Hello."), /valid MP3/)
  assert.equal(last().voice, "two")
  narrator.model = "new-owner"
  await selected.reply("Hello.", undefined, "wav")
  assert.equal(last().model, "fast")
  assert.equal(last().voice, undefined)
})

test("Talk retries a 502 once only when explicitly undispatched, and identifies the failing stage", async t => {
  const { state, voice } = await gateway(t)
  Object.assign(state, { status: 502, busy: 1, dispatched: false })
  assert.deepEqual(await voice.reply("Hello", undefined, "wav"), wav)
  Object.assign(state, { busy: 2, dispatched: undefined })
  await assert.rejects(voice.reply("Hello", undefined, "wav"), { voiceStage: "speech", transient: true, status: 502 })
  await assert.rejects(voice.transcribe(recording), { voiceStage: "transcriptions", transient: true, status: 502 })
  assert.equal(state.requests.filter(r => r.method === "POST").length, 4)
})

test("terminal voice trial sends English only on selected routes and never uploads local retries", async t => {
  const { trialVoice } = await import("../src/voice/trial.js")
  const { state, voice } = await gateway(t)
  state.transcription = { ...transcription, input_formats: ["audio/wav"] }
  const input = { mime: "audio/wav", bytes: Buffer.from(wav) }
  input.bytes.writeUInt32LE(16000, 24)
  input.bytes.writeUInt32LE(32000, 28)
  const folder = await mkdtemp(path.join(tmpdir(), "voice-trial-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const env = { XDG_DATA_HOME: folder }
  assert.throws(() => trialVoice(voice, "invalid", env), /Unknown/)
  const local = trialVoice(voice, "tiny-en", env)
  const hybrid = trialVoice(voice, "hybrid-en", env)
  await assert.rejects(local.check(), /helper/)
  await assert.rejects(local.transcribe(input), /recognition/)
  await assert.rejects(local.transcribe(recording), /PCM/)
  await assert.rejects(hybrid.transcribe(input, undefined, { preview: true }), /recognition/)
  await assert.rejects(local.transcribe(input, AbortSignal.abort()), { name: "AbortError" })
  assert.equal(state.requests.length, 0)
  await voice.transcribe(input)
  await hybrid.transcribe(input)
  await trialVoice(voice, "connect-en").transcribe(input, undefined, { preview: true })
  await voice.transcribe(input)
  assert.deepEqual(state.requests.filter(item => item.method === "POST").map(item =>
    item.body.toString().includes('name="language"\r\n\r\nen\r\n')), [false, true, true, false])
})

test("Talk remembers the host recognition choice while Advisor stays automatic", async t => {
  const { voicePreferences, saveVoicePreferences, talkRecognition, recognitionChoices } = await import("../src/voice/preferences.js")
  const env = { XDG_CONFIG_HOME: await mkdtemp(path.join(tmpdir(), "nc-voice-settings-")) }
  t.after(() => rm(env.XDG_CONFIG_HOME, { recursive: true, force: true }))
  assert.equal(talkRecognition(await voicePreferences(env), false, env), undefined)
  for (const recognition of [...recognitionChoices.map(item => item.value), "unknown"]) {
    await saveVoicePreferences({ recognition, pushToTalk: "option", autoSend: true }, env)
    const saved = await voicePreferences(env)
    assert.equal(saved.pushToTalk, "option")
    assert.equal(saved.autoSend, true)
    assert.equal(talkRecognition(saved, false, env), ["auto", "unknown"].includes(recognition) ? undefined : recognition)
    assert.equal(talkRecognition(saved, true, env), undefined)
    assert.equal(talkRecognition(saved, true, { NURELCODE_VOICE_TRIAL: "connect-en" }), "connect-en")
  }
})
