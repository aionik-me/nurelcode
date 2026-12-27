import { test } from "node:test"
import assert from "node:assert/strict"
import { generationFetch } from "../src/generation-runtime.js"
import { offeredTools, recoverToolCall, recoverToolCalls, toolMarkup, withNote } from "../src/tool-markup.js"
import { formatTiming, timingReport } from "../src/timing-log.js"
import { replyStream } from "../src/reply-stream.js"

// The tools a runtime request offers, as its SDK serializes them.
const tools = [
  { type: "function", function: { name: "read", description: "Read a file", parameters: { $schema: "http://json-schema.org/draft-07/schema#", type: "object",
    properties: { filePath: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } }, required: ["filePath"], additionalProperties: false } } },
  { type: "function", function: { name: "bash", description: "Run a command", parameters: { type: "object",
    properties: { command: { type: "string" }, timeout: { type: "number" }, description: { type: "string" } }, required: ["command"], additionalProperties: false } } },
  { type: "function", function: { name: "list", description: "List a folder", parameters: { type: "object",
    properties: { path: { type: "string" }, depth: { type: "integer" }, ignore: { type: "array", items: { type: "string" } } }, required: ["path"], additionalProperties: false } } },
]
const offered = offeredTools(tools)

// Replies as servers stream them when their parser misses the call: llama.cpp with Qwen's reasoning
// parser keeps a call written before </think> in reasoning_content; SGLang's GLM parser and a
// DeepSeek template without its tool parser leave it in the content.
const QWEN = '<tool_call>\n{"name": "read", "arguments": {"filePath": "/work/package.json"}}\n</tool_call>'
const QWEN_XML = "<tool_call>\n<function=read>\n<parameter=filePath>\n/work/a.txt\n</parameter>\n<parameter=limit>\n20\n</parameter>\n</function>\n</tool_call>"
const GLM = "<tool_call>list\n<arg_key>path</arg_key>\n<arg_value>/work</arg_value>\n<arg_key>depth</arg_key>\n<arg_value>2</arg_value>\n<arg_key>ignore</arg_key>\n<arg_value>[\"node_modules\"]</arg_value>\n</tool_call>"
const GLM_47 = "<tool_call>list<arg_key>path</arg_key><arg_value>/work</arg_value></tool_call>"
const DSML = '<｜DSML｜tool_calls>\n<｜DSML｜invoke name="bash">\n<｜DSML｜parameter name="command" string="true">ls -la</｜DSML｜parameter>\n<｜DSML｜parameter name="timeout" string="false">30</｜DSML｜parameter>\n</｜DSML｜invoke>\n</｜DSML｜tool_calls>'
const DEEPSEEK_31 = '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>read<｜tool▁sep｜>{"filePath": "/work/b.txt"}<｜tool▁call▁end｜><｜tool▁calls▁end｜>'
const DEEPSEEK_V3 = '<｜tool▁calls▁begin｜><｜tool▁call▁begin｜>function<｜tool▁sep｜>read\n```json\n{"filePath": "/work/c.txt", "offset": 10}\n```<｜tool▁call▁end｜><｜tool▁calls▁end｜>'

