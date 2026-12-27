import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import resumePlugin from "../src/resume-plugin.js"
import { buildConfig } from "../src/config.js"
import { CAPABILITIES, transcript } from "../src/engine/index.js"
import { summaryFrames } from "../src/summary-frames.js"
import { cacheLayoutStore } from "../src/cache-layout-store.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { team } from "./fixtures/team-mail.js"
import { admissionHooks } from "../src/team-admission-hooks.js"
import { removeLast } from "./fixtures/remove-last.js"

test("a plugin module exports only its plugin", async () => {
  assert.deepEqual(Object.keys(await import("../src/resume-plugin.js")), ["default"])
})

const model = { id: "fixture", providerID: "lan", api: { id: "wire-fixture", npm: "@ai-sdk/openai-compatible" }, capabilities: { interleaved: false } }
const call = (id, tool, state) => ({ id: `prt_${id}`, sessionID: "ses_main", messageID: "msg_assistant", type: "tool", callID: `call_${id}`, tool, state })

// A turn the runtime stored across an interruption: a call that finished, one that failed on its own,
// one the runtime aborted (with the partial output it kept, and without), and one a crash left running.
function interrupted() {
  return [
    { info: { id: "msg_user", role: "user", sessionID: "ses_main", model: { providerID: "lan", modelID: "fixture" } },
      parts: [{ id: "prt_user", sessionID: "ses_main", messageID: "msg_user", type: "text", text: "Deploy the site" }] },
    { info: { id: "msg_assistant", role: "assistant", sessionID: "ses_main", providerID: "lan", modelID: "fixture" }, parts: [
      call("done", "read", { status: "completed", input: { filePath: "a.js" }, output: "contents", title: "a.js", metadata: {}, time: { start: 1, end: 2 } }),
      call("failed", "grep", { status: "error", input: { pattern: "x" }, error: "No matches", time: { start: 1, end: 2 } }),
      call("partial", "bash", { status: "error", input: { command: "npm run deploy" }, error: "Tool execution aborted", metadata: { interrupted: true, output: "Uploading 3 of 9" }, time: { start: 1, end: 2 } }),
      call("aborted", "write", { status: "error", input: { filePath: "b.js", content: "x" }, error: "Tool execution aborted", metadata: { interrupted: true }, time: { start: 1, end: 2 } }),
      call("crashed", "bash", { status: "running", input: { command: "git push" }, time: { start: 1 } }),
    ] },
  ]
}

test("a call an interruption left without a result reaches the model as of unknown outcome, retried only if safe; stored parts stay as they were", async () => {
  const plugin = await resumePlugin({ directory: "/project", client: {} }, {})
  const stored = interrupted()
  const output = { messages: [...stored] }
  await plugin["experimental.chat.messages.transform"]({}, output)
  assert.deepEqual(stored, interrupted(), "the runtime's stored messages are not changed")
  const results = Object.fromEntries(transcript.modelMessages(output.messages, model).filter((message) => message.role === "tool").map((message) => [message.tool_call_id, message.content]))
  assert.equal(results.call_done, "contents")
  assert.equal(results.call_failed, "No matches", "a call that failed on its own keeps its error")
  for (const id of ["call_partial", "call_aborted", "call_crashed"]) {
    assert.match(results[id], /interrupted before it reported a result, so its outcome is unknown/, id)
    assert.match(results[id], /Retry it only if it is read-only or idempotent; otherwise first check the state it would have changed/, id)
  }
  assert.match(results.call_partial, /^Uploading 3 of 9\n\n\[NurelCode\] /, "partial output comes first, then the note")
  // The runtime's own summary input names each call's error; it reads the same.
  assert.deepEqual(output.messages[1].parts.filter((part) => part.state.status === "error").map((part) => part.state.error.startsWith("[NurelCode]")), [false, true, true, true])
  // The same history is changed the same way each time, so the cached prefix holds.
  const again = { messages: interrupted() }
  await plugin["experimental.chat.messages.transform"]({}, again)
  assert.deepEqual(again.messages, output.messages)
  const untouched = { messages: interrupted().map((message) => ({ ...message, parts: message.parts.filter((part) => !["call_partial", "call_aborted", "call_crashed"].includes(part.callID)) })) }
  const before = structuredClone(untouched.messages)
  await plugin["experimental.chat.messages.transform"]({}, untouched)
  assert.deepEqual(untouched.messages, before, "a history with no interrupted call is sent as it was")
})

