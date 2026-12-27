import { createHash, randomUUID } from "node:crypto"
import { CAPABILITIES, transcript } from "./engine/index.js"
import { CARRIED } from "./compaction-cache.js"
import { cacheLayoutStore } from "./cache-layout-store.js"
import { userEnvironment } from "./cache-layout.js"
import { withNotes } from "./prefix-stability.js"
import { trackSizes } from "./memory-sizes.js"

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const fields = (body) => digest(Object.fromEntries(CARRIED.filter((field) => body[field] !== undefined).map((field) => [field, body[field]])))
const MAX_CAPTURE_BYTES = 16 * 1024 * 1024
const MAX_RETAINED_BYTES = 64 * 1024 * 1024
// Stands in for a data URL inside a measured capture (see capture below).
const DATA_URL = "\u0000nurel-data-url:"
// The stand-in as a capture's JSON text spells it.
const STAND_IN = JSON.stringify(DATA_URL).slice(1, -1)
const HIDDEN = "an earlier summary in this session failed and hides the turns before it from the model, and NurelCode could not read the stored session this time to restore them, so this summary would drop the rest of the conversation"
// Told once for a session whose stored turns can never be restored; the next summary then goes on the
// turns the model sees now, as every ordinary request there already does.
const LOST = (why) => `an earlier summary in this session failed and hides the turns before it from the model, and NurelCode cannot read them back (${why}), so the next summary covers only the turns after them; the earlier ones stay stored but out of the model's view`
// How long restoring a hidden history may read the stored session.
const RESTORE_MS = 30000

