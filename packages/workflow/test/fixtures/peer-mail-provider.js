import { writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { pluginTool } from "../../src/plugin-api.js"
import { teamStore } from "../../src/team-store.js"
import { readTeamLog } from "../../src/team-log.js"
import { isTeamWake } from "./team-wake.js"

const CHILD = "PEER_MAIL_NATIVE_COORDINATOR"
// Message content is a string or a list of text parts.
const text = (message) => typeof message.content === "string" ? message.content : Array.isArray(message.content) ? message.content.map(part => part.text ?? "").join("") : ""

// A scripted team where two coders share an interface and a reviewer has a question for a coder.
// It records every request each agent made (what it was told, what its tools returned), so the
// test sees who messaged whom and what each agent knew about its peers when it did.
export default async function peerMailProvider(input, options) {
  const tool = await pluginTool(input)
  const store = await teamStore(options.workspace)
  const key = Symbol.for("nurel.test.peer-mail.transport")
  const state = globalThis[key] ??= { requests: [], rejected: null, coordinator: null }
  const wait = async (check, label) => {
    const deadline = Date.now() + 300000
    while (Date.now() < deadline) {
      const value = await check()
      if (value) return value
      await delay(50)
    }
    throw new Error(`Peer mail fixture timed out: ${label}`)
  }
  const records = async (folder) => Promise.all((await store.records(folder).list({ namesOnly: true })).map(name => store.records(folder).read(name)))
  const taskOf = async (agent) => (await store.tasks()).find(task => task.agent === agent)
  if (!state.installed) {
    state.installed = true
    globalThis.fetch = async (url, init) => {
      if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error(`Unexpected peer mail fixture URL ${url}`)
      const request = JSON.parse(init.body)
      const lastUser = request.messages.findLastIndex(message => message.role === "user")
      const recent = request.messages.slice(lastUser)
      const results = recent.filter(message => message.role === "tool")
      const call = (name, args) => ({ tool_calls: [{ index: 0, id: `peer_${state.requests.length}_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
      const user = JSON.stringify(recent[0])
      const system = request.messages.filter(message => message.role === "system").map(message => String(message.content)).join("\n")
      const identity = request.id_slot === 0 ? request.messages.some(message => message.role === "user" && JSON.stringify(message).includes(CHILD)) ? "coordinator" : "supervisor"
        : request.id_slot === 1 ? "reviewer" : system.includes("You are coder-a,") ? "coder-a" : system.includes("You are coder-b,") ? "coder-b" : null
      if (!identity) throw new Error("Peer mail request lost its frozen writer identity")
      // The review's assignment, its first user message, names the exact candidate (src/team-review-config.js).
      const commit = identity === "reviewer" ? JSON.stringify(request.messages.find(message => message.role === "user")).match(/The candidate is commit ([a-f0-9]+)/)?.[1] : undefined
      state.requests.push({ slot: request.id_slot, actor: identity, user, system, commit,
        context: request.messages.filter(message => message.role !== "system").map(text).join("\n"), results: results.map(text),
        tools: request.messages.flatMap(message => message.tool_calls?.map(call => call.function.name) ?? []) })
      const replyTo = () => {
        const inbox = results.map(text).filter(result => result.startsWith("{")).map(result => JSON.parse(result)).find(result => Array.isArray(result.messages))
        return inbox?.messages.find(message => message.from.agent === "coder-a")?.id
      }
      let delta
      if (identity === "supervisor") {
        delta = results.length ? { content: state.reportWritten ? "The peer mail team merged both tasks." : "Peer mail collection did not complete; inspect the workflow_agent_result tool error." }
          : call("workflow_agent_result", { task_id: "peer-mail-probe" })
      } else if (identity === "coordinator" && isTeamWake(user)) {
        delta = results.length ? { content: "Updates read; nothing else to start." } : call("workflow_inbox", {})
      } else if (identity === "coordinator") {
        const tasks = [
          { agent: "coder-a", title: "Return an object from parse", prompt: "Change parse in src/api/parse.js to return { value } with the trimmed text instead of a string. Commit and request code-review.", paths: ["src/api/parse.js"] },
          { agent: "coder-b", title: "Read parsed values in use", prompt: "Make use in src/api/use.js return the parsed value of its text using parse from src/api/parse.js. Commit and request code-review.", paths: ["src/api/use.js"] },
        ]
        delta = results.length < 2 ? call("workflow_task_start", tasks[results.length]) : { content: "Both coders are assigned. I am ending my turn; the team will wake me on a merge or trouble." }
      } else if (identity.startsWith("coder-") && user.includes("Team mail wake")) {
        delta = results.length ? { content: "Mail read." } : call("workflow_inbox", {})
      } else if (identity === "coder-a" && (user.includes("findings") || user.includes("Fix"))) {
        // Existing files are read before each write, including the fix, as the older runtime requires.
        const script = [call("workflow_inbox", {}), call("read", { filePath: "src/api/parse.js" }), call("write", { filePath: "src/api/parse.js", content: "export const parse = (text) => ({ value: (text ?? \"\").trim() })\n" }),
          call("workflow_task_commit", { message: "fix: parse accepts null" }), call("workflow_review_request", { reviewer: "code-review" })]
        delta = script[results.length] ?? { content: "Handled null and resubmitted." }
      } else if (identity === "coder-a") {
        const script = [call("read", { filePath: "src/api/parse.js" }), call("write", { filePath: "src/api/parse.js", content: "export const parse = (text) => ({ value: text.trim() })\n" }),
          call("workflow_message", { to: "coder-b", intent: "update", cc: true, body: "parse in src/api/parse.js now returns { value } instead of a string; read .value in src/api/use.js." }),
          call("workflow_task_commit", { message: "feat: parse returns an object" }), call("workflow_review_request", { reviewer: "code-review" })]
        delta = script[results.length] ?? { content: "Submitted parse for review." }
      } else if (identity === "coder-b") {
        const script = [call("read", { filePath: "src/api/use.js" }), call("write", { filePath: "src/api/use.js", content: "import { parse } from \"./parse.js\"\nexport const use = (text) => parse(text).value\n" }), call("workflow_inbox", {}),
          call("workflow_message", { to: "coder-a", intent: "reply", re: replyTo(), body: "use.js reads .value now." }),
          call("workflow_task_commit", { message: "feat: use reads parsed values" }), call("workflow_review_request", { reviewer: "code-review" })]
        delta = script[results.length] ?? { content: "Submitted use for review." }
      } else {
        const review = (await records("reviews")).find(review => review.candidate.commit === commit)
        if (!review) throw new Error("Peer mail reviewer lost its exact candidate admission")
        const task = await store.task(review.taskID)
        if (task.agent === "coder-a" && state.rejected === null) state.rejected = commit
        const asking = task.agent === "coder-a" && commit === state.rejected
        const script = [call("workflow_review_diff", {}),
          ...(asking ? [call("workflow_message", { to: "coder-a", intent: "question", urgent: true, body: "Does parse still accept null? use.js can pass null." })] : []),
          call("workflow_review_verdict", { approved: !asking, findings: asking ? "parse(null) throws in src/api/parse.js; accept null and answer my question." : "The change meets its task." })]
        delta = script[results.length] ?? { content: asking ? "Asked about null." : "Approved." }
      }
      return new Response(`data: ${JSON.stringify({ id: "peer", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    }
  }
  return {
    // Keeps the native host alive while the real coordinator, a child of this session, is idle.
    tool: { workflow_agent_result: tool({ description: "Collect the peer mail fixture", args: { task_id: tool.schema.string() }, async execute(args, context) {
      if (args.task_id !== "peer-mail-probe" || input.directory !== options.workspace) throw new Error("Foreign peer mail fixture collector")
      const created = await input.client.session.create({ query: { directory: options.workspace }, body: { title: "Peer mail coordinator", parentID: context.sessionID } })
      if (created.error || !created.data?.id) throw new Error("Peer mail coordinator creation failed")
      state.coordinator = created.data.id
      const response = await input.client.session.prompt({ path: { id: state.coordinator }, query: { directory: options.workspace }, body: {
        agent: "nurel", model: { providerID: "lan", modelID: "glm" }, parts: [{ type: "text", text: `${CHILD}: assign both tasks, then end your turn.` }],
      } })
      if (response.error || response.data?.info?.finish !== "stop") throw new Error("Peer mail coordinator did not end its native turn")
      const tasks = await wait(async () => {
        const tasks = await store.tasks()
        if (tasks.some(task => ["failed", "rejected", "timed-out", "cancelled", "tests-failed"].includes(task.state))) throw new Error(`Peer mail task ended unsuccessfully: ${JSON.stringify(tasks.map(task => ({ agent: task.agent, state: task.state, error: task.lastError })))}`)
        return tasks.length === 2 && tasks.every(task => task.state === "merged") ? tasks : undefined
      }, "both tasks merged")
      const report = { tasks, reviews: await records("reviews"), requests: state.requests, rejected: state.rejected,
        log: (await readTeamLog(store.directory)).filter(entry => entry.type === "message") }
      await writeFile(path.join(options.evidence, "peer-mail-report.json"), JSON.stringify(report))
      state.reportWritten = true
      return "Both coders merged after exchanging team mail."
    } }) },
    // Waits run in tools, never in a generation: both coders share one slot.
    "tool.execute.before": async (call) => {
      if (input.directory === options.workspace) return
      const actor = await store.actor({ sessionID: call.sessionID, directory: input.directory }).catch(() => undefined)
      if (actor?.role !== "coder") return
      const agent = (await store.task(actor.taskID)).agent
      // coder-a works once coder-b has started, so it can learn of its new peer while it works.
      if (agent === "coder-a" && call.tool === "write" && (await store.task(actor.taskID)).writeEpoch === 0)
        await wait(async () => (await taskOf("coder-b"))?.state === "running", "coder-b starts")
      // coder-b's read finishes before the update, so the next write result carries its notice.
      if (agent === "coder-a" && call.tool === "workflow_message")
        await wait(() => state.betaWriting, "coder-b reaches its first write")
      if (agent === "coder-b" && call.tool === "write") {
        state.betaWriting = true
        await wait(async () => (await readTeamLog(store.directory)).some(entry => entry.type === "message" && entry.from === "coder-a" && entry.to === "coder-b"), "coder-a's update reaches coder-b")
      }
    },
  }
}
