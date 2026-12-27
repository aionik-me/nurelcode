import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { repetitionGuard, REPETITION_ERROR } from "./repetition.js"
import { retrySummary, guardCompaction, unstreamedSummary } from "./compaction-guard.js"
import { anchorBlock } from "./compaction-anchor.js"
import { checkpointRequest, summaryDrift } from "./compaction-checkpoint.js"
import { requestPrefix, continueFromCache, reduceSummaryRequest, summaryFits, summaryOutputTokens, promptSize, rememberImages, restoreImages, uncalibratedScale } from "./compaction-cache.js"
import { observeRequest } from "./request-timing.js"
import { inspectionCommand } from "./machine-pool.js"
import { isStepLimitNotice } from "./step-limit.js"
import { OUTPUT_ROLES, roleOf, sendBudgeted } from "./output-budget.js"
import { MISS_TOKENS, cacheOutcome, claimSlot, divergence, fingerprint } from "./prefix-trace.js"
import { stabilize, withNotes } from "./prefix-stability.js"
import { CAPABILITIES, INSPECTION_TOOLS, PLAN_TOOL, SHELL_TOOL, fetchInit, requestSession, transcript } from "./engine/index.js"
import { agentBudget, GATEWAY_ATTEMPTS } from "./nurel-leases.js"
import { openExtend, REQUEST_WAIT, requestWaiting, watchRequestWait } from "./reply-lifetime.js"
import { markupNote, offeredTools, recoverToolCalls, toolMarkup, withLine, withNote } from "./tool-markup.js"
import { replyStream } from "./reply-stream.js"
import { replyOutage, takeOutageNote } from "./model-outage.js"
import { takeApproachNote } from "./approach-loop.js"
import { THINKING_ERROR, WATCH_MARK, afterWatchMark, askedLevel, watchThinking } from "./thinking-watch.js"
import { THINKING_HEADER, canonicalReasoning, conversationCounts, foldMarked, thinkingMode } from "./thinking-continuity.js"
import { trackSizes } from "./memory-sizes.js"
import { evictStale, touch } from "./stale-files.js"

