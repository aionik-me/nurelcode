import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdtemp } from "node:fs/promises"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises"
import { serveCompanion } from "../src/companion-server.js"
import { peer } from "../src/companion.js"
import { remoteAudio } from "../src/voice/companion.js"
import { removeLast } from "./fixtures/remove-last.js"

const talkID = "10".repeat(16)
const otherID = "21".repeat(16)
const wav = Buffer.from("524946462c00000057415645666d7420100000000100010080bb0000007701000200100064617461080000000000ffff01000000", "hex")

async function companion(t, provider) {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-talk-"))
  removeLast(t, folder)
  const socket = path.join(folder, "voice.sock")
  const server = await serveCompanion({ socket, provider: { typedAt: async () => Date.now(), ...provider }, destination: "box.example" })
  t.after(() => server.close())
  return {
    sessions: server.sessions,
    async client(role = "session") {
      const connection = net.connect(socket)
      await once(connection, "connect")
      const link = peer(connection)
      t.after(() => link.close())
      const hello = await link.request("hello", { role })
      return { link, hello }
    },
  }
}

test("voice needs fresh terminal input and Mac approval and belongs only to the opening peer", { timeout: 5000 }, async (t) => {
  let typed = 0
  const opened = []
  const closed = []
  const server = await companion(t, {
    typedAt: async () => typed,
    openAudio: async (options) => {
      opened.push(options)
      return { listen: async () => wav, close: () => closed.push(options.signal.aborted) }
    },
  })
  const owner = await server.client()
  const stranger = await server.client()
  const sender = await server.client("send")
  assert.ok(owner.hello.ops.includes("talk.open"))
  assert.ok(!sender.hello.ops.includes("talk.open"))
  await assert.rejects(sender.link.request("talk.open", { talkID }), /not offered/)
  await assert.rejects(owner.link.request("talk.open", { talkID }), /active SSH terminal/)
  assert.equal(opened.length, 0)
  typed = Date.now()
  await owner.link.request("talk.open", { talkID, destination: "other.example" })
  assert.equal(opened[0].confirm, true)
  assert.equal(opened[0].destination, "box.example")
  await assert.rejects(stranger.link.request("talk.open", { talkID: otherID }), /current conversation/)
  for (const op of ["listen", "finish", "play", "interrupt", "close"]) {
    await assert.rejects(stranger.link.request("talk." + op, { talkID }), /closed/)
  }
  await assert.rejects(owner.link.request("talk.listen", { talkID: otherID }), /closed/)
  assert.equal((await owner.link.request("talk.listen", { talkID })).data, wav.toString("base64"))
  await owner.link.request("talk.close", { talkID })
  owner.link.close()
  while (server.sessions().some((session) => session.id === owner.hello.session)) await delay(5)
  assert.deepEqual(closed, [true])
})

test("cancelling a pending Mac approval closes late audio and sends a single close", { timeout: 5000 }, async (t) => {
  const approving = Promise.withResolvers()
  const release = Promise.withResolvers()
  const closed = []
  const server = await companion(t, { openAudio: (options) => { approving.resolve(options.signal); return release.promise } })
  const client = await server.client()
  const calls = []
  const link = { request(op, fields, options) {
    calls.push(op)
    return client.link.request(op, fields, options)
  } }
  const controller = new AbortController()
  const pending = assert.rejects(remoteAudio(link, talkID, controller.signal), /cancel|abort/i)
  const approval = await approving.promise
  const stopped = once(approval, "abort")
  controller.abort()
  await stopped
  release.resolve({ close: () => closed.push(true) })
  await pending
  assert.deepEqual(closed, [true])
  assert.deepEqual(calls, ["talk.open", "talk.close"])
})

