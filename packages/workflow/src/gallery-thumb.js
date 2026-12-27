import { readFile } from "node:fs/promises"
import { parentPort } from "node:worker_threads"
import { thumbnail } from "./image-fit.js"

// The review gallery's thumbnail worker (src/gallery-server.js): decoding a screenshot and encoding
// its thumbnail takes tens of milliseconds of CPU, so it runs here, off the thread that draws the
// terminal UI. Each job names a frame the gallery has already resolved inside the screenshots
// folder (src/screenshots.js shotFile); the answer carries the JPEG, or nothing when the picture is
// not a PNG this decoder takes, and the gallery then serves the frame itself.

const SIDE = 640

parentPort.on("message", (job) => {
  void readFile(job.file).then((bytes) => thumbnail(bytes, SIDE)).catch(() => undefined).then((made) => {
    parentPort.postMessage(made ? { id: job.id, bytes: made.bytes, mime: made.mime } : { id: job.id })
  })
})
