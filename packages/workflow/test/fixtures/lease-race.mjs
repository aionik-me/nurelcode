import { claimSlots } from "../../src/lease.js"

// Hold every real process/lease alive until the parent has collected all results.
// IPC releases all contenders together; no fake pids, sockets or live state paths.
process.send({ ready: true })
process.once("message", async () => {
  const lease = await claimSlots({
    main: "fixture/model",
    providers: { fixture: { baseURL: "http://fixture.invalid:8090/v1", models: { model: { id: "fixture", slot: 0 } } } },
    specialists: {},
  }, `/fixture/${process.pid}`, { directory: process.argv[2] })
  process.send({ pid: process.pid, warnings: lease.warnings })
  process.once("message", async () => {
    await lease.release()
    process.disconnect()
  })
})
