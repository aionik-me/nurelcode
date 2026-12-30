import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rename, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { speechGate } from "../src/voice/speech-gate.js"
import { removeLast } from "./fixtures/remove-last.js"

const audio = new URL("../src/voice/audio.js", import.meta.url).href
const mac = process.platform === "darwin"
const supported = mac || process.platform === "linux"
const run = promisify(execFile)
const FRAME = 640

// Model changing vowel harmonics and intensity. A pulsing tone alone is noise.
function syllable(index, amplitude = 4000) {
  const level = Math.floor(index / FRAME) % 4 === 1 ? amplitude * 0.55 : amplitude
  return vowel(index, level)
}

function vowel(index, level) {
  const phase = index * Math.PI / 80
  const mix = Math.floor(index / 640) % 2 ? 1.1 : 0.65
  return Math.round(level * (Math.cos(phase) + mix * Math.sin(phase * 5)))
}

// Every audio command resolves inside this temporary PATH. A fixture sends raw
// PCM, fakes the operating system's confirmation, or accepts a WAV without playing it.
async function fixture(t, pcm = Buffer.alloc(0)) {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-voice-audio-"))
  removeLast(t, folder)
  await writeFile(path.join(folder, "pcm"), pcm)
  await writeFile(path.join(folder, "events"), "")
  const program = `
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs")
const path = require("node:path")
const name = path.basename(process.argv[1])
const args = process.argv.slice(2)
const at = (file) => path.join(process.env.NUREL_AUDIO_TEST_FOLDER, file)
const log = (op) => appendFileSync(at("events"), JSON.stringify({ op, pid: process.pid, args }) + "\\n")
if (["afplay", "paplay", "ffplay"].includes(name)) process.on("SIGCONT", () => log("resumed"))
if (name === "ffmpeg" && args.includes("-list_devices")) {
  log("devices")
  console.error("[AVFoundation indev @ 1] AVFoundation video devices:")
  console.error("[AVFoundation indev @ 1] [0] Never a microphone")
  console.error("[AVFoundation indev @ 1] AVFoundation audio devices:")
  const inputs = JSON.parse(readFileSync(at("devices")))
  inputs.forEach((label, i) => console.error("[AVFoundation indev @ 1] [" + i + "] " + label))
  process.exit(251)
} else if (name === "ffmpeg" && args.includes("-filters")) {
  console.log(" TS highpass A->A\\n TS afftdn A->A")
} else if (name === "ffmpeg" && args.includes("-devices")) {
  log("probe")
  console.log(" D  " + (process.platform === "darwin" ? "avfoundation" : "pulse") + "   input")
} else if (name === "ffmpeg" || name === "parec") {
  log("record")
  const pcm = readFileSync(at("pcm"))
  process.stdout.write(pcm.subarray(0, 997))
  setTimeout(() => process.stdout.write(pcm.subarray(997)), 15)
  process.on("SIGUSR2", () => {
    const more = readFileSync(at("next"))
    process.stdout.write(more, () => log("flushed"))
  })
  setInterval(() => {}, 1000)
} else if (name === "ffplay") {
  log("stream")
  process.on("SIGUSR1", () => process.exit(0))
  process.stdin.on("data", chunk => appendFileSync(at("streamed"), chunk))
  if (process.env.NUREL_AUDIO_TEST_BLOCK_PLAY === "yes") setInterval(() => {}, 1000)
} else if (name === "osascript" && args.includes('use framework "AVFoundation"')) {
  const request = process.env.NUREL_AUDIO_TEST_PERMISSION
  if (request === "slow") setTimeout(() => process.exit(0), 5300)
  console.log(request === "slow" ? "3" : request === "ask" ? (readFileSync(at("events"), "utf8").includes("record") ? "3" : "0") : request || "3")
} else if (name === "osascript") {
  log("approve")
  console.log(process.env.NUREL_AUDIO_TEST_APPROVAL)
} else {
  log("play")
  writeFileSync(at("played"), readFileSync(args.at(-1)))
  if (process.env.NUREL_AUDIO_TEST_BLOCK_PLAY === "yes") setInterval(() => {}, 1000)
}
`
  for (const command of ["ffmpeg", "ffplay", "afplay", "paplay", "osascript"]) {
    // The fixture code runs as a file with the command name for argv inspection.
    await writeFile(path.join(folder, command), `#!${process.execPath}\n` + program, { mode: 0o700 })
  }
  return {
    folder,
    calls: async () => (await readFile(path.join(folder, "events"), "utf8")).trim().split("\n").map((line) => JSON.parse(line)),
    run: async (body, env = {}) => (await run(process.execPath, ["--input-type=module", "-e", `
      import assert from "node:assert/strict"
      import { readFile, writeFile } from "node:fs/promises"
      import path from "node:path"
      import { setTimeout as delay } from "node:timers/promises"
      import { openAudio } from ${JSON.stringify(audio)}
      const at = (file) => path.join(process.env.NUREL_AUDIO_TEST_FOLDER, file)
      ${vowel}
      ${body}
    `], { timeout: 10000, env: { ...process.env, HOME: folder, XDG_CONFIG_HOME: folder, PATH: folder, NUREL_AUDIO_TEST_FOLDER: folder, ...env } })).stdout,
  }
}