export function generationFetch(transport, policies, options = {}) {
  // The last normal request per server, model and slot, which a summary request continues: its
  // system prompt and tools, held for the 64 sessions that sent one most recently. An older
  // session's comes back from the prefix store, as after a restart.
  const requests = new Map()
  const keepRequest = (key, prefix) => {
    requests.delete(key)
    requests.set(key, prefix)
    if (requests.size > 64) requests.delete(requests.keys().next().value)
  }
  // A previous completed stream, not a failed attempt, makes cache reuse meaningful.
  const completed = new Set()
  // Characters per token of each session's last completed normal request, from the server's
  // own counts, so a summary is sized against the real context instead of a guess.
  const scales = new Map()
  const writes = new Map()
  const epochs = new Map()
  // Only the request whose wait is displayed may clear it, even if a newer epoch began preparing.
  const waitOwners = new Map()
  // The window each session was last answered as too small for (a nurel gateway's budget).
  const overflowed = new Map()
  // Each session's note about a tool call its last reply wrote as text and could not have run.
  const notes = new Map()
  trackSizes("generation-runtime", { requests, completed, scales, writes, epochs, overflowed, notes })
  const prefixes = options.prefixState && sessionPrefixes(options.prefixState)
  const savePrefix = (key, prefix) => {
    const write = Promise.resolve(writes.get(key)).then(() => options.prefixStore?.save(key, prefix)).catch(() => {})
    writes.set(key, write)
    void write.finally(() => { if (writes.get(key) === write) writes.delete(key) })
    return write
  }
  return async (url, initial = {}) => {
    const address = url instanceof Request ? url.url : String(url)
    const metadata = new Headers(initial.headers === undefined && url instanceof Request ? url.headers : initial.headers)
    const reference = metadata.get("x-nurel-generation")
    const agent = metadata.get("x-nurel-agent")
    const auxiliary = transcript.isAuxiliaryAgent(agent)
    const frame = metadata.get("x-nurel-frame")
    const summary = agent === transcript.summaryAgent
    const policy = policies[reference]
    const inspect = Boolean(policy || summary) && new URL(address).pathname.endsWith("/chat/completions")
      && (typeof initial.body === "string" || url instanceof Request)
    // Claim before awaiting a Request body: a slow older producer cannot replace
    // a newer request's prefix, calibration or trace, even after that one ends.
    const session = requestSession(metadata)
    const step = options.adaptive?.applied
    const decision = step && step.session === session && step.user === metadata.get("x-nurel-team-user") ? step : undefined
    const cacheable = inspect && session && !auxiliary
    const epoch = cacheable ? Symbol() : undefined
    if (cacheable) {
      epochs.delete(session)
      epochs.set(session, epoch)
      if (epochs.size > 64) epochs.delete(epochs.keys().next().value)
    }
    const init = url instanceof Request ? await fetchInit(url, initial).catch((error) => {
      options.forgetFrame?.(frame)
      if (cacheable && epochs.get(session) === epoch) epochs.delete(session)
      throw error
    }) : initial
    const headers = url instanceof Request ? new Headers(init.headers) : metadata
    headers.delete("x-nurel-generation")
    // x-nurel-agent goes on to the innermost fetch (src/nurel-leases.js), which names the agent
    // to a nurel gateway and removes it for every other server.
    headers.delete("x-nurel-frame")
    if (!inspect || typeof init.body !== "string") {
      options.forgetFrame?.(frame)
      return transport(url, { ...init, headers }).then(promptRetry)
    }
    const sent = JSON.parse(init.body)
    // Runtime 1.4.3 appends its step-limit notice as an assistant message. llama.cpp
    // continues a trailing assistant message as a prefill and returns the notice itself,
    // so the agent never answers. Sent as a user message, it is answered; the earlier
    // history is unchanged, so the cached prefix still matches.
    const tail = sent.messages?.at(-1)
    if (tail?.role === "assistant" && isStepLimitNotice(messageText(tail))) sent.messages[sent.messages.length - 1] = { ...tail, role: "user" }
    // Template switches that keep earlier turns' reasoning in the prompt; a model's own template settings win.
    if (policy?.templateKwargs) sent.chat_template_kwargs = { ...policy.templateKwargs, ...sent.chat_template_kwargs }
    const current = () => !init.signal?.aborted && (!cacheable || epochs.get(session) === epoch)
    // The runtime's title and summary helpers send short prompts of their own in the session:
    // they neither freeze nor follow its prompt, and are traced apart from it.
    const traced = session && prefixes ? auxiliary ? `${session}__${agent}` : session : undefined
    // The session's frozen system prompt and tools, so a summary below continues them too.
    const stable = await stableRequest(sent, prefixes, session, agent)
    // Saved before the request goes out: a restart must find the prompt this request froze.
    if (stable.changed && current()) await prefixes.keepStability(session, stable.state)
    const parsed = stable.body
    // A model another has replaced under the same id (policy.identity, src/model-identity.js) keeps
    // nothing of the old one's measured prefix: its tokenizer and image sizes are its own.
    const key = JSON.stringify([address, parsed.model, parsed.id_slot, session, ...(auxiliary ? [agent] : []), ...(policy?.identity ? [policy.identity] : [])])
    await writes.get(key)
    const continuation = completed.has(key)
    // Also restore the last image measurement before a resumed normal turn. If
    // that turn fails, an emergency summary can still use the completed evidence.
    if (cacheable && !requests.has(key)) {
      const prefix = await options.prefixStore?.load(key)
      if (prefix && current() && !requests.has(key)) {
        keepRequest(key, prefix)
        if (prefix.charsPerToken !== undefined) scales.set(key, prefix.charsPerToken)
      }
    }
    // A nurel gateway's budget for this agent (src/nurel-leases.js): the window of the model that
    // answers it now sizes the request and its summary, instead of the one it launched with.
    const budget = options.gatewayBudget ? await options.gatewayBudget(session, { url, model: parsed.model, agent })
      : agentBudget(session, { url, model: parsed.model, agent, provider: options.provider ?? reference?.split("/")[0], label: options.label })
    const overflowKey = JSON.stringify([session, budget?.gateway, reference, budget?.requested, agent, options.label])
    const context = budget?.window ?? policy?.context
    // That window no longer holds the conversation: answered as a context overflow, the runtime
    // compacts before sending it. Once per window and session, so an estimate still too large
    // after compaction cannot loop; the gateway has the last word then.
    // The session's measured characters per token, else this request's conservative estimate (uncalibratedScale).
    const perToken = scales.get(key) ?? uncalibratedScale(init.body)
    const tokens = Math.ceil(init.body.length / perToken)
    if (!summary && !auxiliary && budget && budget.window < (policy?.context ?? Infinity) && overflowed.get(overflowKey) !== budget.window
      && tokens + Math.max(4096, Math.ceil(budget.window / 50)) > budget.window) {
      overflowed.delete(overflowKey)
      overflowed.set(overflowKey, budget.window)
      if (overflowed.size > 64) overflowed.delete(overflowed.keys().next().value)
      options.forgetFrame?.(frame)
      return Response.json({ error: { message: `NurelCode: ${budget.model} now answers this agent with a window of ${budget.window} tokens, less than this conversation needs (about ${tokens}), so it must be compacted before it is sent.`,
        type: "invalid_request_error", code: "context_length_exceeded" } }, { status: 400 })
    }
    const frameContext = { summary, session, reference, prefix: requests.get(key),
      reasoningRetention: policy?.reasoningRetention, vision: policy?.vision, stability: stable.state, signal: init.signal }
    const prepared = summary ? await options.prepareFrame?.(frame, parsed, frameContext) : undefined
    // The one summary refused: it would drop the turns a failed summary hides (src/summary-frames.js).
    // The failed summary stays behind, and the next try reads the stored session again.
    if (prepared?.error) {
      options.forgetFrame?.(frame)
      return Response.json({ error: { message: `NurelCode: ${prepared.error}; history was preserved. Run /compact to try again.`, type: "nurel_summary_input" } }, { status: 400 })
    }
    const pending = !summary && cacheable ? requestPrefix(parsed) : undefined
    if (pending) {
      if (scales.has(key)) pending.charsPerToken = scales.get(key)
      if (requests.get(key)?.imageBudget) pending.imageBudget = requests.get(key).imageBudget
      const imagePrefix = policy?.vision && rememberImages(parsed, options.images?.(session))
      if (imagePrefix) pending.imagePrefix = imagePrefix
      // A first failed turn may still need its frozen system/tools for Native
      // compaction. It cannot replace an existing completed prefix/certificate.
      if (current() && !requests.has(key)) {
        keepRequest(key, pending)
        await savePrefix(key, pending)
      }
    }
    // A summary's plain request is the runtime's own, with the selected head's images (src/summary-frames.js).
    // A role's budget is applied by sendBudgeted before final summary fitting.
    // Older policies without role budgets keep their finite summary allowance.
    // A summary asks for NurelCode's fixed-section checkpoint (src/compaction-checkpoint.js).
    const plain = prepared?.body ?? parsed
    const continued = summary ? { ...checkpointRequest(plain), ...policy?.budgets?.summary ? {} : {
      max_tokens: policy?.maxOutputTokens ?? Math.min(summaryOutputTokens(context),
        ...[plain.max_tokens, plain.max_completion_tokens].filter((tokens) => Number.isSafeInteger(tokens) && tokens > 0)),
    } } : parsed
    if (summary) delete continued.max_completion_tokens
    // Its cache-reuse form (src/compaction-cache.js), only where the frame proved the cached conversation:
    // that conversation and the instruction, with the session's cached settings. fitSummary sends it only
    // as it is, when it fits.
    const proven = prepared?.proven && { messages: checkpointRequest({ messages: prepared.proven }).messages }
    const cache = proven && { fields: frameContext.prefix.fields,
      messages: policy?.vision ? restoreImages(proven, frameContext.prefix.imagePrefix, options.images?.(session)).messages : proven.messages }
    // Whether a body that went is that cache-reuse form, which falls back to the plain request when it fails.
    const reused = (body) => cache !== undefined && body.messages === cache.messages
    const scale = scales.get(key)
    const imageBudget = requests.get(key)?.imageBudget
    for (const [key, field] of Object.entries({ temperature: "temperature", topP: "top_p", topK: "top_k", minP: "min_p" }))
      if (policy?.sampling?.[key] !== undefined) continued[field] = policy.sampling[key]
    // The session's next request after such a reply carries the note: the continue that answers it,
    // the user's or NurelCode's. A request mid-turn drops it, as the model has acted since.
    const note = !summary && !auxiliary && session ? notes.get(session) : undefined
    if (note) notes.delete(session)
    const noted = note ? withNote(continued, note) : continued
    const controller = new AbortController()
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
    const started = (options.now ?? (() => performance.now()))()
    // Image bytes say nothing about prompt tokens: a request with images is sized by its text, and
    // the reserve covers its images. A summary is fitted against each final role budget,
    // including an uncapped retry's reserved room.
    const role = roleOf(agent, options.roles)
    // A role the user opted in asks its gateway for thinking continuity on its own requests (src/generation.js
    // thinkingRequests); every other gateway request asks for the report alone (src/nurel-leases.js).
    const thinking = !summary && !auxiliary && parsed.stream ? policy?.thinking?.headers?.[role] : undefined
    if (thinking) headers.set(THINKING_HEADER, thinking)
    const previous = traced && await prefixes.trace(traced)
    init.signal?.throwIfAborted()
    // The trace read can outlive the frame. Check after that last ordinary-request await, before
    // claiming its pending advice; the guarded dispatch below remains synchronous through admission.
    // A summary's frame only proves its cache-reuse form, which fitSummary checks.
    const retired = () => frame && !summary && !options.currentFrame?.(frame)
      ? Response.json({ error: { message: "NurelCode: this native generation was retired before dispatch; the request was not sent.", type: "nurel_generation_retired" } }, { status: 400 }) : undefined
    if (retired()) return retired()
    // A turn a model outage ended goes on with its model told which calls of the lost reply ran
    // (src/model-outage.js), mid-turn too: the runtime replays no part of that reply. After a stall
    // repeated at one point it is told what to do instead, so that try is no blind one. A session whose
    // approach keeps failing is told once to switch (src/approach-loop.js). Both are taken only once the
    // request is about to go: one refused or cancelled before dispatch leaves them for the next.
    const carried = !summary && !auxiliary && session ? [takeOutageNote(session), takeApproachNote(session)].filter(Boolean).join("\n\n") : ""
    // The request as first sent, which the thinking watchdog may stop to ask again (src/thinking-watch.js).
    const first = new AbortController()
    // A full gateway refuses before there is a stream to observe. Its wait goes to the same small
    // timing snapshot as streamed progress; it never becomes a model message or starts a model turn.
    const gateway = { count: 0, attempts: [], onAttempt: options.onGatewayAttempt }
    const sendWatched = async (wire, requestSignal) => {
      const request = {}
      const changed = (waiting) => {
        if (waiting) {
          if (!current()) return
          waitOwners.set(session, request)
        }
        if (!waiting) {
          if (waitOwners.get(session) !== request) return
          waitOwners.delete(session)
        }
        return options.onLive({ sessionID: session, agent, reference, live: { at: Date.now(), ...(waiting ? { waiting } : {}) } })
      }
      const unwatch = options.onLive && !auxiliary ? watchRequestWait(request, changed) : () => {}
      try { return await transport(url, { ...init, headers, body: wire, signal: requestSignal, [REQUEST_WAIT]: request, [GATEWAY_ATTEMPTS]: gateway }) }
      finally {
        requestWaiting(request, undefined)
        unwatch()
      }
    }
    // How the request is sent and budgeted, also when a summary falls back to its plain request.
    const send = (wire) => {
      init.signal?.throwIfAborted()
      return retired() ?? sendWatched(wire, AbortSignal.any([signal, first.signal]))
    }
    const asked = carried ? withLine(noted, carried) : noted
    const budgeting = { key: `${new URL(address).origin}|${continued.model}`,
      budget: policy?.budgets?.[role], uncapped: policy?.uncapped?.[role],
      limits: summary ? {} : { context, size: policy?.vision ? promptSize(continued).textChars : init.body.length, charsPerToken: scale ?? perToken } }
    const fitting = { context, scale, imageBudget, frame }
    // A summary's plain request, sent when its cache-reuse form fails or a summary stops empty (retrySummary).
    const sendPlain = () => sendBudgeted(send, asked, { ...budgeting, prepare: (value) => fitSummary(value, undefined, fitting, options) })
    const delivered = await sendBudgeted(send, asked, { ...budgeting, prepare: summary ? (value) => fitSummary(value, cache, fitting, options) : undefined }).then(async (sent) => {
      if (!reused(sent.body) || sent.response.ok) return sent
      // The server refused the cache-reuse form (a size estimate that did not hold, a setting it does not
      // take): the plain request goes instead, within the same request.
      await sent.response.body?.cancel().catch(() => {})
      return sendPlain()
    }).catch((error) => {
      // A network failure may be retried with the same SDK headers. Its frame
      // remains byte-bounded until success, caller abort, a new header or disposal.
      if (!continued.stream || init.signal?.aborted || error?.name === "AbortError") options.forgetFrame?.(frame)
      throw error
    })
    const wire = delivered.wire
    const body = delivered.body
    const raw = promptRetry(delivered.response)
    // What a guard did to the reply, for its log line (options.onGuard).
    const guard = (entry) => void Promise.resolve().then(() => options.onGuard?.({ ...entry, session, agent, role, reference, model: body.model, server: new URL(address).host })).catch(() => {})
    // A runtime whose summary request NurelCode no longer reads falls back silently: said, not hidden.
    const drift = summary ? summaryDrift(plain) : undefined
    if (drift) guard({ guard: "runtime-drift", outcome: "fallback", reason: drift, runtime: CAPABILITIES.version ?? null })
    // A thinking model on a server that takes no thinking cap (or refused the one it was found to
    // take: this request went without it) is watched while it reasons before acting.
    const cap = policy?.budgets?.[role]?.field
    const capped = cap && (cap === "custom_params.thinking_budget" ? body.custom_params?.thinking_budget !== undefined : body[cap] !== undefined)
    const adaptive = role === "coder" && decision?.phase && askedLevel(body, decision.profile) === decision.level ? decision : undefined
    const routine = adaptive && ["inspect", "check", "submit"].includes(adaptive.phase)
    const visual = role === "coder" && policy?.imageWatch && body.messages?.some((message) =>
      Array.isArray(message.content) && message.content.some((part) => part?.type === "image_url" && part.image_url?.url))
    const watch = visual ? policy.imageWatch : routine ? policy?.adaptiveWatch : policy?.watch?.[role]
    // A fallback or long prompt can leave much less room than at launch.
    // Keep the role's answer share on the actual request, using the same
    // one-shot watchdog. Explicit limits and gateway extend stay in control.
    const room = Math.min(delivered.maxTokens ?? Infinity, budget?.maxOutput ?? Infinity)
    const automatic = watch && room > 0 && policy.autoWatch?.includes(role)
    // Use the coder inspection allowance only after a discovery step, when both
    // Main and Connect chose low. Keep that effort on the single advised retry.
    const lowMain = automatic && role === "coordinator" && options.roles?.[agent] === role && !thinking
      && raw.headers.get("x-nurel-effort") === "low" && askedLevel(body, policy.effort) === "low"
    const inspection = lowMain && followsBatch(body, inspectionCall)
    const share = OUTPUT_ROLES[inspection ? "coder" : role]
    const limit = automatic && share
      ? Math.min(watch, inspection ? share.thinking : Infinity, Math.max(4096, Math.floor(room * share.thinking / (share.thinking + share.answer)))) : watch
    const threshold = !summary && !auxiliary && body.stream && !capped ? limit : undefined
    const settings = policy?.roles?.coordinator ?? {}
    const planning = options.planningWindow && lowMain && agent === "nurel" && threshold === share.thinking
      && !inspection && policy.effort?.recommended === "low" && !policy.budgets?.coordinator?.manual
      && !["thinkingTokens", "thinkingGateway", "thinkingWall", "maxOutputTokens"].some((key) => (settings[key] ?? policy[key]) !== undefined)
      && (!raw.headers.has(THINKING_HEADER) || ["off", "observe"].includes(thinkingMode(raw.headers)))
      && followsBatch(body, (call) => [PLAN_TOOL, "workflow_plan_set"].includes(call.function?.name))
      ? await options.planningWindow().then(planningLimit).catch(() => undefined) : undefined
    const timing = { sessionID: session, agent, reference, continuation, ...(options.reviewID ? { reviewID: options.reviewID } : {}), ...(body.id_slot !== undefined ? { slot: body.id_slot } : {}),
      ...(delivered.maxTokens !== undefined ? { maxTokens: delivered.maxTokens } : {}) }
    const normal = !summary && cacheable && raw.ok && current() ? requestPrefix(body) : undefined
    if (normal) {
      for (const field of ["charsPerToken", "imageBudget", "imagePrefix"])
        if (pending?.[field] !== undefined) normal[field] = pending[field]
    }
    // A retry can remove carried template fields. Prove the final body, then
    // publish its prefix and certificate together only when its stream finishes.
    const proved = normal && body.stream ? await options.prepareFrame?.(frame, body, frameContext) : undefined
    if (normal && !body.stream && current()) {
      keepRequest(key, normal)
      await savePrefix(key, normal)
    }
    // A tool call the model wrote as text where its server found none (src/tool-markup.js). The syntaxes
    // a reply may write follow the model that wrote it as its server names it now (for a gateway role,
    // the alias that answered), never a name another model has taken over.
    const offered = policy?.toolMarkup && !summary && !auxiliary && body.tool_choice !== "none" ? offeredTools(body.tools) : new Map()
    const markupModel = (answer) => offered.size ? Promise.resolve().then(() => options.markupName?.(reference, answer.headers.get("x-nurel-model") ?? undefined)).catch(() => undefined) : undefined
    // The request's attempts, in order: the first, and the one the thinking watchdog may send instead
    // with its advice (and maybe a lower effort). Each owns the body and wire it sent, when it was sent,
    // the response that answered it, the model that served it and, for the first alone, the proof of its
    // wire; only the last, the one the server completed, publishes any of them
    // (docs/superpowers/specs/2026-10-24-reply-lifetime.md, section 4). Where a retry begins, the reply's
    // reader starts every observer after the one that asked again afresh (src/reply-stream.js restart). A
    // reply a nurel gateway runs in extend mode is the gateway's to bound: the watchdog defers to it while
    // the attempt's own lifetime holds it to its contract (src/thinking-watch.js, src/reply-lifetime.js).
    const attempts = [{ body, wire, sentAt: started, response: raw, named: await markupModel(raw), proof: proved?.proof }]
    // A summary sent in its cache-reuse form carries the session's tool settings, whatever its tool_choice, and
    // may answer with a call; any summary may stop empty or reasoning-only. Either retries once with the plain
    // request (retrySummary).
    const asker = threshold ? watchThinking({ threshold, planning, body, effort: inspection ? undefined : decision?.profile ?? policy.effort, timing, stop: (reason) => first.abort(reason), onTrip: (trip) => guard({ guard: "thinking", ...trip }),
      lifetime: () => openExtend(session),
      async reissue(advised) {
        if (frame && !options.currentFrame?.(frame)) throw new Error("NurelCode: this native generation was retired; its reply was not asked again.")
        const resent = { body: advised, wire: JSON.stringify(advised), sentAt: (options.now ?? (() => performance.now()))() }
        const answer = await sendWatched(resent.wire, signal).then(promptRetry)
        attempts.push({ ...resent, response: answer, named: await markupModel(answer) })
        return answer
      } }) : summary && body.stream ? retrySummary({
      toolCall: reused(body),
      async resend(reason) {
        const sentAt = (options.now ?? (() => performance.now()))()
        const again = await sendPlain()
        attempts.push({ body: again.body, wire: again.wire, sentAt, response: again.response })
        guard({ guard: "summary", outcome: reason === "empty" ? "empty" : "plain" })
        return again.response
      } }) : undefined
    const slotShared = traced && raw.ok && claimSlot(address, body.id_slot, traced)
    let tracing
    if (!body.stream || !raw.ok && raw.status < 500 && ![408, 409, 425, 429].includes(raw.status)) options.forgetFrame?.(frame)
    const timed = (options.onTiming || frame) && body.stream ? observeRequest(timing, started, {
      ...options, lifetime: () => openExtend(session), attempt: () => attempts.at(-1), onLive: options.onLive && ((record) => {
        if (!current()) return
        waitOwners.delete(session)
        return options.onLive(record)
      }),
      flushTiming: () => writes.has(key) || tracing !== undefined, onTiming(record) {
        const owned = current()
        if (record.outcome === "stalled") guard({ guard: "stall", outcome: "stopped" })
        const done = attempts.at(-1)
        if (gateway.count) record.gateway = { parent: gateway.parent, count: gateway.count, attempts: gateway.attempts, role,
          ...(gateway.count > gateway.attempts.length ? { truncated: true } : {}),
          ...(typeof sent.model === "string" && sent.model.length <= 192 ? { requested: sent.model } : {}) }
        const requested = askedLevel(done.body, adaptive?.profile ?? policy?.effort)
        if (typeof requested === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(requested)) record.requestedEffort = requested
        const forwarded = done.response.headers.get("x-nurel-effort")
        if (forwarded && /^[a-z][a-z0-9-]{0,31}$/.test(forwarded)) record.forwardedEffort = forwarded
        if (adaptive) record.effortPhase = adaptive.phase
        // What served the completed attempt: the alias a gateway names, else what runs under the model's
        // name, so a cache lost to a model swapped in under that name reads as a model switch.
        const printed = traced && done.response.ok ? fingerprint(done.body, { reference, slot: done.body.id_slot, agent, served: done.response.headers.get("x-nurel-model") ?? policy?.identity }) : undefined
        if (owned && printed && record.outcome === "ended" && record.finish) {
          const at = Date.now()
          const outcome = cacheOutcome({ previous, next: printed, change: divergence(previous, printed), record, gapMs: previous ? at - previous.at : undefined, slotShared, reference })
          if (outcome.lost >= MISS_TOKENS && outcome.cause !== "new-session") record.cacheMiss = { lost: outcome.lost, cause: outcome.cause }
          // Logged once the trace is saved, so a restart compares with the request the log names.
          const entry = { v: 1, at, session, agent, reference, ...(body.id_slot !== undefined ? { slot: body.id_slot } : {}), ...(previous?.resumed ? { resumed: true } : {}),
            ...outcome, ...(previous ? { gapMs: at - previous.at } : {}), ...(Number.isFinite(record.firstByteMs) ? { firstByteMs: Math.round(record.firstByteMs) } : {}) }
          tracing = prefixes.keepTrace(traced, { ...printed, ...(outcome.total !== undefined ? { total: outcome.total } : {}), at }).then(() => prefixes.log(entry))
        }
        if (owned && record.outcome === "ended" && record.finish) {
          completed.delete(key)
          // Compaction changes the active history; its first normal turn need not reuse it.
          if (!summary && !auxiliary) completed.add(key)
          if (completed.size > 64) completed.delete(completed.values().next().value)
        }
        if (owned && !auxiliary) options.forgetImages?.(session)
        if (owned && session && record.outcome === "ended" && record.finish) {
          // The completed attempt's carried fields; a cached-history certificate only where it is the
          // first, whose wire was proved (a retry's advice is in no stored history, so none would hold).
          if (normal) {
            normal.fields = requestPrefix(done.body)?.fields ?? normal.fields
            if (done.proof && frame && options.currentFrame?.(frame)) normal.historyProof = done.proof
            keepRequest(key, normal)
          }
          const prefix = requests.get(key)
          const size = !summary && !auxiliary ? promptSize(done.body) : undefined
          const serverTokens = Number.isSafeInteger(record.server?.prompt_n) && Number.isSafeInteger(record.server?.cache_n)
            ? record.server.prompt_n + record.server.cache_n : 0
          const tokens = Number.isSafeInteger(serverTokens) && serverTokens > 0 ? serverTokens : record.inputTokens ?? 0
          const ratio = size && tokens > 0 ? (size.images ? size.textChars : done.wire.length) / tokens : undefined
          const engineCount = Number.isSafeInteger(serverTokens) && serverTokens > 0
          const calibrated = engineCount || ratio >= 1.5 && ratio <= 8
          if (!summary && !auxiliary && tokens > 0) {
            // Cached-only usage can imply hundreds of chars/token. Do not clamp
            // that into a plausible calibration. Visual input can legitimately
            // have a low text ratio, so its API token anchor remains separate.
            if (calibrated) {
              scales.delete(key)
              scales.set(key, Math.min(8, Math.max(1.5, ratio)))
              if (scales.size > 64) scales.delete(scales.keys().next().value)
            }
            if (prefix) {
              if (calibrated) prefix.charsPerToken = scales.get(key)
              if (size.images && size.immutable && (engineCount || ratio <= 8)) prefix.imageBudget = { images: size.images, textChars: size.textChars, tokens }
              if (!size.images || !size.immutable) delete prefix.imageBudget
            }
          }
          // The summary guard may still reject a stop frame (empty/reasoning-only).
          // Preserve the normal measurement until a completed normal turn replaces it.
          const retired = !summary && prefix?.imageBudget && !size?.images
          if (retired) delete prefix.imageBudget
          if (prefix && normal) {
            savePrefix(key, prefix)
          }
        }
        if (owned && cacheable) epochs.delete(session)
        options.forgetFrame?.(frame)
        if (owned) try { Promise.resolve(options.onTiming?.(record)).catch(() => {}) } catch {}
        // The native CLI can exit as soon as it receives the terminal chunk.
        // Flush the critical prefix measurement and the trace before that chunk is delivered.
        return Promise.all([writes.get(key), tracing])
      },
    }) : undefined
    // Every final markup block found is logged, and one that cannot be run leaves the session's next
    // request a note; only a completed attempt finishes, so only it reports one.
    const onOutcome = (found) => {
      if (found.outcome === "unrecovered" && session) {
        notes.delete(session)
        notes.set(session, markupNote(found))
        if (notes.size > 64) notes.delete(notes.keys().next().value)
      }
      guard({ guard: "tool-call", outcome: found.outcome, syntax: found.syntax, channel: found.channel, ...(found.call ? { tool: found.call.name } : { reason: found.reason }) })
    }
    try {
      // A repetition stop is logged with its evidence: why it stopped, the repeated unit and the stream's end.
      const onStop = (stop) => guard({ guard: "repetition", outcome: "stopped", check: stop.check, channel: stop.channel, stop })
      const model = () => attempts.at(-1).named ?? body.model
      if (!raw.ok || !raw.headers.get("content-type")?.includes("text/event-stream")) {
        if (summary && raw.ok) throw unstreamedSummary(raw, controller)
        return recoverToolCalls(raw, { offered, model, onOutcome })
      }
      // The reply's one reader (src/reply-stream.js), its observers in order. A summary's anchors are built
      // from the fullest history it has before fitting, its cache-reuse form's when it has one (the runtime
      // cuts each tool result in its own to 2,000 characters), so what fitting left out keeps its paths,
      // commits, errors and user messages. Timing records what was generated; counts show the runtime what
      // an extend reply leaves in the conversation (src/thinking-continuity.js), each attempt by its own mode.
      return replyStream(raw, { abort: controller, observers: [asker, timed, summary ? guardCompaction(anchorBlock({ messages: cache?.messages ?? asked.messages })) : undefined,
        policy?.repetitionGuard === false || !body.stream ? undefined : repetitionGuard(onStop),
        toolMarkup({ offered, model, onOutcome }),
        conversationCounts({ keepsReasoning: policy?.reasoningRetention !== "current-turn", retried: Boolean(asker) })] })
    } catch (error) { options.forgetFrame?.(frame); throw error }
  }
}

