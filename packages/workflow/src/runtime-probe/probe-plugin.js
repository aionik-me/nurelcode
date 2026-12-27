import { appendFileSync } from "node:fs"
import { setTimeout } from "node:timers/promises"
import { CAPABILITIES, EVENTS, EXPECTATIONS, VERSION_VARIABLE, captureStoredProbe, channelProbe, chunkWaitError, createCompactionProbe, createFailureProbe, createSessionProbe, createShapesProbe, freshRuntimeProfile, hooks, sendTimeouts, toolExecution, writePart, SUBAGENT_TOOL } from "../engine/index.js"
import { nativeEnvironment } from "../cache-layout.js"
import { GATEWAY_FAILED } from "../gateway-outage.js"
import { createSessionWatchProbe } from "./session-watch.js"

// The server plugin `nurelcode runtime verify` runs in a candidate runtime. A plugin module: it
// exports only its plugin. Every hook is built with hooks(), so what fires is the adapter's
// contract, and each one appends what it saw to the JSONL file options.trace.
// options.role "probe" (the default) registers every hook and the tool nurel_probe, and answers
// the provider options.provider with a scripted conversation: a nurel_probe call, a task call to
// the subagent options.child, then text (only text with options.textOnly). With options.delayMs it
// holds the first byte of the first conversation request that long; with options.queueMs each
// request first waits that long in a queue, as a team lane's does, behind sendTimeouts().
// Its init record names the profile the adapter chose in this runtime process, told by the
// launcher, and the one a fresh adapter chooses when it must ask the runtime itself.
// "stamp" only wraps that provider's fetch and adds options.stamp to the stamp header.
// "boundary" records which teardown the runtime itself delivers: its dispose hook, or the
// disposed event.
// "capture" answers the provider options.provider with text alone and records each conversation
// request's system prompt and tools: what NurelCode's main is told and offered.
// "refuse" refuses every turn from its userMessage hook with options.message: through hooks() as
// any NurelCode plugin, or with options.raw as the runtime's bare hook, to see what the runtime
// itself reports of it.
export default async function probePlugin(input, options) {
  // The pinned runtime does not join event-hook promises during shutdown. Persist
  // evidence at the point it is observed, including after actual watcher disposal.
  const record = (entry) => appendFileSync(options.trace, `${JSON.stringify({ directory: input.directory, ...entry, role: options.role ?? "probe", at: Date.now() })}\n`)
  if (options.role === "channel") return channelProbe(input, record, options)
  if (options.role === "stamp") return hooks({
    configure: async (config) => {
      const provider = config.provider[options.provider]
      const previous = provider.options.fetch
      provider.options.fetch = async (url, init = {}) => {
        const headers = new Headers(init.headers)
        headers.set(STAMP_HEADER, [headers.get(STAMP_HEADER), options.stamp].filter(Boolean).join(","))
        return previous(url, { ...init, headers })
      }
    },
  })
  if (options.role === "boundary") return hooks({
    directory: input.directory,
    onDispose: async () => record({ type: "boundary", via: "hook" }),
    onEvent: async ({ event }) => {
      if (event?.type === EVENTS.disposed) await record({ type: "boundary", via: "event", directory: event.properties?.directory })
    },
  }, { ...CAPABILITIES, disposeHook: true, disposedEvent: false })
  // Listed first, so every other plugin's fetch wraps it: it sees each request as the server would.
  if (options.role === "capture") return hooks({
    configure: async (config) => {
      config.provider[options.provider].options.fetch = async (_url, init) => {
        const body = JSON.parse(init.body)
        if (!body.tools?.length) return stream({ content: "Probe title" })
        await record({ type: "prompt", tools: body.tools.map((tool) => tool.function?.name),
          system: (body.messages ?? []).filter((message) => message.role === "system")
            .map((message) => typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("")).join("\n") })
        return stream({ content: "Probe finished" })
      }
    },
  })
  if (options.role === "refuse") return hooks({
    client: input.client,
    userMessage: async () => { throw new Error(options.message) },
  }, options.raw ? { ...CAPABILITIES, hookErrors: "stderr" } : CAPABILITIES)
  await record({ type: "init", pid: process.pid, parentPID: process.ppid, directory: input.directory, worktree: input.worktree, input: Object.keys(input),
    told: { profile: CAPABILITIES.profile, version: CAPABILITIES.version }, asked: await askedProfile() })
  const watcher = createSessionWatchProbe(input, record)
  const failures = createFailureProbe(input, record)
  const sessions = createSessionProbe(input, record)
  const compaction = createCompactionProbe(input, record, { directory: options.compactionDirectory })
  const shapes = options.shapes ? createShapesProbe(input, record) : undefined
  const delayed = { done: false }
  const seen = (hook, act) => async (hookInput, output) => {
    await record({ type: "hook", hook, input: Object.keys(hookInput ?? {}), output: Object.keys(output ?? {}) })
    return act?.(hookInput, output)
  }
  return hooks({
    directory: input.directory,
    configure: seen("configure", async (config) => {
      if (options.compaction) compaction.configure(config)
      const provider = config.provider[options.provider]
      const reply = async (url, init) => await compaction.respond(url, init) ?? await sessions.respond(url, init) ?? await failures.respond(url, init) ?? answer(url, init, options, record, delayed)
      if (!options.queueMs) provider.options.fetch = reply
      else {
        const send = sendTimeouts(provider.options)(reply)
        provider.options.fetch = async (url, init) => { await setTimeout(options.queueMs); return send(url, init) }
      }
    }),
    tools: {
      [EXPECTATIONS.compaction.seedTool]: { description: "NurelCode compaction probe seed: complete one bounded tool step.", args: {}, execute: async () => "compaction seed completed" },
      nurel_probe: {
        description: "NurelCode runtime probe: call it once when asked to run the probe.",
        args: {},
        execute: toolExecution(input, async (_args, context) => {
          await record({ type: "hook", hook: "tools", input: Object.keys(context), output: [] })
          await context.metadata({ title: "probe running", metadata: { probe: "running" } })
          if (options.stored) await captureStoredProbe(input, record, { sessionID: context.sessionID, messageID: context.messageID, callID: context.callID, signal: context.abort })
          if (options.compaction) await compaction.run({ sessionID: context.sessionID, signal: context.abort })
          if (options.sessions) await sessions.run({ sessionID: context.sessionID, signal: context.abort })
          if (options.failures) await failures.run({ sessionID: context.sessionID, signal: context.abort })
          await shapes?.run({ sessionID: context.sessionID })
          await watcher.run({ agent: "probe", prompt: CHILD_PROMPT, signal: context.abort })
          return "probe result"
        }),
      },
    },
    beforeTool: seen("beforeTool", async (call) => {
      if (call.tool !== "nurel_probe") return
      // The running call's part, rewritten through the plugin client as machine-pool's waiting note
      // is: only once it is stored as running (1.19 stores that beside this hook, not before it).
      const read = async () => (await input.client.session.messages({ path: { id: call.sessionID }, query: { directory: input.directory, limit: 1 } }))
        .data?.[0]?.parts?.find((item) => item.type === "tool" && item.callID === call.callID)
      const running = async (attempt) => {
        const part = await read()
        if (part?.state?.status === "running" || attempt >= 30) return part
        await setTimeout(100)
        return running(attempt + 1)
      }
      const part = await running(0)
      const written = part?.state?.status === "running" && await writePart(input.client, { ...part, state: { ...part.state, title: WRITTEN_TITLE } }, input.directory)
      await record({ type: "write-part", found: Boolean(part), status: part?.state?.status, written: Boolean(written && !written.error) })
    }),
    // The task tool's result as the runtime hands it to plugins: C8 reads its child's answer from it.
    afterTool: seen("afterTool", async (call, output) => {
      if (call.tool === SUBAGENT_TOOL) await record({ type: "task-output", output: String(output?.output ?? "").slice(0, 4000) })
    }),
    userMessage: seen("userMessage"),
    sampling: seen("sampling", async (hook, output) => {
      compaction.model(hook.model)
      await shapes?.sampling(hook, output)
    }),
    headers: seen("headers", async (hook, output) => {
      output.headers[PROBE_HEADER] = "1"
      failures.headers(hook, output)
      sessions.headers(hook, output)
      compaction.headers(hook, output)
    }),
    rewriteHistory: seen("rewriteHistory", async (_hook, output) => {
      await shapes?.history(output)
      return compaction.history(output)
    }),
    // The runtime describes each tool to the model through this hook (src/team-plugin.js describeTool).
    describeTool: seen("describeTool"),
    rewriteSystem: seen("rewriteSystem", async (_hook, output) => {
      // The environment block src/cache-layout.js moves, found as it finds it (C28).
      if (options.shapes) await record({ type: "system", environment: Boolean(nativeEnvironment(output.system?.[0], input)) })
      return compaction.system(output)
    }),
    onEvent: seen("onEvent", async ({ event }) => {
      await failures.onEvent({ event })
      await watcher.onEvent({ event })
      const properties = event?.properties ?? {}
      const state = properties.part?.state
      const part = properties.part?.type === "tool" ? { tool: properties.part.tool, status: state?.status, title: state?.title, metadata: Object.keys(state?.metadata ?? {}), sessionId: state?.metadata?.sessionId } : undefined
      const session = properties.info?.id?.startsWith("ses") ? { id: properties.info.id, parentID: properties.info.parentID, directory: properties.info.directory } : undefined
      await record({ type: "event", event: event?.type, sessionID: properties.sessionID ?? properties.part?.sessionID ?? properties.info?.sessionID, status: properties.status?.type, part, session,
        ...shapes?.event(event) })
    }),
    onDispose: async () => { await watcher.dispose(); await record({ type: "dispose" }) },
  })
}

