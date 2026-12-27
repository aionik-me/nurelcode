import { test } from "node:test"
import assert from "node:assert/strict"
import { anchorBlock } from "../src/compaction-anchor.js"
import { generationFetch } from "../src/generation-runtime.js"
import { transcript } from "../src/engine/index.js"

const task = "task-0123456789abcdef0123456789abcdef"
const environment = "You are powered by the model named m. The exact model ID is m.\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: /work/app\n  Workspace root folder: /work/app\n  Is directory a git repo: yes\n  Platform: darwin\n  Today's date: Tue Oct 20 2026\n</env>"

// A structured summary request: system, history, then the runtime's summary instruction.
const structured = () => ({ stream: true, messages: [
  { role: "system", content: "You are nurel. Commit deadbee1 is in the system prompt and is not history." },
  { role: "user", content: `${environment}\n\nFix the login bug in src/auth/login.js and keep the API stable.` },
  { role: "assistant", content: "I will start a task.", tool_calls: [{ id: "c1", type: "function", function: { name: "workflow_task_start", arguments: JSON.stringify({ title: "Fix login", paths: ["src/auth/**"] }) } }] },
  { role: "tool", tool_call_id: "c1", content: `Started ${task} in /work/app/.nurel/worktrees/${task}` },
  { role: "user", content: [{ type: "text", text: "[Team] Automatic team notice: task stopped" }, { type: "text", text: "[Goal ledger snapshot G1]" }] },
  { role: "assistant", content: "", tool_calls: [{ id: "c2", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "npm test -- test/login.test.js" }) } }] },
  { role: "tool", tool_call_id: "c2", content: "✔ accepts a valid user (3ms)\n✖ rejects SQL injection (12ms)\nnot ok 2 - expires sessions\n  TypeError: Cannot read properties of undefined (reading 'id')\n    at login (src/auth/login.js:14:9)\nSee https://example.test/docs/errors.html for details" },
  { role: "user", content: [{ type: "text", text: "Please also check test/session.test.js, then commit.\n<system-reminder>\nYour instructions changed.\n</system-reminder>" }, { type: "text", text: "[Goal ledger snapshot G1 r3]" }] },
  { role: "assistant", content: "Committed 4f2a9c1e on the task branch." },
  { role: "user", content: transcript.continueText },
  { role: "user", content: transcript.summaryPrompt },
] })

test("the anchor block copies commits, tasks, paths, failing tests, errors and the user's words verbatim, newest first", () => {
  const block = anchorBlock(structured())
  assert.equal(block, [
    "[NurelCode anchors: copied verbatim from the history this summary replaces, newest first; no model wrote them]",
    "Commits: 4f2a9c1e",
    `Tasks: ${task}`,
    `Paths: test/session.test.js, test/login.test.js, src/auth/login.js`,
    "Failing tests (seen earlier, may already be fixed):\n- rejects SQL injection\n- expires sessions",
    "Errors (seen earlier, may already be fixed):\n- TypeError: Cannot read properties of undefined (reading 'id')",
    "User messages:\n- Please also check test/session.test.js, then commit.\n- Fix the login bug in src/auth/login.js and keep the API stable.",
  ].join("\n"))
  assert.ok(!block.includes("deadbee1"), "system text is not history")
  assert.ok(!block.includes("[Team]") && !block.includes("Goal ledger") && !block.includes("system-reminder"), "NurelCode's own additions are not the user's words")
  assert.ok(!block.includes("example.test"), "URLs are not paths")
  assert.equal(anchorBlock(structured()), block, "the same history always gives the same bytes")
})

