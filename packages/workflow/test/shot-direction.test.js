import assert from "node:assert/strict"
import { test } from "node:test"
import { direction, sceneOf } from "../src/plugins/video/direction.js"

const scene = sceneOf({
  style: "Amber backlight on a rainy pier, 35mm lens",
  cast: [{ name: "Mara", look: "red coat" }, { name: "Rowan", look: "grey scarf" }],
}, { cast: ["Mara"], layout: "The ferry stays left of the tower", start: "At the gate", end: "On the boat" })
const args = { seconds: 10, prompt: "Boarding", shot: { camera: "static" } }
const beats = [{ at: 0, action: "Look up" }, { at: 5, action: "Step forward" }, { at: 7, action: "Wave" }]

test("repair preserves the current cast, staging, camera, active beat and end without resetting the pose", () => {
  const prompt = direction(args, { start: 5, end: 10 }, { scene, beats, conditioned: true, change: "Raise the right hand" })
  assert.match(prompt, /Amber backlight.*35mm lens.*Mara: red coat.*ferry stays left.*first frame.*Camera: static.*Step forward At 2 s: Wave.*Raise the right hand.*End on On the boat/)
  assert.doesNotMatch(prompt, /Rowan|grey scarf|At the gate|Look up/)
})

test("guided and direct prompts use only known formatting capabilities and respect segment boundaries", () => {
  const start = { start: 0, end: 5 }
  const options = { scene, beats, guided: true, conditioned: true }
  const prompt = direction(args, start, { ...options, format: "continuous_prose", change: "Move slowly" })
  assert.match(prompt, /At the gate.*Boarding.*camera stays fixed.*Look up.*Move slowly/)
  assert.doesNotMatch(prompt, /Step forward|On the boat/)
  assert.equal(direction(args, start, { ...options, format: "unexpected" }), direction(args, start, options))
  assert.throws(() => direction(args, start, { ...options, change: "x".repeat(32000) }), /Shorten/)
})
