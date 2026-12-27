import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createInterface } from "node:readline"
import { alive, HOST } from "../../src/lock.js"

// A real process's own mark, rather than a parent's start identity copied onto a different pid.
export async function processOwner(t, live = false) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { processMark } from ${JSON.stringify(new URL("../../src/lock.js", import.meta.url).href)};
    console.log(JSON.stringify(processMark()));
    ${live ? 'const timer = setTimeout(() => process.exit(0), 30000); process.stdin.resume(); process.stdin.on("end", () => { clearTimeout(timer); process.exit(0) });' : ""}
  `], { stdio: ["pipe", "pipe", "pipe"] })
  const closed = once(child, "close")
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed })
  const lines = createInterface({ input: child.stdout })
  const error = []
  child.stderr.on("data", (chunk) => error.push(chunk))
  const first = await Promise.race([once(lines, "line").then(([text]) => text), closed.then(() => undefined)])
  lines.close()
  assert.ok(first, Buffer.concat(error).toString() || "the owner must report its actual mark")
  const record = { pid: child.pid, host: HOST, ...JSON.parse(first) }
  if (!live) await closed
  assert.equal(alive(record.pid, record.host, record), live)
  return { child, closed, record }
}
