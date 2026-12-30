import assert from "node:assert/strict"
import test from "node:test"
import { playbackReference } from "../src/voice/echo.js"

function voice(rate, seconds, pitch) {
  const pcm = Buffer.alloc(rate * seconds * 2)
  let phase = 0
  for (let i = 0; i < pcm.length / 2; i++) {
    const t = i / rate
    phase += 2 * Math.PI * (pitch + 23 * Math.sin(18 * t) + 14 * Math.sin(51 * t)) / rate
    const volume = 0.55 + 0.4 * Math.sin(24 * t)
    const vowel = Math.sin(phase) + 0.5 * Math.sin(3 * phase) + 0.3 * Math.sin(7 * phase) + 0.14 * Math.sin(13 * phase)
    pcm.writeInt16LE(9000 * volume * vowel, i * 2)
  }
  return pcm
}

test("the playback reference removes delayed room reflections while preserving overlapping speech", () => {
  const source = voice(16000, 6, 172)
  const speech = voice(16000, 2, 223)
  const reference = playbackReference(16000)
  reference.add(source)
  const latency = 4837
  let playbackPower = 0
  let residualPower = 0
  let humanPower = 0
  let distortion = 0
  for (let start = 0; start < 64000; start += 320) {
    const frame = Buffer.alloc(640)
    const echo = offset => offset < 0 ? 0 : source.readInt16LE(offset * 2)
    const human = i => start < 32000 ? 0 : speech.readInt16LE((start - 32000 + i) * 2)
    for (let i = 0; i < 320; i++) {
      const sample = start + i - latency
      const room = 0.5 * echo(sample) + 0.21 * echo(sample - 317) - 0.13 * echo(sample - 947)
      frame.writeInt16LE(room + human(i), i * 2)
    }
    const clean = reference.clean(frame)
    if (start < 16000) continue
    for (let i = 0; i < 320; i++) {
      const value = clean.readInt16LE(i * 2)
      if (start < 32000) {
        playbackPower += frame.readInt16LE(i * 2) ** 2
        residualPower += value ** 2
      }
      humanPower += human(i) ** 2
      distortion += (value - human(i)) ** 2
    }
  }
  assert.ok(residualPower < playbackPower * 0.01, String(residualPower / playbackPower))
  assert.ok(distortion < humanPower * 0.01, String(distortion / humanPower))
})

test("streaming playback at a different rate tolerates split samples and leaves unrelated speech alone", () => {
  const source = voice(24000, 2, 164)
  const speech = voice(16000, 2, 248)
  const reference = playbackReference(24000)
  for (let start = 0; start < speech.length; start += 640) {
    const pos = start * 1.5
    reference.add(source.subarray(pos, pos + 17))
    reference.add(source.subarray(pos + 17, pos + 960))
    const frame = speech.subarray(start, start + 640)
    assert.deepEqual(reference.clean(frame), frame)
  }
})

test("a streaming stereo reference follows clock drift while the user speaks", () => {
  const source = voice(24000, 3, 164)
  const speech = voice(16000, 1, 234)
  const stereo = Buffer.alloc(source.length * 2)
  for (let i = 0; i < source.length; i += 2) stereo.writeInt16LE(source.readInt16LE(i), i * 2 + 2)
  const reference = playbackReference(24000, 4)
  let power = 0
  let error = 0
  for (let start = 0; start < 48000; start += 320) {
    const offset = start * 6
    reference.add(stereo.subarray(offset, offset + 17))
    reference.add(stereo.subarray(offset + 17, offset + 1920))
    const frame = Buffer.alloc(640)
    for (let i = 0; i < 320; i++) {
      const index = start + i - 1279 - Math.round((start + i) * 0.00007)
      const echo = index < 0 ? 0 : source.readInt16LE(Math.floor(index * 1.5) * 2)
      const human = start < 32000 ? 0 : speech.readInt16LE((start - 32000 + i) * 2)
      frame.writeInt16LE(0.45 * echo + human, i * 2)
    }
    const clean = reference.clean(frame)
    if (start < 32000) continue
    for (let i = 0; i < 320; i++) {
      const human = speech.readInt16LE((start - 32000 + i) * 2)
      power += human ** 2
      error += (clean.readInt16LE(i * 2) - human) ** 2
    }
  }
  assert.ok(error < power * 0.02, String(error / power))
})
