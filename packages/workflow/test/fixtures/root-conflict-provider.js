import { readFile, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { pluginTool } from "../../src/plugin-api.js"
import { createTeamBroker } from "../../src/team-broker.js"
import { getReviewRunner } from "../../src/team-review-runner.js"
import { runGit } from "../../src/team-worktree.js"
import { terminalHistoryDirectory } from "../../src/team-cleanup.js"
import { fixtureToolResult } from "./native-tool-output.js"

export default async function rootConflictProvider(input, options) {
  const tool = await pluginTool(input)
  const key = Symbol.for("nurel.test.root-conflict.transport")
  const state = globalThis[key] ??= { requests: [], prepared: undefined, audited: false }
  if (!state.installed) {
    state.installed = true
    globalThis.fetch = async (url, init) => {
      if (String(url instanceof Request ? url.url : url) !== "http://fixture.invalid/v1/chat/completions") throw new Error(`Unexpected root-conflict fixture URL ${url}`)
      const request = JSON.parse(init.body)
      // Keep admission/tool evidence without retaining another full copy of the
      // growing transcript and tool schemas on every coordinator status poll.
      state.requests.push({ inputShape: url instanceof Request ? "Request" : "URL", id_slot: request.id_slot, messages: request.messages
        .filter(message => message.role === "user" || message.tool_calls)
        .map(message => ({ role: message.role, ...(message.role === "user" ? { content: message.content } : {}),
          ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}) })) })
      const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${state.requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })
      const lastUser = request.messages.findLastIndex(message => message.role === "user")
      const recent = request.messages.slice(lastUser)
      const results = recent.filter(message => message.role === "tool")
      let delta
      if (request.id_slot === 0) {
        await delay(800)
        const last = results.at(-1)
        const value = last && !state.audited ? fixtureToolResult(last.content) : undefined
        if (state.failed) delta = { content: "The isolated native initial task failed; inspect the recorded fixture evidence." }
        else if (!state.prepared) delta = call("probe_prepare_conflict", {})
        else if (state.audited) delta = { content: "The root repaired, reviewed and merged the conflict." }
        else if (value?.state === "merged" && (value.integration?.cleanup?.status === "done"
          || value.integration?.cleanup?.status === "retained" && value.integration.cleanup.retryAt === null)) delta = call("probe_audit_conflict", {})
        else if (!state.requested || value?.state === "ready" && value.integration?.status === "rebased") {
          state.requested = true
          delta = call("workflow_task_integrate", { task_id: state.prepared.id })
        }
        else delta = call("workflow_task_status", { task_id: state.prepared.id })
      } else if (request.id_slot === 2) {
        const repair = JSON.stringify(recent[0]).includes("Resolve the private Git rebase conflict")
        const incomplete = options.incompleteFirst && repair && !JSON.stringify(recent[0]).includes("Your previous resolution left conflict markers")
        const commit = call("workflow_task_commit", { message: "feat: set account to two" })
        const submit = call("workflow_review_request", { reviewer: "code-review" })
        const pair = { tool_calls: [commit.tool_calls[0], { ...submit.tool_calls[0], index: 1, id: `${submit.tool_calls[0].id}_submit` }] }
        const script = repair
          ? [call("read", { filePath: "src/api/account.js" }), call("write", { filePath: "src/api/account.js", content: incomplete ? "<<<<<<< ours\nexport const account = 100\n=======\nexport const account = 2\n>>>>>>> theirs\n" : "export const account = 2\nexport const parallel = true\n" })]
          : [call("read", { filePath: "src/api/account.js" }), call("write", { filePath: "src/api/account.js", content: "export const account = 2\n" }), ...(options.pairedSubmission ? [pair] : [commit, submit])]
        delta = script[results.length] ?? { content: repair ? "Resolved the recorded conflict and preserved the target's parallel export." : "Submitted the account change for independent review." }
      } else if (request.id_slot === 1) {
        const script = [call("read", { filePath: "src/api/account.js" }), call("workflow_review_diff", {}),
          call("workflow_review_verdict", { approved: true, findings: "The exact candidate sets account to two and preserves the target's other changes." })]
        delta = script[results.length] ?? { content: "The exact candidate review is complete." }
      } else throw new Error(`Unexpected fixture slot ${request.id_slot}`)
      return new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    }
  }
  return { tool: {
    probe_prepare_conflict: tool({ description: "Prepare an isolated reviewed task and advance its target into conflict", args: {}, async execute(args, context) {
      const broker = await createTeamBroker({ workspace: options.workspace })
      const coordinator = { sessionID: context.sessionID, directory: options.workspace }
      const task = await broker.start(coordinator, { agent: "glm-coder", title: "Account two", prompt: "Set src/api/account.js account to two, commit and request code-review. Preserve target changes if a later rebase conflicts.", paths: ["src/api/**"] })
      const coder = await broker.wait(task.id)
      if (coder?.error) throw new Error(coder.error)
      const submitted = await broker.store.task(task.id)
      const reviewed = submitted.reviewID && await getReviewRunner(options.workspace).wait(submitted.reviewID)
      if (reviewed?.error) throw new Error(reviewed.error)
      const ready = await broker.store.task(task.id)
      if (ready.state !== "ready") {
        const messages = await input.client.session.messages({ path: { id: ready.sessionID }, query: { directory: ready.worktree } })
        await writeFile(path.join(options.evidence, "root-conflict-initial-failure.json"), JSON.stringify({ ready, messages, requests: state.requests }))
        state.failed = true
        throw new Error(`Initial native task was ${ready.state}`)
      }
      await writeFile(path.join(options.workspace, "src/api/account.js"), "export const account = 100\nexport const parallel = true\n")
      await runGit(options.workspace, ["add", "src/api/account.js"])
      await runGit(options.workspace, ["commit", "-qm", "advance target into conflict"])
      state.prepared = ready
      state.advanced = (await runGit(options.workspace, ["rev-parse", "HEAD"])).toString().trim()
      return JSON.stringify({ id: ready.id, state: ready.state })
    } }),
    probe_audit_conflict: tool({ description: "Record isolated native root conflict-loop evidence", args: {}, async execute() {
      const broker = await createTeamBroker({ workspace: options.workspace })
      const task = await broker.store.task(state.prepared.id)
      const records = async folder => Promise.all((await broker.store.records(folder).list({ namesOnly: true })).map(name => broker.store.records(folder).read(name)))
      const reviews = await records("reviews")
      const checks = await Promise.all(reviews.map(review => broker.store.records(`review-checks/${review.id}`).read("test.json")))
      const directory = await terminalHistoryDirectory(broker.store, task.id, task.worktree)
      const messages = await input.client.session.messages({ path: { id: task.sessionID }, query: { directory } })
      const cleanup = await broker.store.records("cleanup").read(`${task.id}.json`)
      const checkouts = await Promise.all([task.worktree, ...reviews.map(review => review.directory)].map(async directory => ({ directory,
        exists: await stat(directory).then(() => true, error => { if (error.code === "ENOENT") return false; throw error }) })))
      const report = { task, before: state.prepared, advanced: state.advanced, requests: state.requests, reviews, checks,
        cleanup, checkouts, historyDirectory: directory,
        operations: await records("rebase-operations"), queue: await broker.store.records("integration-queue").read(`${task.id}.json`),
        admissions: await records(`admissions/${task.id}`), messages, content: await readFile(path.join(options.workspace, "src/api/account.js"), "utf8"),
        head: (await runGit(options.workspace, ["rev-parse", "HEAD"])).toString().trim() }
      await writeFile(path.join(options.evidence, "root-conflict-report.json"), JSON.stringify(report))
      state.audited = true
      return "Verified native root conflict loop"
    } }),
  } }
}
