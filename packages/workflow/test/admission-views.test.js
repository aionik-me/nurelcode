import { test } from "node:test"
import assert from "node:assert/strict"
import { CAPABILITIES, hookSpec, hooks, messageID, partID } from "../src/engine/index.js"

function payload() {
  return [{ sessionID: "ses_own", model: { providerID: "p", modelID: "asked" } },
    { message: { id: "msg_own", sessionID: "ses_own", role: "user", agent: "nurel", model: { providerID: "p", modelID: "resolved" }, nativeOnly: "hidden" },
      parts: [{ id: "prt_user", sessionID: "ses_own", messageID: "msg_own", type: "text", text: "User words" },
        { type: "file", mime: "image/png", url: "data:image/png;base64,AA==", filename: "image.png", source: { nativeOnly: true } },
        { type: "text", text: "Ignored words", ignored: true }] }]
}

test("admission exposes bound neutral views and inserts backend-owned synthetic text", async () => {
  const [input, output] = payload()
  const before = structuredClone(input)
  await hooks({ admit(turn, message) {
    assert.deepEqual(turn, { sessionID: "ses_own", messageID: "msg_own", agent: "nurel", model: { providerID: "p", modelID: "resolved", ref: "p/resolved" } })
    assert.equal(message.role, "user")
    assert.equal(message.text, "User words")
    assert.equal(message.message, undefined)
    assert.notEqual(message.parts, output.parts)
    const snapshot = message.parts
    assert.equal(snapshot[0].sessionID, undefined)
    assert.equal(snapshot[0].messageID, undefined)
    assert.deepEqual(snapshot[1].file, { mime: "image/png", url: "data:image/png;base64,AA==", filename: "image.png" })
    assert.equal(snapshot[1].source, undefined)
    assert.throws(() => snapshot.push({}), TypeError)
    assert.throws(() => { snapshot[0].text = "changed" }, TypeError)
    message.addText("Harness note")
    assert.equal(snapshot.length, 3)
    assert.equal(message.parts.length, 4)
    assert.equal(message.text, "User words\nHarness note")
  } })["chat.message"](input, output)
  const inserted = output.parts.at(-1)
  assert.match(inserted.id, /^prt_[a-f0-9]{12}[A-Za-z0-9]{14}$/)
  assert.deepEqual({ ...inserted, id: "opaque" }, { id: "opaque", sessionID: "ses_own", messageID: "msg_own", type: "text", text: "Harness note", synthetic: true })
  assert.deepEqual(input, before)
  assert.equal(output.parts[0].text, "User words")
})

test("model changes and inserted notes reach the next feature in order", async () => {
  const [input, output] = payload()
  const first = hooks({ admit(_turn, message) { message.setModel("other/family/model"); message.addText("first") } })
  const second = hooks({ admit(turn, message) {
    assert.equal(turn.model.ref, "other/family/model")
    assert.equal(turn.model.modelID, "family/model")
    assert.equal(message.parts.at(-1).text, "first")
    message.addText("second")
  } })
  await first["chat.message"](input, output)
  await hooks({ userMessage: hookSpec(second).userMessage })["chat.message"](input, output)
  assert.deepEqual(output.message.model, { providerID: "other", modelID: "family/model" })
  assert.deepEqual(output.parts.slice(-2).map((part) => part.text), ["first", "second"])
  assert.notEqual(output.parts.at(-1).id, output.parts.at(-2).id)
})

test("refusal stops the hook chain and preserves quiet, text and Error reasons", async () => {
  const error = new Error("Exact failure")
  for (const reason of [undefined, "Explain refusal", error]) {
    const calls = []
    const [input, output] = payload()
    const plugins = [hooks({ admit(_turn, message) { calls.push("first"); message.refuse(reason) } }, { ...CAPABILITIES, hookErrors: "stderr" }),
      hooks({ admit() { calls.push("second") } })]
    await assert.rejects(async () => { for (const plugin of plugins) await plugin["chat.message"](input, output) },
      (failure) => typeof reason === "string" ? failure instanceof Error && failure.message === reason : failure === reason)
    assert.deepEqual(calls, ["first"])
    assert.equal(output.parts.length, 3)
  }
})

test("foreign identities never reach a feature or authorize text insertion", async () => {
  for (const change of [
    (input) => { input.messageID = "msg_foreign" },
    (_input, output) => { output.message.sessionID = "ses_foreign" },
  ]) {
    const [input, output] = payload()
    change(input, output)
    await assert.rejects(async () => hooks({ admit() { assert.fail("foreign turn reached the feature") } })["chat.message"](input, output), /identity differs/)
  }
  for (const change of [
    (input) => { delete input.sessionID },
    (_input, output) => { delete output.message.id },
    (_input, output) => { output.message.role = "assistant" },
  ]) {
    const [input, output] = payload()
    delete output.message.sessionID
    change(input, output)
    await assert.rejects(async () => hooks({ admit(_turn, message) { message.addText("must not insert") } })["chat.message"](input, output), /bound session/)
    assert.equal(output.parts.length, 3)
  }
})

