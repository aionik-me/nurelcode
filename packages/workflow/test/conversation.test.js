import assert from "node:assert/strict"
import { test } from "node:test"
import { converse } from "../src/voice/conversation.js"

function setup() {
  const control = new AbortController()
  const calls = []
  const phases = []
  const next = [Buffer.from([3]), Buffer.from([4])]
  const options = {
    signal: control.signal, ready: () => true,
    show(phase) { phases.push(phase) },
    audio: {
      async listen() { return next.shift() },
      async play(wav) { calls.push("played " + wav) },
      close() { calls.push("closed") },
    },
    speech: {
      async transcribe({ bytes }) { return "Question " + bytes[0] },
      async reply(line) { return Buffer.from(line) },
    },
    async send(text) { calls.push(text); return "msg_" + calls.length },
    answer(id) { return "Answer for " + id.slice(4) + "." },
  }
  return { options, control, calls, phases }
}

test("Talk skips a reply without replaying the question or losing the next turn", async () => {
  const { options, calls } = setup()
  options.show = (phase, skip) => { if (phase === "Preparing reply" && calls.length === 1) skip() }
  await converse(options)
  assert.deepEqual(calls, ["Question 3", "Question 4", "played Answer for 2.", "closed"])
})

test("Talk drops a late transcript and closes capture after the user exits", async () => {
  const { options, control, calls } = setup()
  options.speech.transcribe = async () => { control.abort(); return "Late recording" }
  await assert.rejects(converse(options), { name: "AbortError" })
  assert.deepEqual(calls, ["closed"])
})

test("Talk doesn't play a superseded reply or repeat an uncertain submission", async () => {
  const { options, calls } = setup()
  let current = true
  options.answer = () => current ? "Answer one." : "An unrelated reply."
  options.speech.reply = async () => { current = false; return Buffer.alloc(0) }
  assert.match(await converse(options), /conversation changed/i)
  assert.deepEqual(calls, ["Question 3", "closed"])
  const second = setup()
  second.options.send = async () => { second.calls.push("attempt"); throw new Error("Delivery uncertain") }
  await assert.rejects(converse(second.options), /Delivery uncertain/)
  assert.deepEqual(second.calls, ["attempt", "closed"])
})

for (const mode of ["stream", "local"]) {
  test(`Talk ends quietly when a reply changes before ${mode} playback`, async () => {
    const { options, calls } = setup()
    let answer = "The first answer."
    options.answer = () => answer
    options.audio.playStream = options.audio.speakLocal = async () => calls.push("stale playback")
    options.speech.reply = async (line, signal, format, play) => {
      answer = "A new answer."
      if (mode === "stream") return play([Buffer.alloc(256)], 24000)
      throw Object.assign(new Error("Playback unavailable"), { transient: true, voiceStage: "speech" })
    }
    assert.match(await converse(options), /conversation changed/i)
    assert.deepEqual(calls, ["Question 3", "closed"])
  })
}
