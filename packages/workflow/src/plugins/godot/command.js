import { runGodot } from "./run.js"

// nurelcode godot test [PATH]: what a Godot project's merge gate runs (src/test-tiers.js detects it for a
// project.godot), so the gate never needs the Godot binary's path. It runs workflow_godot's check (the
// import and every script and scene compiled) and then its test action (test_*.gd or *_test.gd under res://test/) on the
// project under the current folder, prints both results, and exits 1 unless the project compiles and
// every test that exists passes. A project without tests passes on its check alone.
export async function godotCommand(args, { directory = process.cwd(), env = process.env, write = (text) => process.stdout.write(text) } = {}) {
  const [action, given, ...rest] = args
  if (!["test", "replay"].includes(action) || rest.length) throw new Error("Use godot test [PATH] or godot replay [PATH]: PATH is the folder with project.godot, found under the current folder when omitted")
  const call = (name) => runGodot({ workspace: directory, directory, env, requester: "main", args: { action: name, ...(given ? { path: given } : {}) } })
  const checked = await call("check")
  write(`check: ${JSON.stringify(checked, null, 2)}\n`)
  const compiles = !checked.import?.failed && !checked.failed?.length && !checked.errors?.length && !checked.incomplete
  if (!compiles) return 1
  const tested = await call("test")
  write(`test: ${JSON.stringify(tested, null, 2)}\n`)
  if (action === "replay" && !tested.replays?.length) {
    write("No replay ran. A physics or gameplay check requires test/replays.json and a completed test run.\n")
    return 1
  }
  return !tested.error && !tested.incomplete && !tested.failed && !tested.errored ? 0 : 1
}