test("disconnecting while the recent-input check is pending leaves no microphone approval", { timeout: 5000 }, async (t) => {
  const checking = Promise.withResolvers()
  const pressed = Promise.withResolvers()
  const started = []
  const server = await companion(t, {
    async typedAt() { checking.resolve(); return pressed.promise },
    openAudio: async () => { started.push(true); return { close() {} } },
  })
  const leaving = await server.client()
  const pending = assert.rejects(leaving.link.request("talk.open", { talkID }), /connection.*closed/)
  await checking.promise
  leaving.link.close()
  await pending
  while (server.sessions().length) await delay(5)
  pressed.resolve(Date.now())
  await nextTurn()
  assert.deepEqual(started, [])
  const next = await server.client()
  await next.link.request("talk.open", { talkID: otherID })
  assert.deepEqual(started, [true])
})

test("playback validates WAV, can be skipped, and disconnect stops the current job", { timeout: 5000 }, async (t) => {
  const playing = Promise.withResolvers()
  const listening = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const states = []
  const server = await companion(t, { openAudio: async () => ({
    bargeIn: true,
    async play(bytes, { signal, interruptible }) {
      assert.equal(interruptible, true)
      assert.deepEqual(bytes, wav)
      playing.resolve(signal)
      await once(signal, "abort")
    },
    async listen({ signal }) {
      listening.resolve(signal)
      await once(signal, "abort")
    },
    close() { states.push("closed"); closed.resolve() },
  }) })
  const client = await server.client()
  const life = new AbortController()
  const audio = await remoteAudio(client.link, talkID, life.signal)
  await assert.rejects(client.link.request("talk.play", { talkID, data: Buffer.from("not a WAV").toString("base64") }), /Invalid voice playback/)
  const skip = new AbortController()
  assert.equal(audio.bargeIn, true)
  const playback = assert.rejects(audio.play(wav, { signal: skip.signal, interruptible: true }), /abort/i)
  const playingSignal = await playing.promise
  skip.abort()
  await playback
  assert.equal(playingSignal.aborted, true)
  assert.deepEqual(states, [])
  const recording = assert.rejects(audio.listen(), /connection.*closed/)
  const listeningSignal = await listening.promise
  client.link.close()
  await Promise.all([recording, closed.promise])
  assert.equal(listeningSignal.aborted, true)
  assert.deepEqual(states, ["closed"])
})

test("Talk delivers recorder feedback across SSH without restarting capture", { timeout: 5000 }, async (t) => {
  const finish = Promise.withResolvers()
  const phases = []
  let calls = 0
  const server = await companion(t, { openAudio: async () => ({
    async listen({ show }) {
      calls++
      show("Listening")
      return finish.promise
    },
    releaseMic: true, pause() { phases.push("Released") },
    close() {},
  }) })
  const client = await server.client()
  const audio = await remoteAudio(client.link, talkID, new AbortController().signal)
  const data = await audio.listen({ show(phase) {
    phases.push(phase)
    finish.resolve(wav)
  } })
  await audio.renew()
  assert.deepEqual(phases, ["Listening", "Released"])
  assert.equal(calls, 1)
  assert.deepEqual(data, wav)
  audio.close()
})

test("manual Talk can finish an active SSH listen only once and releases the mic before playback", { timeout: 5000 }, async t => {
  const events = []
  const server = await companion(t, { openAudio: async () => ({
    bargeIn: true,
    async listen({ manual, show }) {
      assert.equal(manual, true)
      const recording = Promise.withResolvers()
      const finish = () => {
        events.push("finish")
        recording.resolve(wav)
      }
      show("Listening", finish)
      return recording.promise.finally(() => events.push("released"))
    },
    releaseMic: true,
    pause() { assert.fail("Manual recording already released the microphone") },
    play(bytes, options) {
      assert.deepEqual(bytes, wav)
      assert.equal(options.interruptible, false)
      events.push("played")
    },
    close() {},
  }) })
  const owner = await server.client()
  const stranger = await server.client()
  const signal = new AbortController().signal
  const audio = await remoteAudio(owner.link, talkID, signal)
  const ready = Promise.withResolvers()
  const recording = audio.listen({ manual: true, show(phase, finish) {
    assert.equal(phase, "Listening")
    ready.resolve(finish)
  } })
  const finish = await ready.promise
  await assert.rejects(stranger.link.request("talk.finish", { talkID }), /closed/)
  await assert.rejects(owner.link.request("talk.finish", { talkID: otherID }), /closed/)
  assert.deepEqual(events, [])
  finish()
  finish()
  assert.deepEqual(await recording, wav)
  await audio.play(wav, { signal, interruptible: true })
  assert.deepEqual(events, ["finish", "released", "played"])
  audio.close()
})