test("WSLg audio can capture one turn with PulseAudio tools alone", { skip: process.platform !== "linux" }, async t => {
  const pcm = Buffer.alloc(FRAME * 90)
  for (let i = FRAME * 26; i < FRAME * 36; i += 2) pcm.writeInt16LE(syllable(i), i)
  const device = await fixture(t, pcm)
  await rename(path.join(device.folder, "ffmpeg"), path.join(device.folder, "parec"))
  await device.run(`
    const audio = await openAudio()
    try {
      const wav = await audio.listen()
      assert.equal(wav.readUInt32LE(24), 16000)
      assert.equal(wav.readUInt16LE(22), 1)
    } finally { audio.close() }
  `, { PULSE_SERVER: "unix:/mnt/wslg/PulseServer" })
  assert.ok((await device.calls()).find(call => call.op === "record").args.includes("--format=s16le"))
})

test("audio detects a spoken turn across odd PCM chunks, preserving preroll and writing 16 kHz mono WAV", { skip: !supported }, async (t) => {
  const pcm = Buffer.alloc(FRAME * 90)
  for (let index = FRAME * 26; index < FRAME * 36; index += 2) pcm.writeInt16LE(syllable(index), index)
  for (let index = FRAME * 80; index < FRAME * 90; index += 2) pcm.writeInt16LE(index % 4 ? -6000 : 6000, index)
  const device = await fixture(t, pcm)
  await device.run(`
    const audio = await openAudio()
    const wav = await audio.listen()
    assert.equal(wav.toString("ascii", 0, 4), "RIFF")
    assert.equal(wav.readUInt32LE(4), wav.length - 8)
    assert.equal(wav.toString("ascii", 8, 12), "WAVE")
    assert.equal(wav.readUInt16LE(22), 1)
    assert.equal(wav.readUInt32LE(24), 16000)
    assert.equal(wav.readUInt16LE(34), 16)
    assert.equal(wav.readUInt32LE(40), 30 * ${FRAME})
    assert.equal(wav.readInt16LE(44 + 11 * ${FRAME}), 0)
    assert.equal(wav.readInt16LE(44 + 12 * ${FRAME}), 4000)
    assert.equal(wav.readInt16LE(wav.length - 2), 0)
    await audio.pause()
    const events = (await readFile(at("events"), "utf8")).trim().split("\\n").map(JSON.parse)
    assert.throws(() => process.kill(events.find(call => call.op === "record").pid, 0), { code: "ESRCH" })
    await audio.play(wav)
    assert.deepEqual(await readFile(at("played")), wav)
    assert.deepEqual(await audio.listen(), wav)
    audio.close()
    await assert.rejects(audio.listen(), { name: "AbortError" })
  `)
  assert.deepEqual((await device.calls()).map((entry) => entry.op), ["probe", "record", "play", "record"])
})

test("audio stays live through extended silence and reaps an aborted recorder", { skip: !supported }, async (t) => {
  const device = await fixture(t, Buffer.alloc(FRAME * 1100))
  await device.run(`
    const audio = await openAudio()
    const controller = new AbortController()
    const listening = assert.rejects(audio.listen({ signal: controller.signal }), { name: "AbortError" })
    const calls = async () => (await readFile(at("events"), "utf8")).trim().split("\\n").map((line) => JSON.parse(line))
    while ((await calls()).length < 2) await delay(5)
    await delay(120)
    await assert.rejects(audio.listen(), /already in use/)
    controller.abort()
    await listening
    const pid = (await calls()).at(-1).pid
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
    audio.close()
  `)
})

test("Mac reports blocked and restricted access before starting the recorder", { skip: !mac }, async (t) => {
  const device = await fixture(t)
  await device.run('await assert.rejects(openAudio(), /Microphone blocked.*System Settings/)', { NUREL_AUDIO_TEST_PERMISSION: "2" })
  await device.run('await assert.rejects(openAudio(), /restricted/)', { NUREL_AUDIO_TEST_PERMISSION: "1" })
  assert.deepEqual((await device.calls()).map((entry) => entry.op), ["probe", "probe"])
})

test("audio caps a continuous turn at 30 seconds and removes aborted playback files", { skip: !supported }, async (t) => {
  const pcm = Buffer.alloc(FRAME * 1510)
  for (let index = 0; index < pcm.length; index += 2) pcm.writeInt16LE(syllable(index), index)
  const device = await fixture(t, pcm)
  await device.run(`
    const audio = await openAudio()
    await assert.rejects(audio.listen(), /Nothing was sent/)
    const wav = Buffer.from("524946462c00000057415645666d7420100000000100010080bb0000007701000200100064617461080000000000ffff01000000", "hex")
    const stopped = assert.rejects(audio.play(wav), { name: "AbortError" })
    await delay(5)
    while (!(await readFile(at("events"), "utf8")).includes('"op":"play"')) await delay(5)
    const call = JSON.parse((await readFile(at("events"), "utf8")).trim().split("\\n").at(-1))
    audio.close()
    await stopped
    await assert.rejects(readFile(call.args.at(-1)), { code: "ENOENT" })
    assert.throws(() => process.kill(call.pid, 0), { code: "ESRCH" })
  `, { NUREL_AUDIO_TEST_BLOCK_PLAY: "yes" })
})

