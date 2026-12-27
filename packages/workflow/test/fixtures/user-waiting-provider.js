import { appendFile } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"

// Main (slot 0) starts code-review (slot 1) in the background and waits for its findings; the
// user writes during that wait. code-review answers only after main's next request, the one
// that answers the user, so a wait that ignored the user would never end.
export default async function userWaitingProvider(input, options) {
  const state = { turn: 0 }
  const released = Promise.withResolvers()
  const trace = (row) => appendFile(options.trace, `${JSON.stringify(row)}\n`)
  const chunk = (delta, last) => `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: last ? delta.tool_calls ? "tool_calls" : "stop" : null }], ...last ? { usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } } : {} })}\n\n`
  const respond = (...deltas) => new Response(`${deltas.map((delta, index) => chunk(delta, index === deltas.length - 1)).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  const call = (id, name, args) => ({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
  return {
    "chat.message": async (hook) => { if (hook.agent === "nurel") state.session ??= hook.sessionID },
    config: async (config) => {
      config.provider.lan.options.fetch = async (_url, init) => {
        const body = JSON.parse(init.body)
        if (!body.tools) return respond({ content: "Fixture title" })
        if (body.id_slot === 1) {
          await trace({ type: "child-start" })
          await released.promise
          await trace({ type: "child-end" })
          return respond({ content: "auth.js:1 builds SQL from user input." })
        }
        const turn = state.turn++
        const text = JSON.stringify(body.messages)
        await trace({ type: "main", turn, user: text.includes("USER_PING") })
        if (turn === 0) return respond(call("call_start", "workflow_agent_start", { agent: "code-review", prompt: "Review auth.js" }))
        if (turn === 1) {
          state.task = text.match(/ses_[A-Za-z0-9]+/g).at(-1)
          void setTimeout(500).then(() => input.client.session.promptAsync({ path: { id: state.session }, query: { directory: input.directory },
            body: { agent: "nurel", parts: [{ type: "text", text: "USER_PING are you still there?" }] } })).then(() => trace({ type: "user" }))
          return respond(call("call_wait", "workflow_agent_result", { task_id: state.task }))
        }
        if (turn === 2) {
          void setTimeout(500).then(() => released.resolve())
          return respond({ content: "PONG: yes, the review is still running." }, call("call_collect", "workflow_agent_result", { task_id: state.task }))
        }
        return respond({ content: "Collected the background review." })
      }
    },
  }
}