test("the anchor block keeps the image library's reference lines, one per image, the user's first, then newest first, so a summary still names and reopens them", () => {
  const plane = (caption) => `[IMG-3f2a · read renders/plane.png · ${caption} · 1600×1100]`
  const pasted = "[IMG-9c01 · pasted · A login form with an error banner (captioned by lan/glm) · 1280×800]"
  const body = { messages: [
    { role: "user", content: [{ type: "text", text: "Fix the banner" }, { type: "text", text: `The user's image is kept in the project's image library: ${pasted}` }] },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: "renders/plane.png" }) } }] },
    { role: "tool", tool_call_id: "c1", content: `Image read successfully\n${plane("caption pending")}` },
    { role: "assistant", content: "", tool_calls: [{ id: "c2", type: "function", function: { name: "read", arguments: JSON.stringify({ filePath: "renders/plane.png" }) } }] },
    { role: "tool", tool_call_id: "c2", content: `This image is unchanged since your earlier read.\n${plane("A red biplane (captioned by lan/glm)")}` },
    { role: "user", content: transcript.summaryPrompt },
  ] }
  const block = anchorBlock(body)
  assert.match(block, new RegExp(`Paths: [^\\n]*\\nImages \\(workflow_image_view reopens one by its id\\):\\n- \\[IMG-9c01 · pasted[^\\n]*\\n- \\[IMG-3f2a · read renders/plane\\.png · A red biplane \\(captioned by lan/glm\\) · 1600×1100\\]\\n`), "the user's images first")
  assert.equal(block.match(/IMG-3f2a/g).length, 1, "one line per image: its newest")
  const many = { messages: [body.messages[0], ...Array.from({ length: 20 }, (_, index) => ({ role: "tool", tool_call_id: `c${index}`, content: `[IMG-${(4096 + index).toString(16)} · render · caption pending · 10×10]` })),
    { role: "user", content: transcript.summaryPrompt }] }
  assert.equal(anchorBlock(many).match(/^- \[IMG-/gm).length, 12, "at most twelve")
  assert.match(anchorBlock(many), /^- \[IMG-9c01 · pasted/m, "the user's image outlasts newer renders")
})

test("the anchor block reads the serialized history and the prior summary of a newer runtime", () => {
  const conversation = [
    "[User]: Ship the lessons feature.\n[Goal ledger snapshot G2 r1 · now]\nGoal G2: lessons",
    "[Assistant]: Starting.\n[Assistant tool call]: bash({\"command\":\"git -C .nurel/worktrees/task-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa log -1\"})\n[Tool result]: commit 9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c\nFAILED tests/test_lessons.py::test_cap - AssertionError: 2531 > 2500",
    "[User]: [Bridge] a wake",
    "[User]: Now compact.\n[NurelCode] Current time: 2026-10-23 09:15 (UTC+04:00), 3 h 0 min after this session's last message.",
  ].join("\n\n")
  const body = { messages: [{ role: "user", content: `Here is the conversation so far:\n\n<conversation>\n${conversation}\n</conversation>\n\nHere is the summary of the conversation before the <conversation> above:\n\n<prior-summary>\nEarlier work merged 1a2b3c4d into main.\n</prior-summary>\n\nUpdate it.` }] }
  assert.equal(anchorBlock(body), [
    "[NurelCode anchors: copied verbatim from the history this summary replaces, newest first; no model wrote them]",
    "Commits: 9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c, 1a2b3c4d",
    "Tasks: task-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "Paths: .nurel/worktrees/task-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "Failing tests (seen earlier, may already be fixed):\n- tests/test_lessons.py::test_cap - AssertionError: 2531 > 2500",
    "Errors (seen earlier, may already be fixed):\n- FAILED tests/test_lessons.py::test_cap - AssertionError: 2531 > 2500",
    "User messages:\n- Now compact.\n- Ship the lessons feature.",
  ].join("\n"))
})

test("the anchor block lists the files the history's write, edit and patch calls changed since the last summary, newest first", () => {
  const call = (name, input) => `[Assistant tool call]: ${name}(${JSON.stringify(input)})`
  const conversation = [
    "[User]: Rename the export.",
    call("edit", { filePath: "src/export.js", oldString: "a", newString: "b" }), "[Tool result]: Edit applied successfully.",
    call("bash", { command: "cat src/ignored.js > src/other.js" }), "[Tool result]: ok",
    call("write", { filePath: "/work/app/test/export \"quoted\".test.js", content: "test()" }), "[Tool result]: Wrote file successfully.",
    call("apply_patch", { patchText: "*** Begin Patch\n*** Update File: src/csv.js\n@@\n-a\n+b\n*** Add File: docs/csv.md\n+# CSV\n*** End Patch" }), "[Tool result]: Success.",
    call("edit", { filePath: "src/export.js", oldString: "b", newString: "c" }), "[Tool error]: oldString not found",
  ].join("\n")
  const block = anchorBlock({ messages: [{ role: "user", content: `<conversation>\n${conversation}\n</conversation>\n\nSummarize.` }] })
  assert.match(block, /\nPaths: [^\n]*\nFiles edited since the last summary \(newest first, with the tool calls that edited each\):\n- src\/export\.js: edit ×2\n- src\/csv\.js: apply_patch\n- docs\/csv\.md: apply_patch\n- \/work\/app\/test\/export "quoted"\.test\.js: write\nFailing tests \(seen earlier, may already be fixed\):/)
  assert.ok(!block.includes("src/other.js:"), "a shell command is not an edit NurelCode can name")
  // The cache-reuse form's structured calls give the same list.
  const calls = anchorBlock({ messages: [{ role: "user", content: "Rename the export." },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "write", arguments: JSON.stringify({ filePath: "src/new.js", content: "x" }) } },
      { id: "c2", type: "function", function: { name: "edit", arguments: JSON.stringify({ filePath: "src/new.js", oldString: "x", newString: "y" }) } }] },
    { role: "tool", tool_call_id: "c1", content: "ok" }, { role: "tool", tool_call_id: "c2", content: "ok" }, { role: "user", content: transcript.summaryPrompt }] })
  assert.match(calls, /\nFiles edited since the last summary [^\n]*\n- src\/new\.js: edit, write\n/)
  assert.ok(!anchorBlock(structured()).includes("Files edited"), "a history without edits keeps the block as it was")
})

