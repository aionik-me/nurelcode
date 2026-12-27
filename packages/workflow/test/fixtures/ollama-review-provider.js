import { appendFile, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { pluginTool } from "../../src/plugin-api.js"
import { teamStore } from "../../src/team-store.js"
import { createTeamBroker } from "../../src/team-broker.js"
import { getReviewRunner } from "../../src/team-review-runner.js"

// Only transport is scripted. The launched production team owns coder admission,
// review preflight, Ollama context discovery, verdict, check and native finals.
export default async function ollamaReviewProvider(input, options) {
  const tool = await pluginTool(input)
  const store = await teamStore(options.workspace)
  const state = globalThis[Symbol.for("nurel.test.ollama-review")] ??= { loaded: false, sequence: 0, turns: { coordinator: 0, coder: 0, reviewer: 0 } }
  const record = (item) => appendFile(options.trace, `${JSON.stringify(item)}\n`)
  const call = (role, name, args) => ({ tool_calls: [{ index: 0, id: `${role}-${state.sequence++}-${name}`, type: "function",
    function: { name, arguments: JSON.stringify(args) } }] })
  const transport = async (url, init = {}) => {
    const address = String(url)
    if (address === "http://ollama-fixture.invalid/api/ps") {
      await record({ kind: "ps", loaded: state.loaded })
      return Response.json({ models: state.loaded ? [{ name: "fixture-review:latest", model: "fixture-review:latest", context_length: 65536 }] : [] })
    }
    const body = JSON.parse(init.body)
    if (address === "http://ollama-fixture.invalid/api/generate") {
      if (Object.keys(body).sort().join(",") !== "keep_alive,model" || body.model !== "fixture-review:latest")
        throw new Error("The load fixture received inference input or a foreign model")
      await record({ kind: "load", body })
      state.loaded = true
      return Response.json({ model: body.model, done: true, done_reason: "load" })
    }
    if (!["http://fixture.invalid/v1/chat/completions", "http://ollama-fixture.invalid/v1/chat/completions"].includes(address))
      throw new Error(`Unexpected Ollama fixture URL ${address}`)
    const role = address.includes("ollama-fixture") ? "reviewer" : body.id_slot === 2 ? "coder" : "coordinator"
    if (role === "reviewer" && !state.loaded) throw new Error("An unloaded reviewer reached inference before loading")
    const turn = state.turns[role]++
    let delta
    if (role === "coordinator") {
      if (turn === 0) delta = call(role, "workflow_task_start", { agent: "glm-coder", title: "Native unloaded reviewer", prompt: "Set account to 2, commit and request code-review.", paths: ["src/api/**"] })
      if (turn === 1) {
        const started = body.messages.find((message) => message.role === "tool")
        delta = call(role, "fixture_review_result", { task_id: JSON.parse(started.content).id })
      }
      delta ??= { content: "OLLAMA-REVIEW-DONE" }
    }
    if (role === "coder") {
      const steps = [["read", { filePath: "src/api/account.js" }], ["write", { filePath: "src/api/account.js", content: "export const account = 2\n" }],
        ["workflow_task_commit", { message: "feat: set account to 2" }], ["workflow_review_request", { reviewer: "code-review" }]]
      delta = steps[turn] ? call(role, ...steps[turn]) : { content: "Native coder submitted its exact candidate." }
    }
    if (role === "reviewer") {
      const steps = [["read", { filePath: "src/api/account.js" }], ["workflow_review_diff", {}], ["workflow_review_diff", { path: "src/api/account.js" }],
        ["workflow_review_verdict", { approved: false, issues: [{ severity: "blocking", file: "src/api/account.js", line: 99, problem: "Nonexistent line." }] }],
        ["workflow_review_verdict", { approved: true, findings: "The exact candidate exports account = 2 as required.",
          issues: [{ severity: "nit", file: "src/api/account.js", line: 1, problem: "Consider a named constant." }] }]]
      delta = steps[turn] ? call(role, ...steps[turn]) : { content: "Native Ollama reviewer finished." }
    }
    await record({ kind: "chat", role, model: body.model, slot: body.id_slot, emitted: delta.tool_calls?.map((item) => item.function.name) ?? [],
      tools: body.tools?.map((item) => item.function.name) ?? [], internalHeaders: [...new Headers(init.headers).keys()].filter((key) => key.startsWith("x-nurel-team")) })
    return new Response(`data: ${JSON.stringify({ id: "ollama-review-fixture", object: "chat.completion.chunk", model: body.model,
      choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  }
  // Production discovery uses Fetch directly, and frozen child provider options
  // replace plugin options. This private runtime must intercept both paths.
  globalThis.fetch = transport
  return {
    config: async (config) => { for (const provider of Object.values(config.provider)) provider.options.fetch = transport },
    tool: input.directory !== store.workspace ? {} : {
      fixture_review_result: tool({ description: "Collect actual native Ollama review evidence", args: { task_id: tool.schema.string() }, async execute(args, context) {
        const broker = await createTeamBroker({ workspace: store.workspace, registry: options.registry, client: input.client })
        const coder = await broker.wait(args.task_id)
        const task = await store.task(args.task_id)
        if (task.coordinator.sessionID !== context.sessionID || !task.reviewID) throw new Error(`Native coder did not admit its review: ${coder?.error ?? task.state}`)
        const runner = getReviewRunner(store.workspace)
        const result = await runner.wait(task.reviewID)
        const review = await runner.execution.inspect(task.reviewID)
        if (result?.error || review.task.state !== "ready") throw new Error(`Native review did not reach ready: ${result?.error ?? review.task.state}`)
        const messages = await input.client.session.messages({ path: { id: review.review.sessionID }, query: { directory: review.review.directory } })
        const report = { coder, result, review, messages: messages.data, check: await store.records(`review-checks/${task.reviewID}`).read("test.json"),
          root: await readFile(path.join(store.workspace, "src/api/account.js"), "utf8") }
        await writeFile(path.join(options.evidence, "ollama-review-report.json"), JSON.stringify(report))
        return "Actual unloaded reviewer loaded, reviewed the frozen candidate and completed its native final."
      } }),
    },
  }
}
