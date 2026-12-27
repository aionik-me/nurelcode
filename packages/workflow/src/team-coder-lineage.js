import { isDeepStrictEqual } from "node:util"
import { admittedRoot, compactionUser, retriedCompaction } from "./team-lineage.js"
import { compactionRetryTranscript, storedTranscript } from "./team-transcript.js"
import { WRITER } from "./team-writer.js"
import { currentAssistant } from "./team-native.js"
import { transcript } from "./engine/index.js"

// Resolve native compaction users outside metadata locks. Ordinary tool turns
// keep their direct admission fast path and do not reread the whole transcript.
export async function coderUserRoot({ runner, client }, actor, userID, { signal } = {}) {
  if (actor.role !== "coder") throw new Error("Coder lineage requires a registered coder")
  signal?.throwIfAborted()
  // The bound admission and its ownership in one consistent read: on the direct path that is the
  // whole check.
  const bound = await runner.bound(actor)
  if (userID === bound.messageID) return { rootID: bound.messageID, admission: bound, messages: undefined }
  const roots = new Set([bound.messageID])
  const messages = await storedTranscript({ client, actor, signal, roots })
  if (admittedRoot(messages, userID, roots) !== bound.messageID)
    throw new Error("Native coder continuation does not belong to the admitted input")
  // The asynchronous native lookup may race a fix or a runner handoff. This
  // atomic ownership check must still accept the original bound admission.
  const admission = await runner.current(actor, bound.messageID)
  if (admission.id !== bound.id || admission.digest !== bound.digest) throw new Error("Coder admission changed during lineage lookup")
  return { rootID: bound.messageID, admission, messages }
}

export async function coderRequestEvidence({ store, runner, client }, request) {
  request.signal?.throwIfAborted()
  const actor = await store.actor(request.actor)
  if (actor.role !== "coder") throw new Error("Unknown native coder generation actor")
  const assistant = (await currentAssistant(client, actor, request.signal))?.info
  request.signal?.throwIfAborted()
  if (!transcript.isRunning(assistant) || assistant.sessionID !== actor.sessionID
    || assistant.parentID !== request.messageID
    || `${assistant.providerID}/${assistant.modelID}` !== request.modelReference || request.modelReference !== actor.snapshot.model.reference)
    throw new Error("Current native assistant does not match the dispatched coder user/model")
  const root = await coderUserRoot({ runner, client }, actor, assistant.parentID, { signal: request.signal })
  if (assistant.agent === transcript.summaryAgent) {
    const parent = root.messages?.find((message) => message.info.id === assistant.parentID)
    const direct = transcript.isSummary(assistant) && compactionUser(parent)
    if (!direct) {
      const history = root.messages ?? await compactionRetryTranscript({ client, actor, signal: request.signal })
      if (!transcript.isSummary(assistant) || !retriedCompaction(history, assistant))
        throw new Error("Coder summary does not answer a native automatic compaction")
      if (!root.messages) {
        const admission = await runner.current(actor, root.rootID)
        if (admission.id !== root.admission.id || admission.digest !== root.admission.digest)
          throw new Error("Coder admission changed during lineage lookup")
      }
    }
  } else if (assistant.agent !== WRITER) throw new Error("Current native coder assistant has a different agent")
  return { userID: assistant.parentID, assistantID: assistant.id, rootID: root.rootID,
    purpose: assistant.agent === transcript.summaryAgent ? "compaction" : "continuation" }
}

export async function coderToolEvidence({ store, runner, client }, actor, call) {
  const current = await currentAssistant(client, actor)
  const assistant = current?.info
  const task = await store.task(actor.taskID)
  if (!transcript.isRunning(assistant) || assistant.sessionID !== actor.sessionID || assistant.agent !== WRITER
    || `${assistant.providerID}/${assistant.modelID}` !== task.snapshot.model.reference
    || !current.parts?.some((part) => part.type === "tool" && part.callID === call.callID && part.tool === call.tool && ["pending", "running"].includes(part.state?.status)))
    throw new Error("Native coder tool does not match a current pending assistant execution")
  const root = await coderUserRoot({ runner, client }, actor, assistant.parentID)
  // A transcript read can span another native assistant's admission. The
  // original pending call must still be current after resolving its lineage.
  const fresh = await currentAssistant(client, actor)
  if (fresh?.info.id !== assistant.id || !transcript.isRunning(fresh.info) || fresh.info.parentID !== assistant.parentID || fresh.info.sessionID !== actor.sessionID
    || fresh.info.agent !== WRITER
    || `${fresh.info.providerID}/${fresh.info.modelID}` !== task.snapshot.model.reference
    || !fresh.parts?.some((part) => part.type === "tool" && part.callID === call.callID && part.tool === call.tool && ["pending", "running"].includes(part.state?.status)))
    throw new Error("Native coder tool changed during lineage lookup")
  const siblings = fresh.parts.filter((part) => part.type === "tool")
  const paired = siblings.length === 2 && siblings[0].tool === "workflow_task_commit"
    && ["workflow_task_done", "workflow_review_request"].includes(siblings[1].tool)
    && /^[\w-]{1,200}$/.test(siblings[0].callID ?? "") && siblings[0].callID !== siblings[1].callID
  if (["workflow_task_commit", "workflow_task_done", "workflow_review_request", "workflow_task_test"].includes(call.tool) && siblings.length > 1 && !paired)
    throw new Error(`Not run: ${call.tool} must be the ONLY tool call in its step. Call ${call.tool} again by itself now.`)
  if (paired && (siblings[0].state?.status === "error" || siblings[0].state?.metadata?.interrupted === true))
    throw new Error("Not run: paired commit failed or was interrupted; retry the commit alone before submission")
  await runner.current(actor, root.rootID)
  return { userID: root.rootID, assistantID: assistant.id,
    ...(paired && call.tool !== "workflow_task_commit" ? { predecessor: { callID: siblings[0].callID, completed: siblings[0].state?.status === "completed" } } : {}) }
}

// cutOff admits a completed reply cut off at a length limit as the turn's final (src/cut-off.js):
// only the broker completing a stalled turn passes it, never settlement.
export async function coderFinalEvidence({ runner, client }, actor, assistant, { cutOff = false } = {}) {
  if (!(transcript.isFinished(assistant) || cutOff && transcript.isComplete(assistant) && transcript.isCutOff(assistant)) || assistant.agent !== WRITER
    || assistant.sessionID !== actor.sessionID || `${assistant.providerID}/${assistant.modelID}` !== actor.snapshot.model.reference) throw new Error("Native final response is not a completed writer turn")
  const root = await coderUserRoot({ runner, client }, actor, assistant.parentID)
  if (assistant.parentID !== root.rootID && root.messages?.find((message) => message.info.id === assistant.parentID)?.parts.some((part) => part.type === "compaction"))
    throw new Error("Native writer final response cannot answer a compaction marker")
  const response = await client.session.messages({ path: { id: actor.sessionID }, query: { directory: actor.directory, limit: 1 } })
  if (response.error || response.data?.length !== 1 || !isDeepStrictEqual(response.data[0].info, assistant))
    throw new Error("Native coder final changed before completion")
  await runner.current(actor, root.rootID)
  return root
}
