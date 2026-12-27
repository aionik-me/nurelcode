import { writeFile } from "node:fs/promises"
import path from "node:path"
import { createTaskTools } from "../../src/team-tools.js"

// The real broker/admission/tool boundaries with an injected SDK, never an
// inference endpoint. Distinct native IDs let one original coder repair twice.
export function scriptedRepair(setup, { remove = false, content = "resolved\n", finish = "stop", suffix = "" } = {}) {
  const calls = []
  const originalMessages = setup.client.session.messages
  let final
  setup.client.session.messages = async (args) => final ? { data: [final] } : originalMessages(args)
  setup.client.session.prompt = async (args) => {
    calls.push(args)
    const current = await setup.broker.runner.inspect(setup.task.id)
    const actor = { sessionID: setup.task.sessionID, directory: setup.task.worktree }
    await setup.broker.runner.bind(actor, { partID: current.admission.payload.parts[0].id, messageID: `msg_conflict_user${suffix}` })
    const tools = createTaskTools({ store: setup.store, runner: setup.broker.runner, nativeToolEvidence: async () => ({ userID: `msg_conflict_user${suffix}`, assistantID: `msg_conflict_tool${suffix}` }) })
    const tool = remove ? "workflow_conflict_remove" : "write"
    const claim = await tools.admit(actor, { callID: "call_resolve", tool, args: { filePath: "src/api/app.js", content } })
    if (remove) await tools.remove(claim, "src/api/app.js")
    if (!remove) await writeFile(path.join(setup.task.worktree, "src/api/app.js"), content)
    await tools.release(claim)
    final = { info: { id: `msg_conflict_final${suffix}`, parentID: `msg_conflict_user${suffix}`, role: "assistant", agent: "nurel-writer", sessionID: setup.task.sessionID,
      providerID: setup.task.snapshot.model.providerID, modelID: setup.task.snapshot.model.alias, finish, time: { completed: Date.now() } }, parts: [{ type: "text", text: "Resolved" }] }
    return { data: final }
  }
  return calls
}
