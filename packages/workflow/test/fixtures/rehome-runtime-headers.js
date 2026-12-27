import { writeFile } from "node:fs/promises"
import path from "node:path"
import { pluginTool } from "../../src/plugin-api.js"
import { createTeamBroker } from "../../src/team-broker.js"
import { getReviewRunner } from "../../src/team-review-runner.js"
import { createTaskSetup } from "../../src/team-setup.js"
import { teamStore } from "../../src/team-store.js"
import { writerPermissions } from "../../src/team-writer.js"

// Controls the real production owners from inside each runtime process. A server restart
// consequently replaces their process-local state as a NurelCode restart does.
export default async function rehomeRuntimeHeaders(input, options) {
  const tool = await pluginTool(input)
  return {
    "chat.headers": async (input, output) => {
      output.headers["x-nurel-fixture-agent"] = input.agent
      output.headers["x-nurel-fixture-session"] = input.sessionID
    },
    tool: { probe_rehome: tool({ description: "Control the owned relocation fixture", args: { action: tool.schema.enum(["start", "stop", "resume"]) }, async execute(args, context) {
      if (input.directory !== options.workspace) throw new Error("Only the fixture coordinator controls relocation")
      const store = await teamStore(options.workspace)
      const broker = await createTeamBroker({ workspace: options.workspace, registry: options.registry, client: input.client, permissionFor: (task) => writerPermissions(task.snapshot), prepare: createTaskSetup({ store }) })
      const owner = { sessionID: context.sessionID, directory: options.workspace }
      if (args.action === "start") {
        await store.registerCoordinator(owner)
        const started = await broker.start(owner, { agent: "glm-coder", title: "Owned folder move", prompt: options.review
          ? "Set src/api/account.js to export account = 2, commit the change and request code-review."
          : "Read src/api/account.js and continue the same task when resumed. Do not submit a candidate.", paths: ["src/api/**"] })
        await writeFile(path.join(options.evidence, "rehome-start-result.json"), JSON.stringify(started))
        return "The owned task was admitted."
      }
      if (args.action === "stop") {
        await broker.interrupt()
        await getReviewRunner(options.workspace)?.interrupt()
        await writeFile(path.join(options.evidence, "rehome-stop-result.json"), JSON.stringify({ stopped: true }))
        return "The owned coder and reviewer were stopped."
      }
      const [task] = await store.tasks()
      const reviews = options.review && getReviewRunner(options.workspace)
      if (options.review && !reviews) throw new Error("The production review owner was not initialized")
      const resumed = await (reviews ? reviews.resume(task.coordinator, task.reviewID) : broker.resume(task.coordinator, task.id))
      const observedExistingJob = Boolean(reviews && resumed.started === false && resumed.reason === "busy")
      const result = resumed.started || observedExistingJob ? await (reviews ? reviews.wait(task.reviewID) : broker.wait(task.id)) : resumed
      const final = reviews ? await reviews.execution.inspect(task.reviewID) : await broker.runner.inspect(task.id)
      const report = { resumed, observedExistingJob, result, final, completion: reviews ? final.input : await broker.runner.latestCompletion(task.id) }
      await writeFile(path.join(options.evidence, "rehome-resume-result.json"), JSON.stringify(report))
      return "The owned resume result was recorded."
    } }) },
  }
}
