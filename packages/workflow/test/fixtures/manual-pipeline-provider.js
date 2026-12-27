import assert from "node:assert/strict"
import { appendFile, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { pluginTool } from "../../src/plugin-api.js"
import { attachedCoordinators } from "../../src/team-attach.js"
import { teamStore } from "../../src/team-store.js"
import { runGit } from "../../src/team-worktree.js"

// The collecting parent is a real busy Native turn, so its idle child remains
// attached through the production parent-chain rule. Every task/review/check/
// integration tool is the assembled production implementation.
export default async function manualPipelineProvider(input, options) {
  const tool = await pluginTool(input)
  const store = await teamStore(options.workspace)
  return {
    event: async ({ event }) => {
      if (input.directory === options.workspace && ["session.status", "session.idle", "message.updated", "message.part.updated"].includes(event.type))
        await appendFile(path.join(options.evidence, "session-events.jsonl"), `${JSON.stringify(event)}\n`)
    },
    tool: { workflow_agent_result: tool({ description: "Collect the isolated manual pipeline fixture", args: { task_id: tool.schema.string() }, async execute(args, context) {
      assert.equal(args.task_id, "manual-pipeline-probe")
      assert.equal(input.directory, options.workspace)
      const created = await input.client.session.create({ query: { directory: options.workspace }, body: { title: "Manual native coordinator", parentID: context.sessionID } })
      assert.equal(created.error, undefined)
      assert.equal(created.data.parentID, context.sessionID)
      const coordinator = created.data.id
      const response = await input.client.session.prompt({ path: { id: coordinator }, query: { directory: options.workspace }, body: {
        agent: "nurel", model: { providerID: "lan", modelID: "glm" }, parts: [{ type: "text", text: "MANUAL_NATIVE_COORDINATOR: assign the coder, then end your turn." }],
      } })
      assert.equal(response.error, undefined)
      assert.equal(response.data.info.finish, "stop")
      const deadline = Date.now() + 100000
      const records = async (folder) => Promise.all((await store.records(folder).list({ namesOnly: true })).map((name) => store.records(folder).read(name)))
      const snapshot = async () => {
        const tasks = await store.tasks()
        const status = await input.client.session.status({ query: { directory: options.workspace } })
        assert.equal(status.error, undefined)
        const attached = await attachedCoordinators(store, [coordinator], { status: status.data, parentOf: async (id) => {
          const parent = await input.client.session.get({ path: { id }, query: { directory: options.workspace } })
          assert.equal(parent.error, undefined)
          return parent.data.parentID ?? null
        } })
        return { at: Date.now(), task: tasks[0], queue: await records("integration-queue"), status: status.data, attached: [...attached],
          head: (await runGit(options.workspace, ["rev-parse", "HEAD"])).toString().trim(), root: await readFile(path.join(options.workspace, "src/api/account.js"), "utf8") }
      }
      const observations = []
      while (Date.now() < deadline) {
        const sample = await snapshot()
        await appendFile(path.join(options.evidence, "ready-observations.jsonl"), `${JSON.stringify(sample)}\n`)
        if (["ready", "merged"].includes(sample.task?.state)) break
        assert.ok(!["failed", "rejected", "tests-failed", "timed-out", "cancelled"].includes(sample.task?.state), JSON.stringify(sample.task))
        await delay(100, undefined, { signal: context.abort })
      }
      // Observe longer than the production ten-second root sweep. The host and
      // attached idle coordinator stay live throughout this opportunity to merge.
      const before = await snapshot()
      const review = await store.records("reviews").read(`${before.task.reviewID}.json`)
      Object.assign(before, { review, verdict: await store.records("review-verdicts").read(`${review.id}.json`), check: await store.records(`review-checks/${review.id}`).read("test.json") })
      await writeFile(path.join(options.evidence, "ready-before.json"), JSON.stringify(before))
      assert.equal(before.task.state, "ready")
      while (!observations.length || observations.at(-1).at - observations[0].at < 11000) {
        const sample = await snapshot()
        observations.push(sample)
        await appendFile(path.join(options.evidence, "ready-observations.jsonl"), `${JSON.stringify(sample)}\n`)
        assert.equal(sample.task.state, "ready", "the idle root must leave a manual candidate unmerged")
        assert.deepEqual(sample.queue, [], "manual policy must not enqueue automatic integration")
        assert.equal(sample.head, before.head)
        assert.equal(sample.root, "export const account = 1\n")
        assert.ok(sample.attached.includes(coordinator))
        assert.equal(sample.status[context.sessionID]?.type, "busy")
        assert.ok(!sample.status[coordinator] || sample.status[coordinator].type === "idle")
        if (sample.at - observations[0].at < 11000) await delay(250, undefined, { signal: context.abort })
      }
      const integration = await input.client.session.prompt({ path: { id: coordinator }, query: { directory: options.workspace }, body: {
        agent: "nurel", model: { providerID: "lan", modelID: "glm" }, parts: [{ type: "text", text: "INTEGRATE_MANUAL_NATIVE: explicitly integrate the reviewed task now, then confirm completion." }],
      } })
      assert.equal(integration.error, undefined)
      const messages = await input.client.session.messages({ path: { id: coordinator }, query: { directory: options.workspace } })
      assert.equal(messages.error, undefined)
      const report = { coordinator, parent: context.sessionID, created: created.data, assigned: response.data, before, observations, integration: integration.data, messages: messages.data }
      await writeFile(path.join(options.evidence, "manual-pipeline-report.json"), JSON.stringify(report))
      return "The attached idle manual candidate waited for explicit integration and merged."
    } }) },
  }
}