// Only a first attempt after planning can yield early. Measure generation from
// the first reasoning output, excluding connection and prompt latency. Leave
// room for one normal reply before verification, never a third attempt.
function planningLimit(window) {
  if (!window) return
  const now = window.now ?? Date.now
  const full = OUTPUT_ROLES.coordinator.thinking + OUTPUT_ROLES.coordinator.answer
  const sample = {}
  return (tokens) => {
    if (tokens <= (sample.last ?? 0)) return
    sample.last = tokens
    const at = now()
    sample.first ??= { at, tokens }
    if (tokens < OUTPUT_ROLES.coder.thinking || tokens < 4 * sample.first.tokens || at <= sample.first.at || at >= window.verify) return
    const rate = (tokens - sample.first.tokens) / (at - sample.first.at)
    if ((window.until - at) * rate < full || (window.verify - at) * rate < OUTPUT_ROLES.coordinator.answer) return
    return Math.max(OUTPUT_ROLES.coder.thinking, Math.floor(tokens + (window.verify - at) * rate - full))
  }
}

// A scheduling hint only. Recognize the last complete batch of matching calls,
// never shell output, previous turns, or a batch mixed with work or unknown tools.
function followsBatch(body, accepts) {
  if (!body.tools?.length || ![undefined, "auto", "required"].includes(body.tool_choice) || body.messages?.at(-1)?.role !== "tool") return false
  const index = body.messages.findLastIndex((message) => message.role !== "tool")
  const step = body.messages[index]
  const calls = step?.tool_calls
  if (step?.role !== "assistant" || !Array.isArray(calls) || calls.length !== body.messages.length - index - 1) return false
  const results = new Set(body.messages.slice(index + 1).map((message) => message.tool_call_id))
  return calls.every((call) => call?.id && results.delete(call.id) && accepts(call))
}