// The profile a fresh copy of the adapter chooses in this process when no launcher told it the version.
async function askedProfile() {
  const told = process.env[VERSION_VARIABLE]
  delete process.env[VERSION_VARIABLE]
  return freshRuntimeProfile().finally(() => {
    if (told !== undefined) process.env[VERSION_VARIABLE] = told
  })
}

const STAMP_HEADER = "x-nurel-probe-stamp"
const PROBE_HEADER = "x-nurel-probe"
const WRITTEN_TITLE = "probe part written"

// The scripted provider. Each request is recorded with its headers; the conversation is chosen
// from the request itself, so the order the runtime sends title and child requests in never matters.
async function answer(url, init, options, record, delayed) {
  const started = Date.now()
  const body = JSON.parse(init.body)
  const headers = new Headers(init.headers)
  const child = JSON.stringify(body.messages?.find((message) => message.role === "user")?.content ?? "").includes(CHILD_PROMPT)
  const results = (body.messages ?? []).filter((message) => message.role === "tool").length
  const entry = { type: "request", url: String(url), headers: [...headers.keys()], stamps: headers.get(STAMP_HEADER), probe: headers.get(PROBE_HEADER), tools: (body.tools ?? []).map((tool) => tool.function?.name), child, results,
    effort: body.reasoning_effort, maxTokens: body.max_tokens ?? body.max_completion_tokens }
  const hold = Boolean(options.delayMs && body.tools?.length && !delayed.done)
  if (hold) delayed.done = true
  const aborted = hold && await setTimeout(options.delayMs, false, { signal: init.signal }).catch(() => true)
  await record({ ...entry, ...hold ? { delayed: options.delayMs, aborted, after: Date.now() - started } : {} })
  if (aborted) throw init.signal.reason ?? new DOMException("The request was aborted", "AbortError")
  // The conversation's first answer as options.script has it, the usual ones after it (runtime verify C27).
  if (options.script && body.tools?.length && !child && !delayed.scripted) {
    delayed.scripted = true
    return scripted(options.script, options)
  }
  if (!body.tools?.length || child) return stream({ content: child ? "Probe child finished" : "Probe title" })
  if (options.textOnly) return stream({ content: "Probe finished" })
  if (results === 0) return stream({ tool_calls: [{ index: 0, id: "call_probe", type: "function", function: { name: "nurel_probe", arguments: "{}" } }] })
  if (results === 1 && options.child) return stream({ tool_calls: [{ index: 0, id: "call_child", type: "function", function: { name: "task",
    arguments: JSON.stringify({ description: "Probe child", prompt: CHILD_PROMPT, subagent_type: options.child }) } }] })
  return stream({ content: "Probe finished" })
}

