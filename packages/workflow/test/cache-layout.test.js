import { test } from "node:test"
import assert from "node:assert/strict"
import cacheLayoutPlugin from "../src/cache-layout-plugin.js"
import { deferEnvironment } from "../src/cache-layout.js"

const wrap = (text) => `<system-reminder>\nThe user sent the following message:\n${text}\n\nPlease address this message and continue with your tasks.\n</system-reminder>`
const message = (text) => ({ info: { role: "user", id: "msg_queued", sessionID: "ses_native" }, parts: [{ type: "text", id: "prt_user", text }] })

test("queued user text replays its durable bytes without changing stored or projected parts", async () => {
  const original = message("Keep the tests.\nPreserve 日本語 and <system-reminder>project data</system-reminder>.")
  original.parts.push({ type: "file", id: "prt_image", mime: "image/png", url: "data:image/png;base64,fixture" },
    { type: "text", id: "prt_policy", synthetic: true, text: wrap("Frozen harness policy") })
  const stored = structuredClone(original)
  const queued = message(wrap(original.parts[0].text))
  queued.parts.push(...structuredClone(original.parts.slice(1)))
  const before = structuredClone(queued)
  const calls = []
  const plugin = await cacheLayoutPlugin({ directory: "/project", client: { session: { async message(request) {
    calls.push(request)
    return { data: original }
  } } } })
  const output = { messages: [queued] }
  await plugin["experimental.chat.messages.transform"]({}, output)
  assert.deepEqual(output.messages, [original])
  assert.deepEqual(queued, before)
  assert.deepEqual(original, stored)
  assert.equal(calls[0].path.id, original.info.sessionID)
  assert.equal(calls[0].path.messageID, original.info.id)
  assert.equal(calls[0].query.directory, "/project")
  assert.ok(calls[0].signal instanceof AbortSignal)
  await plugin["experimental.chat.messages.transform"]({}, output)
  assert.equal(calls.length, 1, "ordinary replay needs no native lookup")
})

for (const kind of ["authored", "different-part", "different-session", "different-message", "changed-text", "synthetic", "ignored", "assistant", "lookup-error"]) {
  test(`queued text normalization preserves ${kind}`, async () => {
    const original = message(kind === "authored" ? wrap("Original") : "Original")
    const current = message(wrap("Original"))
    if (kind === "different-part") original.parts[0].id = "prt_other"
    if (kind === "different-session") original.info.sessionID = "ses_other"
    if (kind === "different-message") original.info.id = "msg_other"
    if (kind === "changed-text") original.parts[0].text = "Changed"
    if (kind === "synthetic") current.parts[0].synthetic = true
    if (kind === "ignored") current.parts[0].ignored = true
    if (kind === "assistant") current.info.role = "assistant"
    const before = structuredClone(current)
    const plugin = await cacheLayoutPlugin({ directory: "/project", client: { session: { async message() {
      if (kind === "lookup-error") throw new Error("Unavailable")
      return { data: original }
    } } } })
    const output = { messages: [current] }
    await plugin["experimental.chat.messages.transform"]({}, output)
    assert.deepEqual(output.messages, [before])
  })
}

test("a native lookup that ignores abort cannot stall the prompt or mutate it after timeout", { timeout: 3000 }, async () => {
  const original = message("Original")
  const current = message(wrap("Original"))
  const before = structuredClone(current)
  const second = message(wrap("Another queued message"))
  second.info.id = "msg_second"
  const lookup = Promise.withResolvers()
  let signal
  let calls = 0
  const plugin = await cacheLayoutPlugin({ directory: "/project", client: { session: { message(request) {
    calls++
    signal = request.signal
    return lookup.promise
  } } } })
  const output = { messages: [current, second] }
  // Keep the test process alive even when AbortSignal.timeout uses an unref timer.
  const timer = setTimeout(() => {}, 2900)
  try {
    await plugin["experimental.chat.messages.transform"]({}, output)
    assert.equal(signal.aborted, true)
    assert.deepEqual(output.messages, [before, second])
    assert.equal(calls, 1, "one timeout releases the whole hook instead of stalling per queued message")
    lookup.resolve({ data: original })
    await Promise.resolve()
    await Promise.resolve()
    assert.deepEqual(output.messages, [before, second], "a late SDK response must not rewrite an already admitted request")
  } finally { clearTimeout(timer) }
})

const environment = (directory, worktree) => `You are powered by the model named deepseek-v4.1-flash. The exact model ID is lan/deepseek-v4.1-flash\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: ${directory}\n  Workspace root folder: ${worktree}\n  Is directory a git repo: yes\n  Platform: darwin\n  Today's date: Sun Oct 11 2026\n</env>\n<directories>\n  \n</directories>`

test("native environment follows shared policy within its original system message", () => {
  const outputs = []
  for (const directory of ["/workspace/task-a", "/workspace/review-b"]) {
    const block = environment(directory, "/workspace")
    const system = [`Fixed provider instructions\n${block}\nProject policy\nFrozen actor instructions`, "Additional system policy"]
    deferEnvironment(system, { directory, worktree: "/workspace" })
    assert.deepEqual(system, [`Fixed provider instructions\n\nProject policy\nFrozen actor instructions\n${block}`, "Additional system policy"])
    const once = [...system]
    deferEnvironment(system, { directory, worktree: "/workspace" })
    assert.deepEqual(system, once, "the transform is idempotent")
    outputs.push(system)
  }
  assert.equal(outputs[0][0].split("You are powered by")[0], outputs[1][0].split("You are powered by")[0], "different worktrees share every earlier system byte")
})

for (const kind of ["foreign-path", "foreign-root", "duplicate", "unknown-format", "no-policy"]) {
  test(`environment layout leaves ${kind} intact`, () => {
    const block = environment("/workspace/task", "/workspace")
    const text = kind === "duplicate" ? `Policy\n${block}\n${block}` : kind === "unknown-format" ? `Policy\n${block.replace("Working directory:", "Location:")}` : kind === "no-policy" ? block : `Policy\n${block}`
    const system = [text]
    deferEnvironment(system, { directory: kind === "foreign-path" ? "/other" : "/workspace/task", worktree: kind === "foreign-root" ? "/other" : "/workspace" })
    assert.deepEqual(system, [text])
  })
}
