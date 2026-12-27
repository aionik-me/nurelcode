import { appendFile } from "node:fs/promises"
import { transcript } from "../../src/engine/index.js"

// A scripted provider for test/large-image-compaction-runtime.test.js. In the "build" phase the
// model reads options.images in one step and answers; in the "compact" phase it reads
// options.fresh, then options.check while reporting a nearly full context, so the runtime compacts
// automatically, and answers once the summary is done. Each request is traced in brief (roles,
// image sizes, text): the bodies themselves run to tens of megabytes.
export default async function largeImageProvider(_input, options) {
  const state = { normal: 0 }
  return {
    config: async (config) => {
      config.provider[options.provider ?? "lan"].options.fetch = async (url, init) => {
        if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error("Unexpected fixture request")
        const body = JSON.parse(init.body)
        const summary = new Headers(init.headers).get("x-nurel-fixture-agent") === transcript.summaryAgent
        const step = summary ? undefined : ++state.normal
        const parts = body.messages.flatMap((message) => Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content ?? "" }])
        await appendFile(options.trace, `${JSON.stringify({ phase: options.phase, summary, step, bytes: init.body.length, roles: body.messages.map((message) => message.role),
          images: parts.filter((part) => part.type === "image_url").map((part) => picture(part.image_url.url)),
          text: parts.filter((part) => part.type === "text").map((part) => part.text).join("\n").slice(-4000) })}\n`)
        const read = (...files) => ({ tool_calls: files.map((file, index) => ({ index, id: `call_${options.phase}_${step}_${index}`, type: "function",
          function: { name: "read", arguments: JSON.stringify({ filePath: file }) } })) })
        const delta = summary ? { content: "The renders were reviewed; continue from the preserved findings." }
          : options.phase === "build" ? step === 1 ? read(...options.images) : { content: "Renders reviewed." }
          : step === 1 ? read(options.fresh) : step === 2 ? read(options.check) : { content: "Review continued after compaction." }
        const tokens = summary ? 400000 : options.phase === "compact" && step === 2 ? 435000 : 100
        return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: tokens, completion_tokens: 20, total_tokens: tokens + 20 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      }
    },
    "chat.headers": async (input, output) => {
      output.headers["x-nurel-fixture-agent"] = input.agent
    },
  }
}

// A data URL's type, base64 length and pixel size (from a PNG header or a baseline JPEG frame).
function picture(url) {
  const mime = url.slice(5, url.indexOf(";"))
  const bytes = Buffer.from(url.slice(url.indexOf(",") + 1, url.indexOf(",") + 1 + 65536), "base64")
  const frame = bytes.indexOf(Buffer.from([0xff, 0xc0]))
  const size = mime === "image/png" ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
    : frame >= 0 ? { width: bytes.readUInt16BE(frame + 7), height: bytes.readUInt16BE(frame + 5) } : {}
  return { mime, length: url.length, ...size }
}
