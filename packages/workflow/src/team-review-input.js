import { isDeepStrictEqual } from "node:util"
import { admittedRoot, compactionUser } from "./team-lineage.js"
import { storedTranscript } from "./team-transcript.js"
import { replyOutage } from "./model-outage.js"
import { transcript } from "./engine/index.js"

// Detached jobs have one runner-planned input. Standalone root reviewers keep
// their existing per-user admission path and must not call this helper.
export async function bindReviewInput({ store, reviewRunner, directory }, hook, output) {
  const actor = await store.actor({ sessionID: hook.sessionID, directory })
  if (actor.role !== "reviewer" || !actor.reviewID || output.message?.role !== "user" || output.message.sessionID !== actor.sessionID)
    throw new Error("Native review input is not its registered reviewer user")
  const { input, reminder } = await reviewRunner.inspect(actor.reviewID)
  const followup = reminder && output.parts?.[0]?.id === reminder.payload.parts[0].id
  if (reminder && !followup) throw new Error("The verdict reminder owns the review's only new native input")
  const payload = input?.stage === "frozen" && (followup ? reminder.payload : input.payload)
  if (!payload || hook.agent !== payload.agent || !isDeepStrictEqual(hook.model, payload.model) || output.message.system !== undefined
    || output.parts.length !== 1 || output.parts[0].id !== payload.parts[0].id || output.parts[0].type !== "text"
    || output.parts[0].text !== payload.parts[0].text || output.parts[0].synthetic === true)
    throw new Error("Native review input differs from its frozen model/part or carries a system of its own")
  const binding = { partID: output.parts[0].id, messageID: output.message.id }
  const bound = followup ? await reviewRunner.bindVerdictReminder(actor, binding) : await reviewRunner.bind(actor, binding)
  // Appending the one verdict reminder continues the original review's job.
  // Admitting its native user as a new job would reset the model request cap.
  const root = followup ? input : bound
  await store.admitReviewerJob({ sessionID: actor.sessionID, messageID: root.messageID, deadlineAt: root.deadlineAt })
  await reviewRunner.current(actor, root.messageID)
  return bound
}

export async function reviewUserRoot(options, actor, userID, { signal = options.signal } = {}) {
  if (actor.role !== "reviewer" || !actor.reviewID) throw new Error("Review lineage requires a detached reviewer")
  const { input, reminder } = await options.reviewRunner.inspect(actor.reviewID)
  if (!input || input.stage !== "frozen" || input.status !== "bound" || !input.messageID) throw new Error("Review has no bound frozen input")
  let messages
  if (userID !== input.messageID || reminder?.status === "bound") {
    const roots = new Set([reminder?.status === "bound" ? reminder.messageID : input.messageID])
    messages = await reviewRead(options, actor, (signal) => storedTranscript({ client: options.client, actor, signal, roots }), signal)
    if (!roots.has(admittedRoot(messages, userID, roots)))
      throw new Error("Native review continuation does not belong to the bound input")
  }
  const current = await options.reviewRunner.current(actor, input.messageID)
  if (current.digest !== input.digest || current.id !== input.id) throw new Error("Review input changed during lineage lookup")
  const fresh = (await options.reviewRunner.inspect(actor.reviewID)).reminder
  if (fresh?.digest !== reminder?.digest || fresh?.messageID !== reminder?.messageID || fresh?.status !== reminder?.status)
    throw new Error("Verdict reminder changed during lineage lookup")
  const admitted = fresh?.status === "bound" ? fresh.messageID : input.messageID
  const compacted = messages?.some((message) => compactionUser(message)
    && admittedRoot(messages, message.info.id, new Set([admitted])) === admitted) ?? false
  return { rootID: input.messageID, input: current, messages, compacted }
}

// The reviewer's last turn once the runtime ended its loop. A turn that completed without a
// normal stop and without an error (cut off at a length limit: the runtime ends its loop there as
// if it had stopped) is still this reviewer's final: finished says whether it stopped normally, so
// the runner nudges it for its verdict instead of leaving the review interrupted. A turn that ended
// in an error stays refused: infrastructure is retired, anything else resumes by dispatch.
export async function reviewFinalEvidence(options, actor, assistant) {
  if (!transcript.isComplete(assistant) || assistant.error || assistant.summary === true || assistant.agent !== actor.agent
    || assistant.sessionID !== actor.sessionID || `${assistant.providerID}/${assistant.modelID}` !== actor.snapshot.model.reference) throw new Error("Native review final is not a completed frozen reviewer turn")
  const root = await reviewUserRoot(options, actor, assistant.parentID)
  if (root.compacted) throw new Error("A compacted review cannot supply original-candidate final evidence")
  if (root.messages?.some((message) => message.info.id === assistant.parentID && compactionUser(message)))
    throw new Error("Native review final cannot answer a compaction marker")
  // Recheck the latest message after asynchronous lineage lookup. A stale final
  // cannot settle a later or foreign user even if its original root was valid.
  const response = await reviewRead(options, actor, (signal) => options.client.session.messages({ path: { id: actor.sessionID }, query: { directory: actor.directory, limit: 1 }, signal }))
  const latest = response.data?.length === 1 && response.data[0].info
  if (response.error || !isDeepStrictEqual(latest, assistant)) throw new Error("Native review final changed before settlement")
  await options.reviewRunner.current(actor, root.rootID)
  return { userID: root.rootID, assistantID: assistant.id, finished: transcript.isFinished(assistant) }
}

