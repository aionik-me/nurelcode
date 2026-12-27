import { appendFile, readFile, writeFile } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"

export default async function bridgeAdmissionProvider(input, options) {
  const { hooks } = await import(new URL("src/engine/index.js", options.source))
  const message = input.client.session.message.bind(input.client.session)
  input.client.session.message = async (...args) => await readFile(options.phase, "utf8") === "hide-receipt" ? { error: { name: "PrivateReceiptGate" } } : message(...args)
  return {
    ...hooks({ admit: async (turn, message) => {
      const row = { at: Date.now(), pid: process.pid, sessionID: turn.sessionID, messageID: turn.messageID,
        parts: message.parts.map((part) => ({ type: part.type, text: part.text, origin: part.origin })) }
      await appendFile(options.admissions, `${JSON.stringify(row)}\n`)
      if (!message.text.includes("BRIDGE-INTERRUPTED-BODY")) return
      if (await readFile(options.phase, "utf8") !== "hold") return
      await writeFile(options.blocked, JSON.stringify(row))
      while (await readFile(options.phase, "utf8") === "hold") await setTimeout(30)
    } }),
    config: async (config) => {
      config.provider.lan.options.fetch = async (_url, init) => {
        const body = JSON.parse(init.body)
        await appendFile(options.requests, `${JSON.stringify({ at: Date.now(), pid: process.pid, body })}\n`)
        const user = body.messages.findLastIndex((message) => message.role === "user")
        const answer = JSON.stringify(body.messages[user]).includes("BRIDGE-HEALTHY-BEFORE") && !body.messages.slice(user + 1).some((message) => message.role === "tool")
        const delta = answer ? { tool_calls: [{ index: 0, id: "bridge_reply", type: "function", function: { name: "workflow_bridge_reply",
          arguments: JSON.stringify({ re: 1, kind: "accept", subject: "Private request", body: "Accepted before Bridge observes the receipt" }) } }] } : { content: "PRIVATE BRIDGE ADMISSION COMPLETE" }
        const payload = `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: answer ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } })}\n\ndata: [DONE]\n\n`
        if (await readFile(options.phase, "utf8") !== "hold-model") return new Response(payload, { headers: { "content-type": "text/event-stream" } })
        return new Response(new ReadableStream({ start: async (controller) => {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: { content: "PRIVATE MODEL IS WORKING" }, finish_reason: null }] })}\n\n`))
          while (await readFile(options.phase, "utf8") === "hold-model") await setTimeout(30)
          controller.enqueue(new TextEncoder().encode(payload))
          controller.close()
        } }), { headers: { "content-type": "text/event-stream" } })
      }
    },
  }
}