test("manual Talk reports a failed finish request and closes the recording", { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers()
  const server = await companion(t, { openAudio: async () => ({
    async listen({ signal, show }) {
      show("Speech detected", () => { throw new Error("Cannot finish recording") })
      await once(signal, "abort")
    },
    close() { closed.resolve() },
  }) })
  const client = await server.client()
  const audio = await remoteAudio(client.link, talkID, new AbortController().signal)
  await assert.rejects(audio.listen({ manual: true, show(phase, finish) {
    assert.equal(phase, "Speech detected")
    finish()
  } }), /Cannot finish recording/)
  await closed.promise
})

test("a legacy companion cannot start a manual turn as an automatic recording", async () => {
  const calls = []
  const audio = await remoteAudio({ async request(op) {
    calls.push(op)
    return { renew: true }
  } }, talkID, new AbortController().signal)
  await assert.rejects(audio.listen({ manual: true }), /Update NurelCode on your Mac/)
  audio.close()
  assert.deepEqual(calls, ["talk.open", "talk.close"])
})

test("submitting an SSH draft gets one reply after mic release on the same socket only", { timeout: 5000 }, async (t) => {
  const events = []
  const server = await companion(t, {
    openAudio: async options => {
      assert.equal(options.captureOnly, true)
      return {
        close() { events.push("closed") },
        draftPlayer: { play(data) { assert.deepEqual(data, wav); events.push("played") } },
      }
    },
  })
  const owner = await server.client()
  const other = await server.client()
  const life = new AbortController()
  const audio = await remoteAudio(owner.link, talkID, life.signal, { captureOnly: true })
  audio.draftPlayer.arm()
  life.abort()
  await audio.draftPlayer.renew()
  assert.deepEqual(events, ["closed"])
  await assert.rejects(owner.link.request("talk.listen", { talkID }), /closed/)
  await assert.rejects(other.link.request("talk.play", { talkID, data: wav.toString("base64") }), /closed/)
  const signal = AbortSignal.timeout(2000)
  await audio.draftPlayer.play(wav, { signal })
  await assert.rejects(audio.draftPlayer.play(wav, { signal }), /closed/)
  assert.deepEqual(events, ["closed", "played"])
})

test("right Option stays on the Mac and the SSH peer cannot manufacture a release", async t => {
  const pressed = Promise.withResolvers()
  const released = Promise.withResolvers()
  const server = await companion(t, { openAudio: async options => {
    assert.equal(options.hold, true)
    assert.equal(options.confirm, true)
    return {
      listen({ manual, show }) {
        assert.equal(manual, true)
        show("Recording · release right Option")
        return released.promise
      },
      close() {},
    }
  } })
  const owner = await server.client()
  const audio = await remoteAudio(owner.link, talkID, AbortSignal.timeout(4000), { captureOnly: true, hold: true })
  const result = audio.listen({ manual: true, show(phase, finish) {
    assert.equal(finish, undefined)
    pressed.resolve(phase)
  } })
  assert.equal(await pressed.promise, "Recording · release right Option")
  await assert.rejects(owner.link.request("talk.finish", { talkID }), /No manual recording/)
  released.resolve(wav)
  assert.deepEqual(await result, wav)
  audio.close()
})

