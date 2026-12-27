import { access, appendFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { replyPermission } from "../../../src/engine/index.js"

// The stand-in model of --permissions. A user message "Permission fixture KIND TAG" gets one tool call
// that needs the user's permission, sent once options.go/TAG exists (the check opens a view first):
// bash runs git init in a scratch folder ("git init *" asks), read reads /etc/shells (outside the
// project and the temp folders) and git_init calls workflow_git_init. Its result ends the turn with
// PERMISSION-DONE TAG. The bash ask of TAG "refused" this plugin rejects itself with a reason, through
// NurelCode's reply (as the council refuses a member's ask). Every request, ask and reply is recorded
// with its time; nothing is sent anywhere.
export default async function permissionProvider(input, options) {
  const record = (item) => appendFile(options.trace, `${JSON.stringify({ at: Date.now(), ...item })}\n`).catch(() => {})
  const sse = (delta, finish) => new Response(`data: ${JSON.stringify({ id: "permission-fixture", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  // What the server plugins' client offers for answering a permission, as the council plugin uses it.
  await record({ event: "client", legacy: typeof input.client?.postSessionIdPermissionsPermissionId, reply: typeof input.client?.permission?.reply,
    respond: typeof input.client?.permission?.respond })
  const calls = {
    bash: (tag) => ({ name: "bash", arguments: { command: `git init -q ${path.join(path.dirname(options.go), "scratch", tag)}`, description: "Fixture repository" } }),
    read: () => ({ name: "read", arguments: { filePath: "/etc/shells" } }),
    git_init: () => ({ name: "workflow_git_init", arguments: { commit: false } }),
  }
  return {
    event: async ({ event }) => {
      if (["permission.asked", "permission.replied", "session.idle"].includes(event.type)) await record({ event: event.type, ...event.properties })
      if (event.type === "permission.asked" && event.properties.tool?.callID === "call_refused") {
        const answer = await replyPermission(input.client, event.properties, "reject", { directory: input.directory, message: "FIXTURE-REFUSAL: nobody watches this session" })
          .catch((error) => ({ error: error.message }))
        await record({ event: "refused", error: answer?.error ?? null })
      }
    },
    config: async (config) => {
      for (const provider of Object.values(config.provider)) provider.options.fetch = async (_url, init) => {
        const body = JSON.parse(init.body)
        const lastUser = body.messages.findLastIndex((message) => message.role === "user")
        const asked = body.tools ? /Permission fixture (bash|read|git_init) ([\w-]+)/.exec(JSON.stringify(body.messages[lastUser]?.content) ?? "") : null
        if (!asked) return sse({ content: body.tools ? "PTY-STRESS-MARKER" : "TUI fixture" }, "stop")
        const results = body.messages.slice(lastUser + 1).filter((message) => message.role === "tool")
        if (results.length) {
          await record({ event: "ask-result", tag: asked[2], results: results.map((message) => JSON.stringify(message.content).slice(0, 400)) })
          return sse({ content: `PERMISSION-DONE ${asked[2]}` }, "stop")
        }
        await record({ event: "ask-wait", tag: asked[2] })
        for (;;) {
          if (await access(path.join(options.go, asked[2])).then(() => true, () => false)) break
          await setTimeout(50, undefined, { signal: init.signal })
        }
        const call = calls[asked[1]](asked[2])
        await record({ event: "ask-call", tag: asked[2], tool: call.name })
        return sse({ tool_calls: [{ index: 0, id: `call_${asked[2]}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }, "tool_calls")
      }
    },
  }
}