test("Mac audio checks its system before asking and awaits fresh local approval", { skip: !mac }, async (t) => {
  const device = await fixture(t)
  await device.run(`
    await assert.rejects(openAudio({ confirm: true, destination: "sam@example.test\\n\\"remote\\"" }), /requires approval/)
    const audio = await openAudio()
    audio.close()
  `)
  assert.deepEqual((await device.calls()).map((entry) => entry.op), ["probe", "approve", "probe"])
  const request = (await device.calls())[1].args.at(-1)
  assert.match(request, /sam@example\.test remote/)
  assert.match(request, /Nurel Connect/)
  assert.match(request, /continues through silence/)
  assert.doesNotMatch(request, /[\r\n"]/)
  await device.run(`
    const audio = await openAudio({ confirm: true, destination: "sam@example.test" })
    audio.close()
  `, { NUREL_AUDIO_TEST_APPROVAL: "approved" })
  assert.deepEqual((await device.calls()).map((entry) => entry.op), ["probe", "approve", "probe", "probe", "approve"])
})


test("one local account can run only one live microphone session", { skip: !supported }, async (t) => {
  const device = await fixture(t)
  await device.run(`
    const first = await openAudio()
    await assert.rejects(openAudio(), /in use/)
    first.close()
    const next = await openAudio()
    next.close()
  `)
})

test("a slow macOS status check can finish on a second Talk start without recording", { skip: !mac }, async t => {
  const device = await fixture(t)
  await device.run(`
    const first = await openAudio()
    first.close()
    process.env.NUREL_AUDIO_TEST_PERMISSION = "slow"
    const second = await openAudio()
    second.close()
  `)
  assert.deepEqual((await device.calls()).map(call => call.op), ["probe", "probe"])
})

test("first Mac capture shows permission before confirming live input", { skip: !mac }, async (t) => {
  const pcm = Buffer.alloc(FRAME * 60)
  for (let index = 0; index < FRAME * 10; index += 2) pcm.writeInt16LE(syllable(index), index)
  const device = await fixture(t, pcm)
  await device.run(`
    const audio = await openAudio()
    const phases = []
    const bytes = await audio.listen({ show: phase => phases.push(phase) })
    assert.ok(bytes.length > 44)
    assert.deepEqual(phases, ["Allow microphone on your Mac", "Listening", "Speech detected · pause to send"])
    audio.close()
  `, { NUREL_AUDIO_TEST_PERMISSION: "ask" })
})

test("room tone, DC offset and clicks do not start a turn or keep a real phrase open", { skip: !supported }, async (t) => {
  const pcm = Buffer.alloc(FRAME * 170)
  for (let index = 0; index < pcm.length; index += 2) {
    const frame = Math.floor(index / FRAME)
    const level = frame >= 100 && frame < 120 || [40, 60, 80, 130, 145].includes(frame) ? 4000 : frame < 10 ? 0 : 490
    pcm.writeInt16LE(810 + (level === 4000 ? syllable(index) : index % 4 ? -level : level), index)
  }
  const device = await fixture(t, pcm)
  await device.run(`
    const audio = await openAudio()
    const wav = await audio.listen()
    assert.equal(wav.length, 44 + 40 * ${FRAME})
    assert.equal(wav.readInt16LE(44 + 12 * ${FRAME}), 4810)
    audio.close()
  `)
  assert.ok((await device.calls()).find((call) => call.op === "record").args.some((arg) => arg.includes("highpass=") && arg.includes("afftdn=")))
})

test("PCM playback streams to the player and releases the device on interruption", { skip: !supported }, async (t) => {
  const device = await fixture(t)
  await device.run(`
    const audio = await openAudio()
    const controller = new AbortController()
    const play = audio.playStream([Buffer.alloc(640, 42)], 24000, { signal: controller.signal })
    while (!(await readFile(at("streamed")).catch(() => null))) await delay(10)
    assert.deepEqual(await readFile(at("streamed")), Buffer.alloc(640, 42))
    controller.abort()
    await assert.rejects(play, { name: "AbortError" })
    audio.close()
  `, { NUREL_AUDIO_TEST_BLOCK_PLAY: "yes" })
  const stream = (await device.calls()).find((call) => call.op === "stream")
  assert.ok(stream.args.includes("24000"))
  assert.throws(() => process.kill(stream.pid, 0), { code: "ESRCH" })
})

test("Send now can finish a detected phrase without waiting for quiet", { skip: !supported }, async (t) => {
  const pcm = Buffer.alloc(FRAME * 50)
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(syllable(i, 3200), i)
  const device = await fixture(t, pcm)
  await device.run(`
    const audio = await openAudio()
    const wav = await audio.listen({ show: (phase, finish) => {
      if (phase === "Listening") assert.equal(finish, undefined)
      if (phase.startsWith("Speech detected")) finish()
    } })
    assert.equal(wav.length, 44 + 50 * ${FRAME})
    audio.close()
  `)
})

test("voice preview needs only a player and never requests the microphone", { skip: !supported }, async (t) => {
  const device = await fixture(t)
  await device.run(`
    const { previewVoice } = await import(${JSON.stringify(audio)})
    const wav = Buffer.from("524946462c00000057415645666d7420100000000100010080bb0000007701000200100064617461080000000000ffff01000000", "hex")
    await previewVoice(wav, AbortSignal.timeout(2000))
    assert.deepEqual(await readFile(at("played")), wav)
  `, { NUREL_AUDIO_TEST_PERMISSION: "2" })
  assert.deepEqual((await device.calls()).map(entry => entry.op), ["play"])
})

test("Talk reuses the microphone, discards input between turns and releases it while idle", { skip: !supported }, async t => {
  const pcm = Buffer.alloc(FRAME * 65)
  for (let i = 0; i < FRAME * 25; i += 2) pcm.writeInt16LE(syllable(i), i)
  const device = await fixture(t, pcm)
  await device.run(`
    const audio = await openAudio()
    const first = await audio.listen()
    const events = async () => (await readFile(at("events"), "utf8")).trim().split("\\n").map(JSON.parse)
    const pid = (await events()).find(call => call.op === "record").pid
    const next = Buffer.from(await readFile(at("pcm")))
    // Simulate a full reply on the mic while Talk is waiting. End halfway
    // through a sample, then deliver its other byte before actual speech.
    await writeFile(at("next"), Buffer.concat([next, Buffer.from([100])]))
    process.kill(pid, "SIGUSR2")
    while (!(await events()).some(call => call.op === "flushed")) await delay(10)
    await delay(60)
    const status = []
    const turn = audio.listen({ show: phase => status.push(phase) })
    assert.deepEqual(status, ["Listening"])
    for (let i = 0; i < 25 * ${FRAME}; i += 2) next.writeInt16LE(vowel(i * 1.37, i >= 640 && i < 1280 ? 1800 : 5000), i)
    await writeFile(at("next"), Buffer.concat([Buffer.from([200]), next]))
    process.kill(pid, "SIGUSR2")
    const second = await turn
    assert.equal(first.readInt16LE(44), 4000)
    assert.equal(second.readInt16LE(44), 5000)
    assert.equal(first.length, second.length)
    assert.equal((await events()).filter(call => call.op === "record").length, 1)
    audio.close()
    for (let tries = 0; tries < 80; tries++) {
      try { process.kill(pid, 0) } catch { break }
      await delay(10)
    }
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
  `)
})

test("speech ends over rising fan noise and clicks, while continuing speech stays open", () => {
  for (const [rate, frame] of [[16000, 320], [48000, 2048]]) {
    for (const noise of ["fan", "clicks", "speech"]) {
      const gate = speechGate(rate)
      let ended
      for (let i = 0; i < 4 * rate / frame; i++) {
        const time = i * frame / rate
        const room = 0.036 * (1 + 0.09 * Math.sin(i * 0.9))
        const voice = 0.09 + 0.044 * Math.sin(i * 0.43)
        const level = time < 0.4 ? 0.002 : time < 1.4 || noise === "speech" ? voice
          : noise === "clicks" && time % 0.48 < 0.06 ? 0.079 : room
        if (gate.push(level, frame)) {
          ended = time
          break
        }
      }
      assert.ok(gate.started)
      if (noise === "speech") assert.equal(ended, undefined)
      else assert.ok(ended >= 1.9 && ended <= 2.6, noise + " at " + rate + " ended at " + ended)
    }
  }
})

test("Mac input selection ignores cameras, follows the mic after reordering and never falls back on removal", { skip: !mac }, async t => {
  const pcm = Buffer.alloc(FRAME * 65)
  for (let i = 0; i < FRAME * 18; i += 2) pcm.writeInt16LE(syllable(i), i)
  const device = await fixture(t, pcm)
  await device.run(`
    const { microphones } = await import(${JSON.stringify(audio)})
    const { voicePreferences, saveVoicePreferences } = await import(new URL("./preferences.js", ${JSON.stringify(audio)}))
    await writeFile(at("devices"), JSON.stringify(["Studio mic", "Laptop", "Duplicate", "Duplicate"]))
    const inputs = await microphones()
    assert.deepEqual(inputs.map(mic => mic.label), ["Studio mic", "Laptop"])
    await saveVoicePreferences({ microphone: inputs[0].id, model: "reader", voice: "one", systemPlayer: true })
    assert.equal((await voicePreferences()).voice, "one")
    await writeFile(at("devices"), JSON.stringify(["Laptop", "Studio mic"]))
    const audio = await openAudio()
    assert.equal(audio.playStream, undefined)
    await audio.listen()
    await audio.pause()
    await writeFile(at("devices"), JSON.stringify(["Studio mic", "Laptop"]))
    await audio.listen()
    await audio.pause()
    await writeFile(at("devices"), JSON.stringify(["Laptop"]))
    await assert.rejects(audio.listen(), /Selected microphone unavailable/)
    audio.close()
    await writeFile(at("devices"), JSON.stringify(["Laptop"]))
    await assert.rejects(openAudio(), /Selected microphone unavailable/)
    await writeFile(at("devices"), JSON.stringify(["Studio mic", "Studio mic"]))
    await assert.rejects(openAudio(), /ambiguous/)
  `)
  const calls = await device.calls()
  assert.equal(calls[0].op, "devices")
  const recordings = calls.filter(call => call.op === "record")
  assert.deepEqual(recordings.map(call => call.args[call.args.indexOf("-i") + 1]), [":1", ":0"])
})

test("key taps and overlapping typing never start a turn or delay a short voiced answer", { skip: !supported }, async t => {
  const pcm = Buffer.alloc(FRAME * 180)
  // Reproducible broadband impulses with 80 ms tails. Include a burst
  // faster than the decay and more clicks while waiting for end of speech.
  let seed = 13
  for (let i = 0; i < pcm.length / 2; i++) {
    const ms = i / 16
    const age = ms < 1000 ? ms % 250 : ms % 55
    seed = (seed * 16807) % 2147483647
    const tap = age < 80 ? (seed / 2147483647 - 0.5) * 24000 * Math.exp(-age / 25) : 0
    const voice = ms >= 2400 && ms < 2560 ? vowel((i - 20) * 2, ms < 2440 ? 6000 : 3400) : 0
    pcm.writeInt16LE(voice || (ms >= 2040 && ms < 2560 ? 0 : tap), i * 2)
  }
  const device = await fixture(t, pcm)
  await device.run(`
    const audio = await openAudio()
    try {
      const wav = await audio.listen({ signal: AbortSignal.timeout(2000),
        preview: () => assert.fail("Typing was uploaded for live captions") })
      assert.equal(wav.readInt16LE(44 + 11 * ${FRAME}), 0)
      assert.ok(Math.abs(wav.readInt16LE(44 + 12 * ${FRAME} + 40)) > 5000)
      assert.ok(wav.length < 44 + 32 * ${FRAME})
    } finally { audio.close() }
  `)
})

test("a pause inside a sentence and softer words stay in one turn", { skip: !supported }, async t => {
  const pcm = Buffer.alloc(FRAME * 180)
  for (let i = 0; i < pcm.length; i += 2) {
    const amplitude = i < FRAME * 38 ? 5400 : i >= FRAME * 82 && i < FRAME * 104 ? 310 : 0
    pcm.writeInt16LE(i < FRAME * 38 ? syllable(i, amplitude) : vowel(i, amplitude), i)
  }
  const device = await fixture(t, pcm)
  await device.run(`
    const audio = await openAudio()
    try {
      const wav = await audio.listen({ signal: AbortSignal.timeout(2000) })
      assert.equal(wav.readInt16LE(44), 5400)
      assert.equal(wav.readInt16LE(44 + 95 * ${FRAME}), 310)
    } finally { audio.close() }
  `)
})

test("speaker interruption stops playback, keeps the first syllable and never reopens the recorder", { skip: !supported }, async t => {
  const pcm = Buffer.alloc(FRAME * 112)
  for (let i = 0; i < FRAME * 48; i += 2) pcm.writeInt16LE(syllable(i), i)
  const device = await fixture(t, pcm)
  await device.run(`
    const { saveVoicePreferences, voicePreferences } = await import(new URL("./preferences.js", ${JSON.stringify(audio)}))
    await saveVoicePreferences({ bargeIn: true, releaseMic: true })
    assert.ok(!(await voicePreferences()).bargeIn)
    await saveVoicePreferences({ bargeIn: true })
    const audio = await openAudio()
    const events = async () => (await readFile(at("events"), "utf8")).trim().split("\\n").map(JSON.parse)
    try {
      const first = await audio.listen()
      assert.equal(audio.bargeIn, true)
      assert.equal(audio.releaseMic, false)
      const recorder = (await events()).find(call => call.op === "record")
      const next = await readFile(at("pcm"))
      for (let i = 0; i < 48 * ${FRAME}; i += 2) next.writeInt16LE(vowel(i * 1.37, i >= 640 && i < 1280 ? 1800 : 5500), i)
      for (const op of ["play", "stream"]) {
        const options = { signal: AbortSignal.timeout(2500), interruptible: true }
        const played = op === "play" ? audio.play(first, options) : audio.playStream([Buffer.alloc(640)], 24000, options)
        while (!(await events()).some(call => call.op === op)) await delay(5)
        await writeFile(at("next"), next.subarray(0, 23 * 640))
        process.kill(recorder.pid, "SIGUSR2")
        await delay(50)
        await writeFile(at("next"), next.subarray(23 * 640, 36 * 640))
        process.kill(recorder.pid, "SIGUSR2")
        await played
        const listening = audio.listen({ signal: AbortSignal.timeout(1500) })
        await writeFile(at("next"), next.subarray(36 * 640))
        process.kill(recorder.pid, "SIGUSR2")
        const wav = await listening
        assert.equal(wav.readInt16LE(44), 5500)
        assert.equal(wav.length, first.length)
      }
      assert.equal((await events()).filter(call => call.op === "record").length, 1)
    } finally { audio.close() }
  `, { NUREL_AUDIO_TEST_BLOCK_PLAY: "yes" })
})

test("silence, hum and a click cannot start a playback interruption", () => {
  for (const [rate, n] of [[16000, 320], [48000, 2048]]) {
    for (const hz of [0, 60, 120, 200, 500]) {
      const gate = speechGate(rate, 0.1, true)
      for (let j = 0; j < 50; j++) {
        const wave = Float32Array.from({ length: n }, (_, i) => j > 3 && j < 35
          ? 0.11 * Math.sin((i + n * j) * 2 * Math.PI * hz / rate) : Number(j === 44 && i === 12))
        const mean = wave.reduce((sum, x) => sum + x, 0) / n
        const rms = Math.sqrt(wave.reduce((sum, x) => sum + (x - mean) ** 2, 0) / n)
        gate.push(rms, n, wave, mean)
        assert.equal(gate.started, false, rate + " Hz input, tone " + hz)
      }
    }
  }
})

test("playback matching tolerates attenuation, different sample rates and odd chunks", async () => {
  const { playbackReference } = await import("../src/voice/echo.js")
  const reference = playbackReference(24000)
  const pcm = Buffer.alloc(24000 * 2)
  const sample = t => Math.sin(t * 2 * Math.PI * 200) * (0.55 + 0.4 * Math.cos(t * 2 * Math.PI * 9))
  for (let i = 0; i < 24000; i++) pcm.writeInt16LE(16000 * sample(i / 24000), i * 2)
  for await (const bytes of reference.stream([pcm.subarray(0, 13), pcm.subarray(13)])) assert.ok(bytes.length)
  const frames = Array.from({ length: 8 }, (_, j) => {
    const block = Buffer.alloc(FRAME)
    for (let i = 0; i < 320; i++) block.writeInt16LE(2400 * sample(0.131 + (320 * j + i) / 16000), i * 2)
    return block
  })
  assert.equal(reference.matches(frames), true)
  // A matching final vowel alone must not veto an unrelated phrase.
  const different = Array.from({ length: 12 }, (_, j) => {
    const block = Buffer.alloc(FRAME)
    for (let i = 0; i < 320; i++) block.writeInt16LE(syllable(j * FRAME + i), i * 2)
    return block
  })
  assert.equal(reference.matches([...different, ...frames]), false)
  assert.equal(reference.matches(frames.reverse().map((frame, i) => i % 2 ? frame : Buffer.alloc(FRAME))), false)
})

test("a delayed reflection that blurs the short envelope still matches the longer reply", async () => {
  const { playbackReference } = await import("../src/voice/echo.js")
  const source = playbackReference(16000)
  const frames = Array.from({ length: 20 }, (_, j) => {
    const block = Buffer.alloc(FRAME)
    for (let i = 0; i < 320; i++) {
      const index = i + 320 * j
      const volume = (0.6 + 0.35 * Math.sin(index / 210)) * (Math.floor(index / 80) % 2 ? 1 : 0.35)
      block.writeInt16LE(15000 * volume * Math.sin(index * Math.PI / 40), i * 2)
    }
    return block
  })
  const pcm = Buffer.concat(frames)
  source.add(pcm)
  const echo = frames.map((frame, j) => {
    const block = Buffer.alloc(FRAME)
    for (let i = 0; i < FRAME; i += 2) {
      const offset = j * FRAME + i - 160
      const reflection = offset < 0 ? 0 : pcm.readInt16LE(offset)
      block.writeInt16LE((frame.readInt16LE(i) + reflection * 0.9) / 5, i)
    }
    return block
  })
  assert.equal(source.matches(echo.slice(-8)), false)
  assert.equal(source.matches(echo), true)
})

test("speaker bleed keeps playing and an unconfirmed interruption cannot preview or send a turn", { skip: !supported }, async t => {
  const pcm = Buffer.alloc(FRAME * 80)
  for (let i = 0; i < FRAME * 24; i += 2) pcm.writeInt16LE(syllable(i), i)
  const device = await fixture(t, pcm)
  await device.run(`
    const { saveVoicePreferences } = await import(new URL("./preferences.js", ${JSON.stringify(audio)}))
    await saveVoicePreferences({ bargeIn: true })
    const audio = await openAudio()
    const events = async () => (await readFile(at("events"), "utf8")).trim().split("\\n").map(JSON.parse)
    try {
      const first = await audio.listen()
      assert.equal(audio.bargeIn, true)
      assert.equal(audio.releaseMic, false)
      const recorder = (await events()).find(call => call.op === "record")
      let count = 0
      const inject = async bytes => {
        await writeFile(at("next"), bytes)
        process.kill(recorder.pid, "SIGUSR2")
        count++
        while ((await events()).filter(call => call.op === "flushed").length < count) await delay(5)
        await delay(25)
      }
      let finished = false
      const playback = audio.play(first, { signal: AbortSignal.timeout(4000), interruptible: true }).then(() => { finished = true })
      while (!(await events()).some(call => call.op === "play")) await delay(5)
      const echo = Buffer.from(first.subarray(44))
      for (let i = 0; i < echo.length; i += 2) echo.writeInt16LE(echo.readInt16LE(i) / 2, i)
      await inject(echo)
      assert.equal(finished, false)
      const burst = Buffer.alloc(${FRAME} * 23)
      for (let i = 0; i < burst.length; i += 2) burst.writeInt16LE(vowel(i * 1.37, 2800 + Math.floor(i / 640) * 500), i)
      await inject(burst.subarray(0, 20 * 640))
      await inject(Buffer.alloc(640 * 30))
      await delay(520)
      assert.equal(finished, false)
      assert.equal((await events()).some(event => event.op === "resumed"), false)
      // A longer burst can tentatively pause but silence must resume
      // the very same player. Repeat to catch stale monitor state.
      for (let i = 1; i <= 2; i++) {
        await inject(burst)
        await inject(Buffer.alloc(640 * 70))
        await delay(520)
        assert.equal(finished, false)
        const log = await events()
        const resumed = log.filter(event => event.op === "resumed")
        assert.equal(resumed.length, i)
        assert.equal(resumed.at(-1).pid, log.find(event => event.op === "play").pid)
      }
      await inject(burst)
      await inject(burst)
      await playback
      const input = audio.listen({ signal: AbortSignal.timeout(2000), preview: () => assert.fail("echo preview") })
      await inject(Buffer.alloc(640 * 70))
      const utterance = await input
      assert.equal(utterance.readInt16LE(44), 2800)
      assert.equal(utterance.length, 44 + 640 * (46 + 8))
    } finally { audio.close() }
  `, { NUREL_AUDIO_TEST_BLOCK_PLAY: "yes" })
})

test("varying hum, pulsing tones, key resonance and fading chimes never start or interrupt Talk", () => {
  const tone = (hz, t) => Math.sin(2 * Math.PI * hz * t)
  const sounds = [
    ...[60, 120, 180, 240, 440, 1000, 3200].map(hz => t => (0.08 + 0.06 * tone(4, t)) * tone(hz, t)),
    t => 0.32 * Math.exp(-(t % 0.18) * 22) * tone(920, t),
    t => 0.3 * Math.exp(-(t % 0.34) * 18) * tone(105, t),
    t => (0.11 + 0.07 * tone(5, t)) * (tone(60, t) + 0.35 * tone(120, t) + 0.2 * tone(180, t)),
    t => 0.18 * Math.exp(-t * 3) * (tone(770, t) + 0.45 * tone(1540, t)),
  ]
  for (const [rate, size] of [[16000, 320], [48000, 2048]]) {
    for (const sound of sounds) {
      const gates = [speechGate(rate, 0.1), speechGate(rate, 0.1, true)]
      for (let offset = 0; offset < 2 * rate; offset += size) {
        const frame = Float32Array.from({ length: size }, (_, i) => sound((offset + i) / rate))
        const mean = frame.reduce((sum, x) => sum + x, 0) / size
        const rms = Math.sqrt(frame.reduce((sum, x) => sum + (x - mean) ** 2, 0) / size)
        for (const gate of gates) {
          gate.push(rms, size, frame, mean)
          assert.equal(gate.started, false, rate + " Hz at sample " + offset + " for " + sound)
        }
      }
    }
  }
})

test("a submitted draft streams its answer through the player after capture is closed", async t => {
  const device = await fixture(t)
  await device.run(`
    const capture = new AbortController()
    const audio = await openAudio({ signal: capture.signal, captureOnly: true })
    capture.abort()
    audio.close()
    const signal = AbortSignal.timeout(3000)
    const pcm = Buffer.alloc(960, 7)
    await audio.draftPlayer.playStream([pcm], 24000, { signal })
    assert.deepEqual(await readFile(at("streamed")), pcm)
  `)
  const calls = await device.calls()
  assert.equal(calls.filter(call => call.op === "stream").length, 1)
  assert.ok(!calls.some(call => call.op === "record"))
})

test("echo matching distinguishes room reflections from a different phrase with the same volume pattern", async () => {
  const { playbackReference } = await import("../src/voice/echo.js")
  const voice = shift => {
    const pcm = Buffer.alloc(40 * FRAME)
    for (let i = 0; i < pcm.length; i += 2) {
      const segment = Math.floor(i / (4 * FRAME))
      const pitch = 135 + (segment * 31 + shift) % 140
      const phase = Math.PI * pitch * i / 16000
      pcm.writeInt16LE((5000 + 2500 * Math.sin(i / 720)) * (Math.sin(phase) + 0.6 * Math.sin(phase * 3)), i)
    }
    return pcm
  }
  const source = voice(0)
  const reference = playbackReference(16000)
  reference.add(source)
  const frames = pcm => Array.from({ length: 40 }, (_, i) => pcm.subarray(i * FRAME, (i + 1) * FRAME))
  const echo = Buffer.alloc(source.length)
  for (let i = 0; i < echo.length; i += 2) {
    const delayed = ms => i < ms * 32 ? 0 : source.readInt16LE(i - ms * 32)
    echo.writeInt16LE((delayed(0) + 0.62 * delayed(41) + 0.44 * delayed(76) + 0.24 * delayed(124)) / 4, i)
  }
  assert.ok(reference.matches(frames(echo)))
  assert.equal(reference.matches(frames(voice(64))), false)
})

test("explicit Release mic still closes capture even with interruption saved", { skip: !supported }, async t => {
  const pcm = Buffer.alloc(FRAME * 90)
  for (let i = 0; i < FRAME * 25; i += 2) pcm.writeInt16LE(syllable(i), i)
  const device = await fixture(t, pcm)
  await device.run(`
    const { saveVoicePreferences } = await import(new URL("./preferences.js", ${JSON.stringify(audio)}))
    await saveVoicePreferences({ bargeIn: true, releaseMic: true })
    const manual = await openAudio({ keepManual: true })
    assert.equal(manual.warm, false)
    manual.close()
    const audio = await openAudio()
    try {
      assert.equal(audio.bargeIn, false)
      assert.equal(audio.releaseMic, true)
      await audio.listen()
      const pid = (await readFile(at("events"), "utf8")).trim().split("\\n").map(JSON.parse).findLast(event => event.op === "record").pid
      await audio.pause()
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
    } finally { audio.close() }
  `)
})

test("a word starting just before playback ends survives the handoff to listening", { skip: !supported }, async t => {
  const pcm = Buffer.alloc(FRAME * 112)
  for (let i = 0; i < FRAME * 48; i += 2) pcm.writeInt16LE(syllable(i), i)
  const device = await fixture(t, pcm)
  await device.run(`
    const { saveVoicePreferences } = await import(new URL("./preferences.js", ${JSON.stringify(audio)}))
    await saveVoicePreferences({ bargeIn: true, autoSend: true })
    const audio = await openAudio()
    const events = async () => (await readFile(at("events"), "utf8")).trim().split("\\n").map(JSON.parse)
    try {
      await audio.listen()
      const recorder = (await events()).find(call => call.op === "record")
      const next = await readFile(at("pcm"))
      const playback = audio.playStream([Buffer.alloc(64000)], 16000, { interruptible: true, signal: AbortSignal.timeout(3000) })
      while (!(await events()).some(call => call.op === "stream")) await delay(5)
      await writeFile(at("next"), next.subarray(0, 7 * 640))
      process.kill(recorder.pid, "SIGUSR2")
      while (!(await events()).some(call => call.op === "flushed")) await delay(5)
      process.kill((await events()).find(call => call.op === "stream").pid, "SIGUSR1")
      await playback
      const turn = audio.listen({ signal: AbortSignal.timeout(1500) })
      await writeFile(at("next"), next.subarray(7 * 640))
      process.kill(recorder.pid, "SIGUSR2")
      const reply = await turn
      assert.deepEqual(reply.subarray(44, 44 + 48 * 640), next.subarray(0, 48 * 640))
    } finally { audio.close() }
  `, { NUREL_AUDIO_TEST_BLOCK_PLAY: "yes" })
})

test("manual recording waits across pauses, then closes the microphone before returning audio", { skip: !supported }, async t => {
  const pcm = Buffer.alloc(FRAME * 115)
  for (let i = 0; i < FRAME * 25; i += 2) pcm.writeInt16LE(syllable(i), i)
  const device = await fixture(t, Buffer.concat([pcm, pcm]))
  await device.run(`
    const audio = await openAudio()
    try {
      let finish
      let returned = false
      let previews = 0
      const recording = audio.listen({ manual: true, signal: AbortSignal.timeout(3000),
        show(phase, done) { if (phase === "Speech detected") finish = done },
        preview(bytes) { assert.ok(bytes.length > 44); previews++ }
      }).then(bytes => { returned = true; return bytes })
      while (!finish) await delay(5)
      await delay(100)
      assert.equal(returned, false)
      assert.ok(previews)
      finish()
      const bytes = await recording
      assert.ok(bytes.length > 140 * 640)
      const pid = (await readFile(at("events"), "utf8")).trim().split("\\n").map(JSON.parse).find(event => event.op === "record").pid
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
    } finally { audio.close() }
  `)
})

test("right Option only returns audio on release and discards a focus loss", async () => {
  const { optionTurn } = await import("../src/voice/mac.js")
  const bytes = Buffer.from("voice")
  for (const release of [true, false]) {
    const phases = []
    const events = release ? ["held", "ready", "down", "down", "up"] : ["held", "ready", "down"]
    const recording = optionTurn(events, new AbortController().signal, phase => phases.push(phase),
      (signal, show) => new Promise((resolve, reject) => {
        show("Listening", () => resolve(bytes))
        signal.addEventListener("abort", () => reject(signal.reason))
      }))
    if (release) assert.equal(await recording, bytes)
    else await assert.rejects(recording, { name: "AbortError" })
    assert.deepEqual(phases, ["Release right Option, then hold again", "Hold right Option to talk", "Opening microphone", "Recording · release right Option"])
  }
})

test("manual capture retains two minutes at the limit and warns before stopping", { skip: !supported }, async t => {
  const pcm = Buffer.alloc(FRAME * 6010)
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(syllable(i), i)
  const device = await fixture(t, pcm)
  await device.run(`
    const audio = await openAudio()
    try {
      const phases = []
      const result = await audio.listen({ manual: true, signal: AbortSignal.timeout(5000), show: text => phases.push(text) })
      assert.ok(phases.some(text => text.includes("seconds left")))
      assert.match(result.draftOnly, /limit/)
      assert.equal(result.bytes.length, 44 + 120 * 32000)
      assert.deepEqual(result.bytes.subarray(44), (await readFile(at("pcm"))).subarray(0, 120 * 32000))
    } finally { audio.close() }
  `)
})

test("a held key returns the timed-out draft without waiting for key-up", async () => {
  const { optionTurn } = await import("../src/voice/mac.js")
  const { createInterface } = await import("node:readline")
  const { PassThrough } = await import("node:stream")
  const keys = new PassThrough()
  const events = createInterface({ input: keys })
  const cutoff = { draftOnly: "Two-minute limit reached", bytes: Buffer.from("draft") }
  const capture = optionTurn(events, AbortSignal.timeout(2000), () => {}, async () => cutoff)
  keys.write("ready\ndown\n")
  assert.equal(await capture, cutoff)
  keys.end()
})

test("warm push-to-talk drops muted audio across twenty presses on one recorder", { skip: !supported }, async t => {
  const pcm = Buffer.alloc(FRAME * 40)
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(syllable(i), i)
  const device = await fixture(t, pcm)
  await device.run(`
    const audio = await openAudio({ keepManual: true })
    const events = async () => (await readFile(at("events"), "utf8")).trim().split("\\n").map(JSON.parse)
    const samples = await readFile(at("pcm"))
    let pid
    let previews = 0
    let writes = 0
    async function feed(data) {
      await writeFile(at("next"), data)
      process.kill(pid, "SIGUSR2")
      writes++
      while ((await events()).filter(call => call.op === "flushed").length < writes) await delay(5)
      await delay(10)
    }
    try {
      assert.equal(audio.warm, true)
      await assert.rejects(audio.listen(), /push-to-talk/)
      for (let i = 0; i < 20; i++) {
        const ready = Promise.withResolvers()
        const press = new AbortController()
        let finish
        const turn = audio.listen({ signal: press.signal, manual: true,
          show(phase, stop) { if (stop) finish = stop },
          preview() { previews++; ready.resolve() },
        })
        if (i) {
          assert.equal(typeof finish, "function")
          await feed(Buffer.concat([Buffer.from([255]), samples]))
        }
        await ready.promise
        finish()
        const result = await turn
        press.abort()
        assert.deepEqual(result.subarray(44), samples)
        pid ??= (await events()).find(call => call.op === "record").pid
        const before = previews
        await feed(Buffer.concat([Buffer.from(samples).map(byte => 255 - byte), Buffer.from([1])]))
        assert.equal(previews, before)
      }
      assert.equal((await events()).filter(call => call.op === "record").length, 1)
    } finally { audio.close() }
    for (let tries = 0; tries < 80; tries++) {
      try { process.kill(pid, 0) } catch { break }
      await delay(10)
    }
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
  `)
})

test("Advisor segments continuous speech without dropping the next clip or reopening capture", { skip: !supported }, async t => {
  const pcm = Buffer.alloc(FRAME * 1050)
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(syllable(i, i < 500 * FRAME ? 4000 : 5500), i)
  const device = await fixture(t, Buffer.concat([pcm, Buffer.alloc(80 * FRAME)]))
  await device.run(`
    const audio = await openAudio({ advisor: true, captureOnly: true, signal: AbortSignal.timeout(5000) })
    try {
      const first = await audio.listen()
      await delay(120)
      const second = await audio.listen()
      const third = await audio.listen()
      const actual = Buffer.concat([first, second, third].map(bytes => bytes.subarray(44)))
      const expected = await readFile(at("pcm"))
      assert.equal(first.length, 44 + 500 * 640)
      assert.equal(second.length, first.length)
      assert.ok(actual.subarray(0, 1050 * 640).equals(expected.subarray(0, 1050 * 640)))
    } finally { audio.close() }
  `)
  assert.equal((await device.calls()).filter(event => event.op === "record").length, 1)
})