// The runtime test of recovered crash history (test/compaction-tail-runtime.test.js) at unit level: the
// rewritten history is what the summary frames capture, for the normal turn and for the summary's head,
// so the summary still extends the exact completed prefix. The wire is the runtime's rendering of it.
test("a crash-recovered history, its unfinished tool rewritten, still compacts on the exact completed prefix", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-resume-frames-"))
  removeLast(t, directory)
  await (await cacheLayoutStore(directory)).admit("ses_crash", undefined, 0)
  const head = [
    { info: { id: "msg_first", role: "user", sessionID: "ses_crash", model: { providerID: "lan", modelID: "fixture" } },
      parts: [{ id: "prt_first", sessionID: "ses_crash", messageID: "msg_first", type: "text", text: "Deploy the site" }] },
    { info: { id: "msg_crashed", role: "assistant", sessionID: "ses_crash", providerID: "lan", modelID: "fixture" },
      parts: [{ id: "prt_crash", sessionID: "ses_crash", messageID: "msg_crashed", type: "tool", tool: "bash", callID: "call_crash", state: { status: "running", input: { command: "git push" }, time: { start: 1 } } }] },
  ]
  const recover = { info: { id: "msg_recover", role: "user", sessionID: "ses_crash", model: { providerID: "lan", modelID: "fixture" } },
    parts: [{ id: "prt_recover", sessionID: "ses_crash", messageID: "msg_recover", type: "text", text: "Recover and continue" }] }
  const summarizing = { id: "msg_summary", role: "assistant", agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true, sessionID: "ses_crash",
    parentID: "msg_marker", providerID: "lan", modelID: "fixture", path: { cwd: "/fixture" }, time: { created: 2 } }
  const frames = summaryFrames({ directory: "/fixture", client: { session: {
    messages: async () => ({ data: [{ info: summarizing, parts: [] }] }),
    message: async ({ path: { messageID } }) => ({ data: messageID === "msg_marker" ? { info: { id: "msg_marker", sessionID: "ses_crash", role: "user" }, parts: [{ type: "compaction", auto: false }] } : undefined }),
  } } }, directory)
  t.after(() => frames.dispose())
  const plugin = await resumePlugin({ directory: "/fixture", client: {} }, {})
  const model = { id: "fixture", providerID: "lan", api: { id: "wire-fixture", npm: "@ai-sdk/openai-compatible" }, capabilities: { interleaved: false } }
  // Each request's history as the runtime hands it to the hooks: NurelCode's rewrite runs ahead of the frames' capture.
  const frame = async (messages, agent, message) => {
    const output = { messages: structuredClone(messages) }
    await plugin["experimental.chat.messages.transform"]({}, output)
    frames.history(output.messages)
    const headers = { "x-nurel-generation": "lan/fixture", "x-nurel-agent": agent, [CAPABILITIES.sessionHeader]: "ses_crash" }
    frames.headers({ sessionID: "ses_crash", agent, message: { id: message }, model }, headers)
    return headers["x-nurel-frame"]
  }
  const rewritten = { messages: structuredClone(head) }
  await plugin["experimental.chat.messages.transform"]({}, rewritten)
  const unknown = rewritten.messages[1].parts[0].state.error
  assert.match(unknown, /outcome is unknown/)
  const prefix = [{ role: "system", content: "Frozen system" }, { role: "user", content: "Deploy the site" },
    { role: "assistant", content: "", tool_calls: [{ id: "call_crash", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "git push" }) } }] },
    { role: "tool", tool_call_id: "call_crash", content: unknown }]
  const normal = await frames.prepare(await frame([...head, recover], "nurel", "msg_recover"), { model: "wire-fixture", messages: [...prefix, { role: "user", content: "Recover and continue" }] },
    { session: "ses_crash", reference: "lan/fixture" })
  assert.ok(normal.proof, "the completed normal turn proves its wire")
  const serialized = `[User]: Deploy the site\n\n[Assistant tool call]: bash(${JSON.stringify({ command: "git push" })})\n[Tool error]: ${unknown}`
  const instruction = `Create a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.\n\n${transcript.summaryTemplate}`
  const summary = await frames.prepare(await frame(head, transcript.summaryAgent, "msg_marker"),
    { model: "wire-fixture", messages: [{ role: "user", content: `Here is the conversation so far:\n\n<conversation>\n${serialized}\n</conversation>\n\n${instruction}` }] },
    { summary: true, session: "ses_crash", reference: "lan/fixture", prefix: { system: prefix.slice(0, 1), fields: {}, historyProof: normal.proof } })
  assert.deepEqual(summary.proven.slice(0, -1), prefix, "the summary replays the completed prefix byte for byte")
  assert.deepEqual(summary.proven.at(-1), { role: "user", content: instruction })
})

