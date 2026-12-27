import http from "node:http"

// The model server of test/remote-resume-docker.js's container, on loopback: an OpenAI-compatible
// chat that no real model answers. A turn that asks for "Slow fixture turn" streams for minutes, so
// the host can be killed in the middle of it; NurelCode's resume message gets FIXTURE-RESUMED; any
// other chat turn FIXTURE-REPLY, and a request without tools (a title) a short title. Each request
// is logged on stdout, which the container's log keeps, with the start of the last reply it carries.
const stream = (response, chunks, every) => {
  response.writeHead(200, { "content-type": "text/event-stream" })
  const send = (delta, finish = null) => response.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 0, model: "fixture-tui",
    choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}) })}\n\n`)
  const timer = setInterval(() => {
    const next = chunks.next()
    if (!next.done) return void send({ content: next.value })
    clearInterval(timer)
    send({}, "stop")
    response.end("data: [DONE]\n\n")
  }, every)
  response.on("close", () => clearInterval(timer))
}

function* words(text) { yield text }
function* slow() { for (let index = 0; index < 4000; index++) yield `SLOW-CHUNK ${index} ` }

http.createServer((request, response) => {
  const body = []
  request.on("data", (chunk) => body.push(chunk))
  request.on("end", () => {
    if (request.method === "GET" && request.url.endsWith("/models")) {
      response.setHeader("content-type", "application/json")
      return response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-tui", object: "model", owned_by: "fixture" }] }))
    }
    if (request.method !== "POST" || !request.url.endsWith("/chat/completions")) {
      response.statusCode = 404
      return response.end(JSON.stringify({ error: { message: "not served by the fixture" } }))
    }
    const parsed = JSON.parse(Buffer.concat(body).toString() || "{}")
    const last = JSON.stringify(parsed.messages?.findLast((message) => message.role === "user")?.content ?? "")
    const kind = !parsed.tools ? "title" : last.includes("was interrupted at") ? "resume" : last.includes("Slow fixture turn") ? "slow" : "reply"
    const reply = parsed.messages?.findLast((message) => message.role === "assistant")?.content ?? ""
    console.log(JSON.stringify({ at: Date.now(), kind, messages: parsed.messages?.length ?? 0, reply: (typeof reply === "string" ? reply : JSON.stringify(reply)).slice(0, 300) }))
    if (kind === "slow") return stream(response, slow(), 250)
    stream(response, words({ title: "Fixture chat", resume: "FIXTURE-RESUMED", reply: "FIXTURE-REPLY" }[kind]), 50)
  })
}).listen(Number(process.argv[2]), "127.0.0.1")
