import { appendFile, readFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { buildConfig } from "../../src/config.js"
import { pluginTool } from "../../src/plugin-api.js"
import teamPlugin from "../../src/team-plugin.js"

export default async function rootDisposalProvider(input, options) {
  const tool = await pluginTool(input)
  const sibling = path.join(options.evidence, "sibling")
  const registry = JSON.parse(await readFile(options.registry, "utf8"))
  const team = buildConfig(registry, options.registry, input.directory).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const trace = (entry) => appendFile(options.trace, `${JSON.stringify({ directory: input.directory, at: Date.now(), ...entry })}\n`)
  const client = { session: new Proxy(input.client.session, { get(target, key) {
    if (key === "status") return async (args) => { await trace({ type: "status" }); return target.status(args) }
    const member = Reflect.get(target, key)
    return typeof member === "function" ? member.bind(target) : member
  } }) }
  const hooks = await teamPlugin({ ...input, client }, team)
  await trace({ type: "assembled" })
  let turn = 0
  const answer = (delta) => new Response(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  return {
    ...hooks,
    dispose: async () => { await trace({ type: "dispose-hook" }); await hooks.dispose() },
    event: async (event) => { if (event.event?.type === "server.instance.disposed") await trace({ type: "disposed-event", properties: event.event.properties }); await hooks.event(event) },
    tool: {
      ...hooks.tool,
      root_disposal_probe: tool({ description: "Check the actual native disposable sibling Instance", args: {}, async execute() {
        if (input.directory === sibling) throw new Error("Only the parent owns the disposal probe")
        const created = await input.client.session.create({ query: { directory: sibling }, body: { title: "Disposable isolated root" } })
        if (created.error || !created.data?.id) throw new Error("Sibling native session creation failed")
        const response = await input.client.session.prompt({ path: { id: created.data.id }, query: { directory: sibling }, body: {
          agent: "nurel", model: { providerID: "lan", modelID: "glm" }, parts: [{ type: "text", text: "Initialize this isolated root" }],
        } })
        if (response.error || response.data?.info?.finish !== "stop") throw new Error("Sibling native prompt failed")
        const rows = async () => (await readFile(options.trace, "utf8")).trim().split("\n").map(line => JSON.parse(line))
        const assembled = (await rows()).find(row => row.directory === sibling && row.type === "assembled")
        if (!assembled) throw new Error("Sibling root assembly was not observed")
        await setTimeout(Math.max(0, assembled.at + 20500 - Date.now()))
        const before = await rows()
        const count = before.filter(row => row.directory === sibling && row.type === "status").length
        const periodic = before.filter(row => row.directory === sibling && row.type === "status" && row.at >= assembled.at + 9000)
        if (periodic.length < 2 || periodic.at(-1).at - periodic[0].at < 9000)
          throw new Error("Two sibling observations one sweep interval apart were not proven")
        const disposed = await input.client.instance.dispose({ query: { directory: sibling } })
        if (disposed.error) throw new Error("Native sibling disposal failed")
        await setTimeout(10500)
        const after = await rows()
        const remaining = after.filter(row => row.directory === sibling && row.type === "status").length
        if (remaining !== count) throw new Error(`Native disposal left the old timer running: ${count} -> ${remaining}`)
        if (!after.some(row => row.directory === sibling && ["disposed-event", "dispose-hook"].includes(row.type)))
          throw new Error("Native runtime did not deliver either supported teardown boundary")
        const parentBefore = before.filter(row => row.directory === input.directory && row.type === "status").length
        const parentAfter = after.filter(row => row.directory === input.directory && row.type === "status").length
        if (parentAfter <= parentBefore) throw new Error("Sibling disposal also stopped its unrelated parent root")
        await trace({ type: "verified", sibling, count, remaining, periodicSpanMs: periodic.at(-1).at - periodic[0].at, parentBefore, parentAfter })
        return "Native sibling timer stopped; parent root remained active"
      } }),
    },
    config: async (config) => {
      for (const provider of Object.values(config.provider)) provider.options.fetch = async (url) => {
        if (String(url) !== "http://fixture.invalid/v1/chat/completions") throw new Error(`Unexpected fixture destination ${url}`)
        if (input.directory === sibling) {
          // A normal slow model turn must not move the already-started sweep's
          // timing origin. This also regresses the former post-prompt anchor.
          await setTimeout(9500)
          return answer({ content: "Isolated sibling initialized" })
        }
        return answer(turn++ === 0 ? { tool_calls: [{ index: 0, id: "call_dispose", type: "function", function: { name: "root_disposal_probe", arguments: "{}" } }] } : { content: "Root lifecycle verified" })
      }
      await hooks.config(config)
    },
  }
}
