import { open } from "node:fs/promises"
import { keyStore } from "../../src/keys.js"

// Only private dummy values on stdin; the process arguments never contain keys.
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const request = JSON.parse(Buffer.concat(chunks).toString("utf8"))
const store = keyStore({ platform: "linux", env: process.env })

if (request.fault === "descriptors") {
  // The caller limits only this owned child to 64 descriptors. No host limit changes.
  const handles = await Promise.allSettled(Array.from({ length: 64 }, () => open("/dev/null", "r")))
  const outcome = await store.set("DUMMY_NEW", "dummy-new-value").then(() => ({ failed: false }),
    (error) => ({ failed: true, message: error.message }))
  await Promise.all(handles.filter((item) => item.status === "fulfilled").map((item) => item.value.close()))
  process.stdout.write(JSON.stringify({ ...outcome,
    exhausted: handles.some((item) => item.status === "rejected" && item.reason.code === "EMFILE") }))
}

if (!request.fault) {
  const results = await Promise.allSettled(request.actions.map((action) => store[action.operation](action.name, action.value)))
  process.stdout.write(JSON.stringify({ completed: results.filter((item) => item.status === "fulfilled").length }))
  if (results.some((item) => item.status === "rejected")) process.exitCode = 1
}
