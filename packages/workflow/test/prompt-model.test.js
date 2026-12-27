import { test } from "node:test"
import assert from "node:assert/strict"
import { latestUserModel, promptModel } from "../src/ui/prompt-model.js"

// Runs seen states through promptModel as the UI's effect does, a reopen opening the view again (the
// home screen, then the session), and returns each state's reopen.
function follow(states) {
  let taken = {}
  return states.map((seen) => {
    const next = promptModel(taken, seen)
    taken = next.reopen ? promptModel(promptModel(taken, {}).taken, seen).taken : next.taken
    return next.reopen
  })
}

test("the prompt keeps the model it took until main's message records another, then the view opens again once", () => {
  const main = (model) => ({ sessionID: "ses_main", agent: "nurel", model })
  assert.deepEqual(follow([main("nurel/@main"), main("nurel/@main"), main("nurel/deepseek"), main("nurel/deepseek")]), [false, false, true, false])
})

test("a view on a session without a message takes the first model to arrive without opening again", () => {
  assert.deepEqual(follow([{ sessionID: "ses_new" }, { sessionID: "ses_new", agent: "nurel", model: "lan/glm" }]), [false, false])
})

test("another session, the home screen or another agent's message never opens the view again", () => {
  assert.deepEqual(follow([
    { sessionID: "ses_main", agent: "nurel", model: "lan/glm" },
    { sessionID: "ses_main", agent: "thinker", model: "lan/think" },
    { sessionID: "ses_other", agent: "nurel", model: "lan/alternate" },
    {},
    { sessionID: "ses_main", agent: "nurel", model: "lan/glm" },
  ]), [false, false, false, false, false])
})

test("the latest user message's agent and model are read as the prompt reads them", () => {
  const user = (agent, providerID, modelID) => ({ role: "user", agent, model: { providerID, modelID } })
  assert.deepEqual(latestUserModel([user("nurel", "lan", "glm"), { role: "assistant", modelID: "x" }, user("nurel", "nurel", "@main"), { role: "assistant" }]),
    { agent: "nurel", model: "nurel/@main" })
  assert.deepEqual(latestUserModel([{ role: "assistant" }]), {})
  assert.deepEqual(latestUserModel([{ role: "user", agent: "nurel" }]), {})
})
