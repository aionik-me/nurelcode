import assert from "node:assert/strict"
import { appendFile } from "node:fs/promises"
import { attachedSessions } from "../../src/team-attach.js"
import { teamStore } from "../../src/team-store.js"

// A canned provider only: all admission, attachment, prompting, tool execution and
// durable exchange writes run through the actual installed runtime and harness.
export default async function bridgeProvider(input, options) {
  return {
    config: async (config) => {
      config.agent.nurel.permission.workflow_bridge_reply = "allow"
      config.provider.lan.options.fetch = async (url, init) => {
        assert.equal(String(url), "http://fixture.invalid/v1/chat/completions")
        const body = JSON.parse(init.body)
        await appendFile(options.trace, `${JSON.stringify(body)}\n`)
        const request = body.messages.findLastIndex((message) => message.role === "user" && JSON.stringify(message.content).includes("<bridge-message"))
        const tools = body.tools?.map((item) => item.function.name) ?? []
        if (request >= 0 || JSON.stringify(body.messages).includes("BRIDGE ENABLED")) {
          assert.ok(tools.includes("workflow_bridge_reply"), "the resumed session advertises the newly enabled bridge reply tool")
          assert.ok(tools.includes("workflow_bridge_inbox"), "the resumed session advertises the newly enabled bridge inbox tool")
        }
        if (request >= 0) {
          await appendFile(options.attachments, `${JSON.stringify([...await attachedSessions(await teamStore(input.directory, { initialize: false }))])}\n`)
        }
        const results = request < 0 ? [] : body.messages.slice(request + 1).filter((message) => message.role === "tool")
        if (results.length) assert.match(JSON.stringify(results[0].content), /Posted #2 to claude/)
        if (results.length > 1) assert.match(JSON.stringify(results[1].content), /Posted #3 to claude/)
        const delta = request >= 0 && results.length < 2
          ? { tool_calls: [{ index: 0, id: `call_bridge_${results.length}`, type: "function", function: {
            name: "workflow_bridge_reply", arguments: JSON.stringify({ to: "claude", re: 1,
              kind: results.length ? "result" : "accept", subject: "Private bridge request",
              body: results.length ? "Completed the bounded fixture request." : "Accepted: answer the private request without starting tasks.",
            }),
          } }] }
          : { content: request >= 0 ? "BRIDGE REPLY COMPLETE" : tools.includes("workflow_bridge_reply") ? "BRIDGE ENABLED AND READY" : "BRIDGE ORIGINAL COMPLETE" }
        return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      }
    },
    event: async ({ event }) => {
      if (["session.updated", "session.error", "message.updated", "message.part.updated"].includes(event.type))
        await appendFile(options.events, `${JSON.stringify(event)}\n`)
    },
  }
}