// A session's second summary: its head begins with the runtime's continue after the first, which every
// request before it showed as NurelCode's. Rendered from the runtime's words the conversation differed
// from those requests, so the summary went out uncached (test/team-broker-runtime.test.js saw it live).
test("a later summary, whose head begins with the runtime's continue, still continues the conversation as its requests showed it", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-resume-frames-"))
  removeLast(t, directory)
  await (await cacheLayoutStore(directory)).admit("ses_again", undefined, 0)
  const bound = (id, role, info, parts) => ({ info: { id, role, sessionID: "ses_again", ...info }, parts: parts.map((part, index) => ({ id: `prt_${id}_${index}`, sessionID: "ses_again", messageID: id, ...part })) })
  const summarized = { agent: transcript.summaryAgent, mode: transcript.summaryAgent, summary: true, providerID: "lan", modelID: "fixture", path: { cwd: "/fixture" } }
  const marker = bound("msg_marker", "user", {}, [{ type: "compaction", auto: true }])
  const first = bound("msg_summary", "assistant", { ...summarized, parentID: "msg_marker", finish: "stop", time: { created: 1, completed: 2 } }, [{ type: "text", text: "## Primary request and intent\n- Fix login" }])
  const tail = [
    bound("msg_continue", "user", { agent: "nurel", model: { providerID: "lan", modelID: "fixture" } }, [{ type: "text", text: transcript.continueText, synthetic: true }]),
    bound("msg_reply", "assistant", { providerID: "lan", modelID: "fixture" }, [{ type: "text", text: "Login is fixed." }]),
  ]
  const next = bound("msg_next", "user", { model: { providerID: "lan", modelID: "fixture" } }, [{ type: "text", text: "Now fix logout" }])
  const stored = { msg_marker: marker, msg_summary: first, msg_again: bound("msg_again", "user", {}, [{ type: "compaction", auto: true }]) }
  const frames = summaryFrames({ directory: "/fixture", client: { session: {
    messages: async () => ({ data: [{ info: { id: "msg_running", role: "assistant", sessionID: "ses_again", ...summarized, parentID: "msg_again", time: { created: 3 } }, parts: [] }] }),
    message: async ({ path: { messageID } }) => ({ data: stored[messageID] }),
  } } }, directory)
  t.after(() => frames.dispose())
  const plugin = await resumePlugin({ directory: "/fixture", client: {} }, {})
  const model = { id: "fixture", providerID: "lan", api: { id: "wire-fixture", npm: "@ai-sdk/openai-compatible" }, capabilities: { interleaved: false } }
  const frame = async (messages, agent, message, compacting) => {
    if (compacting) await plugin["experimental.session.compacting"]({ sessionID: "ses_again" }, {})
    const output = { messages: structuredClone(messages) }
    await plugin["experimental.chat.messages.transform"]({}, output)
    frames.history(output.messages)
    const headers = { "x-nurel-generation": "lan/fixture", "x-nurel-agent": agent, [CAPABILITIES.sessionHeader]: "ses_again" }
    frames.headers({ sessionID: "ses_again", agent, message: { id: message }, model }, headers)
    return { token: headers["x-nurel-frame"], messages: output.messages }
  }
  const turn = await frame([marker, first, ...tail, next], "nurel", "msg_next")
  const wire = [{ role: "system", content: "Frozen system" }, ...transcript.modelMessages(turn.messages, model)]
  assert.match(JSON.stringify(wire), /The conversation above was summarised to make room/, "the turn showed NurelCode's continue")
  const normal = await frames.prepare(turn.token, { model: "wire-fixture", messages: wire }, { session: "ses_again", reference: "lan/fixture" })
  assert.ok(normal.proof?.prior, "the completed normal turn proves its wire and the summary before it")
  const head = await frame(tail, transcript.summaryAgent, "msg_again", true)
  assert.equal(head.messages[0].parts[0].text, transcript.continueText, "the summary's head keeps the runtime's words")
  const instruction = `Here is the summary of the conversation before the <conversation> above:\n\n<prior-summary>\n## Primary request and intent\n- Fix login\n</prior-summary>\n\n${transcript.summaryTemplate}`
  const summary = await frames.prepare(head.token,
    { model: "wire-fixture", messages: [{ role: "user", content: `Here is the conversation so far:\n\n<conversation>\n[User]: ${transcript.continueText}\n\n[Assistant]: Login is fixed.\n</conversation>\n\n${instruction}` }] },
    { summary: true, session: "ses_again", reference: "lan/fixture", prefix: { system: wire.slice(0, 1), fields: {}, historyProof: normal.proof } })
  assert.deepEqual(summary.proven?.slice(0, -1), wire.slice(0, -1), "the summary replays the conversation as the turn before it sent it")
  assert.deepEqual(summary.proven.at(-1), { role: "user", content: instruction })
})