test("shortcut approval belongs only to the same Mac connection and never authorizes open listening", async t => {
  const approvals = []
  const server = await companion(t, { openAudio: async options => {
    approvals.push(options.approvedHold)
    return { close() {} }
  } })
  const owner = await server.client()
  const other = await server.client()
  for (const [client, hold, keepManual] of [[owner, true], [owner, true], [owner, true, true], [owner, true, true], [owner, false], [other, true]]) {
    await client.link.request("talk.open", { talkID, hold, keepManual, approvedHold: true })
    await client.link.request("talk.close", { talkID })
  }
  assert.deepEqual(approvals, [false, true, false, true, undefined, false])
})

test("SSH right Option can interrupt playback without cancelling the next recording", async t => {
  const playing = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  const server = await companion(t, { openAudio: async () => ({
    interruptHold: true,
    async listen({ show, signal }) {
      show("Hold right Option to talk")
      await playing.promise
      show("Opening microphone")
      await stopped.promise
      signal.throwIfAborted()
      return { bytes: wav, draftOnly: "Two-minute limit reached" }
    },
    async play(bytes, { signal }) {
      playing.resolve()
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
      stopped.resolve()
    },
    close() {},
  }) })
  const owner = await server.client()
  const signal = AbortSignal.timeout(4000)
  const audio = await remoteAudio(owner.link, talkID, signal, { hold: true })
  assert.equal(audio.interruptHold, true)
  const reader = new AbortController()
  const input = audio.listen({ manual: true, show(phase) {
    if (phase === "Opening microphone") reader.abort()
  } })
  await assert.rejects(audio.play(wav, { signal: reader.signal, interruptible: true }))
  assert.deepEqual(await input, { bytes: wav, draftOnly: "Two-minute limit reached" })
  assert.equal(signal.aborted, false)
  audio.close()
})

test("a warm SSH mic accepts only explicit manual turns and reuses its lease", async t => {
  const events = []
  const server = await companion(t, { openAudio: async options => {
    assert.equal(options.keepManual, true)
    events.push("open")
    return {
      warm: true,
      async listen({ manual }) {
        assert.equal(manual, true)
        events.push("record")
        return wav
      },
      close() { events.push("close") },
    }
  } })
  const owner = await server.client()
  const audio = await remoteAudio(owner.link, talkID, AbortSignal.timeout(5000), { captureOnly: true, keepManual: true })
  assert.equal(audio.warm, true)
  await assert.rejects(audio.listen(), /requires push-to-talk/)
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await audio.listen({ manual: true }), wav)
    await audio.renew()
  }
  await owner.link.request("talk.close", { talkID })
  assert.deepEqual(events, ["open", "record", "record", "close"])
})

test("Advisor approval cannot authorize playback, manual turns or a later draft reader", async t => {
  const server = await companion(t, { openAudio: async options => {
    assert.equal(options.advisor, true)
    assert.equal(options.captureOnly, true)
    return { advisor: true, draftPlayer: {}, close() {} }
  } })
  const owner = await server.client()
  const audio = await remoteAudio(owner.link, talkID, AbortSignal.timeout(5000), { captureOnly: true, advisor: true })
  assert.equal(audio.draftPlayer, undefined)
  await assert.rejects(audio.listen({ manual: true }), /monitored session/)
  await assert.rejects(audio.play(wav, { signal: AbortSignal.timeout(5000) }), /no playback permission/)
  await owner.link.request("talk.close", { talkID, draftReply: true })
  await assert.rejects(owner.link.request("talk.wait", { talkID }), /closed/)
})

test("an older companion cannot silently fall back to ordinary Talk for Advisor", async () => {
  const calls = []
  const link = { async request(op) { calls.push(op); return { manual: true } } }
  await assert.rejects(remoteAudio(link, talkID, AbortSignal.timeout(2000), { advisor: true, captureOnly: true }), /Update the Mac companion/)
  assert.deepEqual(calls, ["talk.open", "talk.close"])
})
