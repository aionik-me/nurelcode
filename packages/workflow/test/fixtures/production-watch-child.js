import { createProductionWatch } from "../../src/production-watch.js"

// One process of the production watch's two-process lease check (test/production-watch.test.js): it
// creates the workspace's watch, says it is ready, and on the parent's go looks once, then stops.
const watch = createProductionWatch({ workspace: process.argv[2] })
process.once("message", async () => {
  await watch.tick()
  await watch.dispose()
  process.send({ done: true }, () => process.disconnect())
})
process.send({ ready: true })
