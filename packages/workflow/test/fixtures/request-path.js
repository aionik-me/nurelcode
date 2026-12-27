import { createHash } from "node:crypto"
import { userEnvironment } from "../../src/cache-layout.js"
import { cacheLayoutStore } from "../../src/cache-layout-store.js"
import { generationFetch } from "../../src/generation-runtime.js"
import { prefixState } from "../../src/prefix-trace.js"
import { summaryFrames } from "../../src/summary-frames.js"
import { summaryPrefixStore } from "../../src/summary-prefix-store.js"
import { CAPABILITIES, transcript } from "../../src/engine/index.js"

// A main session's model requests as the runtime builds and NurelCode handles them, deterministic and
// of realistic size: a long system prompt with the runtime's environment, skills and instruction
// sections, 44 tools (the runtime's 10 and 34 shaped like NurelCode's), and conversations of
// multi-step turns with reasoning, tool calls and long results, optionally with images as data URLs.
// The request-path parity test and its benchmark (test/benchmark-request-path.js) share it.

export const model = { id: "fixture", providerID: "lan", api: { id: "wire-fixture", npm: "@ai-sdk/openai-compatible" }, capabilities: { interleaved: false } }
export const instance = { directory: "/fixture", worktree: "/fixture" }

const WORDS = ("the a to of and in is it for that on with as this be by are from at or an not which file test run tool call task review "
  + "commit branch merge build module function value result error request session model server prompt cache token output input "
  + "path folder project workspace agent coder reviewer main council lane slot image render screenshot summary history message "
  + "reasoning step change line patch diff check verify config registry plugin runtime record state lock store queue lease read "
  + "write edit grep glob bash fix update remove keep send answer wait start stop retry limit budget deadline").split(" ")
const RUNTIME = [["bash", 4000], ["edit", 1600], ["glob", 700], ["grep", 900], ["read", 1300], ["skill", 600], ["task", 2400], ["todowrite", 1800], ["webfetch", 800], ["write", 700]]
const NUREL = ["agent_cancel", "agent_propose", "agent_result", "agent_start", "agents_status", "commit_main", "git_init", "goal_plan", "goal_record",
  "goal_status", "image_find", "image_view", "inbox", "lesson_propose", "lessons", "message", "plan_complete", "plan_revise", "plan_set", "plan_status",
  "reward", "task_budget", "task_cancel", "task_integrate", "task_resume", "task_review", "task_start", "task_status", "task_stop", "task_tier",
  "team_propose", "team_stats", "transfer", "transfer_status"].map((name) => `workflow_${name}`)

/** Words from a seeded generator: `size` characters, ending at the next word's end. */
export function prose(seed, size) {
  const next = random(seed)
  const text = Array.from({ length: Math.ceil(size / 3) + 1 }, (_, index) => `${WORDS[Math.floor(next() * WORDS.length)]}${index % 17 === 16 ? "." : ""}`).join(" ")
  const end = text.indexOf(" ", size)
  return end < 0 ? text : text.slice(0, end)
}

/** The tools a request offers, as fresh objects each call, the way each request body parses them. */
export function requestTools() {
  return [...RUNTIME.map(([name, size]) => tool(name, size)), ...NUREL.map((name, index) => tool(name, 200 + (index * 89) % 900))]
}

function tool(name, size) {
  const next = random(`tool:${name}`)
  const count = 2 + Math.floor(next() * 6)
  const properties = Object.fromEntries(Array.from({ length: count }, (_, index) => [`${name.split("_").at(-1)}_${index}`, index % 3 === 2
    ? { type: "string", enum: ["low", "normal", "high", "urgent"].slice(0, 2 + index % 3), description: prose(`${name}:${index}`, 35) }
    : index % 3 === 1 ? { type: "number", description: prose(`${name}:${index}`, 25) } : { type: "string", description: prose(`${name}:${index}`, 50) }]))
  return { type: "function", function: { name, description: prose(`description:${name}`, size),
    parameters: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties, required: Object.keys(properties).slice(0, 2), additionalProperties: false } } }
}

/** The system prompt as the runtime joins it: the agent prompt, its environment, the skills list and an instruction file. */
export function requestSystem({ prompt = prose("agent prompt", 14000), instructions = "Keep changes small and run the focused tests." } = {}) {
  return [prompt,
    "You are powered by the model named fixture. The exact model ID is lan/fixture.",
    "Here is some useful information about the environment you are running in:",
    "<env>", `  Working directory: ${instance.directory}`, `  Workspace root folder: ${instance.worktree}`, "  Is directory a git repo: yes",
    "  Platform: darwin", "  Today's date: Sat Oct 24 2026", "</env>",
    "Skills provide specialized instructions and workflows for specific tasks.", prose("skills", 1500),
    "Instructions from: /fixture/AGENTS.md", instructions, prose("agents file", 3000)].join("\n")
}