// Infrastructure retirement needs the same frozen user and fresh native transcript
// as a verdict, but never treats this failed turn as candidate approval.
export async function reviewInfrastructureEvidence(options, actor, assistant) {
  const failure = transcript.failure(assistant)
  const status = failure?.status
  const aborted = failure?.kind === "aborted"
  const unserved = options.reassign && replyOutage(assistant)?.kind === "refused"
  const failed = unserved || aborted || failure?.kind === "overflow"
    || failure?.kind === "api" && (status === 429 || status >= 500 && status <= 599)
  const summary = transcript.isSummary(assistant)
  if (assistant?.role !== "assistant" || !failed && !summary && (!Number.isSafeInteger(assistant.time?.completed)
    || assistant.parentID === (await options.reviewRunner.inspect(actor.reviewID)).input?.messageID)) return
  if (assistant.role !== "assistant" || !(assistant.agent === actor.agent && assistant.summary !== true || summary)
    || assistant.sessionID !== actor.sessionID || `${assistant.providerID}/${assistant.modelID}` !== actor.snapshot.model.reference
    || !Number.isSafeInteger(assistant.time?.completed) || assistant.time.completed < 1)
    throw new Error("Infrastructure review failure is not its frozen reviewer turn")
  const root = await reviewUserRoot(options, actor, assistant.parentID)
  if (summary && !root.compacted) throw new Error("Review summary does not belong to its original frozen input")
  if (!failed && !root.compacted) return
  if (unserved) {
    // The last request alone cannot prove that the reviewer never worked.
    // Refuse a handoff after any model output, tool step or reminder.
    if (root.rootID !== assistant.parentID || root.compacted) return
    const messages = await reviewRead(options, actor, (signal) => storedTranscript({ client: options.client, actor, signal, roots: new Set([root.rootID]) }))
    if (messages[0]?.info.id !== root.rootID || messages[0].info.role !== "user" || !isDeepStrictEqual(messages.at(-1)?.info, assistant)
      || !messages.slice(1).every(({ info, parts }) => info.role === "assistant" && info.parentID === root.rootID
        && info.agent === actor.agent && `${info.providerID}/${info.modelID}` === actor.snapshot.model.reference
        && replyOutage(info)?.kind === "refused" && !info.tokens?.output && !info.tokens?.reasoning
        && !parts.some((part) => !["step-start", "step-finish"].includes(part.type)))) return
  }
  const response = await reviewRead(options, actor, (signal) => options.client.session.messages({ path: { id: actor.sessionID }, query: { directory: actor.directory, limit: 1 }, signal }))
  if (response.error || response.data?.length !== 1 || !isDeepStrictEqual(response.data[0].info, assistant))
    throw new Error("Infrastructure review failure changed before retirement")
  await options.reviewRunner.current(actor, root.rootID)
  return { reason: unserved ? "lane-unavailable" : root.compacted ? "compacted" : aborted ? "aborted" : "native-error", source: root.compacted ? "compaction" : "final",
    userID: root.rootID, assistantID: assistant.id, errorName: assistant.error?.name ?? null, status: Number.isSafeInteger(status) ? status : null }
}

export async function reviewToolEvidence(options, actor, call) {
  const latest = () => reviewRead(options, actor, (signal) => options.client.session.messages({ path: { id: actor.sessionID }, query: { directory: actor.directory, limit: 1 }, signal }))
  const response = await latest()
  const current = response.data?.length === 1 && response.data[0]
  const valid = (message) => transcript.isRunning(message?.info) && message.info.agent === actor.agent && message.info.summary !== true
    && message.info.sessionID === actor.sessionID
    && `${message.info.providerID}/${message.info.modelID}` === actor.snapshot.model.reference
    && message.parts?.some((part) => part.type === "tool" && part.callID === call.callID && part.tool === call.tool && ["pending", "running"].includes(part.state?.status))
  if (response.error || !valid(current)) throw new Error("Native review tool is not its current pending reviewer call")
  const root = await reviewUserRoot(options, actor, current.info.parentID)
  if (root.compacted) throw new Error("A compacted review cannot publish an original-candidate verdict")
  const fresh = await latest()
  const message = fresh.data?.length === 1 && fresh.data[0]
  if (fresh.error || !valid(message) || message.info.id !== current.info.id || message.info.parentID !== current.info.parentID)
    throw new Error("Native review tool changed during lineage lookup")
  await options.reviewRunner.current(actor, root.rootID)
  return { userID: root.rootID, assistantID: current.info.id }
}

// Native clients may ignore cancellation. Race every transcript lookup as well
// as passing its signal, and never past the input's due time: its original deadline, which never
// moves, plus the credit its healthy extend replies earned (src/extend-credit.js).
async function reviewRead(options, actor, action, signal = options.signal) {
  signal?.throwIfAborted()
  const limit = options.nativeTimeoutMs ?? 30000
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2147483647) throw new Error("Invalid native review read timeout")
  const { input, due } = await options.reviewRunner.inspect(actor.reviewID)
  // The due time is judged by the clock of the execution that keeps it.
  const now = options.reviewRunner.now ?? (() => Date.now())
  if (!input || !Number.isSafeInteger(input.deadlineAt) || now() >= due)
    throw new Error("Review native transcript deadline exceeded before dispatch")
  const controller = new AbortController()
  const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])])
  const expired = () => controller.abort(new Error("Review native transcript deadline exceeded; completion is unconfirmed"))
  const timer = setTimeout(expired, Math.max(1, Math.min(limit, due - now())))
  let onAbort
  try {
    const interrupted = new Promise((_, reject) => {
      onAbort = () => reject(combined.reason)
      combined.addEventListener("abort", onAbort, { once: true })
      if (combined.aborted) onAbort()
    })
    return await Promise.race([interrupted, Promise.resolve().then(() => { combined.throwIfAborted(); return action(combined) })])
  } finally {
    clearTimeout(timer)
    combined.removeEventListener("abort", onAbort)
  }
}
