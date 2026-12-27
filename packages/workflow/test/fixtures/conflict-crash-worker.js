import { writeFile } from "node:fs/promises"
import { rebaseTask } from "./rebase-task.js"
import { scriptedRepair } from "./conflict-repair-task.js"

const checkpoint = { armed: false }
const boundary = process.argv[2]
const evidence = process.argv[3]
const setup = await rebaseTask({ after() {} }, { afterPhase: async (phase, operation) => {
  if (phase === "prepared") await writeFile(evidence, JSON.stringify({ workspace: setup.workspace, coordinator: setup.coordinator, operationID: operation.id, taskID: setup.task.id }))
  if (checkpoint.armed && phase === boundary) process.exit(73)
} })
await setup.advance({ conflict: true })
await setup.run((await setup.prepare()).id)
const operationID = (await setup.store.records("rebase-operations").list())[0].slice(0, -5)
scriptedRepair(setup)
await setup.publisher.prepareRepair(setup.coordinator, operationID)
await setup.broker.startConflict(setup.coordinator, operationID)
const result = await setup.broker.wait(setup.task.id)
if (result?.error) throw new Error(result.error)
checkpoint.armed = true
await setup.publisher.finishRepair(setup.coordinator, operationID)
throw new Error(`Owned conflict worker never reached ${boundary}`)
