import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import repeatCallsPlugin from "../src/repeat-calls-plugin.js"
import { blenderTool } from "../src/plugins/blender/run.js"
import { godotTool } from "../src/plugins/godot/run.js"
import { readTiming } from "../src/timing-log.js"
import viewPlugin from "../src/view-plugin.js"
import { removeLast } from "./fixtures/remove-last.js"

// One agent's session as the runtime runs it: chat.params before its turn, then each tool call's
// before and after hooks with the result its tool returned. during(t) runs between them, while the
// call is running.
async function session(t, sessionID, options = {}) {
  const plugin = await repeatCallsPlugin({ directory: "/project", client: {} }, { coordinator: "nurel", ...options })
  const turn = (id, agent = "nurel") => plugin["chat.params"]({ sessionID, agent, model: { providerID: "lan", id: "coder" }, provider: {}, message: { id } }, {})
  await turn(`msg_${sessionID}`)
  const state = { calls: 0 }
  const call = async (tool, args, result, { metadata = {}, during } = {}) => {
    const callID = `call_${++state.calls}`
    await plugin["tool.execute.before"]({ tool, sessionID, callID }, { args })
    during?.(t)
    const output = { title: tool, output: result, metadata }
    await plugin["tool.execute.after"]({ tool, sessionID, callID, args }, output)
    return output.output.slice(result.length)
  }
  const edit = () => call("edit", { filePath: "tools/plane.py", oldString: "a", newString: "b" }, "Edit applied successfully.")
  // A Blender run that rendered its model, with the warnings its inspection gave.
  const render = (warnings, options) => call("workflow_blender", { script: "tools/plane.py", outputs: ["models/plane.glb"] },
    JSON.stringify({ exitCode: 0, outputs: [{ path: "models/plane.glb", bytes: 1024, warnings: Array.from({ length: warnings }, (_, index) => `Warning ${index + 1}.`),
      renders: { shot: `render-${state.calls}`, cite: `screens: render-${state.calls}` } }], note: "Check the renders." }), options)
  return { call, edit, render, turn }
}

// The call takes this long on the clock the plugin reads.
const takes = (ms) => (t) => t.mock.timers.tick(ms)

test("Main gets one evidence checkpoint per turn across varied captures, without stopping any view", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-visual-checkpoint-"))
  removeLast(t, workspace)
  const { call, edit, render, turn } = await session(t, "ses_captures", { workspace, chatAgents: ["helper"] })
  const capture = (index) => call("workflow_app_view", { width: 360 + index }, JSON.stringify({ screenshot: `view-${index}.png` }))
  for (let index = 0; index < 7; index++) assert.equal(await capture(index), "")
  await edit()
  for (let index = 0; index < 7; index++) assert.equal(await render(0), "")
  await call("bash", { command: "npm run build" }, "rebuilt", { metadata: { exit: 0 } })
  for (let index = 0; index < 7; index++) {
    assert.equal(await capture(index), "")
    await call("read", { filePath: `view-${index}.png` }, "image")
  }
  await call("workflow_app_view", {}, JSON.stringify({ error: "preview unavailable" }))
  await call("workflow_blender", { script: "scene.py" }, JSON.stringify({ exitCode: 1, outputs: [{ renders: { shot: "failed" } }] }))
  await turn("msg_ses_captures")
  assert.match(await render(0), /8 visual captures.*evidence.*finish if.*click selector.*angle/)
  await edit()
  for (let index = 0; index < 20; index++) assert.equal(await capture(index), "")
  await turn("msg_helper", "helper")
  for (let index = 0; index < 8; index++) assert.equal(await capture(index), "")
  await turn("msg_next")
  for (let index = 0; index < 7; index++) assert.equal(await capture(index), "")
  assert.match(await capture(7), /8 visual captures/)
  assert.deepEqual((await readTiming(workspace)).map((event) => [event.outcome, event.tool]),
    [["checkpoint", "workflow_blender"], ["checkpoint", "workflow_app_view"]])
})

test("inspection commands preserve the capture count, while a possible rebuild restarts it", async (t) => {
  const { call } = await session(t, "ses_probes")
  const capture = (index) => call("workflow_app_view", { width: 640 + index }, JSON.stringify({ screenshot: `view-${index}.png` }))
  const shell = (command) => call("bash", { command }, "done", { metadata: { exit: 0 } })
  for (const command of ["git status && npm run build", "cat index.html > copy.html", "node custom.js"]) {
    for (let index = 0; index < 7; index++) assert.equal(await capture(index), "")
    assert.equal(await shell(command), "")
  }
  for (let index = 0; index < 7; index++) assert.equal(await capture(index), "")
  assert.equal(await shell("nurelcode help testing 2>&1 | sed -n '80,220p'"), "")
  assert.equal(await shell("ls -la; git status; node --version 2>/dev/null || true"), "")
  assert.match(await capture(7), /8 visual captures.*Screenshots alone cannot verify interactions.*check its effect/)
  assert.equal(await capture(8), "")
})

test("varying font inventories get one reminder per turn, without blocking the tools", async (t) => {
  const { call } = await session(t, "ses_fonts")
  const shell = (command) => call("bash", { command }, "ok", { metadata: { exit: 0 } })
  assert.equal(await shell("echo 'fc-list' && cat fonts.css"), "")
  assert.equal(await shell("pwd; fc-list | head; ls /usr/share/fonts"), "")
  assert.equal(await shell("ls -la && find . -iname '*.html'"), "")
  assert.match(await shell("find . -iname '*.woff2' | sort"), /system fallbacks.*preview/)
  assert.equal(await shell("fc-match serif"), "")
  const other = await session(t, "ses_other_fonts")
  assert.equal(await other.call("bash", { command: "fc-list" }, "other"), "")
})

