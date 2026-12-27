import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { generationFetch } from "../src/generation-runtime.js"
import { cacheOutcome, cacheReport, digest, divergence, fingerprint, formatCacheReport, prefixState, readCacheLog, systemSections, toolPrint } from "../src/prefix-trace.js"
import { stabilize, withNotes } from "../src/prefix-stability.js"
import { buildConfig } from "../src/config.js"
import { generationReport, selfHosted, templateReasoning, updateGeneration } from "../src/generation.js"
import { validateRegistry } from "../src/registry.js"
import { inheritPrefix } from "../src/fork-prefix.js"
import { requestTimingLabel } from "../src/request-timing.js"
import { summaryPrefixStore } from "../src/summary-prefix-store.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
const frame = (value) => `data: ${JSON.stringify(value)}\n\n`
const system = (instructions = "Run the tests.") => `You coordinate this workspace.\nSkills provide specialized instructions and workflows for specific tasks.\n- none\nInstructions from: /work/AGENTS.md\n${instructions}`
const tool = (name, description = `The ${name} tool.`) => ({ type: "function", function: { name, description, parameters: { type: "object", properties: { path: { type: "string" } } } } })
const user = (content) => ({ role: "user", content })
const reply = (content, reasoning) => ({ role: "assistant", content, ...(reasoning ? { reasoning_content: reasoning } : {}) })