function inspectionCall(call) {
  const name = call.function?.name
  if (name !== SHELL_TOOL) return [...INSPECTION_TOOLS, "workflow_agents_status", "workflow_task_status", "workflow_goal_status", "workflow_team_stats", "workflow_team_guide"].includes(name)
  try {
    return inspectionCommand(JSON.parse(call.function.arguments)?.command)
  } catch { return false }
}

/**
 * The summary request that goes, for its final budget (`request`, the plain one): its cache-reuse form
 * (`cache`, src/compaction-cache.js continueFromCache) only as it is, when its frame is still current and it
 * fits, as shrinking it would cost the reuse it is for; else the plain request, fitted by the shrink ladder:
 * as it is, then with its images out (the text still names each one), then with its oldest serialized
 * entries out (reduceSummaryRequest). Refused only when even that leaves it over the context, with one
 * step: start a new session.
 */
function fitSummary(request, cache, fitting, options) {
  const fits = (body) => summaryFits(body, fitting.context, fitting.scale, fitting.imageBudget)
  const cached = cache && options.currentFrame?.(fitting.frame) && continueFromCache(cache.fields, request, cache.messages)
  if (cached && fits(cached)) return { body: cached }
  if (fits(request)) return { body: request }
  const textual = { ...request, messages: request.messages.map((message) => !Array.isArray(message.content) ? message : { ...message,
    content: message.content.map((part) => part?.type === "image_url" ? { type: "text", text: "[image omitted to fit the summary request]" } : part) }) }
  if (fits(textual)) return { body: textual }
  const reduced = reduceSummaryRequest(textual, fitting.context, fitting.scale)
  if (fits(reduced.body)) return { body: reduced.body }
  options.forgetFrame?.(fitting.frame)
  return { body: reduced.body, response: Response.json({ error: { message: reduced.bare
    ? "NurelCode: the summary request does not fit the context even with only the summary instruction and your newest message left in it; history was preserved. Start a new session and give it a shorter version of that message."
    : "NurelCode: the summary request does not fit the context, and part of it is in a form NurelCode cannot shorten; history was preserved. Start a new session.", type: "nurel_summary_oversize" } }, { status: 400 }) }
}

