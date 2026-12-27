/**
 * The model the runtime's chat prompt names under its input, and sends with a message (1.19). As its
 * session view opens, the prompt takes the model of the session's latest user message for that
 * message's agent (or, in a session without one, of the first to arrive), and never takes another
 * while the view stays. A model the prompt took wins over the agent's configured model for as long as
 * the runtime's configuration lists it, which it does while any agent uses it (a team's coders on a
 * gateway's @main).
 *
 * NurelCode runs each turn of main or of a chat agent on that agent's model, whatever the prompt sent
 * (src/live-config-plugin.js), and the session records it on the turn's user message. So once main
 * moves to another model, the prompt goes on naming the old one: after main's next message the view
 * opens again, and the prompt takes the model that message ran on.
 *
 * promptModel(taken, seen): taken is what the prompt took, { sessionID, agent, model } ({} before
 * any); seen is the session on screen and its latest user message's agent and model ("provider/model")
 * now. Returns what the prompt holds now and whether to open the view again (reopen), after which the
 * prompt holds seen's model.
 */
export function promptModel(taken, seen) {
  // A view opened on another session (or the home screen) takes that session's latest model afresh.
  if (seen.sessionID !== taken.sessionID) return { taken: { sessionID: seen.sessionID, agent: seen.agent, model: seen.model }, reopen: false }
  if (!seen.model) return { taken, reopen: false }
  // A session without a user message as the view opened takes its first one as it arrives.
  if (!taken.model) return { taken: { ...taken, agent: seen.agent, model: seen.model }, reopen: false }
  // Another agent's message leaves what the prompt took for its agent as it was.
  if (seen.agent !== taken.agent || seen.model === taken.model) return { taken, reopen: false }
  return { taken: { ...taken, model: seen.model }, reopen: true }
}

// The latest user message's agent and model ("provider/model") in messages, as the prompt reads them.
export function latestUserModel(messages) {
  const latest = messages.findLast((message) => message.role === "user")
  return latest?.model?.providerID && latest.model.modelID ? { agent: latest.agent, model: `${latest.model.providerID}/${latest.model.modelID}` } : {}
}