test("a final block in each model's own syntax becomes the call it names, with arguments its schema accepts", () => {
  const recovered = (reply, model) => {
    const found = recoverToolCall({ text: "", reasoning: "", ...reply }, offered, model)
    assert.equal(found?.outcome, "recovered", JSON.stringify(found))
    return [found.syntax, found.channel, found.call.name, JSON.parse(found.call.arguments)]
  }
  assert.deepEqual(recovered({ reasoning: `The user wants the version. I should read package.json.\n\n${QWEN}` }, "Qwen3.6-35B-A3B"),
    ["qwen", "reasoning", "read", { filePath: "/work/package.json" }])
  assert.deepEqual(recovered({ reasoning: "Plan.", text: `I'll read it.\n${QWEN_XML}\n` }, "qwen3.6-coder"), ["qwen-xml", "text", "read", { filePath: "/work/a.txt", limit: 20 }])
  assert.deepEqual(recovered({ text: `Listing.\n${GLM}` }, "GLM-5.3-Flash"), ["glm", "text", "list", { path: "/work", depth: 2, ignore: ["node_modules"] }])
  assert.deepEqual(recovered({ text: GLM_47 }, "glm-4.7"), ["glm", "text", "list", { path: "/work" }])
  assert.deepEqual(recovered({ text: DSML }, "deepseek-v4.1-flash"), ["dsml", "text", "bash", { command: "ls -la", timeout: 30 }])
  assert.deepEqual(recovered({ text: DSML.replaceAll("｜", "|") }, "deepseek-v4"), ["dsml", "text", "bash", { command: "ls -la", timeout: 30 }])
  assert.deepEqual(recovered({ text: DEEPSEEK_31 }, "DeepSeek-V3.1"), ["deepseek", "text", "read", { filePath: "/work/b.txt" }])
  assert.deepEqual(recovered({ reasoning: DEEPSEEK_V3 }, "deepseek-r1"), ["deepseek", "reasoning", "read", { filePath: "/work/c.txt", offset: 10 }])
  // A model whose name shows no family may write any of them.
  assert.deepEqual(recovered({ text: GLM_47 }, "/models/ornith/Ornith-35B-Q8_0.gguf"), ["glm", "text", "list", { path: "/work" }])
})

test("markup that is not the reply's one final call is left alone, and one that cannot run says why", () => {
  const found = (reply, model = "Qwen3.6-35B-A3B") => recoverToolCall({ text: "", reasoning: "", ...reply }, offered, model)
  // Not the last act: a quoted example mid-text, a block in a code fence (closed, or still open),
  // text after it, two blocks, two calls in one block, a block never closed.
  assert.equal(found({ text: `Use this form: ${QWEN} and the runtime runs it.` }), undefined)
  assert.equal(found({ text: `Example:\n\`\`\`\n${QWEN}\n\`\`\`` }), undefined)
  assert.equal(found({ text: `Example:\n\`\`\`xml\n${QWEN}` }), undefined)
  assert.equal(found({ text: `${QWEN}\nDone.` }), undefined)
  assert.equal(found({ text: `${QWEN}\n${QWEN}` }), undefined)
  assert.equal(found({ text: "<tool_call>\n<function=read>\n<parameter=filePath>a</parameter>\n</function>\n<function=read>\n<parameter=filePath>b</parameter>\n</function>\n</tool_call>" }), undefined)
  assert.equal(found({ text: '<tool_call>\n{"name": "read", "arguments": {"filePath": "/work/a"}}' }), undefined)
  assert.equal(found({ text: "`<tool_call>` is how I call tools; " + QWEN }), undefined, "a mention before the block is a second opener")
  // Reasoning that drafted a call and text that answered instead.
  assert.equal(found({ reasoning: QWEN, text: "The version is 1.2.0." }), undefined)
  // Another family's markup is not this model's call.
  assert.equal(found({ text: GLM_47 }), undefined)
  assert.equal(found({ text: QWEN }, "glm-4.7"), undefined)
  // A final call the request cannot run (a weak model's wrong tool name or argument types): the reason,
  // naming no argument value, and the call as written, made native for the runtime to refuse with its
  // corrective error, so the turn goes on instead of ending on the text.
  const unknown = found({ text: '<tool_call>\n{"name": "read_file", "arguments": {"filePath": "/work/secret-name.txt"}}\n</tool_call>' })
  assert.deepEqual(unknown, { syntax: "qwen", channel: "text", outcome: "refused", reason: "it names read_file, which this request does not offer",
    start: 0, call: { name: "read_file", arguments: '{"filePath":"/work/secret-name.txt"}' } })
  const typed = found({ text: '<tool_call>\n{"name": "read", "arguments": {"filePath": "/work/a", "limit": "all"}}\n</tool_call>' })
  assert.deepEqual([typed.outcome, typed.call], ["refused", { name: "read", arguments: '{"filePath":"/work/a","limit":"all"}' }])
  // JSON with trailing text inside the block, or a block that does not parse, is no call at all.
  assert.deepEqual(Object.keys(found({ text: '<tool_call>\n{"name": "read", "arguments": {"filePath": "/work/a"}} and then I will check it\n</tool_call>' })), ["syntax", "channel", "outcome", "reason"])
  assert.equal(found({ text: "<tool_call>\n{\"name\": \"read\", \"arguments\": {\"filePath\": \n</tool_call>" }).outcome, "unrecovered")
  assert.match(found({ text: '<tool_call>\n{"name": "read", "arguments": {"path": "/work/a"}}\n</tool_call>' }).reason, /^its arguments do not fit read: arguments lacks filePath$/)
  assert.match(found({ text: '<tool_call>\n{"name": "read", "arguments": {"filePath": "/work/a", "limit": "all"}}\n</tool_call>' }).reason, /arguments\.limit must be number$/)
  assert.match(found({ text: '<tool_call>\n{"name": "read", "arguments": {"filePath": "/w", "mode": "x"}}\n</tool_call>' }).reason, /arguments has no field mode$/)
  assert.match(found({ text: "<tool_call>\n{\"name\": \"read\", \"arguments\": {\"filePath\": \n</tool_call>" }).reason, /JSON does not parse/)
  assert.match(found({ text: "<tool_call>list<arg_key>depth</arg_key><arg_value>deep</arg_value><arg_key>path</arg_key><arg_value>/w</arg_value></tool_call>" }, "glm-5").reason, /arguments\.depth must be integer/)
  assert.match(found({ text: "<tool_call>I will list the folder now</tool_call>" }, "glm-5").reason, /markup is incomplete/)
  assert.equal(found({ text: "" }), undefined)
})