// A normal request is sent with the session's frozen system prompt and tools; a summary request
// only keeps the notes in place, its system prompt and tools coming from compaction-cache.js.
async function stableRequest(body, prefixes, session, agent) {
  if (!prefixes || !session || transcript.isAuxiliaryAgent(agent)) return { body }
  const state = await prefixes.stability(session)
  return agent === transcript.summaryAgent ? { body: withNotes(body, state), state } : stabilize(body, state, agent)
}

// The stability record and last finished request of each recent session, read from the
// workspace's prefix state once per process; a trace read from disk marks a resumed session.
// One per store: every provider's fetch sees the same records, also when a session switches model.
const PREFIXES = new WeakMap()
function sessionPrefixes(store) {
  if (!PREFIXES.has(store)) PREFIXES.set(store, prefixMemory(store))
  return PREFIXES.get(store)
}

function prefixMemory(store) {
  const stabilities = new Map()
  const traces = new Map()
  // Sessions that sent a request in this process: only another process's trace means a resume.
  const active = new Set()
  trackSizes("prefix-memory", { stabilities, traces, active })
  const remember = (map, session, value) => {
    map.delete(session)
    map.set(session, value)
    if (map.size > 64) map.delete(map.keys().next().value)
  }
  // A session with no record yet is looked up again: a fork's inherited record can appear on disk.
  const cached = (map, load, marked = false) => async (session) => {
    const loaded = map.has(session) ? undefined : await load(session)
    // Another request may update memory while this disk read is outstanding.
    const value = map.get(session) ?? (loaded && marked && !active.has(session) ? { ...loaded, resumed: true } : loaded)
    if (value) remember(map, session, value)
    return value
  }
  return {
    stability: cached(stabilities, store.loadStability),
    trace: cached(traces, store.loadTrace, true),
    keepStability(session, value) { remember(stabilities, session, value); return store.saveStability(session, value) },
    keepTrace(session, value) {
      active.add(session)
      if (active.size > 4096) active.delete(active.values().next().value)
      remember(traces, session, value)
      return store.saveTrace(session, value)
    },
    log: (entry) => store.log(entry),
  }
}