// Current native hook input, never a stored transcript. A header hook freezes the
// final transformed array; the private token binds its one provider handoff.
export function summaryFrames(input, workspace) {
  const histories = new Map()
  const frames = new Map()
  const current = new Map()
  // A history's and a frame's bytes leave its images' data URLs out (capture below); the images a
  // history's messages hold are counted on their own.
  trackSizes("summary-frames", { histories, frames, current }, (maps) => ({
    historyBytes: [...maps.histories.values()].reduce((sum, source) => sum + source.bytes, 0),
    historyImageBytes: [...maps.histories.values()].reduce((sum, source) => sum + (source.messages ?? [])
      .reduce((total, message) => total + (message.parts ?? []).reduce((bytes, part) => bytes + dataURLBytes(part), 0), 0), 0),
    frameBytes: [...maps.frames.values()].reduce((sum, frame) => sum + frame.bytes, 0) }))
  const state = { layouts: undefined, disposed: false }
  // Sessions whose hidden turns can never be read back, by id: { failures, why, told }.
  const lost = new Map()
  // Ends every stored-session read of this instance when it is disposed.
  const lifetime = new AbortController()
  const forget = (token) => {
    const frame = frames.get(token)
    if (!frame) return
    frames.delete(token)
    frame.release?.()
    frame.controller.abort(new DOMException("The native summary frame was retired", "AbortError"))
    if (current.get(frame.hook.sessionID) !== token) return
    current.delete(frame.hook.sessionID)
    if (histories.get(frame.hook.sessionID)?.stamp === frame.source) histories.delete(frame.hook.sessionID)
  }
  return {
    // A summary that failed (refused, cut off, interrupted) still has the runtime keep its marker's
    // tail, and the runtime then shows the model only that tail and what followed, in every request
    // and summary until one succeeds. Each such request gets back, in place of what the runtime built,
    // the turns the tail hid, read from the stored session (transcript.hiddenTurns), without the failed
    // summaries and their markers; no stored record changes. Undefined when nothing is hidden or the
    // stored session cannot be read or validated: an ordinary request then goes as the runtime built it,
    // and only a summary of the hidden tail is refused (prepare).
    async restore(messages) {
      if (state.disposed || CAPABILITIES.compactionInput !== "serialized" || !messages.length || !hiddenTail(messages)) return
      const sessionID = messages[0]?.info?.sessionID
      if (typeof sessionID !== "string" || messages.some((message) => message?.info?.sessionID !== sessionID)) return
      // A session whose stored turns can never come back is not read again for the same failed summaries.
      const failures = failedSummaries(messages)
      if (lost.get(sessionID)?.failures === failures) return
      const stored = await transcript.hiddenTurns(input.client, { sessionID, directory: input.directory,
        signal: AbortSignal.any([AbortSignal.timeout(RESTORE_MS), lifetime.signal]) }).catch(() => undefined)
      if (!stored || state.disposed) return
      if (stored.unreadable) {
        lost.delete(sessionID)
        lost.set(sessionID, { failures, why: stored.unreadable, told: false })
        if (lost.size > 64) lost.delete(lost.keys().next().value)
        return
      }
      lost.delete(sessionID)
      const shown = messages.filter((message) => !stored.failed.has(message.info.id))
      if (shown.some((message) => !stored.shown.has(message.info.id))) return
      return [...stored.hidden, ...shown]
    },
    history(messages) {
      if (state.disposed || CAPABILITIES.compactionInput !== "serialized") return
      const sessions = [...new Set(messages.map((message) => message.info?.sessionID))]
      if (sessions.length !== 1 || typeof sessions[0] !== "string") return
      try {
        const captured = capture(messages)
        const usable = captured && captured.bytes <= MAX_CAPTURE_BYTES
        // Selection facts still belong to this request when its full head cannot be retained.
        histories.set(sessions[0], { messages: usable ? messages : undefined, bytes: usable ? captured.bytes : 0,
          hidden: hiddenTail(messages), stamp: Symbol() })
        while (histories.size > 64 || [...histories.values()].reduce((sum, source) => sum + source.bytes, 0) > MAX_RETAINED_BYTES)
          histories.delete(histories.keys().next().value)
      } catch { histories.delete(sessions[0]) }
    },
    headers(hook, headers) {
      if (state.disposed || CAPABILITIES.compactionInput !== "serialized" || transcript.isAuxiliaryAgent(hook.agent)) return
      const source = histories.get(hook.sessionID)
      forget(current.get(hook.sessionID))
      if (!source) return
      histories.set(hook.sessionID, source)
      // Unknown third-party hook data must not break ordinary model requests.
      try {
        if (source.messages) source.hidden = hiddenTail(source.messages)
        const captured = source.messages && capture(source.messages)
        const usable = captured && captured.bytes <= MAX_CAPTURE_BYTES
        source.bytes = usable ? captured.bytes : 0
        source.messages = usable ? source.messages : undefined
        while ([...histories.values()].reduce((sum, source) => sum + source.bytes, 0) > MAX_RETAINED_BYTES)
          histories.delete(histories.keys().next().value)
        const token = `${source.hidden ? `hidden:${digest(hook.sessionID)}:` : ""}${randomUUID()}`
        frames.set(token, { source: source.stamp, bytes: source.bytes, controller: new AbortController(),
          head: usable ? captured.thaw() : undefined, hook: {
          sessionID: hook.sessionID, agent: hook.agent, messageID: hook.message.id,
          model: structuredClone({ id: hook.model.id, providerID: hook.model.providerID, api: hook.model.api, capabilities: hook.model.capabilities }),
        } })
        current.set(hook.sessionID, token)
        headers["x-nurel-frame"] = token
        while (frames.size > 64 || [...frames.values()].reduce((sum, frame) => sum + frame.bytes, 0) > MAX_RETAINED_BYTES)
          forget(frames.keys().next().value)
      } catch {}
    },
    current: (token) => frames.has(token),
    forget,
    dispose() {
      state.disposed = true
      lifetime.abort(new DOMException("The summary frames were disposed", "AbortError"))
      for (const token of frames.keys()) forget(token)
      histories.clear()
      current.clear()
      lost.clear()
      state.layouts = undefined
    },
    // An ordinary request's proof of its wire (src/generation-runtime.js keeps it beside its prefix), or a
    // summary's plain request: the runtime's own (`body`), with the selected head's images, and `proven`,
    // the cached conversation ending in the instruction when the frame proves it (src/compaction-cache.js
    // continueFromCache). Whatever cannot be captured, proven or verified leaves the summary plain; only a
    // summary that would drop the turns a failed summary hides is refused ({ error }).
    async prepare(token, body, context) {
      if (context.signal?.aborted) { forget(token); context.signal.throwIfAborted() }
      // Hidden history belongs to this request, not its cache proof. Its session-bound safety mark
      // survives eviction and disposal; it never reaches the provider (generationFetch removes it).
      // A session whose hidden turns can never be read back is told so once, with what the next
      // summary does; that one goes on what the model sees. Any other could not be read this time.
      const hidden = context.summary && typeof token === "string" && token.startsWith("hidden:")
        && (typeof context.session !== "string" || token.startsWith(`hidden:${digest(context.session)}:`))
      const gone = hidden && lost.get(context.session)
      if (hidden && !gone) return { error: HIDDEN }
      if (gone && !gone.told) {
        gone.told = true
        return { error: LOST(gone.why) }
      }
      if (state.disposed || CAPABILITIES.compactionInput !== "serialized" || !Array.isArray(body.messages)) return { body }
      const frame = frames.get(token)
      // A contradicted frame grounds nothing: the request goes as the runtime built it, as with no frame at all.
      if (frame && (current.get(context.session) !== token || frame.hook.sessionID !== context.session
        || context.reference !== `${frame.hook.model.providerID}/${frame.hook.model.id}`)) return { body }
      if (frame && context.signal) {
        frame.release?.()
        const abort = () => forget(token)
        context.signal.addEventListener("abort", abort, { once: true })
        frame.release = () => context.signal.removeEventListener("abort", abort)
        if (context.signal.aborted) { forget(token); context.signal.throwIfAborted() }
      }
      const matches = frame && current.get(context.session) === token && frame.hook.sessionID === context.session
        && context.reference === `${frame.hook.model.providerID}/${frame.hook.model.id}` && body.model === frame.hook.model.api.id
        && frame.head?.every((message) => message.info?.sessionID === context.session && Array.isArray(message.parts)
          && message.parts.every((part) => part.sessionID === context.session && part.messageID === message.info.id))
      // Native's own serialized request is always a correct summary input, only an uncached one, with the
      // selected head's images while its frame is current.
      const native = () => matches ? preserveNativeSummary(body, frame.head, context.vision) : { body }
      const proof = context.summary ? context.prefix?.historyProof : undefined
      // Without a completed normal turn's proof (a new or migrated session) there is no cached
      // conversation to continue; the next completed normal turn can establish one.
      if (context.summary && !proof) return native()
      const codec = matches && transcript.messageCodec(frame.hook.model)
      // The selected head can exclude the normal turn's newest user. Preserve
      // that completed turn's retention boundary, then still require wire parity.
      const boundary = context.summary && context.reasoningRetention === "current-turn" && proof?.reasoningTurn
        ? frame?.head.findIndex((message) => message.info.id === proof.reasoningTurn) : undefined
      // A summary continues the conversation as the requests before it showed it (transcript.shownContinuations).
      const shown = matches && codec && (context.summary ? transcript.shownContinuations(frame.head) : frame.head)
      const messages = shown && transcript.modelMessages(boundary === undefined ? shown : shown.map((message, index) =>
        message.info.role === "assistant" && (boundary < 0 || index < boundary)
          ? { ...message, parts: message.parts.filter((part) => part.type !== "reasoning") } : message), frame.hook.model)
      if (!matches || !messages) return context.summary ? native() : { body }
      const layout = await (state.layouts ??= cacheLayoutStore(workspace)).then((store) => store?.load(context.session))
      if (!layout) return context.summary ? native() : { body }
      const render = (messages) => withNotes({ ...body, messages: layout.layout === "user"
        ? userEnvironment({ ...body, messages }, input, layout.block).messages : messages }, context.stability, { prefix: context.summary }).messages
      // A summary's history continues the session's cached system prompt, which its proof covers.
      const system = context.summary ? context.prefix.system : body.messages.filter((message) => message.role === "system")
      if (!context.summary) {
        const converted = render([...system, ...messages])
        if (body.messages.length > 4096) return { body }
        // Each message is serialized once, for the comparison and its digest. Two message lists
        // serialize alike exactly when each pair of messages does (an entry no JSON value has reads
        // as null), and a message the render passed through as it is serializes as itself.
        const texts = body.messages.map((message) => JSON.stringify(message))
        if (converted.length !== texts.length || converted.some((message, index) => message !== body.messages[index]
          && (JSON.stringify(message) ?? "null") !== (texts[index] ?? "null"))) return { body }
        const summary = frame.head.findLast((message) => transcript.isSummary(message.info) && !message.info.error && message.info.finish === "stop" && message.info.time?.completed > 0)
        const parent = summary && frame.head.find((message) => message.info.id === summary.info.parentID)
        const reasoningTurn = frame.head.findLast((message) => message.info.role === "user" && !transcript.isCompactionUser(message)
          && !message.parts.some((part) => part.metadata?.nurelSide === true))?.info.id
        return { body, proof: { codec, messages: texts.map((text) => createHash("sha256").update(text).digest("hex")), fields: fields(body),
          ...(reasoningTurn ? { reasoningTurn } : {}),
          ...(summary && transcript.isCompactionUser(parent) ? { prior: { user: parent.info.id, assistant: summary.info.id } } : {}) } }
      }
      if (proof.codec !== codec || proof.fields !== fields(context.prefix.fields)) return native()
      try {
        const identity = await transcript.compactionContext(input.client, { sessionID: context.session, messageID: frame.hook.messageID, model: frame.hook.model,
          directory: input.directory, prior: proof.prior,
          signal: context.signal ? AbortSignal.any([context.signal, frame.controller.signal]) : frame.controller.signal })
        // A frame retired meanwhile proves nothing.
        if (!identity || frames.get(token) !== frame || current.get(context.session) !== token) return native()
        const user = body.messages.filter((message) => message.role !== "system")
        if (user.length !== 1 || user[0].role !== "user" || typeof user[0].content !== "string") return native()
        const prefix = layout.layout === "user" ? `${layout.block}\n\n` : ""
        if (prefix && !user[0].content.startsWith(prefix)) return native()
        const instruction = transcript.compactionInstruction(user[0].content.slice(prefix.length), frame.head, identity.previous)
        if (!instruction) return native()
        const prior = transcript.modelMessages(identity.prior, frame.hook.model)
        const history = prior && render([...system, ...prior, ...messages])
        if (!history?.length || history.slice(0, proof.messages.length).some((message, index) => digest(message) !== proof.messages[index])) return native()
        // Native's custom prompt replaces its incremental summary instruction,
        // including the prior summary. After validating existing parity, keep
        // that requested context rather than reintroducing a cached old pair.
        if (instruction.custom && proof.prior) return native()
        return { ...native(), proven: [...history, { role: "user", content: instruction.text }] }
      } catch (error) {
        if (context.signal?.aborted) throw context.signal.reason
        return native()
      }
    },
  }
}

