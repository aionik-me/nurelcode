import { test } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, readFile, realpath } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { pluginModules, RUNTIME, runtimePackages } from "../src/engine/index.js"
import { goalTools } from "../src/goal-tools.js"
import { decideProposal, loadGoal, proposeGoalChange } from "../src/goal.js"
import { removeLast } from "./fixtures/remove-last.js"

test("goal evidence uses metadata for the named child session", async (t) => {
  const modules = await pluginModules(process.env.NURELCODE_TEST_PLUGIN_MODULES ? [process.env.NURELCODE_TEST_PLUGIN_MODULES] : undefined)
  assert.ok(modules, "the pinned runtime's plugin API and SDK must be installed")
  const sdk = path.join(modules, runtimePackages(RUNTIME.version).sdkPackage)
  const manifest = JSON.parse(await readFile(path.join(sdk, "package.json"), "utf8"))
  const { createOpencodeClient } = await import(pathToFileURL(path.join(sdk, manifest.exports["./client"].import)).href)
  for (const scenario of [
    { name: "valid child", fields: {}, accepts: true },
    { name: "different child ID", fields: { id: "ses_elsewhere" } },
    { name: "missing child ID", fields: { id: undefined } },
    { name: "null child ID", fields: { id: null } },
    { name: "empty child ID", fields: { id: "" } },
    { name: "malformed title", fields: { title: 42 } },
    { name: "malformed time", fields: { time: null } },
    { name: "another parent", fields: { parentID: "ses_other_parent" } },
    { name: "failed read", fields: {}, status: 404 },
  ]) await t.test(scenario.name, async (t) => {
    const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-goal-session-")))
    removeLast(t, workspace)
    const proposal = await proposeGoalChange(workspace, { action: "goal", payload: { statement: "Private fixture goal", criteria: ["The private fixture succeeds"] }, reason: "Fixture", by: "nurel" })
    await decideProposal(workspace, proposal.id, { accept: true, by: "user" })
    const before = await loadGoal(workspace)
    const requested = []
    const server = createServer((request, response) => {
      requested.push(new URL(request.url, "http://localhost").pathname)
      response.writeHead(scenario.status ?? 200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ id: "ses_child", parentID: "ses_parent", time: { created: Date.now() }, ...scenario.fields }))
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections() }))
    const client = createOpencodeClient({ baseUrl: `http://127.0.0.1:${server.address().port}` })
    const goal = goalTools({ client, directory: workspace }, { workspace, coordinator: "nurel" })
    const result = goal.tools.workflow_goal_record.execute({ type: "evidence", criterion: "C1", kind: "review", outcome: "pass", summary: "Private fixture review", task_id: "ses_child" },
      { sessionID: "ses_parent", agent: "nurel", abort: new AbortController().signal, metadata() {} })
    if (scenario.accepts) await assert.rejects(result, /inspected with read/, "a valid child with no reads still needs evidence")
    if (!scenario.accepts) {
      await assert.rejects(result, /not a child session of this coordinator/)
      assert.deepEqual(await loadGoal(workspace), before, "rejected child metadata cannot publish evidence")
    }
    assert.deepEqual(requested, ["/session/ses_child"])
  })
})