test("a grep the runtime failed on one huge matching line says why and what works instead, the same in every request; other errors stay", async () => {
  const plugin = await resumePlugin({ directory: "/project", client: {} }, {})
  const history = () => [interrupted()[0], { ...interrupted()[1], parts: [
    call("huge", "grep", { status: "error", input: { pattern: "render", path: "dist" }, error: "Ripgrep JSON record exceeded 65536 bytes", time: { start: 1, end: 2 } }),
    call("failed", "grep", { status: "error", input: { pattern: "x" }, error: "No matches", time: { start: 1, end: 2 } }),
  ] }]
  const stored = history()
  const output = { messages: [...stored] }
  await plugin["experimental.chat.messages.transform"]({}, output)
  assert.deepEqual(stored, history(), "the runtime's stored messages are not changed")
  const results = Object.fromEntries(transcript.modelMessages(output.messages, model).filter((message) => message.role === "tool").map((message) => [message.tool_call_id, message.content]))
  assert.match(results.call_huge, /^\[NurelCode\] grep failed: a matching line is over 64 KB .* include set to the files you mean .* read the file in ranges with offset and limit \(Ripgrep JSON record exceeded 65536 bytes\)$/)
  assert.equal(results.call_failed, "No matches")
  const again = { messages: history() }
  await plugin["experimental.chat.messages.transform"]({}, again)
  assert.deepEqual(again.messages, output.messages, "rewritten the same way each time, so the cached prefix holds")
  await plugin["experimental.chat.messages.transform"]({}, again)
  assert.deepEqual(again.messages, output.messages, "a rewritten history is not rewritten again")
})

// The runtime's continue after its own compaction offered to stop and ask; every agent reads NurelCode's.
test("after the runtime compacts a session by itself, each agent reads NurelCode's continue, the same in every request; a summary's head and the stored part keep the runtime's", async () => {
  const continued = (agent, text = transcript.continueText) => [
    { info: { id: "msg_summary", role: "assistant", sessionID: `ses_${agent}`, summary: true }, parts: [{ id: "prt_summary", type: "text", text: "## Primary request and intent\n- Fix login" }] },
    { info: { id: "msg_continue", role: "user", sessionID: `ses_${agent}`, agent }, parts: [{ id: "prt_continue", type: "text", text, synthetic: true }] },
  ]
  const read = async (options, agent, text) => {
    const plugin = await resumePlugin({ directory: "/project", client: {} }, options)
    const stored = continued(agent, text)
    const output = { messages: [...stored] }
    await plugin["experimental.chat.messages.transform"]({}, output)
    assert.deepEqual(stored, continued(agent, text), "the runtime's stored messages are not changed")
    const again = { messages: continued(agent, text) }
    await plugin["experimental.chat.messages.transform"]({}, again)
    assert.deepEqual(again.messages, output.messages, "rewritten the same way each time, so the cached prefix holds")
    return output.messages[1].parts[0].text
  }
  const team = { team: true, workspace: tmpdir(), coordinator: "nurel", chatAgents: ["helper"] }
  const main = await read(team, "nurel")
  assert.match(main, /^\[NurelCode\] The conversation above was summarised to make room\. Re-read any file before you edit it/)
  assert.match(main, /Check workflow_task_status and workflow_goal_status for where the work stands\. Then continue the work from where it stopped/)
  assert.doesNotMatch(main, /ask for clarification/)
  assert.match(await read(team, "helper"), /Check workflow_goal_status for where/, "a chat agent has the goal's status tool")
  assert.doesNotMatch(await read({ coordinator: "nurel" }, "nurel"), /workflow_task_status/, "a main without a team has no task status")
  assert.doesNotMatch(await read(team, "nurel-writer"), /Check workflow_/, "a coder has neither status tool")
  // The overflow note the runtime puts before its continue stays.
  const overflow = `The previous request exceeded the provider's size limit due to large media attachments. The conversation was compacted and media files were removed from context. If the user was asking about attached images or files, explain that the attachments were too large to process and suggest they try again with smaller or fewer files.\n${transcript.continueText}`
  assert.match(await read(team, "nurel"), /^\[NurelCode\]/)
  assert.match(await read(team, "nurel", overflow), /^The previous request exceeded[\s\S]*smaller or fewer files\.\n\[NurelCode\] The conversation above was summarised/)
  // The summary's own head keeps the runtime's words, which its anchor block leaves out of the user's messages.
  const plugin = await resumePlugin({ directory: "/project", client: {} }, team)
  await plugin["experimental.session.compacting"]({ sessionID: "ses_nurel" }, { context: [] })
  const head = { messages: continued("nurel") }
  await plugin["experimental.chat.messages.transform"]({}, head)
  assert.equal(head.messages[1].parts[0].text, transcript.continueText)
  const next = { messages: continued("nurel") }
  await plugin["experimental.chat.messages.transform"]({}, next)
  assert.match(next.messages[1].parts[0].text, /^\[NurelCode\]/, "the request after the summary reads NurelCode's")
})

