import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { promptSize, reduceSummaryRequest, summaryFits, uncalibratedScale } from "../src/compaction-cache.js"

const instruction = (entries) => `Here is the conversation so far:\n\n<conversation>\n${entries.join("\n")}\n</conversation>\n\nSummarize.`

test("before a session is measured, its text counts conservatively: prose at 3 characters a token, code and JSON lower, CJK a token a character", async () => {
  const prose = "The user asked for a smaller login form and a clearer error message when the password is wrong. ".repeat(50)
  assert.equal(uncalibratedScale(prose), 3)
  const code = await readFile(new URL("../src/compaction-cache.js", import.meta.url), "utf8")
  const json = JSON.stringify(JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")))
  assert.ok(uncalibratedScale(code) < 3 && uncalibratedScale(code) >= 2.5, `code: ${uncalibratedScale(code)}`)
  assert.ok(uncalibratedScale(json) < uncalibratedScale(code), `symbol-dense JSON: ${uncalibratedScale(json)}`)
  assert.equal(uncalibratedScale(JSON.stringify(json)), 2.5, "never below 2.5 for symbols alone")
  const chinese = "用户要求把登录表单做得更小，并在密码错误时给出更清楚的提示。".repeat(50)
  assert.equal(uncalibratedScale(chinese), 1, "a token for each CJK character, where a flat 3 counted a third of one")
  assert.ok(uncalibratedScale(`${chinese}${prose}`) > 1 && uncalibratedScale(`${chinese}${prose}`) < 2.5, "mixed text between")
  for (const text of ["ログインフォームを小さくしてください。", "로그인 양식을 더 작게 만들어 주세요."]) assert.ok(uncalibratedScale(text) < 1.6, text)
  assert.equal(uncalibratedScale(""), 3)
  assert.equal(promptSize({ messages: [{ role: "user", content: chinese }] }).scale, uncalibratedScale(JSON.stringify([{ role: "user", content: chinese }]) + "[]"))
})

test("an uncalibrated CJK summary request that a flat 3 characters a token thought fits is shrunk, and a measured scale still decides once there is one", () => {
  const entries = Array.from({ length: 40 }, (_, n) => `[User]: 第${n}步：${"请保持这段文字完全不变，".repeat(40)}`)
  const body = { messages: [{ role: "user", content: instruction(entries) }] }
  const characters = promptSize(body).textChars
  // A context where the request at 3 characters a token fits with room for the summary (16,000 tokens).
  const context = Math.ceil(characters / 3) + 16000 + 1000
  assert.equal(summaryFits(body, context, 3), true, "the old flat estimate")
  assert.equal(summaryFits(body, context), false, "about three times as many tokens as the flat estimate said")
  const reduced = reduceSummaryRequest(body, context)
  assert.ok(reduced.body.messages[0].content.length < body.messages[0].content.length, "older entries were left out to fit")
  assert.match(reduced.body.messages[0].content, /earlier entries of this conversation were left out to fit the context/)
  assert.equal(summaryFits(reduced.body, context), true)
  assert.equal(reduceSummaryRequest(body, context, 3).body.messages[0].content, body.messages[0].content, "a measured scale of 3 needs no shrinking")
})
