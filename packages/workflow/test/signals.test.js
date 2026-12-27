import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { setTimeout } from "node:timers/promises"

const signals = new URL("../src/signals.js", import.meta.url).href

// A launcher as NurelCode's: it forwards its signals to a child (forwardSignals) and exits with it.
// The child ignores SIGINT, SIGTERM and SIGHUP, as a runtime stuck in its shutdown does. The launcher
// prints the child's pid once the child runs, then how the child ended.
async function launcher(t, graceMs) {
  const child = `for (const name of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(name, () => {}); process.stdout.write("ready"); setInterval(() => {}, 1000)`
  const script = `
import { spawn } from "node:child_process"
const { forwardSignals } = await import(${JSON.stringify(signals)})
const child = spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: ["ignore", "pipe", "inherit"] })
forwardSignals(child, () => {}, ${graceMs === undefined ? "undefined" : `{ graceMs: ${graceMs} }`})
child.stdout.once("data", () => process.stdout.write(child.pid + "\\n"))
child.once("exit", (code, signal) => process.stdout.write("ended " + signal + "\\n"))`
  const running = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] })
  const output = { text: "" }
  running.stdout.on("data", (chunk) => { output.text += chunk })
  const exited = once(running, "exit")
  t.after(() => {
    running.kill("SIGKILL")
    const pid = Number(output.text.split("\n")[0])
    if (pid) try { process.kill(pid, "SIGKILL") } catch {}
  })
  for (const deadline = Date.now() + 20000; !output.text.includes("\n") && Date.now() < deadline;) await setTimeout(20)
  return { running, exited, output, child: Number(output.text.split("\n")[0]) }
}

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test("a child that ignores the forwarded signal is killed at the launcher's second signal, and the launcher exits with it", { timeout: 60000 }, async (t) => {
  const started = await launcher(t, 60000)
  assert.ok(started.child && alive(started.child), started.output.text)
  // A closed terminal's hangup reaches the launcher twice: from the terminal and from its shell.
  started.running.kill("SIGHUP")
  started.running.kill("SIGHUP")
  await setTimeout(500)
  assert.ok(alive(started.child), "the child ignored the hangup, which a second one does not make a second signal")
  started.running.kill("SIGTERM")
  const [code] = await started.exited
  assert.equal(code, 0, "the launcher exits on its own once the child is gone")
  assert.match(started.output.text, /ended SIGKILL\n$/)
  assert.ok(!alive(started.child))
})

test("a child still running a grace period after the one signal forwarded to it is killed", { timeout: 60000 }, async (t) => {
  const started = await launcher(t, 1000)
  const asked = Date.now()
  started.running.kill("SIGINT")
  await started.exited
  assert.match(started.output.text, /ended SIGKILL\n$/)
  assert.ok(Date.now() - asked >= 900, "not before its grace period")
  assert.ok(!alive(started.child))
})

test("without a grace period given, a child ignoring the signal gets ten seconds", { timeout: 60000 }, async (t) => {
  const started = await launcher(t)
  const asked = Date.now()
  started.running.kill("SIGTERM")
  await setTimeout(8000)
  assert.ok(alive(started.child), "still running 8 s after the signal")
  await started.exited
  assert.match(started.output.text, /ended SIGKILL\n$/)
  assert.ok(Date.now() - asked < 20000)
})
