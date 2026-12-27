import { appendFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { integrate, openIntegration } from "../../src/team-integrate.js"
import { teamStore } from "../../src/team-store.js"
import { runGit } from "../../src/team-worktree.js"

// The first installed process exits from the production integration hook. The
// second loads the complete production plugins, whose startup recovery must
// finish before this provider's first request and the native coordinator read.
export default async function integrationRecoveryProvider(input, options) {
  const store = await teamStore(options.workspace)
  return { config: async (config) => {
    if (options.crash) {
      await integrate(store, options.request, { afterPhase: async phase => {
        if (phase !== options.phase) return
        await writeFile(path.join(options.evidence, "crash.json"), JSON.stringify({ phase, pid: process.pid, intent: await openIntegration(store) }))
        process.exit(19)
      } })
      throw new Error(`Native fixture never reached integration phase ${options.phase}`)
    }
    let turn = 0
    config.provider.lan.options.fetch = async (url, init) => {
      if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error(`Unexpected recovery fixture URL ${url}`)
      const request = JSON.parse(init.body)
      const current = turn++
      const git = async args => (await runGit(options.workspace, args)).toString().trim()
      await appendFile(path.join(options.evidence, "requests.jsonl"), `${JSON.stringify({ turn: current, pid: process.pid, intent: await openIntegration(store),
        branch: await git(["symbolic-ref", "HEAD"]), head: await git(["rev-parse", "HEAD"]), index: await git(["write-tree"]),
        tools: request.messages.flatMap(message => message.tool_calls?.map(call => call.function.name) ?? []) })}\n`)
      const delta = current === 0 ? { tool_calls: [{ index: 0, id: "read_recovered", type: "function", function: {
        name: "read", arguments: JSON.stringify({ filePath: path.join(input.directory, "src/app.js") }),
      } }] } : { content: "The recovered checkout was inspected." }
      return new Response(`data: ${JSON.stringify({ id: "recovery", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    }
  } }
}
