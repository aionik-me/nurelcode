import { appendFile } from "node:fs/promises"

// A stand-in self-hosted server for the think-guard runtime checks. The installed SDK serializes
// the real requests; only Fetch delivery is replaced, so nothing leaves the process.
// mode "markup": main's first reply writes a Qwen call inside reasoning_content (as llama.cpp's
// reasoning parser keeps a call written before </think>) and no native call; once the tool's result
// comes back it answers.
// mode "forever": main's reply reasons without end until it is stopped (bounded at 20000 events, which
// then end cut off); a request that carries NurelCode's advice is answered at once.
export default async function thinkGuardProvider(_input, options) {
  const transport = async (url, init) => {
    const body = JSON.parse(init.body)
    await appendFile(options.trace, `${JSON.stringify({ url, body })}\n`)
    const wrap = (event) => `data: ${JSON.stringify({ id: "think-guard", object: "chat.completion.chunk", model: body.model, ...event })}\n\n`
    const advised = JSON.stringify(body.messages.at(-1)).includes("[NurelCode] Your previous attempt")
    if (options.mode === "forever" && body.tools?.length && !advised) {
      const state = { index: 0 }
      return new Response(new ReadableStream({
        async pull(output) {
          state.index++
          if (state.index > 20000) {
            output.enqueue(new TextEncoder().encode(`${wrap({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] })}data: [DONE]\n\n`))
            return output.close()
          }
          output.enqueue(new TextEncoder().encode(wrap({ choices: [{ index: 0, delta: { reasoning_content: `Step ${state.index}: I could inspect file_${state.index}.js, check boundary ${state.index * 23}, and compare it with test_${state.index}. ` } }] })))
        },
        async cancel() { await appendFile(`${options.trace}.cancel`, `${state.index}\n`) },
      }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } })
    }
    const answered = body.messages.some((message) => message.role === "tool")
    const call = `<tool_call>\n${JSON.stringify({ name: "read", arguments: { filePath: options.file } })}\n</tool_call>`
    const events = !body.tools?.length ? [{ choices: [{ index: 0, delta: { content: "Fixture title" }, finish_reason: "stop" }] }]
      : options.mode === "forever" ? [{ choices: [{ index: 0, delta: { content: "Acted after the advice." }, finish_reason: "stop" }] }]
        : answered ? [{ choices: [{ index: 0, delta: { content: "The version is 4.2.0." }, finish_reason: "stop" }] }]
          : [...pieces(`The user wants the version in the file. I should read it.\n\n${call}\n`, 6).map((text) => ({ choices: [{ index: 0, delta: { reasoning_content: text } }] })),
            { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 } }]
    return new Response(`${events.map(wrap).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }
  return { config: async (config) => { for (const provider of Object.values(config.provider)) provider.options.fetch = transport } }
}

function pieces(text, size) {
  return Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, (index + 1) * size))
}