// A local server that records every request body and answers with llama.cpp-style counts, and the
// response headers headers(body, index) gives.
async function fixtureServer(t, counts = () => ({}), headers = () => ({})) {
  const bodies = []
  const server = createServer(async (request, response) => {
    let text = ""
    for await (const chunk of request) text += chunk
    const body = JSON.parse(text)
    bodies.push(body)
    response.writeHead(200, { "content-type": "text/event-stream", ...headers(body, bodies.length - 1) })
    response.end(frame({ choices: [{ index: 0, delta: { reasoning_content: "Thinking." } }] })
      + frame({ choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5 }, ...counts(body, bodies.length - 1) })
      + "data: [DONE]\n\n")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections() }))
  return { url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`, bodies }
}

// One provider fetch as a NurelCode process builds it; a new one is a restarted process.
const harness = (workspace, policies = { "lan/glm": { repetitionGuard: false } }) =>
  generationFetch(fetch, policies, { onTiming: () => {}, prefixState: prefixState(workspace) })

async function send(fetcher, url, body, { session = "ses_prefix", agent = "nurel", reference = "lan/glm" } = {}) {
  const response = await fetcher(url, { method: "POST", headers: { "content-type": "application/json", "x-nurel-generation": reference, "x-nurel-agent": agent, "x-session-affinity": session },
    body: JSON.stringify({ model: "fixture", stream: true, ...body }) })
  return { status: response.status, text: await response.text() }
}

async function logged(workspace, count) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const entries = await readCacheLog(workspace)
    if (entries.length >= count) return entries
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.fail(`expected ${count} cache log entries`)
}

async function workspace(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-prefix-cache-"))
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }))
  return directory
}

test("a fingerprint names the first place a request stops extending the previous one", () => {
  const base = { messages: [{ role: "system", content: system() }, user("Fix it."), reply("Reading.", "Plan."), { role: "tool", tool_call_id: "call_1", content: "file text" }], tools: [tool("read"), tool("bash")] }
  const print = (body, identity = { reference: "lan/glm" }) => fingerprint(body, identity)
  const before = print(base)
  assert.deepEqual(systemSections(system()).map((section) => section.label), ["agent prompt", "skills", "instructions AGENTS.md"])
  assert.equal(divergence(undefined, before).cause, "new-session")
  assert.equal(divergence(before, print({ ...base, messages: [...base.messages, user("More.")] })).cause, "none")
  assert.deepEqual(divergence(before, print({ ...base, messages: [{ role: "system", content: system("Run every test.") }, ...base.messages.slice(1)] })), { cause: "system", detail: "instructions AGENTS.md" })
  assert.deepEqual(divergence(before, print({ ...base, tools: [tool("bash"), tool("read")] })), { cause: "tools-reordered" })
  assert.deepEqual(divergence(before, print({ ...base, tools: [tool("read", "Reads files."), tool("bash")] })), { cause: "tools-changed", detail: "read" })
  assert.deepEqual(divergence(before, print({ ...base, tools: [...base.tools, tool("edit")] })), { cause: "tools-changed", detail: "added edit" })
  assert.deepEqual(divergence(before, print({ ...base, chat_template_kwargs: { reasoning_effort: "max" } })), { cause: "template-settings" })
  assert.deepEqual(divergence(before, print(base, { reference: "lan/other" })), { cause: "model-switch" })
  assert.deepEqual(divergence(before, print(base, { reference: "lan/glm", agent: "thinker" })), { cause: "agent-switch" })
  const pruned = structuredClone(base)
  pruned.messages[3].content = "[Old tool result content cleared]"
  assert.deepEqual(divergence(before, print(pruned)), { cause: "tool-result-pruned", index: 2 })
  const stripped = structuredClone(base)
  delete stripped.messages[2].reasoning_content
  assert.deepEqual(divergence(before, print(stripped)), { cause: "reasoning-removed", index: 1 })
  const edited = structuredClone(base)
  edited.messages[1].content = "Fix it now."
  assert.deepEqual(divergence(before, print(edited)), { cause: "message-edited", index: 0 })
  const summary = print({ ...base, messages: [...base.messages, user("Summarize.")] }, { reference: "lan/glm", agent: "compaction" })
  assert.deepEqual(divergence(summary, print({ ...base, messages: [base.messages[0], user("What did we do so far?"), reply("We fixed it.")] })), { cause: "compaction", index: 0 })
  assert.doesNotMatch(JSON.stringify(before), /Run the tests|file text|Plan\.|Fix it/, "fingerprints hold hashes, never prompt text")
})

test("a tool's print is the text its digest hashes and that digest, kept per definition object", () => {
  const read = tool("read", "Reads files.")
  assert.equal(toolPrint(read), toolPrint(read), "a definition is serialized and hashed once")
  assert.equal(toolPrint(read).text, JSON.stringify(read))
  assert.equal(toolPrint(read).digest, digest(read))
  const copy = structuredClone(read)
  assert.notEqual(toolPrint(copy), toolPrint(read), "an equal definition is another object, printed on its own")
  assert.equal(toolPrint(copy).digest, toolPrint(read).digest)
  for (const value of ["raw text", null, undefined, 7]) assert.equal(toolPrint(value).digest, digest(value))
})

test("with the body unchanged, the server's counts tell a template drop from an eviction", () => {
  const history = [{ role: "system", content: system() }, user("Fix it."), reply("Reading.", "A long plan.")]
  const previous = { ...fingerprint({ messages: history }, { reference: "lan/glm" }), total: 200000 }
  const turn = fingerprint({ messages: [...history, user("[Team mail wake]")] }, { reference: "lan/glm" })
  const record = { server: { prompt_n: 194000, cache_n: 6000, prompt_ms: 97000 } }
  assert.deepEqual(cacheOutcome({ previous, next: turn, change: divergence(previous, turn), record }),
    { total: 200000, reused: 6000, lost: 194000, lostMs: 97000, cause: "template-reasoning" })
  const kept = fingerprint({ messages: [...history, user("[Team mail wake]")], chat_template_kwargs: { preserve_thinking: true, clear_thinking: false } }, { reference: "lan/glm" })
  assert.equal(cacheOutcome({ previous: { ...previous, template: kept.template }, next: kept, change: { cause: "none" }, record }).detail, "switch sent")
  const step = fingerprint({ messages: [...history, { role: "tool", content: "output" }] }, { reference: "lan/glm" })
  assert.equal(cacheOutcome({ previous, next: step, change: { cause: "none" }, record, gapMs: 30 * 60 * 1000 }).cause, "idle")
  assert.equal(cacheOutcome({ previous, next: step, change: { cause: "none" }, record, slotShared: true }).cause, "slot-shared")
  assert.equal(cacheOutcome({ previous, next: step, change: { cause: "none" }, record }).cause, "server")
  assert.deepEqual(cacheOutcome({ previous, next: step, change: { cause: "none" }, record: { inputTokens: 200400 } }), { total: 200400, cause: "none" }, "no counts, no measured loss")
  assert.deepEqual(cacheOutcome({ previous, next: step, change: { cause: "none" }, record: { inputTokens: 200400, cachedTokens: 0 }, reference: "hosted/zero" }), { total: 200400, cause: "none" },
    "a server that has only ever reported 0 cached tokens may not count them")
  assert.deepEqual(cacheOutcome({ previous, next: step, change: { cause: "none" }, record: { inputTokens: 200400, cachedTokens: 200000 }, reference: "sglang/model" }), { total: 200400, reused: 200000, lost: 0, cause: "none" })
  assert.deepEqual(cacheOutcome({ previous, next: step, change: { cause: "none" }, record: { inputTokens: 200400, cachedTokens: 0 }, reference: "sglang/model" }), { total: 200400, reused: 0, lost: 200000, cause: "server" },
    "once it reported reuse, its 0 is a miss")
})

test("a selected head replays only its anchored notes while the retained tail keeps its later notes", () => {
  const initial = { messages: [{ role: "system", content: system() }, user("First request")] }
  const first = stabilize(initial, undefined, "nurel")
  const next = { messages: [{ role: "system", content: system("Second policy") }, user("First request"), reply("First answer"), user("Second request")] }
  const second = stabilize(next, first.state, "nurel")
  const last = { messages: [{ role: "system", content: system("Third policy") }, ...next.messages.slice(1), reply("Second answer"), user("Retained third request")] }
  const third = stabilize(last, second.state, "nurel")
  assert.deepEqual(third.state.notes.map((note) => note.at), [3, 5])
  const selected = { messages: [{ role: "system", content: system() }, ...last.messages.slice(1, -1)] }
  assert.deepEqual(withNotes(selected, third.state), selected, "full-history replay still refuses a missing anchor")
  assert.deepEqual(withNotes(selected, third.state, { prefix: true }).messages, third.body.messages.slice(0, -1),
    "the head contains its earlier note exactly once and excludes the retained tail's note")
  const changed = { messages: selected.messages.map((message) => message.content === "Second request" ? user("Changed source") : message) }
  assert.deepEqual(withNotes(changed, third.state, { prefix: true }), changed, "a mismatching covered anchor never replays its note")
})

test("wire: capped instruction notes preserve their prefix across restart, and a change beyond them goes as the runtime built it", async (t) => {
  const directory = await workspace(t)
  const server = await fixtureServer(t)
  const history = [user("Original request")]
  const fetcher = harness(directory)
  await send(fetcher, server.url, { messages: [{ role: "system", content: system() }, ...history] })
  for (const index of Array.from({ length: 24 }, (_, index) => index + 1)) {
    history.push(reply(`Answer ${index}`), user(`Request ${index}`))
    await send(fetcher, server.url, { messages: [{ role: "system", content: system(`Instructions ${index}`) }, ...history] })
  }
  const before = server.bodies.at(-1)
  const state = await prefixState(directory).loadStability("ses_prefix")
  assert.equal(state.notes.length, 24)
  history.push(reply("Finished"), user("Continue with the same instructions"))
  const restarted = harness(directory)
  assert.equal((await send(restarted, server.url, { messages: [{ role: "system", content: system("Instructions 24") }, ...history] })).status, 200)
  assert.deepEqual(server.bodies.at(-1).messages.slice(0, before.messages.length), before.messages,
    "reaching the limit never rewrites a matching completed prefix")
  const beyond = { messages: [{ role: "system", content: system("Instructions 25") }, ...history] }
  assert.equal((await send(restarted, server.url, beyond)).status, 200, "a change beyond the bound is no reason to refuse the turn")
  assert.deepEqual(server.bodies.at(-1).messages, beyond.messages, "it goes as the runtime built it, without notes")
  assert.deepEqual((await prefixState(directory).loadStability("ses_prefix")).notes, [], "and its prompt is frozen anew")
  history.push(reply("Applied"), user("Next request"))
  await send(restarted, server.url, { messages: [{ role: "system", content: system("Instructions 25") }, ...history] })
  assert.deepEqual(server.bodies.at(-1).messages.slice(0, beyond.messages.length), beyond.messages, "the next turn extends that new prefix")
})

test("wire: an oversized first instruction change goes as the runtime built it", async (t) => {
  const directory = await workspace(t)
  const server = await fixtureServer(t)
  const fetcher = harness(directory)
  const history = [user("Original request")]
  await send(fetcher, server.url, { messages: [{ role: "system", content: system() }, ...history] })
  const changed = system("z".repeat(256 * 1024))
  history.push(reply("Original answer"), user("Apply the changed instructions"))
  assert.equal((await send(fetcher, server.url, { messages: [{ role: "system", content: changed }, ...history] })).status, 200)
  assert.equal(server.bodies.length, 2)
  assert.equal(server.bodies.at(-1).messages[0].content, changed)
  assert.deepEqual((await prefixState(directory).loadStability("ses_prefix")).notes, [])
})

test("a session keeps its first system prompt and tool order; changes arrive as a note on the message they arrived after", () => {
  const first = { messages: [{ role: "system", content: system() }, user("Fix it.")], tools: [tool("read"), tool("bash"), tool("grep")] }
  const opened = stabilize(first, undefined, "nurel")
  assert.equal(opened.changed, true)
  assert.deepEqual(opened.body, first)
  const changed = { messages: [{ role: "system", content: system("Run every test twice.") }, user("Fix it."), reply("Done."), user("Go on.")],
    tools: [tool("grep"), tool("read", "Reads any file."), tool("bash"), tool("edit")] }
  const second = stabilize(changed, opened.state, "nurel")
  assert.equal(second.body.messages[0].content, system(), "the system prompt stays as the session began")
  assert.deepEqual(second.body.tools.map((item) => item.function.name), ["read", "bash", "grep", "edit"], "frozen order, new tools at the end")
  assert.equal(second.body.tools[0].function.description, "The read tool.", "a reworded tool keeps its first wording")
  const note = second.body.messages.at(-1)
  assert.equal(second.body.messages.length, changed.messages.length, "the note joins the message it follows")
  assert.equal(note.role, "user")
  assert.match(note.content, /^Go on\.\n\n<system-reminder>\nYour instructions changed/)
  assert.match(note.content, /Instructions from: \/work\/AGENTS\.md\nRun every test twice\./)
  assert.match(note.content, /The read tool's description is now:\nReads any file\./)
  const later = stabilize({ ...changed, messages: [...changed.messages, reply("Tested.", "Checked."), user("Next.")] }, second.state, "nurel")
  assert.deepEqual(later.body.messages.slice(0, second.body.messages.length), second.body.messages, "the note stays where it was sent")
  assert.equal(later.changed, false)
  assert.deepEqual(later.body.tools, second.body.tools)
  const summary = withNotes({ messages: [{ role: "system", content: "Summarizer" }, ...changed.messages.slice(1), user("Summarize.")] }, later.state)
  assert.deepEqual(summary.messages.slice(1, -1), second.body.messages.slice(1), "a summary request keeps the note in place")
  const summarized = [changed.messages[0], user("What did we do so far?"), reply("Summary.")]
  const rewritten = stabilize({ ...changed, messages: summarized }, later.state, "nurel")
  assert.equal(rewritten.body.messages[0].content, system(), "a rewritten history keeps the frozen prompt the server holds")
  assert.deepEqual(rewritten.body.tools, second.body.tools)
  assert.equal(rewritten.state.notes.length, 0, "its notes go with the messages they followed")
  const retold = stabilize({ ...changed, messages: [...summarized, user("Go on.")] }, rewritten.state, "nurel")
  assert.match(retold.body.messages.at(-1).content, /^Go on\.\n\n<system-reminder>\nYour instructions changed[\s\S]*Run every test twice\.[\s\S]*The read tool's description is now:\nReads any file\./,
    "and what they told is told again")
  assert.equal(stabilize(changed, later.state, "chat-agent").body.messages[0].content, system("Run every test twice."), "another agent starts over")
  const dropped = stabilize({ ...first, messages: [{ role: "system", content: system().replace(/\nInstructions from: [\s\S]*$/, "") }, user("Fix it."), reply("Done."), user("Go on.")] }, opened.state, "nurel")
  assert.match(dropped.body.messages.at(-1).content, /No longer part of your instructions: Instructions from: \/work\/AGENTS\.md/, "a removed instruction file is a change")
  const prefill = stabilize({ ...changed, messages: [...changed.messages.slice(0, -1), reply("Partial")] }, opened.state, "nurel")
  assert.deepEqual(prefill.body.messages.slice(1), changed.messages.slice(1, -1).concat(reply("Partial")), "no note after a trailing assistant prefill")
  assert.equal(prefill.state.notes.length, 0)
  assert.match(stabilize(changed, prefill.state, "nurel").body.messages.at(-1).content, /Run every test twice/, "the note comes with the next request")
  const odd = { type: "custom", custom: { name: "grammar" } }
  assert.deepEqual(stabilize({ ...first, tools: [...first.tools, odd] }, opened.state, "nurel").body.tools.at(-1), odd, "a tool without a function name goes along unchanged")
  const removed = stabilize({ ...first, tools: [tool("read"), tool("grep")] }, opened.state, "nurel")
  assert.deepEqual(removed.body.tools.map((item) => item.function.name), ["read", "grep"])
  const reshaped = stabilize({ ...first, tools: [{ ...tool("read"), function: { ...tool("read").function, parameters: { type: "object", properties: {} } } }, tool("bash"), tool("grep")] }, opened.state, "nurel")
  assert.deepEqual(reshaped.body.tools[0].function.parameters, { type: "object", properties: {} }, "changed parameters always reach the model")
})

test("a history rewritten mid-conversation keeps the frozen prompt and the notes before it, and tells the later notes' changes again", () => {
  // As in a coder session after an upgrade: a tool reworded since the session froze has its note, and
  // then the image budget swaps an older image for its reference line, which removes the message the
  // runtime sent its pixels in and so moves every later message, the note's own among them.
  const frozenTools = [tool("read"), tool("image_find", "Search the image library: every image agents saw here, pasted, rendered or read.")]
  const tools = [tool("read"), tool("image_find", "Search the project's image library.")]
  const view = { role: "assistant", content: "", tool_calls: [{ id: "call_view", type: "function", function: { name: "image_view", arguments: "{\"id\":\"IMG-36a2\"}" } }] }
  const result = { role: "tool", tool_call_id: "call_view", content: "[IMG-36a2 · render · hangar interior]" }
  const pixels = { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }] }
  const opened = stabilize({ messages: [{ role: "system", content: system() }, user("Finish the hangar.")], tools: frozenTools }, undefined, "nurel-writer")
  const before = [user("Finish the hangar."), reply("Reading."), user("Look at the render.")]
  const instructed = stabilize({ messages: [{ role: "system", content: system("Run every test twice.") }, ...before], tools: frozenTools }, opened.state, "nurel-writer")
  const upgraded = [...before, view, result, pixels, reply("Seen."), user("Go on.")]
  const noted = stabilize({ messages: [{ role: "system", content: system("Run every test twice.") }, ...upgraded], tools }, instructed.state, "nurel-writer")
  assert.deepEqual(noted.state.notes.map((note) => note.at), [3, 8])
  const swapped = [...before, view, { ...result, content: `${result.content}\n\n(IMG-36a2 is not shown in full here any more, to keep the context small.)` }, reply("Seen."), user("Go on."), reply("Done."), user("Next.")]
  const rewritten = stabilize({ messages: [{ role: "system", content: system("Run every test twice.") }, ...swapped], tools }, noted.state, "nurel-writer")
  assert.equal(rewritten.body.messages[0].content, system(), "the system prompt stays as the session froze it")
  assert.deepEqual(rewritten.body.tools, opened.body.tools, "and so do the tools: the server still holds them")
  assert.deepEqual(rewritten.body.messages.slice(0, 5), noted.body.messages.slice(0, 5), "the conversation before the rewrite goes as it went, its note in place")
  assert.deepEqual(rewritten.state.notes.map((note) => note.at), [3, swapped.length], "the note after the rewrite goes, and a new one joins the last message")
  assert.match(rewritten.body.messages.at(-1).content, /^Next\.\n\n<system-reminder>\n/)
  assert.match(rewritten.body.messages.at(-1).content, /The image_find tool's description is now:\nSearch the project's image library\./, "what the dropped note told is told again")
  assert.match(rewritten.body.messages.at(-1).content, /Run every test twice/, "measured against the frozen prompt")
  assert.equal(rewritten.changed, true)
  const later = stabilize({ messages: [{ role: "system", content: system("Run every test twice.") }, ...swapped, reply("Tested."), user("Last.")], tools }, rewritten.state, "nurel-writer")
  assert.deepEqual(later.body.messages.slice(0, rewritten.body.messages.length), rewritten.body.messages, "the next request extends it")
  assert.deepEqual(later.body.tools, opened.body.tools)
  assert.equal(later.changed, false)
})

test("wire: requests keep their prefix across tool reorders, instruction edits and a restart; forks continue it, and an unproven summary goes as the runtime built it", async (t) => {
  const directory = await workspace(t)
  const server = await fixtureServer(t)
  const history = [user("Fix it.")]
  await send(harness(directory), server.url, { messages: [{ role: "system", content: system() }, ...history], tools: [tool("read"), tool("bash"), tool("grep")] })
  history.push(reply("Reading."), user("Go on."))
  await send(harness(directory), server.url, { messages: [{ role: "system", content: system("Run every test twice.") }, ...history], tools: [tool("grep"), tool("bash"), tool("read"), tool("edit")] })
  history.push(reply("Done."), user("Next."))
  // A restarted process: a new fetch reading only the workspace.
  const restarted = harness(directory)
  await send(restarted, server.url, { messages: [{ role: "system", content: system("Run every test twice.") }, ...history], tools: [tool("bash"), tool("edit"), tool("read"), tool("grep")] })
  await send(restarted, server.url, { messages: [{ role: "system", content: "Summarize the conversation." }, ...history, user("Provide a detailed summary.")] }, { agent: "compaction" })
  const [first, second, third, summary] = server.bodies
  for (const body of [second, third]) {
    assert.equal(body.messages[0].content, first.messages[0].content, "byte-identical system prompt")
    assert.deepEqual(body.tools.slice(0, 3), first.tools)
    assert.deepEqual(body.tools.map((item) => item.function.name), ["read", "bash", "grep", "edit"])
  }
  assert.deepEqual(second.messages.slice(0, 2), first.messages)
  assert.match(second.messages.at(-1).content, /Run every test twice/)
  assert.deepEqual(third.messages.slice(0, second.messages.length), second.messages, "the note stays in place after a restart")
  // Without a frame's proof of the cached conversation (summary-frames.test.js), a summary is the runtime's own
  // request, its history with the note in place.
  assert.deepEqual(summary.messages[0], { role: "system", content: "Summarize the conversation." })
  assert.deepEqual(summary.messages.slice(1, third.messages.length - 1), third.messages.slice(1, -1), "the note stays in place")
  assert.equal(summary.tools, undefined)
  await inheritPrefix({ workspace: directory, parentID: "ses_prefix", childID: "ses_fork", messages: async () => [] })
  await send(harness(directory), server.url, { messages: [{ role: "system", content: system("Run every test twice.") }, ...history, user("Side question?")], tools: [tool("read"), tool("bash"), tool("grep"), tool("edit")] }, { session: "ses_fork" })
  assert.deepEqual(server.bodies.at(-1).messages.slice(0, third.messages.length), third.messages, "a fork starts exactly like its parent")
  const entries = await logged(directory, 5)
  assert.deepEqual(entries.map((entry) => [entry.cause, entry.detail]), [["new-session", undefined], ["tools-changed", "added edit"], ["none", undefined], ["system", "agent prompt"], ["system", "agent prompt"]],
    "only the new tool changed the session's prompt; the summary's own prompt is a different one, and the fork's is measured against it")
  const files = await readdir(path.join(directory, ".nurel/prefix-state"))
  assert.ok(files.every((file) => /^[a-f0-9]{64}\.(stability|trace)\.json$/.test(file)), "session ids are hashed in file names")
  assert.doesNotMatch(await readFile(path.join(directory, ".nurel/cache-log.jsonl"), "utf8"), /Fix it|Run every test|Summarize/, "the log keeps no prompt text")
})

test("wire: reasoning models ask the template to keep earlier reasoning, and a model's own settings win", async (t) => {
  const registry = structuredClone(example)
  Object.assign(registry.providers.lan.models.glm, { id: "qwen36", reasoning: true })
  registry.providers.lan.models.plain = { id: "plain", tools: true }
  registry.providers.lan.models.tuned = { id: "qwen36", reasoning: true, tools: true, generation: { templateReasoning: "template" } }
  registry.specialists["code-review"] = { ...registry.specialists["code-review"], enabled: true, model: "lan/plain" }
  registry.specialists.tuned = { kind: "agent", enabled: true, model: "lan/tuned", description: "Tuned" }
  const config = buildConfig(validateRegistry(registry), "/tmp/registry.json", "/tmp/project")
  assert.deepEqual(config.provider.lan.models.glm.interleaved, { field: "reasoning_content" }, "earlier reasoning goes back as reasoning_content")
  assert.equal(config.provider.lan.models.plain.interleaved, undefined)
  const policies = config.plugin.find(([url]) => url.endsWith("/generation-plugin.js"))[1].models
  assert.deepEqual(policies["lan/glm"].templateKwargs, { preserve_thinking: true, clear_thinking: false })
  assert.equal(policies["lan/plain"].templateKwargs, undefined, "a model without reasoning gets no switches")
  assert.equal(policies["lan/tuned"].templateKwargs, undefined, "templateReasoning: template leaves it to the template")
  assert.equal(config.compaction.prune, false, "old tool results are not pruned unless the registry asks")
  const server = await fixtureServer(t)
  const fetcher = generationFetch(fetch, policies, { onTiming: () => {} })
  await send(fetcher, server.url, { messages: [{ role: "system", content: "S" }, user("Hi"), reply("Hello.", "Greeting."), user("Again")] })
  await send(fetcher, server.url, { messages: [{ role: "system", content: "S" }, user("Hi")], chat_template_kwargs: { enable_thinking: true, clear_thinking: true } })
  await send(fetcher, server.url, { messages: [{ role: "system", content: "S" }, user("Hi")] }, { reference: "lan/plain" })
  assert.deepEqual(server.bodies[0].chat_template_kwargs, { preserve_thinking: true, clear_thinking: false })
  assert.equal(server.bodies[0].messages[2].reasoning_content, "Greeting.", "earlier reasoning is sent back")
  assert.deepEqual(server.bodies[1].chat_template_kwargs, { preserve_thinking: true, clear_thinking: true, enable_thinking: true })
  assert.equal(server.bodies[2].chat_template_kwargs, undefined)
  assert.equal(generationReport(validateRegistry(registry), "main").templateReasoning, "keep")
  const served = (baseURL, extra = {}) => ({ kind: "openai-compatible", baseURL, ...extra })
  for (const url of ["http://192.168.231.26:8082/v1", "http://10.0.0.2/v1", "http://172.20.1.1/v1", "http://100.101.1.2:8000/v1", "http://localhost:8080/v1", "http://[::1]:8000/v1", "http://gpu-box:8000/v1", "http://gpu.local/v1"])
    assert.equal(selfHosted(served(url)), true, url)
  for (const url of ["https://api.deepseek.com/v1", "http://8.8.8.8/v1", "https://inference.example.com/v1"]) assert.equal(selfHosted(served(url)), false, url)
  assert.equal(selfHosted(served("https://inference.example.com/v1", { unmetered: true })), true, "the user's word that it is theirs")
  assert.equal(selfHosted({ kind: "openrouter", baseURL: "https://openrouter.ai/api/v1" }), false)
  assert.equal(templateReasoning(served("https://api.deepseek.com/v1"), { reasoning: true }), "template", "hosted APIs may refuse unknown request fields")
  assert.equal(templateReasoning(served("https://api.deepseek.com/v1"), { reasoning: true, generation: { templateReasoning: "keep" } }), "keep")
  assert.equal(templateReasoning(served("http://10.0.0.2/v1"), { reasoning: true, generation: { reasoningRetention: "current-turn" } }), "template", "nothing earlier to keep")
  const set = updateGeneration(validateRegistry(registry), "main", { "template-reasoning": "template" })
  assert.equal(set.providers.lan.models.glm.generation.templateReasoning, "template")
  assert.equal(updateGeneration(set, "main", { "template-reasoning": "default" }).providers.lan.models.glm.generation.templateReasoning, undefined)
  assert.throws(() => updateGeneration(set, "main", { "template-reasoning": "sometimes" }), /keep, template or default/)
  assert.throws(() => validateRegistry({ ...registry, providers: { ...registry.providers, lan: { ...registry.providers.lan, models: { glm: { ...registry.providers.lan.models.glm, generation: { templateReasoning: "yes" } } } } } }), /templateReasoning/)
})

test("wire: every finished request is logged with its cause, and nurelcode cache reports misses by cause", async (t) => {
  const directory = await workspace(t)
  // Each request's prompt is 10,000 tokens per message; the server reuses what `cached` says.
  const cached = [0, 20000, 30000, 10000]
  const server = await fixtureServer(t, (body, index) => ({ timings: { prompt_n: body.messages.length * 10000 - cached[index], cache_n: cached[index], prompt_ms: (body.messages.length * 10000 - cached[index]) / 2 } }))
  const fetcher = harness(directory, { "lan/glm": { repetitionGuard: false, templateKwargs: { preserve_thinking: true, clear_thinking: false } } })
  const messages = [{ role: "system", content: system() }, user("Fix it.")]
  await send(fetcher, server.url, { messages, tools: [tool("read")] })
  messages.push(reply("Reading.", "Plan."), { role: "tool", tool_call_id: "call_1", content: "text" })
  await send(fetcher, server.url, { messages, tools: [tool("read")] })
  messages.push(reply("Done.", "Checked."), user("[Team mail wake]"))
  // The body still extends the last one, yet the server reused one message: the template.
  await send(fetcher, server.url, { messages, tools: [tool("read")] })
  messages[3] = { ...messages[3], content: "[Old tool result content cleared]" }
  await send(fetcher, server.url, { messages: [...messages, user("Prune.")], tools: [tool("read")] })
  const entries = await logged(directory, 4)
  assert.deepEqual(entries.map((entry) => entry.cause), ["new-session", "none", "template-reasoning", "tool-result-pruned"])
  assert.deepEqual(entries.map((entry) => entry.lost), [undefined, 0, 10000, 50000])
  assert.equal(entries[2].detail, "switch sent")
  assert.equal(entries[3].lostMs, 25000)
  assert.equal(entries[3].index, 2)
  const report = cacheReport(entries, { days: 2 })
  assert.deepEqual(report.byCause.map((row) => [row.name, row.requests, row.tokens]), [["tool-result-pruned", 1, 50000], ["template-reasoning (switch sent)", 1, 10000]])
  assert.equal(report.misses, 2)
  assert.equal(report.newSessions, 1)
  const text = formatCacheReport(report)
  assert.match(text, /Misses: 2 requests re-read 60,000 tokens/)
  assert.match(text, /template dropped earlier reasoning at a new user turn \(switch sent\)/)
  assert.match(requestTimingLabel({ agent: "nurel", outcome: "ended", cacheMiss: { lost: 50000, cause: "tool-result-pruned" } }), /re-read 50,000 earlier tokens: old tool result pruned/)
  const cli = await promisify(execFile)(process.execPath, [new URL("../src/cli.js", import.meta.url).pathname, "--workspace", directory, "cache", "--days", "1"])
  assert.match(cli.stdout, /old tool result pruned\s+1\s+50,000\s+25 s/)
  const json = JSON.parse((await promisify(execFile)(process.execPath, [new URL("../src/cli.js", import.meta.url).pathname, "--workspace", directory, "cache", "--json"])).stdout)
  assert.equal(json.lostTokens, 60000)
  await assert.rejects(promisify(execFile)(process.execPath, [new URL("../src/cli.js", import.meta.url).pathname, "--workspace", directory, "cache", "--days", "0"]), /--days/)
  const help = await promisify(execFile)(process.execPath, [new URL("../src/cli.js", import.meta.url).pathname, "cache", "-h"])
  assert.match(help.stdout, /Causes NurelCode can change/)
})

test("wire: a model swapped in under the same name is a model switch after the reload, naming both, and keeps none of the old one's measured prefix", async (t) => {
  const directory = await workspace(t)
  // The server reads the whole prompt afresh on the third request: another model runs under lan/glm.
  const server = await fixtureServer(t, (body, index) => ({ timings: { prompt_n: index === 2 ? body.messages.length * 10000 : 10000, cache_n: index === 2 ? 0 : (body.messages.length - 1) * 10000 } }))
  const prefixes = path.join(directory, ".nurel", "summary-prefixes")
  const launch = (identity) => generationFetch(fetch, { "lan/glm": { repetitionGuard: false, identity } },
    { onTiming: () => {}, prefixState: prefixState(directory), prefixStore: summaryPrefixStore(directory) })
  const messages = [{ role: "system", content: system() }, user("Fix it.")]
  const before = launch("GLM-5.3-Q4_K_M.gguf")
  for (const step of ["Reading.", "Checked."]) {
    await send(before, server.url, { messages })
    messages.push(reply(step), user("Go on."))
  }
  // Model sync recorded Flashnext's weights under the name; the reload builds the policy from it.
  await send(launch("Flashnext-30B-A3B-Q4_K_M.gguf"), server.url, { messages })
  const entries = await logged(directory, 3)
  assert.deepEqual(entries.map((entry) => [entry.cause, entry.detail]), [["new-session", undefined], ["none", undefined], ["model-switch", "GLM-5.3-Q4_K_M.gguf → Flashnext-30B-A3B-Q4_K_M.gguf"]])
  assert.equal((await readdir(prefixes)).filter((file) => file.endsWith(".json")).length, 2, "each model's measured prefix is its own")
})

test("wire: a gateway role answered by another model than before is logged as a model switch, naming both, not as the server's eviction", async (t) => {
  const directory = await workspace(t)
  // The body extends the last request each time; the gateway's role is answered by glm, glm again,
  // then flashnext, which reads the whole prompt afresh.
  const served = ["glm", "glm", "flashnext"]
  const server = await fixtureServer(t, (body, index) => ({ timings: { prompt_n: index === 2 ? body.messages.length * 10000 : 10000, cache_n: index === 2 ? 0 : (body.messages.length - 1) * 10000 } }),
    (body, index) => ({ "x-nurel-model": served[index], "x-nurel-rev": "36" }))
  const fetcher = harness(directory, { "nurel/main": { repetitionGuard: false } })
  const messages = [{ role: "system", content: system() }, user("Fix it.")]
  for (const step of ["Reading.", "Checked."]) {
    await send(fetcher, server.url, { messages }, { reference: "nurel/main" })
    messages.push(reply(step), user("Go on."))
  }
  await send(fetcher, server.url, { messages }, { reference: "nurel/main" })
  const entries = await logged(directory, 3)
  assert.deepEqual(entries.map((entry) => [entry.cause, entry.detail]), [["new-session", undefined], ["none", undefined], ["model-switch", "glm → flashnext"]])
  assert.equal(entries[2].lost, 40000, "the whole earlier prompt")
  assert.match(formatCacheReport(cacheReport(entries, { days: 1 })), /model or slot changed \(glm → flashnext\)/)
})

test("a resumed session is compared with the request before the restart", async (t) => {
  const directory = await workspace(t)
  const server = await fixtureServer(t, (body) => ({ timings: { prompt_n: 10, cache_n: body.messages.length * 1000 - 10 } }))
  const messages = [{ role: "system", content: system() }, user("Fix it.")]
  await send(harness(directory), server.url, { messages })
  await logged(directory, 1)
  messages.push(reply("Done."), user("Continue."))
  await send(harness(directory), server.url, { messages })
  const entries = await logged(directory, 2)
  assert.deepEqual([entries[1].cause, entries[1].resumed, entries[1].lost], ["none", true, 0])
})

test("wire: the runtime's title helper in the same session neither refreezes nor breaks the session's prompt", async (t) => {
  const directory = await workspace(t)
  const server = await fixtureServer(t)
  const fetcher = harness(directory)
  await send(fetcher, server.url, { messages: [{ role: "system", content: system() }, user("Fix it.")], tools: [tool("read")] })
  await send(fetcher, server.url, { messages: [{ role: "system", content: "Write a short title." }, user("Fix it.")] }, { agent: "title" })
  await send(fetcher, server.url, { messages: [{ role: "system", content: system("Run every test twice.") }, user("Fix it."), reply("Done."), user("Next.")], tools: [tool("read")] })
  assert.equal(server.bodies[1].messages[0].content, "Write a short title.", "the helper's own prompt is sent unchanged")
  assert.equal(server.bodies[2].messages[0].content, system(), "the session keeps its frozen prompt")
  assert.match(server.bodies[2].messages.at(-1).content, /^Next\.\n\n<system-reminder>[\s\S]*Run every test twice/)
  const entries = await logged(directory, 3)
  assert.deepEqual(entries.map((entry) => [entry.agent, entry.cause]), [["nurel", "new-session"], ["title", "new-session"], ["nurel", "none"]])
})
