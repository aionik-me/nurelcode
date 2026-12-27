import { readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { pluginTool } from "../../src/plugin-api.js"
import { teamStore } from "../../src/team-store.js"
import { runGit } from "../../src/team-worktree.js"
import { terminalHistoryDirectory } from "../../src/team-cleanup.js"
import { isTeamWake } from "./team-wake.js"

const CHILD = "PARALLEL_NATIVE_COORDINATOR"

export default async function parallelTeamProvider(input, options) {
  const tool = await pluginTool(input)
  const store = await teamStore(options.workspace)
  const key = Symbol.for("nurel.test.parallel-team.transport")
  const state = globalThis[key] ??= { requests: [], rejected: null, overlap: null, coordinator: null }
  const wait = async (check, label) => {
    const deadline = Date.now() + 300000
    while (Date.now() < deadline) {
      const value = await check()
      if (value) return value
      await delay(50)
    }
    throw new Error(`Parallel native fixture timed out: ${label}`)
  }
  const records = async (folder) => Promise.all((await store.records(folder).list({ namesOnly: true })).map(name => store.records(folder).read(name)))
  if (!state.installed) {
    state.installed = true
    globalThis.fetch = async (url, init) => {
      if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error(`Unexpected parallel fixture URL ${url}`)
      const request = JSON.parse(init.body)
      const lastUser = request.messages.findLastIndex(message => message.role === "user")
      const recent = request.messages.slice(lastUser)
      const results = recent.filter(message => message.role === "tool")
      const call = (name, args) => ({ tool_calls: [{ index: 0, id: `parallel_${state.requests.length}_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
      const user = JSON.stringify(recent[0])
      const system = request.messages.filter(message => message.role === "system").map(message => String(message.content)).join("\n")
      const identity = request.id_slot === 0 ? request.messages.some(message => message.role === "user" && JSON.stringify(message).includes(CHILD)) ? "coordinator" : "supervisor"
        : request.id_slot === 1 ? "reviewer" : system.includes("You are coder-a,") ? "coder-a" : system.includes("You are coder-b,") ? "coder-b" : null
      if (!identity) throw new Error("Parallel request lost its frozen writer identity")
      const firstUser = request.messages.find(message => message.role === "user")
      state.requests.push({ slot: request.id_slot, actor: identity, user,
        environmentInSystem: system.includes("Here is some useful information about the environment"),
        environmentInUser: typeof firstUser?.content === "string" && firstUser.content.startsWith("You are powered by the model named"),
        tools: request.messages.flatMap(message => message.tool_calls?.map(call => call.function.name) ?? []) })
      let delta
      if (identity === "supervisor") {
        delta = results.length ? { content: state.reportWritten ? "The idle native coordinator's parallel team merged and retired both tasks."
          : "Parallel native collection did not complete; inspect the workflow_agent_result tool error." }
          : call("workflow_agent_result", { task_id: "parallel-native-probe" })
      } else if (identity === "coordinator" && isTeamWake(user)) {
        delta = results.length ? { content: "Merge updates read. Assess follow-up work and end this turn." } : call("workflow_inbox", {})
      } else if (identity === "coordinator") {
        const agent = results.length === 0 ? "coder-a" : "coder-b"
        const name = agent === "coder-a" ? "alpha" : "beta"
        const value = name === "alpha" ? 2 : 3
        delta = results.length < 2 ? call("workflow_task_start", { agent, title: `Implement ${name}`, prompt: `Create src/api/${name}.js exporting ${name} = ${value}, and test/${name}.test.js checking that value. Commit and request code-review.`, paths: [`src/api/${name}.js`, `test/${name}.test.js`] })
          : { content: "Both coders are assigned. I am ending my turn; the team will wake me on a merge or trouble." }
      } else if (identity.startsWith("coder-")) {
        if (!state.overlap) {
          state.overlap = await wait(async () => {
            const tasks = (await store.tasks()).filter(task => ["coder-a", "coder-b"].includes(task.agent))
            if (tasks.length !== 2 || tasks.some(task => !task.sessionID || task.state !== "running")) return
            const actors = await Promise.all(tasks.map(async task => ({ task, owner: await store.records("runners").read(`${task.id}.json`),
              native: await input.client.session.status({ query: { directory: task.worktree } }) })))
            if (actors.some(actor => actor.owner?.status !== "active" || actor.native.error || actor.native.data?.[actor.task.sessionID]?.type !== "busy")) return
            return actors.map(actor => ({ taskID: actor.task.id, sessionID: actor.task.sessionID, directory: actor.task.worktree,
              base: actor.task.baseCommit, runner: actor.owner.status, native: actor.native.data[actor.task.sessionID].type }))
          }, "both native coders busy in separate worktrees")
        }
        const name = identity === "coder-a" ? "alpha" : "beta"
        const fix = user.includes("Fix") || user.includes("findings")
        const value = name === "alpha" ? fix ? 2 : 1 : 3
        const test = `import { test } from "node:test"\nimport assert from "node:assert/strict"\nimport { ${name} } from "../src/api/${name}.js"\ntest("${name}", () => assert.equal(${name}, ${value}))\n`
        const script = [call("write", { filePath: `src/api/${name}.js`, content: `export const ${name} = ${value}\n` }),
          call("write", { filePath: `test/${name}.test.js`, content: test }), call("workflow_task_commit", { message: `feat: implement ${name}` }),
          call("workflow_review_request", { reviewer: "code-review" })]
        delta = script[results.length] ?? { content: `Submitted ${name} for independent review.` }
      } else {
        // The review's assignment, its first user message, names the exact candidate (src/team-review-config.js).
        const commit = JSON.stringify(request.messages.find(message => message.role === "user")).match(/The candidate is commit ([a-f0-9]+)/)?.[1]
        const review = (await records("reviews")).find(review => review.candidate.commit === commit)
        if (!review) throw new Error("Parallel reviewer lost its exact candidate admission")
        const task = await store.task(review.taskID)
        const name = task.agent === "coder-a" ? "alpha" : "beta"
        if (name === "alpha" && state.rejected === null) state.rejected = commit
        const rejected = name === "alpha" && commit === state.rejected
        const script = [call("read", { filePath: `src/api/${name}.js` }), call("read", { filePath: `test/${name}.test.js` }), call("workflow_review_diff", {}),
          call("workflow_review_verdict", { approved: !rejected, findings: rejected ? "src/api/alpha.js and its test use 1, but the task requires alpha = 2. Fix both to 2 and resubmit." : `The exact ${name} candidate and its test meet the assigned value.` })]
        delta = script[results.length] ?? { content: rejected ? "Rejected: alpha must be two." : `Approved ${name}.` }
      }
      return new Response(`data: ${JSON.stringify({ id: "parallel", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    }
  }
  return {
    // This fixture-only collector keeps the native host alive while a separate
    // real coordinator is idle. That coordinator is a child of this collecting
    // session, so this running turn keeps it attached (team-attach.js) without a
    // terminal UI: the root merges and wakes it. The existing collection tool is
    // ungated because it only waits on children; it never holds a main-checkout
    // file-tool claim. All team task, review, check, rebase, integration and
    // cleanup tools remain the assembled production implementation.
    tool: { workflow_agent_result: tool({ description: "Collect the isolated parallel-native fixture", args: { task_id: tool.schema.string() }, async execute(args, context) {
      if (args.task_id !== "parallel-native-probe" || input.directory !== options.workspace) throw new Error("Foreign parallel fixture collector")
      const created = await input.client.session.create({ query: { directory: options.workspace }, body: { title: "Parallel native coordinator", parentID: context.sessionID } })
      if (created.error || !created.data?.id) throw new Error("Parallel coordinator creation failed")
      state.coordinator = created.data.id
      const response = await input.client.session.prompt({ path: { id: state.coordinator }, query: { directory: options.workspace }, body: {
        agent: "nurel", model: { providerID: "lan", modelID: "glm" }, parts: [{ type: "text", text: `${CHILD}: assign alpha and beta, then end your turn.` }],
      } })
      if (response.error || response.data?.info?.finish !== "stop") throw new Error("Parallel coordinator did not end its native turn")
      const tasks = await wait(async () => {
        const tasks = await store.tasks()
        if (tasks.some(task => ["failed", "rejected", "timed-out", "cancelled", "tests-failed"].includes(task.state))) throw new Error(`Parallel task ended unsuccessfully: ${JSON.stringify(tasks.map(task => ({ agent: task.agent, state: task.state, error: task.lastError })))}`)
        if (tasks.length !== 2 || tasks.some(task => task.state !== "merged")) return
        const queue = await records("integration-queue")
        return queue.length === 2 && queue.every(request => request.cleanup?.status === "done") ? tasks : undefined
      }, "both tasks auto-merged and cleaned")
      await wait(async () => {
        if (!state.requests.some(request => request.actor === "coordinator" && isTeamWake(request.user) && request.tools.at(-1) === "workflow_inbox")) return
        const status = await input.client.session.status({ query: { directory: options.workspace } })
        return !status.error && (!status.data[state.coordinator] || status.data[state.coordinator].type === "idle")
      }, "native coordinator reads its merge wake and settles")
      const reviews = await records("reviews")
      const approvals = await records("approval-carries")
      const messages = await Promise.all(tasks.map(async task => ({ taskID: task.id,
        response: await input.client.session.messages({ path: { id: task.sessionID }, query: { directory: await terminalHistoryDirectory(store, task.id, task.worktree) } }) })))
      const coordinatorStatus = await input.client.session.status({ query: { directory: options.workspace } })
      const checkouts = await Promise.all([...tasks.map(task => task.worktree), ...reviews.map(review => review.directory), ...approvals.map(approval => approval.directory)].map(async directory => ({ directory,
        exists: await stat(directory).then(() => true, error => { if (error.code === "ENOENT") return false; throw error }) })))
      const report = { tasks, reviews, approvals, queue: await records("integration-queue"), operations: await records("rebase-operations"), overlap: state.overlap,
        requests: state.requests, coordinator: state.coordinator, coordinatorFinal: response.data.info, coordinatorStatus,
        messages, checkouts, cleanup: await records("cleanup"), mergeNotices: (await records("merge-notices")).filter(notice => notice.taskID), verdicts: await records("review-verdicts"), inputs: await records("review-inputs"),
        admissions: await Promise.all(tasks.map(async task => ({ taskID: task.id, records: await records(`admissions/${task.id}`) }))),
        checks: await Promise.all([...reviews, ...approvals].map(subject => store.records(`review-checks/${subject.id}`).read("test.json"))),
        head: (await runGit(options.workspace, ["rev-parse", "HEAD"])).toString().trim(),
        alpha: await readFile(path.join(options.workspace, "src/api/alpha.js"), "utf8"), beta: await readFile(path.join(options.workspace, "src/api/beta.js"), "utf8") }
      await writeFile(path.join(options.evidence, "parallel-team-report.json"), JSON.stringify(report))
      state.reportWritten = true
      return "Both native coders completed their bounded reviews, repair, rebase, auto-merge and cleanup."
    } }) },
    "tool.execute.before": async (call) => {
      if (call.tool !== "workflow_review_request" || input.directory === options.workspace) return
      const actor = await store.actor({ sessionID: call.sessionID, directory: input.directory })
      if (actor.role !== "coder" || (await store.task(actor.taskID)).agent !== "coder-b") return
      // Delay only beta's first submission, after its generation lease released.
      // Alpha can repair/review/merge, so beta must later rebase its older base.
      await wait(async () => (await store.tasks()).find(task => task.agent === "coder-a" && task.state === "merged"), "alpha merges before beta submission")
    },
  }
}
