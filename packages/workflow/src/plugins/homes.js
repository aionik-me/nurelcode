import path from "node:path"
import { nurelFolders } from "../folders.js"

// Where NurelCode's install-backed plugins live, without loading their installers: a launch's
// configuration names these folders (src/plugins/catalog.js installAccess).

// NurelCode's data folder/<name>, NurelCode's per-user data beside its other plugins'.
export function pluginHome(name, env = process.env) {
  return path.join(nurelFolders(env).data, name)
}

// The Blender a Mac user installed themselves, which workflow_blender runs when NurelCode's own is absent.
export const BLENDER_APP = "/Applications/Blender.app"

// The Godot a Mac user installed themselves, which workflow_godot runs when NurelCode's own is absent.
export const GODOT_APP = "/Applications/Godot.app"