test("a streamed reply keeps its text, holds back only the block, and finishes on the native call", async () => {
  const reasoning = "The user wants the version. I should read package.json.\n\n"
  const events = [{ id: "chatcmpl-q", object: "chat.completion.chunk", created: 1, model: "Qwen3.6-35B-A3B", choices: [{ index: 0, delta: { role: "assistant", content: null } }] },
    // Token by token, with the opener split across deltas.
    ...pieces(`${reasoning}${QWEN}\n`, 5).map((text) => ({ id: "chatcmpl-q", choices: [{ index: 0, delta: { reasoning_content: text } }] })),
    { id: "chatcmpl-q", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 900, completion_tokens: 60 }, timings: { prompt_n: 900, predicted_n: 60 } }]
  const outcomes = []
  const shown = read(await (await replyStream(sse(events), { observers: [toolMarkup({ offered, model: "Qwen3.6-35B-A3B", onOutcome: (found) => outcomes.push(found) })] })).text())
  assert.equal(shown.reasoning, reasoning, "the reasoning before the block streamed as it was")
  assert.equal(shown.content, "")
  assert.deepEqual(shown.calls.map((call) => [call.type, call.function.name, JSON.parse(call.function.arguments)]), [["function", "read", { filePath: "/work/package.json" }]])
  assert.match(shown.calls[0].id, /^call_[a-f0-9]{24}$/)
  assert.equal(shown.finish, "tool_calls")
  assert.equal(shown.usage.completion_tokens, 60, "the finish keeps its usage")
  assert.equal(shown.timings.prompt_n, 900)
  assert.equal(shown.done, true)
  assert.deepEqual(outcomes.map((found) => [found.outcome, found.syntax, found.channel]), [["recovered", "qwen", "reasoning"]])
  // GLM's call in the content, after text that already went on, as SGLang streams it.
  const glm = read(await (await replyStream(sse([...pieces(`Listing.\n${GLM}`, 7).map((text) => ({ choices: [{ index: 0, delta: { content: text } }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]), { observers: [toolMarkup({ offered, model: "GLM-5.3-Flash" })] })).text())
  assert.deepEqual([glm.content, glm.calls[0].function.name, JSON.parse(glm.calls[0].function.arguments).depth, glm.finish], ["Listing.\n", "list", 2, "tool_calls"])
  // DSML whose finish arrives with its last piece.
  const last = pieces(DSML, 11)
  const dsml = read(await (await replyStream(sse([...last.slice(0, -1).map((text) => ({ choices: [{ index: 0, delta: { content: text } }] })),
    { choices: [{ index: 0, delta: { content: last.at(-1) }, finish_reason: "stop" }] }]), { observers: [toolMarkup({ offered, model: "deepseek-v4.1-flash" })] })).text())
  assert.deepEqual([dsml.content, dsml.calls[0].function.name, dsml.finish], ["", "bash", "tool_calls"])
})

test("a streamed reply that is not a final call reaches the runtime exactly as the server wrote it", async () => {
  const cases = [
    { name: "a quoted example", content: `Use this form: ${QWEN} and the runtime runs it.`, finish: "stop" },
    { name: "a fenced example", content: `Example:\n\`\`\`\n${QWEN}\n\`\`\``, finish: "stop" },
    { name: "two blocks", content: `${QWEN}\n${QWEN}`, finish: "stop" },
    { name: "a block that does not parse", content: '<tool_call>\n{"name": "read_file", "arguments": {\n</tool_call>', finish: "stop" },
    { name: "a reply cut off", content: QWEN, finish: "length" },
    { name: "a stream with no finish", content: QWEN, finish: undefined },
    { name: "text with a lone angle bracket", content: "a < b and c <", finish: "stop" },
  ]
  for (const item of cases) {
    const shown = read(await (await replyStream(sse([...pieces(item.content, 4).map((text) => ({ choices: [{ index: 0, delta: { content: text } }] })),
      ...(item.finish ? [{ choices: [{ index: 0, delta: {}, finish_reason: item.finish }] }] : [])]), { observers: [toolMarkup({ offered, model: "Qwen3.6-35B-A3B" })] })).text())
    assert.deepEqual([shown.content, shown.calls, shown.finish], [item.content, [], item.finish ?? null], item.name)
  }
  // A native call: the markup beside it stays as text.
  const native = read(await (await replyStream(sse([{ choices: [{ index: 0, delta: { content: QWEN } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_native", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }]), { observers: [toolMarkup({ offered, model: "Qwen3.6-35B-A3B" })] })).text())
  assert.deepEqual([native.content, native.calls.map((call) => call.id)], [QWEN, ["call_native"]])
  // Reasoning that drafted a call, then answered in text.
  const answered = read(await (await replyStream(sse([{ choices: [{ index: 0, delta: { reasoning_content: QWEN } }] },
    { choices: [{ index: 0, delta: { content: "The version is 1.2.0." } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]), { observers: [toolMarkup({ offered, model: "Qwen3.6-35B-A3B" })] })).text())
  assert.deepEqual([answered.reasoning, answered.content, answered.calls], [QWEN, "The version is 1.2.0.", []])
  // Nothing offered, or an error: the response itself.
  const plain = sse([{ choices: [{ index: 0, delta: { content: QWEN }, finish_reason: "stop" }] }])
  assert.equal(recoverToolCalls(plain, { offered: new Map(), model: "qwen" }), plain)
  const failed = new Response("{}", { status: 500, headers: { "content-type": "application/json" } })
  assert.equal(recoverToolCalls(failed, { offered, model: "qwen" }), failed)
})

test("a non-streaming reply gets the native call in its message", async () => {
  const reply = (message, finish = "stop") => Response.json({ id: "chatcmpl-n", object: "chat.completion", model: "Qwen3.6-35B-A3B", choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }],
    usage: { prompt_tokens: 10, completion_tokens: 20 } })
  const outcomes = []
  const recovered = await (await recoverToolCalls(reply({ content: `I'll read it.\n${QWEN}`, reasoning_content: "Read the manifest." }), { offered, model: "Qwen3.6-35B-A3B", onOutcome: (found) => outcomes.push(found) })).json()
  assert.equal(recovered.choices[0].finish_reason, "tool_calls")
  assert.equal(recovered.choices[0].message.content, "I'll read it.")
  assert.equal(recovered.choices[0].message.reasoning_content, "Read the manifest.")
  assert.deepEqual(recovered.choices[0].message.tool_calls.map((call) => [call.type, call.function.name, JSON.parse(call.function.arguments)]), [["function", "read", { filePath: "/work/package.json" }]])
  assert.deepEqual(recovered.usage, { prompt_tokens: 10, completion_tokens: 20 })
  const inReasoning = await (await recoverToolCalls(reply({ content: null, reasoning_content: `Need it.\n${QWEN}` }), { offered, model: "Qwen3.6-35B-A3B" })).json()
  assert.deepEqual([inReasoning.choices[0].message.content, inReasoning.choices[0].message.reasoning_content, inReasoning.choices[0].message.tool_calls.length], [null, "Need it.", 1])
  // Left alone: a quoted example, a native call, a cut-off reply.
  for (const [message, finish] of [[{ content: `Use: ${QWEN} then wait.` }, "stop"], [{ content: QWEN, tool_calls: [{ id: "call_a", type: "function", function: { name: "bash", arguments: "{}" } }] }, "tool_calls"], [{ content: QWEN }, "length"]]) {
    const kept = await (await recoverToolCalls(reply(message, finish), { offered, model: "Qwen3.6-35B-A3B" })).json()
    assert.deepEqual(kept.choices[0].message, { role: "assistant", ...message })
    assert.equal(kept.choices[0].finish_reason, finish)
  }
  assert.deepEqual(outcomes.map((found) => found.outcome), ["recovered"])
})

test("through the fetch wrapper: a self-hosted model's call is recovered and logged, and markup that cannot run leaves the next request a note", async () => {
  const sent = []
  const answers = [
    [{ choices: [{ index: 0, delta: { reasoning_content: `Read it.\n${QWEN}` } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }],
    [{ choices: [{ index: 0, delta: { content: '<tool_call>\n{"name": "read_file", "arguments": {"filePath": "/work/a"}}\n</tool_call>' } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }],
    [{ choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }] }],
  ]
  const guards = []
  const fetcher = generationFetch(async (_url, init) => {
    sent.push(JSON.parse(init.body))
    return sse(answers.shift())
  }, { "lan/qwen": { context: 32768, toolMarkup: true }, "cloud/qwen": { context: 32768 } }, { onGuard: (entry) => guards.push(entry) })
  const ask = async (reference, messages) => read(await (await fetcher("http://qwen.lan:8080/v1/chat/completions", { method: "POST",
    headers: { "x-nurel-generation": reference, "x-nurel-agent": "nurel", "x-session-affinity": "ses_markup" },
    body: JSON.stringify({ model: "Qwen3.6-35B-A3B", stream: true, tools, messages }) })).text())
  const first = await ask("lan/qwen", [{ role: "user", content: "Which version is this?" }])
  assert.deepEqual([first.reasoning, first.calls[0].function.name, first.finish], ["Read it.\n", "read", "tool_calls"])
  // A tool the request does not offer: made native, for the runtime to answer with its corrective error.
  const second = await ask("lan/qwen", [{ role: "user", content: "Which version is this?" }])
  assert.deepEqual([second.content, second.calls.map((call) => [call.function.name, JSON.parse(call.function.arguments)]), second.finish], ["", [["read_file", { filePath: "/work/a" }]], "tool_calls"])
  // A block that does not parse stays as the model wrote it, and the next request says why.
  answers.splice(0, 0, [{ choices: [{ index: 0, delta: { content: '<tool_call>\n{"name": "read", "arguments": {"filePath": \n</tool_call>' } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }])
  const third = await ask("lan/qwen", [{ role: "user", content: "Which version is this?" }])
  assert.equal(third.calls.length, 0)
  assert.match(third.content, /tool_call/, "unparseable markup stays as the model wrote it")
  await ask("lan/qwen", [{ role: "user", content: [{ type: "text", text: "Go on." }] }])
  assert.match(sent[3].messages.at(-1).content[0].text, /^Go on\.\n\n\[NurelCode\] Your last reply ended with a tool call written as text \(qwen markup\), which was not run: .*JSON does not parse.*Call tools through the tool interface\.$/)
  assert.doesNotMatch(JSON.stringify(sent.slice(0, 3)), /NurelCode\]/, "the note goes once, with the request after the reply")
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(guards.map((entry) => [entry.guard, entry.outcome, entry.syntax, entry.channel, entry.tool ?? entry.reason, entry.model, entry.server, entry.reference, entry.session, entry.agent]).slice(0, 2), [
    ["tool-call", "recovered", "qwen", "reasoning", "read", "Qwen3.6-35B-A3B", "qwen.lan:8080", "lan/qwen", "ses_markup", "nurel"],
    ["tool-call", "refused", "qwen", "text", "read_file", "Qwen3.6-35B-A3B", "qwen.lan:8080", "lan/qwen", "ses_markup", "nurel"]])
  assert.equal(guards[2].outcome, "unrecovered")
  // A hosted model's reply is the server's own: nothing is read for markup.
  answers.push([{ choices: [{ index: 0, delta: { content: QWEN }, finish_reason: "stop" }] }])
  const hosted = await ask("cloud/qwen", [{ role: "user", content: "Which version?" }])
  assert.deepEqual([hosted.content, hosted.calls], [QWEN, []])
  // The note joins a user message only: a turn mid-way has acted since.
  assert.equal(withNote({ messages: [{ role: "tool", content: "ok" }] }, "note").messages[0].content, "ok")
})

test("timing shows each model's recovered and unrecovered calls beside its requests", () => {
  const at = Date.now()
  const report = timingReport([
    ...Array.from({ length: 4 }, () => ({ kind: "model", at, agent: "nurel", session: "ses_a", reference: "lan/qwen", ms: 1000 })),
    { kind: "guard", at, ms: 0, agent: "nurel", session: "ses_a", reference: "lan/qwen", server: "qwen.lan:8080", guard: "tool-call", outcome: "recovered", syntax: "qwen" },
    { kind: "guard", at, ms: 0, agent: "nurel", session: "ses_a", reference: "lan/qwen", server: "qwen.lan:8080", guard: "tool-call", outcome: "recovered", syntax: "qwen-xml" },
    { kind: "guard", at, ms: 0, agent: "nurel", session: "ses_a", reference: "lan/qwen", server: "qwen.lan:8080", guard: "tool-call", outcome: "unrecovered", syntax: "qwen" },
  ], { days: 1 })
  assert.deepEqual(report.agents.map((agent) => [agent.agent, agent.requests]), [["nurel", 4]], "guard lines are not requests")
  assert.match(formatTiming(report), /lan\/qwen \(qwen\.lan:8080\): 2 tool calls written as text made native \(qwen 1, qwen-xml 1\); 1 written as text but left as written \(not runnable\) \(qwen 1\), in 4 requests/)
})

test("text that holds no block goes on byte for byte as the server sent it, its spacing included", async () => {
  const raw = ': keepalive\n\ndata:{"id":"c","choices":[{"index":0,"delta":{"content":"Hello "}}]}\n\ndata: {"id":"c", "choices":[{"index":0,"delta":{"reasoning_content":"so "}}]}\n\n'
    + 'data: {"id":"c","choices":[{"index":0,"delta":{"content":"world."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  const shown = await (await replyStream(new Response(raw, { headers: { "content-type": "text/event-stream" } }), { observers: [toolMarkup({ offered, model: "Qwen3.6-35B-A3B" })] })).text()
  const [before, finish] = [raw.slice(0, raw.indexOf('data: {"id":"c","choices":[{"index":0,"delta":{"content":"world."}')), shown]
  assert.ok(finish.startsWith(before), "every event before the finish is unchanged")
  assert.deepEqual(read(shown).content, "Hello world.")
})

test("a long reply in small pieces goes on whole, and a block after it, split across pieces, still becomes its call", async () => {
  const prose = Array.from({ length: 20000 }, (_, index) => `w${index} < `).join("")
  const shown = read(await (await replyStream(sse([...pieces(`${prose}\n${QWEN}`, 7).map((text) => ({ choices: [{ index: 0, delta: { content: text } }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]), { observers: [toolMarkup({ offered, model: "Qwen3.6-35B-A3B" })] })).text())
  assert.equal(shown.content, `${prose}\n`)
  assert.deepEqual([shown.calls[0].function.name, shown.finish], ["read", "tool_calls"])
})

function pieces(text, size) {
  return Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, (index + 1) * size))
}

function sse(events) {
  return new Response(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
}

// What the runtime's SDK assembles from a stream.
function read(text) {
  const events = text.split("\n\n").map((block) => block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("")).filter(Boolean)
  return events.reduce((shown, data) => {
    if (data === "[DONE]") return { ...shown, done: true }
    const event = JSON.parse(data)
    const choice = event.choices?.[0]
    return { ...shown, content: shown.content + (choice?.delta?.content ?? ""), reasoning: shown.reasoning + (choice?.delta?.reasoning_content ?? choice?.delta?.reasoning ?? ""),
      calls: [...shown.calls, ...choice?.delta?.tool_calls ?? []], finish: choice?.finish_reason ?? shown.finish, usage: event.usage ?? shown.usage, timings: event.timings ?? shown.timings }
  }, { content: "", reasoning: "", calls: [], finish: null, done: false })
}

// An upstream the test feeds an event at a time, read through tool markup on an injected clock. next()
// is what the runtime gets for the events fed so far, or undefined while it gets nothing.
function live(model = "Qwen3.6-35B-A3B") {
  const clock = { at: 0 }
  const feed = {}
  const body = new ReadableStream({ start(controller) { feed.controller = controller } }, { highWaterMark: 0 })
  const reader = replyStream(new Response(body, { headers: { "content-type": "text/event-stream" } }), { observers: [toolMarkup({ offered, model })], now: () => clock.at }).body.getReader()
  const turns = async () => { for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve)) }
  const pending = { read: undefined }
  return {
    clock,
    push: (delta, finish = null) => feed.controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)),
    async next() {
      pending.read ??= reader.read()
      const result = await Promise.race([pending.read, turns().then(() => undefined)])
      if (result) pending.read = undefined
      return result && new TextDecoder().decode(result.value)
    },
    cancel: () => reader.cancel(),
  }
}

// Audit 2026-12-04: a reasoning reply that mentioned "<tool_call> tags" and thought on had every later
// event withheld, so the runtime got no byte, gave up at its wait between chunks and sent the whole
// request again, the same way each time.
test("an opener mentioned in reasoning, prose or inline code holds nothing: every event reaches the runtime as it comes", async () => {
  for (const [field, mention, more] of [["reasoning_content", "The model wraps them in <tool_call> tags.", " Then I check the parser."],
    ["reasoning_content", "Qwen writes <tool_call>", " and then JSON; I should look at the template."],
    ["content", "Call tools with `<tool_call>`", " blocks, as the template shows."],
    ["content", 'The marker "<tool_call>"', " starts a call."]]) {
    const stream = live()
    stream.push({ [field]: mention })
    const first = await stream.next()
    stream.push({ [field]: more })
    const second = await stream.next()
    assert.ok(first !== undefined && second !== undefined && `${first}${second}`.includes(JSON.stringify(more).slice(1, -1)), `${field}: ${mention}${more}`)
    await stream.cancel()
  }
})

test("a block held back sends a comment each second its bytes keep arriving, so the runtime's wait between chunks never ends it", async () => {
  const stream = live()
  stream.push({ content: "<tool_call>\n" })
  assert.equal(await stream.next(), undefined, "held back")
  stream.push({ content: '{"name": "read", ' })
  assert.equal(await stream.next(), undefined, "less than a second since anything went on")
  stream.clock.at = 1000
  stream.push({ content: '"arguments": {"filePath": "/work/a"}}\n' })
  assert.equal(await stream.next(), ": nurel-arriving\n\n")
  stream.push({ content: "</tool_call>" })
  stream.push({}, "stop")
  assert.match(await stream.next(), /"tool_calls":\[\{"index":0,"id":"call_[a-f0-9]{24}","type":"function","function":\{"name":"read"/)
  await stream.cancel()
})

test("a rewritten reply keeps each event's event: and id: lines, and comes out the same however its bytes were split", async () => {
  const events = [{ id: "c", choices: [{ index: 0, delta: { content: "Reading it.\n" } }] }, ...pieces(QWEN, 9).map((text) => ({ id: "c", choices: [{ index: 0, delta: { content: text } }] })),
    { id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]
  const wire = new TextEncoder().encode(`${events.map((event, index) => `event: message\nid: ${index}\ndata: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`)
  const through = async (chunks) => (await replyStream(new Response(new ReadableStream({ start(controller) {
    for (const chunk of chunks) controller.enqueue(chunk)
    controller.close()
  } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }), { observers: [toolMarkup({ offered, model: "Qwen3.6-35B-A3B" })] }).text()).replace(/call_[a-f0-9]{24}/g, "call_x")
  const whole = await through([wire])
  const blocks = whole.split("\n\n").filter(Boolean)
  assert.ok(blocks.filter((block) => block.includes('"choices"')).every((block) => block.startsWith("event: message\n")), whole)
  assert.ok(blocks.some((block) => block.includes(`id: ${events.length - 1}\n`) && block.includes('"finish_reason":"tool_calls"')), "the finish keeps its id")
  assert.deepEqual(read(whole).calls.map((call) => call.function.name), ["read"])
  for (let at = 1; at < wire.length; at++) assert.equal(await through([wire.slice(0, at), wire.slice(at)]), whole, `split at byte ${at}`)
})

test("a block too long to hold back goes on as text and is reported as not run, however it was split", async () => {
  const writes = offeredTools([{ type: "function", function: { name: "write", parameters: { type: "object", required: ["filePath", "content"],
    properties: { filePath: { type: "string" }, content: { type: "string" } }, additionalProperties: false } } }])
  const block = `<tool_call>${JSON.stringify({ name: "write", arguments: { filePath: "/work/a.txt", content: "x".repeat(1024 * 1024 + 1) } })}</tool_call>`
  for (const split of [["<tool_call>", block.slice("<tool_call>".length)], [block]]) {
    const outcomes = []
    const shown = read(await (await replyStream(sse([...split.map((text) => ({ choices: [{ index: 0, delta: { content: text } }] })), { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]), { observers: [toolMarkup({ offered: writes, model: "Qwen3.6-35B-A3B", onOutcome: (found) => outcomes.push(found) })] })).text())
    assert.deepEqual([shown.calls.length, shown.content === block, shown.finish], [0, true, "stop"], `split in ${split.length}`)
    assert.deepEqual(outcomes, [{ syntax: "qwen", channel: "text", outcome: "unrecovered", reason: "it was too long to hold back as a call (over 1 MiB), so it went on as text" }])
  }
  // Under the limit, the same call is made natively.
  const small = read(await (await replyStream(sse([{ choices: [{ index: 0, delta: { content: block.replace("x".repeat(1024 * 1024 + 1), "short") } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]), { observers: [toolMarkup({ offered: writes, model: "Qwen3.6-35B-A3B" })] })).text())
  assert.deepEqual(small.calls.map((call) => call.function.name), ["write"])
})