// The failed summaries a history shows, as one key: another failure is another verdict to reach.
function failedSummaries(messages) {
  return messages.filter((message) => transcript.isSummary(message?.info) && message.info.error).map((message) => message.info.id).join(",")
}

function hiddenTail(messages) {
  const failed = new Set(messages.filter((message) => transcript.isSummary(message?.info) && message.info.error)
    .map((message) => message.info.parentID))
  return messages.some((message) => failed.has(message?.info?.id) && transcript.isCompactionUser(message) && message.parts[0].tail_start_id)
}

function preserveNativeSummary(body, head, vision) {
  // Native's serialized text names every file. Images whose bytes the head no
  // longer holds stay named only; the others go along, in source order.
  const files = !vision ? [] : head.flatMap((message) => message.parts.flatMap((part) => part.type === "file" ? [part]
    : part.type === "tool" && part.state?.status === "completed" && !part.state.time?.compacted ? part.state.attachments ?? [] : []))
    .filter((file) => file.mime?.startsWith("image/") && /^data:image\/[a-z0-9.+-]+;base64,/i.test(file.url ?? ""))
  const user = body.messages.filter((message) => message.role !== "system")
  if (!files.length || user.length !== 1 || user[0].role !== "user" || typeof user[0].content !== "string") return { body }
  return { body: { ...body, messages: body.messages.map((message) => message.role !== "user" ? message : { ...message, content: [
    { type: "text", text: message.content }, ...files.map((file) => ({ type: "image_url", image_url: { url: file.url } })),
  ] }) } }
}

