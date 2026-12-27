import { appendFile } from "node:fs/promises"
import path from "node:path"
import { updateEffort } from "../../src/effort.js"
import { runtimeBarrier } from "./runtime-barrier.js"

// Exercise the real native session loop/AI SDK without opening a socket or
// contacting an inference service. The plugin's auth loader injects Fetch.
export default async function fixtureProvider(_input, options) {
  const state = { main: 0, review: 0, check: 0, active: 0 }
  const participants = ["0:2", "1:0", ...(options.threeSlots ? ["2:0"] : [])]
  const overlap = runtimeBarrier(participants)
  // Effort updates are whole-registry writes. Serialize this fixture's edits so
  // an overlap test does not accidentally test concurrent configuration writes.
  let effortWrites = Promise.resolve()
  const call = (slot, index, name, args) => ({ tool_calls: [{ index: 0, id: `call_${slot}_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  return {
    "chat.params": async (input, output) => appendFile(`${options.trace}.params`, `${JSON.stringify({ agent: input.agent, id: input.model.id, provider: input.model.providerID, options: output.options })}\n`),
    config: async (config) => { config.provider.lan.options.fetch = async (url, init) => {
    if (String(url instanceof Request ? url.url : url) !== "http://fixture.invalid/v1/chat/completions") throw new Error("Unexpected fixture request")
    const body = JSON.parse(init.body)
    const slot = body.id_slot
    if (!(options.threeSlots ? [0, 1, 2] : [0, 1]).includes(slot)) throw new Error("Missing slot affinity on native request")
    const index = slot === 0 ? state.main++ : slot === 1 ? state.review++ : state.check++
    state.active++
    await appendFile(options.trace, `${JSON.stringify({ type: "start", inputShape: url instanceof Request ? "Request" : "URL", slot, index, active: state.active, body })}\n`)
    if (options.registry && slot === 1 && index === 0) await (effortWrites = effortWrites.then(() => updateEffort(options.registry, { machine: true }, "code-review", "max")))
    if (options.registry && slot === 0 && index === (options.threeSlots ? 4 : 2)) await (effortWrites = effortWrites.then(() => updateEffort(options.registry, { machine: true }, "main", "default")))
    // Registry writes and all expected Fetch entries precede the first child
    // responses. In the conflict case the parent also attempted task by index 2.
    if (overlap.enter(`${slot}:${index}`)) {
      await appendFile(options.trace, `${JSON.stringify({ type: "barrier", active: state.active, participants })}\n`)
      overlap.release()
    }
    const taskID = JSON.stringify(body.messages).match(/ses_[a-zA-Z0-9]+/)?.[0]
    const taskIDs = [...new Set([...JSON.stringify(body.messages).matchAll(/ses_[a-zA-Z0-9]+/g)].map(([id]) => id))]
    const parallel = options.threeSlots && slot === 0
      ? index === 0 ? call(slot, index, "todowrite", { todos: [{ content: "Prevent SQL injection", status: "completed", priority: "high" }] })
        : index === 1 ? { tool_calls: [
          ...call(slot, index, "workflow_agent_start", { agent: "code-review", prompt: "Read auth.js and report SQL injection. Do not edit files." }).tool_calls,
          { index: 1, id: "call_project_check", type: "function", function: { name: "workflow_agent_start", arguments: JSON.stringify({ agent: "project-check", prompt: "Goal: prevent SQL injection. Check auth.js and the task list against requirements.md." }) } },
        ] }
          : index === 2 ? call(slot, index, "read", { filePath: path.join(options.directory, "independent.txt") })
            : index === 3 ? call(slot, index, "workflow_agent_result", { task_id: taskIDs[0], wait: true })
              : index === 4 ? call(slot, index, "workflow_agent_result", { task_id: taskIDs[1], wait: true })
                : { content: "Collected both background checks: SQL injection remains; the completed task lacks verification evidence." }
      : undefined
    const delta = parallel ?? (slot === 2
      ? index === 0 ? call(slot, index, "read", { filePath: path.join(options.directory, "requirements.md") }) : { content: "Prevent SQL injection is marked completed but remains unverified; reopen it until the query is parameterized and tested." }
      : slot === 1
      ? index < (options.reviewSteps ?? 1) ? call(slot, index, "read", { filePath: path.join(options.directory, "auth.js") }) : { content: "auth.js:1 SQL injection; use a parameterized query." }
      : index === 0 ? call(slot, index, "workflow_agent_start", { agent: "code-review", prompt: "Read auth.js and report SQL injection. Do not edit files." })
        : index === 1 ? options.conflict ? call(slot, index, "task", { description: "Review again", prompt: "Review auth.js", subagent_type: "code-review" })
          : call(slot, index, "read", { filePath: path.join(options.directory, "independent.txt") })
          : index === 2 ? call(slot, index, "workflow_agent_result", { task_id: taskID, wait: true })
            : { content: "Completed independent work and collected the background review: auth.js:1 SQL injection." })
    return new Response(new ReadableStream({ async start(controller) {
      try {
        if ((slot !== 0 && index === 0) || (slot === 0 && index === 2)) await overlap.wait()
        // A truncated reviewer reply stops at the output limit before its findings.
        const truncated = options.truncated && slot === 1 && index === options.reviewSteps
        const event = { id: "fixture", model: "fixture-glm", choices: [{ index: 0, delta: truncated ? { content: "Still tracing the query builder" } : delta, finish_reason: truncated ? "length" : delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }
        if (options.timings) event.timings = { prompt_n: 98304 + slot, cache_n: 21 + slot, prompt_ms: 83000 + slot, predicted_n: 1212 + slot, predicted_ms: 26000 + slot }
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`))
        controller.close()
      } catch (error) {
        controller.error(error)
      } finally {
        state.active--
        await appendFile(options.trace, `${JSON.stringify({ type: "end", slot, index, active: state.active })}\n`)
      }
    } }), { headers: { "content-type": "text/event-stream" } })
  } },
  }
}
