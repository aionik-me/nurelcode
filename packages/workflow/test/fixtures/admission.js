import { hooks } from "../../src/engine/index.js"

// Library tests still supply SDK-shaped messages, but admission runs through
// the real adapter so no test duplicates or bypasses the neutral view.
export function admissionFixture(feature) {
  return { ...feature, admit: hooks({ admit: (turn, message) => feature.admit(turn, message) })["chat.message"] }
}