test("invalid model references do not alter the admitted model", async () => {
  for (const ref of [undefined, {}, "model", "/model", "provider/", "p/a b"]) {
    const [input, output] = payload()
    const model = structuredClone(output.message.model)
    await assert.rejects(async () => hooks({ admit(_turn, message) { message.setModel(ref) } })["chat.message"](input, output), /provider\/model reference/)
    assert.deepEqual(output.message.model, model)
  }
  assert.throws(() => hooks({ admit() {}, userMessage() {} }), /never both/)
})

test("restoring a frozen note preserves its bytes and identity without duplicating it", async () => {
  const [input, output] = payload()
  const cached = { id: "prt_cached", sessionID: "ses_own", messageID: "msg_own", type: "text", synthetic: true,
    text: "[Frozen reminder]", ignored: false, metadata: { snapshot: "unchanged" }, time: { start: 1, end: 2 } }
  const bytes = JSON.stringify(cached)
  await hooks({ admit(_turn, message) {
    message.restoreText(cached)
    message.restoreText(cached)
  } })["chat.message"](input, output)
  assert.equal(output.parts.length, 4)
  assert.equal(JSON.stringify(output.parts.at(-1)), bytes)
  assert.notEqual(output.parts.at(-1), cached)
  cached.metadata.snapshot = "changed elsewhere"
  assert.equal(output.parts.at(-1).metadata.snapshot, "unchanged")
})

test("a restored note cannot replace another part or cross session/message boundaries", async () => {
  for (const change of [
    (part) => { part.sessionID = "ses_foreign" },
    (part) => { part.messageID = "msg_foreign" },
    (part) => { part.type = "file" },
    (part) => { part.synthetic = false },
    (part) => { delete part.id },
    (part) => { part.id = "prt_user" },
  ]) {
    const [input, output] = payload()
    const cached = { id: "prt_cached", sessionID: "ses_own", messageID: "msg_own", type: "text", synthetic: true, text: "Frozen" }
    change(cached)
    const before = structuredClone(output)
    await assert.rejects(hooks({ admit(_turn, message) { message.restoreText(cached) } })["chat.message"](input, output),
      /synthetic text from this session|different content/)
    assert.deepEqual(output, before)
  }
})

test("an admission view edits across awaits but closes on both completion and failure", async () => {
  for (const failed of [false, true]) {
    const [input, output] = payload()
    const saved = {}
    const error = new Error("feature failed")
    const run = hooks({ async admit(_turn, message) {
      saved.message = message
      await Promise.resolve()
      message.addText("Still admitted")
      if (failed) throw error
    } }, { ...CAPABILITIES, hookErrors: "stderr" })["chat.message"](input, output)
    if (failed) await assert.rejects(run, (reason) => reason === error)
    if (!failed) await run
    const before = structuredClone(output)
    assert.throws(() => saved.message.addText("Too late"), /active bound session/)
    assert.throws(() => saved.message.setModel("p/other"), /active bound session/)
    assert.throws(() => saved.message.restoreText({ id: "prt_late", type: "text", synthetic: true, text: "Too late" }), /active bound session/)
    assert.throws(() => saved.message.refuse(), /already ended/)
    assert.deepEqual(output, before)
  }
})

test("the admitted message's resolved actor takes precedence over its requested actor", async () => {
  const [input, output] = payload()
  input.agent = "nurel"
  output.message.agent = "helper"
  await hooks({ admit(turn) { assert.equal(turn.agent, "helper") } })["chat.message"](input, output)
  assert.equal(input.agent, "nurel")
})

test("best-effort view failure handling grants no edits and cannot swallow a feature refusal", async () => {
  const calls = []
  const [input, output] = payload()
  input.messageID = "msg_foreign"
  const before = structuredClone(output)
  await hooks({ admit() { assert.fail("a foreign view reached the feature") },
    onAdmissionError(error) { calls.push(error.message) } })["chat.message"](input, output)
  assert.deepEqual(calls, ["Admission message identity differs from its turn"])
  assert.deepEqual(output, before)
  const [valid, message] = payload()
  await assert.rejects(hooks({ admit(_turn, view) { view.refuse("Declined") },
    onAdmissionError() { assert.fail("refusal reached the view construction handler") } }, { ...CAPABILITIES, hookErrors: "stderr" })["chat.message"](valid, message), /Declined/)
  assert.throws(() => hooks({ onAdmissionError() {} }), /requires an admit hook/)
})

test("identifier compatibility exports keep one backend implementation", async () => {
  const compatibility = await import("../src/message-parts.js")
  const backend = await import("../src/engine/v1/parts.js")
  assert.equal(compatibility.partID, partID)
  assert.equal(compatibility.messageID, messageID)
  assert.equal(backend.partID, partID)
  assert.equal(backend.messageID, messageID)
  assert.match(messageID(), /^msg_[a-f0-9]{12}[A-Za-z0-9]{14}$/)
})