// llama.cpp answers 503 while it (re)loads its model. Runtime 1.4.3 retries a 503
// that has headers but no retry hint on a doubling delay with no cap, so after a
// server restart a session could sleep for many minutes; ask for a retry every 3 s.
function promptRetry(response) {
  if (response.status !== 503 || response.headers.has("retry-after") || response.headers.has("retry-after-ms")) return response
  const headers = new Headers(response.headers)
  headers.set("retry-after-ms", "3000")
  // Fetch already decoded the body: its length and encoding on the wire describe none it carries.
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

// A /btw side question's message (marked nurelSide by the council) does not start a new turn: its
// fork keeps the reasoning main's last request carried, so that request stays its cached prefix.
// A reply a gateway folded goes back with its canonical reasoning alone (foldedReasoning). A reply the
// thinking watchdog stopped and asked again keeps only what came after its last mark
// (src/thinking-watch.js): the stopped attempt's reasoning, and its text where a server left a <think>
// block, never go back to the model. One it reported is dropped like a repetition stop, and so is a
// reply a model outage ended (src/model-outage.js), should the runtime ever replay one. Every cut is
// whole or at a mark: none keeps text from before a reply's last fold marker without the memory after it.
export function retainReasoning(messages, policies) {
  const lastUser = messages.findLastIndex((message) => conversationalUser(message) && !message.parts?.some((part) => part.metadata?.nurelSide === true))
  const model = messages[lastUser]?.info.model
  const policy = model && policies[`${model.providerID}/${model.modelID}`]
  return messages.map((stored, index) => {
    if (stored.info.role !== "assistant") return stored
    const message = foldedReasoning(stored)
    const error = JSON.stringify(message.info.error ?? {})
    const stalled = error.includes(REPETITION_ERROR) || error.includes(THINKING_ERROR) || Boolean(replyOutage(message.info))
    const old = policy?.reasoningRetention === "current-turn" && index < lastUser
    const written = (part) => ["reasoning", "text"].includes(part.type)
    const last = message.parts.findLastIndex((part) => written(part) && part.text?.includes(WATCH_MARK))
    if (!stalled && !old && last < 0) return message
    // A stopped attempt only ever thinks: what it wrote is every reasoning and text part up to the last mark.
    const kept = last < 0 ? message.parts : message.parts.flatMap((part, position) => !written(part) || position > last ? [part]
      : position < last || !afterWatchMark(part.text).trim() ? [] : [{ ...part, text: afterWatchMark(part.text) }])
    return { ...message, parts: stalled || old ? kept.filter((part) => part.type !== "reasoning" && (!stalled || part.type !== "text")) : kept }
  })
}

/**
 * The reasoning a later request carries for a reply a nurel gateway folded in extend mode: its
 * canonical reasoning alone, everything after the last fold marker (src/thinking-continuity.js), which
 * is exactly what the engine saw last; reasoning parts before the one holding that marker go too. The
 * stored reply keeps all of it, for display. The same stored reply always gives the same bytes, so
 * the prompt stays cached, and they match the cut the gateway itself makes. A reply without a marker
 * goes back as stored.
 */
export function foldedReasoning(message) {
  const last = message.parts.findLastIndex((part) => part.type === "reasoning" && typeof part.text === "string" && foldMarked(part.text))
  if (last < 0) return message
  return { ...message, parts: message.parts.flatMap((part, index) => part.type !== "reasoning" || index > last ? [part] : index < last ? [] : [{ ...part, text: canonicalReasoning(part.text) }]) }
}

// Honor an existing legacy/emergency cutoff without moving it on ordinary turns.
// A size-based move rewrites the cached prefix and can force minutes of rereading
// while reclaiming little space. Context growth is handled by compaction instead.
export function boundReasoning(messages, _policy, cutoff) {
  // Use message order: imported ids need not sort chronologically. A cutoff
  // outside the active history (after compaction) strips nothing.
  const index = messages.findIndex((message) => message.info.id === cutoff)
  return { cutoff, messages: index < 0 ? messages : messages.map((message, position) => message.info.role === "assistant" && position < index
    ? { ...message, parts: message.parts.filter((part) => part.type !== "reasoning") } : message) }
}

// A tool result longer than `over`, before the prune cutoff, keeps its first `head` and last `tail` characters.
const PRUNE = { over: 8192, head: 4096, tail: 1024 }

/**
 * Old reasoning and long old results, cut once compaction is near (dsh's prune-at-compaction). Before
 * `cutoff` (a message id, by position as for boundReasoning), each reply but a summary loses its
 * reasoning, and each tool result over 8,192 characters keeps its first 4,096 and last 1,024, so a
 * notice the runtime or the spill left at either end stays. The same cutoff always gives the same
 * bytes; a cutoff outside the active history prunes nothing.
 */
export function pruneHistory(messages, cutoff) {
  const index = cutoff ? messages.findIndex((message) => message.info.id === cutoff) : -1
  return index < 0 ? messages : messages.map((message, position) => position < index ? prunedMessage(message) : message)
}

function prunedMessage(message) {
  if (message.info.role !== "assistant" || transcript.isSummary(message.info)) return message
  return { ...message, parts: message.parts.filter((part) => part.type !== "reasoning").map((part) => part.type !== "tool" || part.state?.status !== "completed"
    || typeof part.state.output !== "string" || part.state.output.length <= PRUNE.over ? part : { ...part, state: { ...part.state,
      output: `${part.state.output.slice(0, PRUNE.head)}\n\n[… ${part.state.output.length - PRUNE.head - PRUNE.tail} characters of this earlier result were pruned before compaction …]\n\n${part.state.output.slice(-PRUNE.tail)}` } }) }
}

/**
 * Where pruneHistory starts. The runtime chooses to compact from its stored count of the newest reply,
 * before this hook runs (when a step finishes, and again when its loop starts), so pruning can keep a
 * compaction from being chosen but never stop one already chosen. It acts a reply ahead: when this
 * request, plus two replies' growth (at least `room`, at most a quarter of the trigger), would reach the
 * runtime's trigger (policy.trigger) and pruning everything before the turn in progress brings that back
 * under. The reply to this request is then counted under the trigger, and so is the next one if it grows
 * like the last. It also moves at the first request after a summary, which the server reads anew.
 * Otherwise the cutoff stays and so does every byte of the prefix. A summary's head never moves it: the
 * runtime announced it (`summary`), or its newest reply is already counted at the trigger, which the
 * runtime compacts before any normal request; so a summary reads the prefix the requests before it read.
 * Never per turn: dropping reasoning each turn made a 108K resume read 98K tokens again. Savings and
 * growth count only messages the runtime sends the model (a failed reply is left out).
 */
export function pruneCutoff(messages, policy, cutoff, { summary = false, charsPerToken = 3 } = {}) {
  const turn = messages.findLastIndex(conversationalUser)
  if (summary || !policy?.trigger || turn < 0 || messages.findLastIndex((message) => message.info.role === "user") !== turn || messages[turn].info.id === cutoff) return cutoff
  const index = messages.findLastIndex((message) => message.info.role === "assistant" && transcript.isComplete(message.info) && !message.info.error)
  const newest = messages[index]
  const current = pruneHistory(messages, cutoff)
  const saved = () => current.slice(0, turn).filter(transcript.replayed)
    .reduce((sum, message) => sum + JSON.stringify(message.parts).length - JSON.stringify(prunedMessage(message).parts).length, 0)
  if (transcript.isSummary(newest?.info)) return saved() > 0 ? messages[turn].info.id : cutoff
  const tokens = newest?.info.tokens
  const counted = tokens && (tokens.total || (tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0))
  if (!counted || counted >= policy.trigger) return cutoff
  // What followed the counted reply, as the model gets it: its results and the messages after it.
  const later = Math.ceil((newest.parts.filter((part) => part.type === "tool").reduce((sum, part) => sum + String(part.state?.output ?? "").length, 0)
    + JSON.stringify(current.slice(index + 1).filter(transcript.replayed).map((message) => message.parts)).length) / charsPerToken)
  const pressure = counted + later
  const room = Math.max(4096, Math.ceil(policy.trigger * 0.03))
  const margin = Math.min(Math.max(room, 2 * ((tokens.output ?? 0) + later)), Math.ceil(policy.trigger / 4))
  if (pressure + margin < policy.trigger) return cutoff
  return pressure - Math.ceil(saved() / charsPerToken) + margin < policy.trigger ? messages[turn].info.id : cutoff
}

// Each session's reasoning cutoff (or, in folder prune-cutoffs, its prune cutoff), persisted so a
// restarted harness replays the same prefix.
export function reasoningCutoffs(workspace, name = "reasoning-cutoffs") {
  const folder = workspace && path.join(workspace, ".nurel", name)
  // Cutoffs of sessions nothing resumed for long go (src/stale-files.js).
  if (folder) void evictStale(folder)
  return {
    read: async (sessionID) => folder ? readFile(path.join(folder, `${sessionID}.json`), "utf8").then((text) => {
      void touch(path.join(folder, `${sessionID}.json`))
      return JSON.parse(text).cutoff
    }).catch(() => undefined) : undefined,
    async write(sessionID, cutoff) {
      if (!folder) return
      await mkdir(folder, { recursive: true })
      const temporary = path.join(folder, `${sessionID}.${randomUUID()}.tmp`)
      await writeFile(temporary, JSON.stringify({ cutoff }), { mode: 0o600 })
      await rename(temporary, path.join(folder, `${sessionID}.json`))
    },
  }
}

// A cutoff store (reasoningCutoffs) with the values this process read or wrote last kept in memory,
// for the `limit` sessions used most recently: one used again after that is read from the store, which
// has every value written.
export function keptCutoffs(store, limit = 256) {
  const values = new Map()
  const keep = (sessionID, cutoff) => {
    values.delete(sessionID)
    values.set(sessionID, cutoff)
    if (values.size > limit) values.delete(values.keys().next().value)
    return cutoff
  }
  return {
    read: async (sessionID) => keep(sessionID, values.has(sessionID) ? values.get(sessionID) : await store.read(sessionID)),
    async write(sessionID, cutoff) {
      await store.write(sessionID, cutoff)
      keep(sessionID, cutoff)
    },
    clear: () => values.clear(),
  }
}

// Native compaction adds a user marker to summarize the ongoing turn. Treating
// that marker as a new conversation turn strips its cached reasoning prefix.
export function conversationalUser(message) {
  return message.info.role === "user" && !transcript.isCompactionUser(message)
}

function messageText(message) {
  if (typeof message.content === "string") return message.content
  return Array.isArray(message.content) ? message.content.filter((part) => part?.type === "text").map((part) => part.text).join("") : ""
}