// The probe this fixes: "NEVER touch the billing module" was in the first summary's anchor block and
// gone from the second's, which read the first summary as the model's text.
test("the user's words outlive every compaction: a summary's block carries the earlier blocks' user messages, oldest first", () => {
  const serialized = (conversation, prior) => ({ messages: [{ role: "user", content: `Here is the conversation so far:\n\n<conversation>\n${conversation.join("\n\n")}\n</conversation>\n\n${
    prior ? `Here is the summary of the conversation before the <conversation> above:\n\n<prior-summary>\n${prior}\n</prior-summary>\n\n` : ""}Update it.` }] })
  // A summary as the guard stores it: the model's text, then the anchor block.
  const summary = (body) => `## Objective\n- Export invoices.\n\n${anchorBlock(body)}`
  const first = summary(serialized(["[User]: NEVER touch the billing module.\nFix the invoice export in src/export.js.", "[Assistant]: On it."]))
  assert.match(first, /User messages:\n- NEVER touch the billing module\.\n {2}Fix the invoice export in src\/export\.js\.$/)
  const second = summary(serialized(["[User]: Also add a CSV option.", "[Assistant]: Added in src/csv.js."], first))
  assert.match(second, /\nEarlier user messages \(carried from earlier summaries, oldest first\):\n- NEVER touch the billing module\.\n {2}Fix the invoice export in src\/export\.js\.\nUser messages:\n- Also add a CSV option\.$/)
  // The third summary goes in the cache-reuse form: the second summary is an assistant message of the history.
  const third = anchorBlock({ messages: [{ role: "system", content: "You are nurel." }, { role: "user", content: transcript.compactionQuestion }, { role: "assistant", content: second },
    { role: "user", content: "Now run the tests." }, { role: "assistant", content: "Passing." }, { role: "user", content: "NEVER touch the billing module.\nFix the invoice export in src/export.js." },
    { role: "user", content: transcript.summaryPrompt }] })
  assert.match(third, /\nEarlier user messages \(carried from earlier summaries, oldest first\):\n- NEVER touch the billing module\.\n {2}Fix the invoice export in src\/export\.js\.\n- Also add a CSV option\.\nUser messages:\n- Now run the tests\.$/,
    "carried oldest first, and a repeated message is listed once")
  assert.equal(third.match(/NEVER touch/g).length, 1)
  // Many compactions later the session's first words are still there, the carried list bounded.
  const later = Array.from({ length: 20 }, (_, n) => n).reduce((prior, n) => summary(serialized([`[User]: Step ${n}: ${"keep going ".repeat(20)}`, "[Assistant]: Done."], prior)), first)
  const carried = later.slice(later.indexOf("Earlier user messages"), later.indexOf("\nUser messages:")).split("\n- ").slice(1)
  assert.match(carried[0], /^NEVER touch the billing module\./, "the oldest standing instruction is pinned first")
  assert.ok(carried.length <= 8 && carried.join(", ").length <= 2000, `${carried.length} carried`)
  assert.match(later, /User messages:\n- Step 19: /)
  assert.ok(later.length < 12000)
})

