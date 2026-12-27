import { transcript } from "./engine/index.js"
import { escapeRegExp } from "./escape-regexp.js"

export const STEP_LIMIT_NOTICE = transcript.stepLimitNotice

// A server that continues assistant prefills (llama.cpp) returns the notice, after
// the model's closing think tag, at the start of its reply.
const ECHO = new RegExp(`^(?:</think>)?\\s*${STEP_LIMIT_NOTICE.split(/\s+/).map(escapeRegExp).join("\\s+")}`)

export function isStepLimitNotice(text) {
  return typeof text === "string" && ECHO.test(text) && withoutStepLimitEcho(text) === ""
}

// What a reply says after an echoed notice; empty when the echo is all it says.
export function withoutStepLimitEcho(text) {
  if (typeof text !== "string") return text
  const echo = ECHO.exec(text)
  return echo ? text.slice(echo[0].length).trim() : text
}
