import { PROJECT_FILE } from "../godot/index.js"
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { findGodot } from "../godot/install.js"
import { runTool } from "../libraries.js"

// Load the final bytes with Godot's runtime glTF importer in an empty project.
// No game scripts, editor plugins or stale .import cache participate.
const CHECK = `extends SceneTree
func _initialize():
    var doc := GLTFDocument.new()
    var state := GLTFState.new()
    var error := doc.append_from_file("res://model.glb", state)
    if error != OK:
        push_error(error_string(error))
        quit(1)
        return
    var scene := doc.generate_scene(state)
    if not scene:
        quit(1)
        return
    var meshes := scene.find_children("*", "MeshInstance3D", true, false)
    if scene is MeshInstance3D:
        meshes.append(scene)
    var triangles := 0
    for node in meshes:
        if not node.mesh or not node.get_aabb().is_finite():
            scene.free()
            quit(1)
            return
        triangles += int(node.mesh.get_faces().size() / 3)
    print("Nurel import ", JSON.stringify({"meshes": meshes.size(), "triangles": triangles}))
    scene.free()
    quit(0 if triangles > 0 else 1)
`

export async function verifyGodot(file, { workspace, machine, runtime, context = {}, env = process.env, deadline = Infinity } = {}) {
  const godot = runtime ?? await findGodot({ env })
  if (!godot) throw new Error("Godot is required for verify_godot")
  const root = await mkdtemp(path.join(tmpdir(), "nurel-glb-"))
  try {
    await Promise.all([copyFile(file, path.join(root, "model.glb")), writeFile(path.join(root, PROJECT_FILE), "config_version=5\n"),
      writeFile(path.join(root, "check.gd"), CHECK)])
    const settings = await machine?.settings()
    const slot = await machine?.acquire({ command: "Godot GLB import", project: workspace, until: Math.min(deadline, Date.now() + settings.waitMs),
      holdMs: 90000, signal: context.abort })
    try {
      const timeoutMs = Math.min(60000, deadline - Date.now())
      if (timeoutMs <= 0) throw new Error("Task time expired before Godot import")
      const { stdout, stderr } = await runTool(godot.executable, ["--headless", "--path", root, "--script", "res://check.gd"],
        { cwd: root, env: godot.env, timeoutMs, signal: context.abort })
      const report = stdout.match(/^Nurel import (.+)$/m)
      if (!report || /^(?:SCRIPT )?ERROR:/m.test(stderr)) throw new Error("Godot could not verify this GLB. " + stderr.slice(-600))
      const { meshes, triangles } = JSON.parse(report[1])
      if (!(meshes > 0 && triangles > 0)) throw new Error("Godot found no drawable geometry")
      return { engine: godot.label, meshes, triangles }
    } finally {
      await slot?.release()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
