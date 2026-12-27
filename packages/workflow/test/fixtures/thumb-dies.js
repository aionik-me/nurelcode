import { parentPort } from "node:worker_threads"

// The gallery's real thumbnail worker (src/gallery-thumb.js), which also dies, as a crashed worker
// would, on a job for a frame named die.png: its listener runs before the real worker's.
parentPort.on("message", (job) => {
  if (job.file.endsWith("die.png")) process.exit(1)
})
await import("../../src/gallery-thumb.js")
