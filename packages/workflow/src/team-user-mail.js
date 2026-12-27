import { sendMail } from "./team-mail.js"
import { createTaskWakes } from "./team-wakes.js"

// The user writes to a team coder or reviewer from the terminal UI. Native coder and reviewer
// sessions belong to the team broker, so this is team mail from the coordinator, never a chat
// prompt: urgent, and marked as the user's own words by its author field (by: "user"), which only
// this harness path sets. The terminal UI runs apart from the
// broker (the runtime starts its server in a worker), so for a coder it can only queue the
// wake in the store; the root delivers it at the coder's next safe idle boundary
// (drainQueuedWakes). A reviewer reads its mail at its next tool call.
export async function mailFromUser(store, coordinator, { to, text }) {
  const words = typeof text === "string" ? text.trim() : ""
  if (!words) throw new Error("Type a message for the agent first")
  const actor = await store.actor(coordinator).catch(() => undefined)
  if (actor?.role !== "coordinator") throw new Error("This chat is not the team's coordinator, so it has no team to message")
  const wakes = createTaskWakes(store)
  return sendMail(store, actor, { to, intent: "request", urgent: true, body: words }, { wake: (taskID) => wakes.request(taskID), by: "user" })
}