test("the anchor block is bounded: counts, characters per item and the whole block", () => {
  const hex = (n) => (0x1000000 + n * 7919).toString(16).padStart(7, "a")
  const many = { messages: [
    ...Array.from({ length: 40 }, (_, n) => ({ role: "user", content: `Request ${n}: ${"please keep this wording exactly ".repeat(40)} ${hex(n)}a src/module${n}/file${n}.js` })),
    ...Array.from({ length: 40 }, (_, n) => ({ role: "tool", content: `not ok ${n} - test number ${n} ${"x".repeat(300)}\nError: failure ${n} ${"y".repeat(400)}` })),
    { role: "user", content: transcript.summaryPrompt },
  ] }
  const block = anchorBlock(many)
  assert.ok(block.length <= 9000, `the block is ${block.length} characters`)
  const section = (name) => block.split("\n").find((line) => line.startsWith(`${name}: `)).slice(name.length + 2).split(", ")
  assert.ok(section("Commits").length <= 12)
  assert.equal(section("Commits")[0], `${hex(39)}a`, "newest first")
  assert.ok(section("Paths").length <= 24)
  assert.equal(section("Paths")[0], "src/module39/file39.js")
  const user = block.slice(block.indexOf("User messages:\n"))
  assert.ok(user.split("\n- ").length - 1 <= 8)
  assert.match(user, /^User messages:\n- Request 39: /, "the newest message comes first")
  assert.ok(user.split("\n- ").slice(1).every((item) => item.length <= 800))
  const errors = block.slice(block.indexOf("Errors (seen earlier, may already be fixed):\n"), block.indexOf("User messages:")).split("\n- ").slice(1)
  assert.ok(errors.length <= 8 && errors.every((item) => item.trim().length <= 240))
  assert.match(errors[0], /^Error: failure 39 y+…/)
  assert.equal(anchorBlock({ messages: [{ role: "user", content: "Hello" }, { role: "user", content: transcript.summaryPrompt }] }), "[NurelCode anchors: copied verbatim from the history this summary replaces, newest first; no model wrote them]\nCommits: none\nTasks: none\nPaths: none\nFailing tests (seen earlier, may already be fixed):\nnone\nErrors (seen earlier, may already be fixed):\nnone\nUser messages:\n- Hello")
  assert.equal(anchorBlock({ messages: [{ role: "user", content: transcript.summaryPrompt }] }), "", "nothing to anchor, no block")
  assert.equal(anchorBlock({ stream: true }), "")
})

const event = (delta, finish = null, extra = {}) => `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 7, model: "m", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`
const done = "data: [DONE]\n\n"
const stream = (wire) => new Response(wire, { headers: { "content-type": "text/event-stream" } })
const summaryRequest = (body) => ({ method: "POST", headers: { "x-nurel-generation": "p/m", "x-nurel-agent": "compaction" }, body: JSON.stringify(body) })

test("a complete summary gets the anchor block as its last text, before the finish frame", async () => {
  const anchor = anchorBlock(structured())
  const usage = event({}, null, { choices: [], usage: { prompt_tokens: 100, completion_tokens: 30 } })
  const wire = `${event({ content: "The summary." })}${event({}, "stop")}${usage}${done}`
  const fetcher = generationFetch(async () => stream(wire), { "p/m": { repetitionGuard: false } })
  const text = await (await fetcher("http://fixture.invalid/v1/chat/completions", summaryRequest(structured()))).text()
  const added = event({ content: `\n\n${anchor}` })
  assert.equal(text, `${event({ content: "The summary." })}${added}${event({}, "stop")}${usage}${done}`)
  // A finish frame that carries the model's last text keeps it ahead of the anchor.
  const joined = `${event({ content: "The " })}${event({ content: "summary." }, "stop")}${done}`
  const after = await (await generationFetch(async () => stream(joined), { "p/m": { repetitionGuard: false } })("http://fixture.invalid/v1/chat/completions", summaryRequest(structured()))).text()
  assert.equal(after, `${event({ content: "The " })}${event({ content: "summary." }, "stop")}${added}${done}`)
  // A normal request is never anchored, and an empty or failed summary gets nothing to hide behind.
  const normal = await (await generationFetch(async () => stream(wire), { "p/m": { repetitionGuard: false } })("http://fixture.invalid/v1/chat/completions",
    { ...summaryRequest(structured()), headers: { "x-nurel-generation": "p/m", "x-nurel-agent": "nurel" } })).text()
  assert.equal(normal, wire)
  await assert.rejects((await generationFetch(async () => stream(`${event({}, "stop")}${done}`), { "p/m": { repetitionGuard: false } })("http://fixture.invalid/v1/chat/completions", summaryRequest(structured()))).text(), /no visible summary text/)
})
