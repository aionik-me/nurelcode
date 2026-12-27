import path from "node:path"
import { realpath } from "node:fs/promises"
import { writerConfig } from "./team-writer.js"
import { withKeys } from "./config.js"
import { admittedRoot, compactionUser, retriedCompaction } from "./team-lineage.js"
import { compactionRetryTranscript, storedTranscript } from "./team-transcript.js"
import { createReviewExecution } from "./team-review-execution.js"
import { reviewUserRoot } from "./team-review-input.js"
import { transcript } from "./engine/index.js"

// Directory lookup enables configuration before native session.create initializes
// the worktree Instance. It grants no session/tool/request authority by itself.
export async function taskForDirectory(store, directory) {
  const canonical = await realpath(directory).catch((error) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  if (canonical === undefined) return
  const id = path.basename(canonical)
  if (!/^task-[a-f0-9]{32}$/.test(id) || canonical !== path.join(store.workspace, ".nurel/worktrees", id)) return
  const task = await store.task(id)
  if (task.worktree !== canonical) throw new Error("Native task directory differs from its immutable identity")
  return task
}

export function configureTaskInstance(config, task, workspace, env = process.env, settings = {}) {
  const frozen = writerConfig(task, workspace, env, settings)
  config.provider = { ...config.provider, ...withKeys(frozen.provider, env) }
  config.agent = { ...config.agent, ...frozen.agent }
  for (const key of ["model", "small_model", "default_agent", "enabled_providers", "compaction", "instructions"]) config[key] = frozen[key]
  return frozen.generation
}

export async function bindTaskInput({ store, runner, directory }, hook, output) {
  const actor = await store.actor({ sessionID: hook.sessionID, directory })
  if (actor.role !== "coder" || output.message?.role !== "user") throw new Error("Native task input is not its registered coder user")
  const current = await runner.inspect(actor.taskID)
  const part = output.parts.find((part) => part.id === current.admission?.payload.parts[0].id)
  if (!part || output.parts.length !== 1 || part.type !== "text" || part.text !== current.admission.payload.parts[0].text
    || hook.agent !== "nurel-writer" || hook.model?.providerID !== current.admission.payload.model.providerID || hook.model?.modelID !== current.admission.payload.model.modelID
    || output.message.system !== undefined) throw new Error("Native task input differs from its frozen model/part or carries a system of its own")
  return runner.bind(actor, { partID: part.id, messageID: output.message.id })
}

// The session's current assistant message: the newest assistant, as long as only user messages
// follow it. A message the user types while a turn runs is stored at once, after the assistant
// that is still generating, and must not make that turn's next request look foreign.
export async function currentAssistant(client, actor, signal) {
  const response = await client.session.messages({ path: { id: actor.sessionID }, query: { directory: actor.directory, limit: 8 }, signal })
  const messages = response.error || !Array.isArray(response.data) ? [] : response.data
  const index = messages.findLastIndex((message) => message.info?.role === "assistant")
  return index >= 0 && messages.slice(index + 1).every((message) => message.info?.role === "user") ? messages[index] : null
}

export async function nativeRequestEvidence({ store, runner, client }, request) {
  request.signal?.throwIfAborted()
  const actor = await store.actor(request.actor)
  if (actor.role === "coder") await runner.current(actor, request.messageID)
  if (!["coder", "coordinator", "reviewer", "council"].includes(actor.role)) throw new Error("Unknown native team generation actor")
  const assistant = (await currentAssistant(client, actor, request.signal))?.info
  request.signal?.throwIfAborted()
  if (!transcript.isRunning(assistant) || assistant.sessionID !== actor.sessionID
    || assistant.parentID !== request.messageID
    || `${assistant.providerID}/${assistant.modelID}` !== request.modelReference)
    throw new Error("Current native assistant does not match the dispatched user/model")
  const summary = transcript.isSummary(assistant)
  if (actor.role === "reviewer") {
    if (actor.reviewID) {
      if (!summary && assistant.agent !== actor.agent) throw new Error("Detached reviewer generation has a different native agent")
      const root = await reviewUserRoot({ store, reviewRunner: createReviewExecution(store), client, signal: request.signal }, actor, request.messageID)
      return { userID: request.messageID, assistantID: assistant.id, jobMessageID: root.rootID, purpose: summary ? "compaction" : "turn" }
    }
    // Automatic compaction users never pass chat.message, so a reviewer generation is
    // charged to the admitted job its strict compaction chain started from.
    const jobs = await store.reviewerJobs(actor.sessionID)
    const transcript = jobs.has(request.messageID) ? [] : await storedTranscript({ client, actor, signal: request.signal, roots: jobs })
    const root = jobs.has(request.messageID) ? request.messageID : admittedRoot(transcript, request.messageID, jobs)
    if (!root) throw new Error("Reviewer generation does not continue an admitted job")
    return { userID: request.messageID, assistantID: assistant.id, jobMessageID: root, purpose: summary ? "compaction" : "turn" }
  }
  if (actor.role === "council") {
    // Like a legacy reviewer: a generation belongs to the admitted turn it continues, a
    // compaction chain included, and only to its member's own model.
    const jobs = await store.councilJobs(actor.sessionID)
    const transcript = jobs.has(request.messageID) ? [] : await storedTranscript({ client, actor, signal: request.signal, roots: jobs })
    const root = jobs.has(request.messageID) ? request.messageID : admittedRoot(transcript, request.messageID, jobs)
    if (!root) throw new Error("Council generation does not continue an admitted turn")
    return { userID: request.messageID, assistantID: assistant.id, jobMessageID: root, purpose: summary ? "compaction" : "turn" }
  }
  if (actor.role === "coordinator" && assistant.agent === transcript.summaryAgent) {
    const parent = (await client.session.message({ path: { id: actor.sessionID, messageID: request.messageID }, query: { directory: actor.directory }, signal: request.signal })).data
    // The user's Compact session command creates a manual marker. Unlike an admitted worker job,
    // main's summary has no job lineage that restricts it to automatic compaction.
    const direct = summary && (compactionUser(parent) || transcript.isManualCompaction(parent))
    const retried = !direct && summary && parent?.info?.role === "user" && Array.isArray(parent.parts)
      && !parent.parts.some((part) => part?.type === "compaction")
      && retriedCompaction(await compactionRetryTranscript({ client, actor, signal: request.signal }), assistant, { manual: true })
    if (!direct && !retried) throw new Error("Coordinator summary does not answer a compaction user")
    return { userID: request.messageID, assistantID: assistant.id, purpose: "compaction" }
  }
  return { userID: request.messageID, assistantID: assistant.id }
}

// A tool is tied to the current native assistant and its still-pending execution,
// rather than trusting a reusable provider call ID as a global identity.
export async function nativeToolEvidence({ store, runner, client }, actor, call) {
  const current = await currentAssistant(client, actor)
  const assistant = current?.info
  const task = await store.task(actor.taskID)
  if (!transcript.isRunning(assistant) || assistant.sessionID !== actor.sessionID
    || `${assistant.providerID}/${assistant.modelID}` !== task.snapshot.model.reference
    || !current.parts?.some((part) => part.type === "tool" && part.callID === call.callID && part.tool === call.tool
      && ["pending", "running"].includes(part.state?.status))) throw new Error("Native task tool does not match a current pending assistant execution")
  await runner.current(actor, assistant.parentID)
  return { userID: assistant.parentID, assistantID: assistant.id }
}
