import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath, pathToFileURL } from "node:url"
import { removeLast } from "./fixtures/remove-last.js"

const tree = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const { default: plugin } = await import(pathToFileURL(path.join(tree, "packages/workflow/src/repeat-calls-plugin.js")))
const { takeApproachNote } = await import(pathToFileURL(path.join(tree, "packages/workflow/src/approach-loop.js")))

async function run(t, id, output, exit) {
  const directory = await mkdtemp(path.join(tmpdir(), "approach122-call-"))
  removeLast(t, directory)
  const hooks = await plugin({ directory, client: { tui: { showToast: async () => {} } } }, { coordinator: "nurel", workspace: directory })
  await hooks["chat.params"]({ sessionID: id, agent: "nurel", model: { providerID: "fx", id: "model" }, message: { id: "msg_fixture" } }, {})
  for (let n = 1; n <= 3; n++) {
    const args = { command: "python3 solve.py" }
    await hooks["tool.execute.before"]({ tool: "bash", sessionID: id, callID: `call_${n}` }, { args })
    await hooks["tool.execute.after"]({ tool: "bash", sessionID: id, callID: `call_${n}`, args }, { title: args.command, output, metadata: { exit, output } })
  }
  return takeApproachNote(id)
}

test("control: three nonzero exits still produce approach advice", async (t) => {
  assert.match(await run(t, "ses_approach122_exit", "failed", 1), /failed 3 times/)
})

test("control: three native command timeouts still produce approach advice", async (t) => {
  assert.match(await run(t, "ses_approach122_timeout", "partial\n\n<shell_metadata>\nshell tool terminated command after exceeding timeout 120000 ms. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.\n</shell_metadata>", null), /failed 3 times/)
})

test("three user-aborted commands must not be called an approach failing three times", async (t) => {
  assert.equal(await run(t, "ses_approach122_user_abort", "partial\n\n<shell_metadata>\nUser aborted the command\n</shell_metadata>", null), undefined)
})
