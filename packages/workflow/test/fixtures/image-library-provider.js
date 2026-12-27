import { appendFile, readFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"

// A scripted provider for test/image-library-runtime.test.js. Main reads options.render, reads it
// again, waits for the image library to hold its caption (written in the background by the vision
// server the test runs), finds it by a word of that caption with workflow_image_find, views a crop
// of the image the find names with workflow_image_view, and answers. Each request is traced in
// brief: its size, its images' types and sizes, and the end of its text.
export default async function imageLibraryProvider(_input, options) {
  const state = { step: 0 }
  return {
    config: async (config) => {
      config.provider.lan.options.fetch = async (url, init) => {
        const body = JSON.parse(init.body)
        const step = ++state.step
        const parts = body.messages.flatMap((message) => Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content ?? "" }])
        const text = parts.filter((part) => part.type === "text").map((part) => part.text).join("\n")
        await appendFile(options.trace, `${JSON.stringify({ step, bytes: init.body.length, images: parts.filter((part) => part.type === "image_url").map((part) => picture(part.image_url.url)),
          text: text.slice(-6000) })}\n`)
        const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${step}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
        if (step === 3) await captioned(options.index)
        const delta = step <= 2 ? call("read", { filePath: options.render })
          : step === 3 ? call("workflow_image_find", { query: "biplane" })
          : step === 4 ? call("workflow_image_view", { id: text.match(/IMG-[0-9a-f]{4,}/g)?.at(-1) ?? "IMG-0000", crop: "0.5,0.5,0.5,0.5" })
          : { content: "Crop viewed." }
        return new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
      }
    },
  }
}

// The library's index holds a written caption: the vision server answered in the background.
async function captioned(index) {
  for (let tries = 0; tries < 100; tries++) {
    if ((await readFile(index, "utf8").catch(() => "")).includes("\"status\":\"done\"")) return
    await delay(100)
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
