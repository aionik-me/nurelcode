// A second nurelcode process collecting the same stored, interrupted review.
import { access } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"
import { backgroundTools } from "../../src/background.js"

const [workspace, release] = process.argv.slice(2)
const messages = [{ info: { role: "user", agent: "code-review" }, parts: [{ type: "text", text: "Review" }] },
  { info: { role: "assistant", agent: "code-review", error: { name: "MessageAbortedError", data: { message: "Aborted" } } }, parts: [] }]
const client = { session: {
  async get(request) { return { data: { id: request.path.id, parentID: "parent-1" } } },
  async messages() { return { data: messages.slice(-1) } },
  async status() { return { data: {} } },
  prompt: () => new Promise(() => {}),
} }
const tools = backgroundTools({ client, directory: "/work" }, { agents: { "code-review": { model: "lan/review", destination: "http://lan:8080/v1", slot: 1, timeoutMs: 60000 } }, workspace }).tools
const context = { sessionID: "parent-1", agent: "nurel", directory: "/work", abort: new AbortController().signal, metadata: () => {} }
const outcome = await tools.workflow_agent_result.execute({ task_id: "child-9", wait: false }, context).then((output) => JSON.parse(output), (error) => ({ error: error.message }))
process.stdout.write(`${JSON.stringify({ pid: process.pid, ...outcome })}\n`)
// Stay alive, as a running nurelcode would, until the test has both outcomes.
while (!await access(release).then(() => true, () => false)) await setTimeout(20)
process.exit(0)