/**
 * A session's history as the runtime hands it to the messages hooks: `turns` completed turns, each a
 * user message and a reply in three steps (reasoning, tool calls with results, an answer), then the
 * user message the request answers. With `images`, some turns carry a pasted screenshot and a read of
 * a render, as data URLs. The same session and turn always give the same messages, so each request
 * extends the one before.
 */
export function conversation(session, turns, { images = false, imageBytes = 48 * 1024 } = {}) {
  return [...Array.from({ length: turns }, (_, turn) => [user(session, turn, images, imageBytes), ...reply(session, turn, images, imageBytes)]).flat(),
    user(session, turns, images, imageBytes)]
}

function user(session, turn, images, imageBytes) {
  const id = `msg_u${String(turn).padStart(4, "0")}`
  const part = (suffix, value) => ({ id: `prt_${id.slice(4)}_${suffix}`, sessionID: session, messageID: id, ...value })
  return { info: { id, role: "user", sessionID: session, agent: "nurel", model: { providerID: model.providerID, modelID: model.id }, time: { created: 1_000_000 + turn * 1000 } },
    parts: [part("text", { type: "text", text: prose(`${session}:user:${turn}`, 80 + (turn * 211) % 520) }),
      ...images && turn % 4 === 1 ? [part("image", { type: "file", mime: "image/png", filename: `screenshot-${turn}.png`, url: dataURL(`${session}:paste:${turn}`, imageBytes) })] : []] }
}

function reply(session, turn, images, imageBytes) {
  const tools = ["read", "grep", "bash", "edit"]
  return [0, 1, 2].map((step) => {
    const id = `msg_a${String(turn).padStart(4, "0")}${step}`
    const part = (suffix, value) => ({ id: `prt_${id.slice(4)}_${suffix}`, sessionID: session, messageID: id, ...value })
    const call = (index) => {
      const name = tools[(turn + step + index) % tools.length]
      const long = (turn + index) % 3 === 0
      const attached = images && name === "read" && turn % 4 === 3
      return part(`tool${index}`, { type: "tool", tool: name, callID: `call_${turn}_${step}_${index}`, state: { status: "completed",
        input: name === "bash" ? { command: `npm test -- ${prose(`${session}:cmd:${turn}:${step}`, 30)}`, description: "Run the focused tests" }
          : name === "edit" ? { filePath: `src/module-${turn}.js`, oldString: prose(`${session}:old:${turn}`, 160), newString: prose(`${session}:new:${turn}`, 180) }
            : { filePath: attached ? `renders/view-${turn}.png` : `src/module-${turn % 7}.js`, ...name === "grep" ? { pattern: "export function" } : {} },
        output: attached ? "Image read successfully" : prose(`${session}:out:${turn}:${step}:${index}`, long ? 9000 : 400 + (turn * 37) % 900),
        title: `${name} ${turn}`, metadata: { truncated: false }, time: { start: 2_000_000 + turn * 1000, end: 2_000_500 + turn * 1000 },
        ...attached ? { attachments: [{ id: `prt_${id.slice(4)}_render`, sessionID: session, messageID: id, type: "file", mime: "image/png",
          filename: `view-${turn}.png`, url: dataURL(`${session}:render:${turn}`, imageBytes) }] } : {} } })
    }
    const answer = step === 2
    return { info: { id, role: "assistant", sessionID: session, parentID: `msg_u${String(turn).padStart(4, "0")}`, agent: "nurel", mode: "nurel",
      providerID: model.providerID, modelID: model.id, path: { cwd: instance.directory, root: instance.worktree }, finish: answer ? "stop" : "tool-calls",
      time: { created: 1_000_100 + turn * 1000 + step, completed: 1_000_200 + turn * 1000 + step },
      tokens: { input: 20000 + turn * 900, output: 300, reasoning: 120, cache: { read: 18000 + turn * 900, write: 0 } }, cost: 0 },
    parts: [part("start", { type: "step-start" }), part("reasoning", { type: "reasoning", text: prose(`${session}:think:${turn}:${step}`, 300 + (turn * 131 + step * 59) % 1200) }),
      ...answer ? [part("text", { type: "text", text: prose(`${session}:answer:${turn}`, 200 + (turn * 71) % 600) })]
        : [call(0), ...(turn + step) % 2 ? [call(1)] : []],
      part("finish", { type: "step-finish", reason: answer ? "stop" : "tool-calls" })] }
  })
}

function dataURL(seed, bytes) {
  const block = createHash("sha256").update(seed).digest()
  return `data:image/png;base64,${Buffer.concat(Array.from({ length: Math.ceil(bytes / block.length) }, () => block)).subarray(0, bytes).toString("base64")}`
}

/**
 * The body the runtime sends for `messages`, after the cache layout's fetch moved the environment
 * block of a session admitted with `block` into its first user message (src/cache-layout-plugin.js).
 */
export function requestBody(messages, { system = requestSystem(), tools = requestTools(), block } = {}) {
  const body = { model: model.api.id, max_tokens: 32000, temperature: 0.6, messages: [{ role: "system", content: system }, ...transcript.modelMessages(messages, model)],
    tools, tool_choice: "auto", stream: true, stream_options: { include_usage: true } }
  return block ? userEnvironment(body, instance, block) : body
}