const CHILD_PROMPT = "Answer the NurelCode probe as its child session."

// A first answer the runtime must handle as NurelCode relies on: "reset", a stream that breaks with the
// reset NurelCode ends a reply past its wait between chunks with (chunkWaitError); "final", one that
// breaks in the words of a failure NurelCode makes final; "retry-after", a 503 asking a retry in
// options.retryAfterMs (retry-after-ms); "overflow", a 400 whose code alone says the context
// overflowed; "comments", a reply whose only bytes for 2.4 s are comments, 300 ms apart.
function scripted(kind, options) {
  if (kind === "retry-after") return Response.json({ error: { message: "NurelCode probe: busy", type: "server_error" } }, { status: 503, headers: { "retry-after-ms": String(options.retryAfterMs) } })
  if (kind === "overflow") return Response.json({ error: { message: "NurelCode probe: request rejected", type: "invalid_request_error", code: "context_length_exceeded" } }, { status: 400 })
  const encoder = new TextEncoder()
  const role = { id: "probe", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }
  return new Response(new ReadableStream({ async start(controller) {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(role)}\n\n`))
    if (kind === "reset") return controller.error(chunkWaitError(1000))
    if (kind === "final") return controller.error(new Error(`${GATEWAY_FAILED.broken} while the model was answering; that reply is lost, and a tool call it had not finished was not run.`))
    for (let beat = 0; beat < 8; beat++) {
      await setTimeout(300)
      controller.enqueue(encoder.encode(": keepalive\n\n"))
    }
    controller.enqueue(encoder.encode(await stream({ content: "Probe finished" }).text()))
    controller.close()
  } }), { headers: { "content-type": "text/event-stream" } })
}

function stream(delta) {
  const chunk = { id: "probe", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
}