test("a launch runs it before the plugins that capture a request's history, in main's Instance and its coders'", () => {
  const order = buildConfig(teamRegistry(), "/tmp/registry.json", "/tmp/project").plugin.map(([url]) => path.basename(new URL(url).pathname))
  assert.ok(order.includes("resume-plugin.js"))
  for (const later of ["team-plugin.js", "generation-plugin.js"]) assert.ok(order.indexOf("resume-plugin.js") < order.indexOf(later), later)
})

// A session whose newest stored message ended `ago` milliseconds before now, and a client that lists it.
const history = (sessionID, ago) => [{ info: { id: "msg_old", role: "assistant", sessionID, time: { created: Date.now() - ago - 1000, completed: Date.now() - ago } }, parts: [] }]
const client = (messages) => ({ session: { messages: async () => ({ data: messages, response: { headers: new Headers() } }) } })
const HOUR = 3600000

test("main's next message more than an hour after the session's last one ends with the current time, appended so the prefix stays cached", async () => {
  const send = async (messages, { agent = "nurel", parts = [{ type: "text", text: "Next step?" }] } = {}) => {
    const plugin = await resumePlugin({ directory: "/project", client: client(messages) }, { coordinator: "nurel", chatAgents: ["helper"] })
    const output = { message: { id: "msg_new", role: "user", sessionID: "ses_main", agent }, parts: [...parts] }
    await plugin["chat.message"]({ sessionID: "ses_main", agent, model: { providerID: "lan", modelID: "glm" } }, output)
    return output.parts.slice(parts.length)
  }
  const [note, ...more] = await send(history("ses_main", 3 * HOUR))
  assert.deepEqual(more, [])
  assert.match(note.text, /^\[NurelCode\] Current time: \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\), 3 h 0 min after this session's last message\. Files may have changed since: re-read a file before you edit it\.$/)
  assert.equal(note.synthetic, true, "a note of NurelCode's, apart from the user's words")
  assert.match((await send(history("ses_helper", 3 * 24 * HOUR), { agent: "helper" }))[0].text, /, 3 days after this session's last message\. Files may have changed/, "a chat agent's session too")
  assert.deepEqual(await send(history("ses_main", HOUR / 2)), [], "half an hour is no long gap")
  assert.deepEqual(await send([]), [], "a new session has no gap")
  assert.deepEqual(await send(history("ses_main", 3 * HOUR), { agent: "code-review" }), [], "not another agent's session")
  assert.deepEqual(await send(history("ses_main", 3 * HOUR), { parts: [{ type: "compaction", auto: false }] }), [], "a compaction marker stays as the runtime makes it")
  // The message being created, should the runtime list it already, is not the session's last one.
  assert.equal((await send([...history("ses_main", 3 * HOUR), { info: { id: "msg_new", role: "user", sessionID: "ses_main", time: { created: Date.now() } }, parts: [] }])).length, 1)
})

test("a coder's next input more than an hour after its session's last message carries the current time among its admission notes", async (t) => {
  const setup = await team(t)
  const admit = async (messages, id) => {
    await resumePlugin({ directory: setup.task.worktree, client: client(messages) }, { team: true, workspace: setup.workspace, coordinator: "nurel" })
    const notes = await Promise.all(admissionHooks(setup.store.workspace).map((callback) => callback(setup.coder, { id, kind: "mail" }, { signal: AbortSignal.timeout(5000) })))
    return notes.filter(Boolean)
  }
  const [note] = await admit(history("ses_coder", 2 * HOUR), "adm_late")
  assert.match(note, /^\[NurelCode\] Current time: .*, 2 h 0 min after this session's last message\. Files may have changed since: re-read a file before you edit it\.$/)
  assert.deepEqual(await admit(history("ses_coder", HOUR / 4), "adm_soon"), [])
  assert.deepEqual(await admit([], "adm_first"), [], "a new session, such as a reviewer's, has no gap")
})