/** The environment block the cache layout freezes for a session. */
export const environmentBlock = (system = requestSystem()) => system.slice(system.indexOf("You are powered by"), system.indexOf("</env>") + "</env>".length)

/**
 * The runtime's own summary request for `head` (serialized compaction): its system prompt and the
 * conversation it serialized, then its instruction, the way the runtime writes them.
 */
export function summaryBody(head, { system = requestSystem(), block } = {}) {
  const serialized = head.map((message) => {
    if (message.info.role === "user") return [
      `[User]: ${message.parts.filter((part) => part.type === "text").map((part) => part.text).join("\n")}`,
      ...message.parts.filter((part) => part.type === "file").map((part) => `[Attached ${part.mime}: ${part.filename}]`),
    ].join("\n")
    return message.parts.flatMap((part) => {
      if (part.type === "text") return [`[Assistant]: ${part.text}`]
      if (part.type === "reasoning") return [`[Assistant reasoning]: ${part.text}`]
      if (part.type !== "tool") return []
      const output = [part.state.output, ...(part.state.attachments ?? []).map((file) => `[Attached ${file.mime}: ${file.filename}]`)].join("\n")
      return [`[Assistant tool call]: ${part.tool}(${JSON.stringify(part.state.input)})`, `[Tool result]: ${output.length <= 2000 ? output : `${output.slice(0, 2000)}\n[truncated]`}`]
    }).join("\n")
  }).join("\n\n")
  const instruction = `Create a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.\n\n${transcript.summaryTemplate}`
  const body = { model: model.api.id, messages: [{ role: "system", content: system },
    { role: "user", content: `Here is the conversation so far:\n\n<conversation>\n${serialized}\n</conversation>\n\n${instruction}` }], stream: true }
  return block ? userEnvironment(body, instance, block) : body
}

/**
 * NurelCode's request path for one Instance, from the messages hooks to the provider: the summary
 * frames capture each history (and its late rewrite), the generation fetch stabilizes, proves and
 * traces each request into `directory`, and a provider answers with llama.cpp's counts. `send`
 * returns the wire the provider received; `rewrite` stands for a later plugin's messages hook,
 * which replaces entries of the array after the frames' first capture.
 */
export async function requestPath(directory, { vision = false } = {}) {
  const summary = { info: undefined, marker: undefined }
  const frames = summaryFrames({ ...instance, client: { session: {
    messages: async () => ({ data: summary.info ? [{ info: summary.info, parts: [] }] : [] }),
    message: async (options) => ({ data: options.path.messageID === summary.marker?.info.id ? summary.marker : undefined }),
  } } }, directory)
  const store = summaryPrefixStore(directory)
  const prefixes = prefixState(directory)
  const layouts = await cacheLayoutStore(directory)
  const wires = []
  const url = "http://fixture.invalid/v1/chat/completions"
  const fetcher = generationFetch(async (_url, init) => {
    wires.push(init.body)
    const prompt = Math.ceil(init.body.length / 3.5)
    return new Response([{ choices: [{ index: 0, delta: { reasoning_content: "Checking the change." } }] },
      { choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }], usage: { prompt_tokens: prompt, completion_tokens: 5 },
        timings: { prompt_n: 900, cache_n: prompt - 900, predicted_n: 5, prompt_ms: 450 } }].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } })
  }, { [`${model.providerID}/${model.id}`]: { repetitionGuard: false, context: 524288, ...vision ? { vision: true } : {} } }, {
    prefixStore: store, prefixState: prefixes,
    prepareFrame: (token, body, context) => frames.prepare(token, body, context), currentFrame: frames.current, forgetFrame: frames.forget,
  })
  return {
    frames, store, prefixes, layouts, wires, summary,
    key: (session) => JSON.stringify([url, model.api.id, undefined, session]),
    async send({ session, history, rewrite, agent = "nurel", messageID = history.at(-1).info.id, body }) {
      frames.history(history)
      rewrite?.(history)
      const headers = { "x-nurel-generation": `${model.providerID}/${model.id}`, "x-nurel-agent": agent, [CAPABILITIES.sessionHeader]: session }
      frames.headers({ sessionID: session, agent, message: { id: messageID }, model }, headers)
      const response = await fetcher(url, { method: "POST", headers, body: JSON.stringify(body) })
      await response.text()
      return response
    },
    dispose: () => frames.dispose(),
  }
}

// mulberry32, seeded from the seed's hash.
function random(seed) {
  const state = { value: createHash("sha256").update(String(seed)).digest().readUInt32LE(0) }
  return () => {
    state.value = (state.value + 0x6d2b79f5) | 0
    const first = Math.imul(state.value ^ (state.value >>> 15), 1 | state.value)
    const second = (first + Math.imul(first ^ (first >>> 7), 61 | first)) ^ first
    return ((second ^ (second >>> 14)) >>> 0) / 4294967296
  }
}
