import { writeFile } from "node:fs/promises"
import { rebaseTask } from "./rebase-task.js"

const boundary = process.argv[2]
const evidence = process.argv[3]
const setup = await rebaseTask({ after() {} }, { afterPhase: async (phase, operation) => {
  if (phase === "prepared") await writeFile(evidence, JSON.stringify({ workspace: setup.workspace, coordinator: setup.coordinator, operationID: operation.id, taskID: setup.task.id }))
  if (phase === boundary) process.exit(73)
} })
await setup.advance()
const operation = await setup.prepare()
await setup.run(operation.id)
throw new Error(`Owned crash worker never reached ${boundary}`)