// A history measured and copied without its data URLs: a summary's text needs
// none of their bytes, and the thawed copy holds the very same strings, so a
// session of large screenshots stays within the capture limit and keeps its
// images for the summary. Those strings are the runtime's own for the request's
// lifetime, which is also how long a frame lives.
// The data URLs a message part carries: a file part's own, a tool result's attachments'.
function dataURLBytes(part) {
  return [part, ...Array.isArray(part?.state?.attachments) ? part.state.attachments : []]
    .reduce((sum, item) => sum + (typeof item?.url === "string" && item.url.startsWith("data:") ? item.url.length : 0), 0)
}

function capture(messages) {
  try {
    const urls = []
    const text = JSON.stringify(messages, (key, value) => key === "url" && typeof value === "string" && value.startsWith("data:")
      ? `${DATA_URL}${urls.push(value) - 1}` : value)
    // Without a stand-in in the text, the reviving parse gives every value back as it found it: the
    // plain parse makes the very same copy, without a call per value.
    return { bytes: Buffer.byteLength(text), thaw: () => !text.includes(STAND_IN) ? JSON.parse(text) : JSON.parse(text, (key, value) => key === "url"
      && typeof value === "string" && value.startsWith(DATA_URL) ? urls[Number(value.slice(DATA_URL.length))] : value) }
  } catch { return undefined }
}