test("a render after one change, while the last listed 5 problems, gets one note with the last render's measured time, once per streak; a look with no change never does", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 })
  const { edit, render, call } = await session(t, "ses_streak")
  assert.equal(await render(5, { during: takes(48_000) }), "")
  await edit()
  const note = await render(5, { during: takes(30_000) })
  assert.equal(note, "\n\n[NurelCode] 1 change since the render that listed 5 problems and took about 48 s. "
    + "Apply the independent fixes you already know together (decals, materials, placements) before the next render, and save renders for verifying a batch.")
  // An image check of the render just made changes nothing: it is another look, never advised.
  assert.equal(await call("workflow_image_check", { ids: ["render-3"], expect: "a biplane" }, "Verdict: partly", { metadata: { verdict: "partly", fixes: 4 } }), "")
  await edit()
  assert.equal(await render(5), "", "said once in a streak of single changes")
  assert.equal(await render(5), "", "no change: another look")
})

test("retained visual findings keep the check and elapsed time that actually reported them", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 })
  for (const [id, fixes, changed, expected] of [
    ["ses_retained_source", 0, false, /render that listed 5 problems and took about 48 s/],
    ["ses_new_source", 6, false, /image check that listed 6 problems and took about 2 s/],
    ["ses_changed_source", 0, true, undefined],
  ]) {
    const agent = await session(t, id)
    await agent.render(5, { during: takes(48_000) })
    if (changed) {
      await agent.edit()
      await agent.edit()
    }
    assert.equal(await agent.call("workflow_image_check", { ids: ["IMG-fixture"], expect: "the fixture" }, "Checked the fixture.",
      { metadata: { fixes }, during: takes(2_000) }), "", "an unchanged look or a batch gets no reminder")
    await agent.edit()
    const note = await agent.render(0)
    if (expected) assert.match(note, expected)
    if (!expected) assert.equal(note, "", "a clean check after edits clears the old findings")
  }
  const rendered = await session(t, "ses_retained_render")
  await rendered.render(5, { during: takes(48_000) })
  assert.equal(await rendered.render(0, { during: takes(2_000) }), "")
  await rendered.edit()
  assert.match(await rendered.render(0), /since the render that listed 5 problems and took about 48 s/,
    "the note names the producing check even when a more recent render was clean")
})

test("several changes between checks, or fewer than 3 open problems, get no note", async (t) => {
  const batched = await session(t, "ses_batched")
  await batched.render(5)
  for (let index = 0; index < 4; index++) await batched.edit()
  assert.equal(await batched.render(5), "", "4 edits are a batch")
  const few = await session(t, "ses_few")
  await few.render(2)
  await few.edit()
  assert.equal(await few.render(2), "", "2 problems are too few to batch")
})

test("a batch starts a new streak, so the next single change after it is advised again; the note is a guard line in the timing log", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-visual-batch-"))
  removeLast(t, workspace)
  const { edit, render } = await session(t, "ses_reset", { workspace })
  await render(6)
  await edit()
  assert.match(await render(6), /1 change since the render that listed 6 problems/)
  await edit()
  assert.equal(await render(6), "")
  for (let index = 0; index < 3; index++) await edit()
  assert.equal(await render(6), "", "the batch itself is not advised")
  await edit()
  assert.match(await render(6), /1 change since the render that listed 6 problems/, "a new streak after the batch")
  const guards = (await readTiming(workspace)).filter((entry) => entry.kind === "guard" && entry.guard === "batch")
  assert.deepEqual(guards.map((entry) => [entry.guard, entry.outcome, entry.reference, entry.tool]), [["batch", "advised", "lan/coder", "workflow_blender"], ["batch", "advised", "lan/coder", "workflow_blender"]])
})

test("an inline Blender script is its own change, and image checks count their ✗ fixes", async (t) => {
  const { call } = await session(t, "ses_inline")
  const inline = (warnings) => call("workflow_blender", { script: "import bpy\nimport nurel_bpy as nb\nnb.export_glb('models/plane.glb')", outputs: ["models/plane.glb"] },
    JSON.stringify({ exitCode: 0, outputs: [{ path: "models/plane.glb", warnings: Array(warnings).fill("Warning."), renders: { shot: "render-x" } }] }))
  await inline(3)
  assert.match(await inline(3), /1 change since the render that listed 3 problems/)
  const checks = await session(t, "ses_checks")
  const check = (fixes) => checks.call("workflow_image_check", { ids: ["IMG-1"], expect: "decals on both wings" }, "Verdict: partly", { metadata: { verdict: "partly", fixes } })
  await check(4)
  await checks.edit()
  assert.match(await check(4), /1 change since the image check that listed 4 problems .* before the next image check, and save image checks for verifying a batch\.$/)
})

test("the Blender, Godot and app view tools say to make known fixes together and keep renders and shots for verifying a batch", async (t) => {
  const chain = new Proxy(function () {}, { get: () => chain, apply: () => chain })
  assert.match(blenderTool(chain).description, /Apply known fixes together, then render once to verify the batch\./)
  assert.match(godotTool(chain).description, /Apply known fixes together, then export once to verify the batch\./)
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-visual-batch-"))
  removeLast(t, workspace)
  const hooks = await viewPlugin({ directory: workspace }, { workspace, coordinator: "nurel" })
  assert.match(hooks.tool.workflow_app_view.description, /When you know several fixes, apply them all before the next screenshot, and save screenshots for verifying a batch\./)
})
