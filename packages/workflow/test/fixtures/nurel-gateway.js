import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { appendFile, mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { newRegistry, addEndpoint } from "../../src/endpoint-setup.js"
import { withNewAgent, withEnabled } from "../../src/agent-admin.js"
import { updateAgent } from "../../src/agents.js"
import { GATEWAY_KEY } from "../../src/nurel-connect.js"
import { extendReply } from "./nurel-lease-gateway.js"
import { removeLast } from "./remove-last.js"

// A nurel gateway for tests, built from the connect kit's sample responses (fixtures/nurel-gateway/).
// The key is made up: no real key ever appears in a test.

export const KEY = "nk-test-key-for-a-fake-gateway"
export const ROOT = "http://127.0.0.1:18088"
export const fixture = async (name) => JSON.parse(await readFile(new URL(`./nurel-gateway/${name}.json`, import.meta.url), "utf8"))
export const sample = await fixture("connect")
export const provider = (extra = {}) => ({ kind: "nurel", baseURL: `${ROOT}/v1`, apiKeyEnv: GATEWAY_KEY, timeoutMs: 1800000, gateway: { id: "nurel-system", name: "nurel (system)" }, ...extra })

// An offer's thinking policy as the connect thinking view publishes it (the inference team's contract,
// section 8), proposal and all.
export const thinkingView = (extra = {}) => ({
  v: 2, header: "X-Nurel-Thinking", contract_header: "X-Nurel-Thinking-Contract",
  default_mode: "observe", modes: ["off", "observe", "guard", "extend"], scopes: ["all", "answer"], loops: ["tolerant"],
  ceilings: { budget: 262144, folds: 4, wall: 3600, answer: 32768 },
  defaults: { budget: 131072, folds: 3, wall: 2400, scope: "answer", loop: "tolerant" },
  memory: { head_tokens: 256, pins_tokens: 4096, tail_tokens: 8192, segment_tokens: 65536, pin: "PIN: <exact words>" },
  report: { usage: "nurel_thinking", comment: "nurel-thinking", progress_s: 15.0 },
  proposal_default_effort: { value: "high", status: "proposal" }, ...extra,
})

// The sample document with some of its models changed: { alias: { state, context, caps } }.
export const changed = (models = {}, roles = sample.roles) => ({ ...structuredClone(sample), roles, models: sample.models.map((model) => ({ ...structuredClone(model), ...models[model.alias] })) })

// A registry set up from a document: main on @main, two coders on @coder and the example's
// code-review agent on @reviewer, created as the agent manager creates agents.
export async function gatewayRegistry(doc = sample) {
  const added = addEndpoint(await newRegistry(), { provider: provider(), doc, main: "@main" })
  const coded = await ["coder-1", "coder-2"].reduce(async (current, name) => withNewAgent(await current, { name, model: "nurel/coder", role: "coder", description: "Implements coding tasks on the gateway's @coder role" }), Promise.resolve(added.registry))
  return withEnabled(await updateAgent(coded, "code-review", { model: "nurel/reviewer" }), "code-review", true)
}

// A gateway on this machine. key: the bearer key it accepts. doc(): the connect document it serves
// now; its ETag follows the document. seen: every request it got. A role choice (PUT /nurel/v1/roles)
// changes the chain the connect document gives that role, under a new rev, as a gateway does; state
// holds the roles answer and the choices. A chat completion is answered "ok" by the model serving the
// role it names (X-Nurel-Model) at the document's rev, streamed when asked, with usage; log: a file
// each chat request's body is appended to, as a line of JSON.
// extend: an extendReply's options (test/fixtures/nurel-lease-gateway.js), to answer streamed chats with an
// extend reply in the contract's stream shape. gateway: the id and name its hello gives, in place of the sample's.
// video: video engines ({ model, inputs, seconds, state }) to list as the @video role, as the contract
// of 2026-11-12 has it: GET /nurel/v1/roles lists video (kind "video", available) apart from the connect
// document, which never names it; PUT orders the engines for the key (400 on an unknown one); and
// /v1/videos/capabilities lists them in the gateway's table order with the key's order (order,
// order_source, default_model its first), its ETag following the order.
export async function fakeGateway(t, { key = KEY, doc = () => sample, usage = { prompt_tokens: 10, completion_tokens: 1 }, log, extend, gateway, video } = {}) {
  const seen = []
  const state = { roles: await fixture("roles"), choices: {}, changes: 0 }
  const operatorOrder = video?.map((engine) => engine.model)
  const videoRole = (chain, source) => ({ kind: "video", chain, source, active: chain.find((model) => video.find((engine) => engine.model === model).state !== "down") ?? null,
    available: video.map((engine) => ({ model: engine.model, state: engine.state })) })
  if (video) state.roles.roles.video = videoRole(operatorOrder, "operator")
  const served = () => state.changes ? { ...doc(), rev: doc().rev + state.changes, roles: { ...doc().roles, ...state.choices } } : doc()
  // The first model in a role's chain with tools that can serve answers it, as the gateway resolves a role.
  const active = (role) => {
    const models = (served().roles[role] ?? []).map((alias) => served().models.find((model) => model.alias === alias)).filter(Boolean)
    return models.find((model) => model.caps?.tools && ["ready", "busy"].includes(model.state)) ?? models[0]
  }
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization, agent: request.headers["x-nurel-agent"], body })
    const send = (status, value, headers = {}) => response.writeHead(status, { "content-type": "application/json", "x-nurel-rev": String(served().rev), ...headers }).end(JSON.stringify(value))
    if (request.url === "/nurel/v1/hello") return send(200, { ...await fixture("hello"), ...gateway ? { gateway } : {} })
    if (request.headers.authorization !== `Bearer ${key}`) return send(401, await fixture("error-401"), { "x-nurel-dispatched": "false" })
    const url = new URL(request.url, "http://gateway.invalid")
    if (url.pathname === "/nurel/v1/connect") {
      // The thinking view adds each offer's thinking policy; the default view is the document without it.
      const document = url.searchParams.get("view") === "thinking" ? served() : { ...served(), models: served().models.map(({ thinking, ...model }) => model) }
      const etag = `"r${document.rev}-${JSON.stringify(document).length}"`
      if (request.headers["if-none-match"] === etag) return response.writeHead(304, { etag }).end()
      return send(200, document, { etag })
    }
    if (request.url === "/nurel/v1/roles" && request.method === "PUT") {
      state.changes++
      for (const [role, aliases] of Object.entries(JSON.parse(body))) {
        if (video && role === "video") {
          const unknown = (aliases ?? []).filter((model) => !operatorOrder.includes(model))
          if (unknown.length) return send(400, { error: { message: `no video engine named ${unknown.join(", ")}; valid: ${operatorOrder.join(", ")}`, type: "invalid_request_error", code: "invalid_role_choice" } })
          state.roles.roles.video = videoRole(aliases ?? operatorOrder, aliases ? "user" : "operator")
          continue
        }
        if (aliases) state.choices[role] = aliases
        else delete state.choices[role]
        const answering = active(role)
        state.roles.roles[role] = { ...state.roles.roles[role], chain: served().roles[role] ?? [], source: aliases ? "user" : "operator", active: answering?.alias, model: answering?.alias, context: answering?.context }
      }
      return send(200, state.roles)
    }
    if (request.url === "/nurel/v1/roles") return send(200, state.roles)
    if (video && request.url === "/v1/videos/capabilities") {
      const order = state.roles.roles.video.chain
      const etag = `"v-${order.join(",")}"`
      if (request.headers["if-none-match"] === etag) return response.writeHead(304, { etag }).end()
      return send(200, { object: "list", default_model: order[0], order, order_source: state.roles.roles.video.source, data: video.map((engine) => ({ role: "@video", ...engine })) }, { etag })
    }
    if (request.url === "/v1/chat/completions") {
      const asked = JSON.parse(body)
      if (log) await appendFile(log, `${JSON.stringify(asked)}\n`)
      const headers = { "x-nurel-model": (asked.model?.startsWith("@") ? active(asked.model.slice(1))?.alias : asked.model) ?? "qwen36", "x-nurel-dispatched": "true" }
      if (!asked.stream) return send(200, { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage }, headers)
      if (extend) {
        const reply = extendReply(extend)
        response.writeHead(200, { ...reply.headers, "x-nurel-rev": String(served().rev), ...headers })
        return response.end(reply.parts.join(""))
      }
      response.writeHead(200, { "content-type": "text/event-stream", "x-nurel-rev": String(served().rev), ...headers })
      return response.end([{ choices: [{ index: 0, delta: { role: "assistant", content: "ok" } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, { choices: [], usage }]
        .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n")
    }
    return send(404, await fixture("error-404-model"), { "x-nurel-dispatched": "false" })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => server.close())
  return { url: `http://127.0.0.1:${server.address().port}`, seen, state }
}

// An address nothing answers at: a port the system gave a server that has closed since.
export async function vacantURL() {
  const server = createServer()
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return `http://127.0.0.1:${port}`
}

export async function folder(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-connect-"))
  removeLast(t, directory)
  return directory
}

// The CLI in a folder of its own: no saved key, developer setting or terminal reaches it.
export async function run(args, { env = {}, input, cwd } = {}) {
  const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(NURELCODE_|NUREL_|OPENCODE_)/.test(key)))
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../src/cli.js", import.meta.url)), ...args], { cwd, env: { ...base, NURELCODE_KEY_STORE: "file", ...env },
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] })
  const output = { stdout: [], stderr: [] }
  child.stdout.on("data", (chunk) => output.stdout.push(chunk))
  child.stderr.on("data", (chunk) => output.stderr.push(chunk))
  if (input !== undefined) child.stdin.end(input)
  const [code] = await once(child, "close")
  return { code, stdout: Buffer.concat(output.stdout).toString(), stderr: Buffer.concat(output.stderr).toString() }
}
