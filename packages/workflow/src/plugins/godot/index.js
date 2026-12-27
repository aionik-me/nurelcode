import path from "node:path"
import { GODOT_APP, pluginHome } from "../homes.js"

export const PROJECT_FILE = `project.godot`

// The Godot plugin (src/plugins/catalog.js): 2D and 3D games in Godot 4 with GDScript. It is ready
// when a Godot workflow_godot can run is there: NURELCODE_GODOT, NurelCode's own pinned build with
// its web export templates (./install.js, which add installs and remove removes), or on macOS
// /Applications/Godot.app. workflow_godot (./run.js) is main's in src/godot-plugin.js and each
// coder's in src/team-tool-hooks.js; a task's web build shots reach its reviewer as review input
// (src/team-plugin.js).
export const godot = {
  id: "godot",
  title: "Godot",
  description: "2D and 3D games in Godot 4 with GDScript: checked, run and tested headless, exported to the web and screenshotted for review",
  provides: "Godot 4.7 with web export",
  needs: { install: "the pinned Godot 4.7.2 editor, checked against Godot's SHA-512, and its no-threads web export templates (about 180 MB to download on macOS, 95 MB on Linux)" },
  lock: async ({ env = process.env } = {}) => path.join((await import("./install.js")).godotHome(env), "install"),
  // Every Godot workflow_godot may run: a NURELCODE_GODOT inside a macOS app is that app, any other its folder.
  installs: ({ env = process.env, platform = process.platform } = {}) => [pluginHome("godot", env),
    ...env.NURELCODE_GODOT ? [/^(.+\.app)\/Contents\/MacOS\//.exec(env.NURELCODE_GODOT)?.[1] ?? path.dirname(env.NURELCODE_GODOT)] : [],
    ...platform === "darwin" ? [GODOT_APP] : []],
  async state({ env = process.env, platform = process.platform, arch = process.arch, application } = {}) {
    const { GODOT, findGodot, godotDetail, godotTarget, readGodot } = await import("./install.js")
    if (env.NURELCODE_GODOT) return findGodot({ env }).then((found) => ({ state: "ready", detail: `Uses ${found.label}; web export needs its own templates.` }), (error) => ({ state: "broken", detail: error.message }))
    const supported = Boolean(GODOT.archives[`${platform}-${arch}`])
    const record = supported ? await readGodot({ env, platform, arch }) : undefined
    if (record) return { state: "ready", detail: godotDetail(record), installed: true }
    const offer = supported ? `NurelCode's ${GODOT.label} is not installed: nurelcode plugin add godot installs it with its web export templates into ${godotTarget({ env, platform, arch }).folder} (about ${platform === "darwin" ? 180 : 95} MB, no root).`
      : `NurelCode has no Godot build for ${platform}-${arch} (it installs the macOS universal and Linux x86_64 builds); set NURELCODE_GODOT to a Godot 4 editor executable.`
    const found = await findGodot({ env, platform, arch, ...(application ? { application } : {}) })
    return found ? { state: "ready", detail: `Uses ${found.label}; web export needs its own templates.\n${offer}` } : { state: "not-installed", detail: offer }
  },
  async add({ env = process.env, progress, signal } = {}) {
    return (await import("./install.js")).installGodot({ env, progress, signal })
  },
  async remove({ env = process.env } = {}) {
    return (await import("./install.js")).removeGodot({ env })
  },
  async health({ env = process.env } = {}) {
    return (await import("./install.js")).godotHealth({ env })
  },
  tools: { main: ["workflow_godot"], coder: ["workflow_godot"] },
  guidance: {
    main: "Godot 4 ready via workflow_godot. Skip setup and PATH searches. GDScript only. Predict motion and state before audit. Check materials, silhouette, lighting and scale in gameplay before reusing assets. Test keys against camera and facing in all directions, also after turns. Require test/replays.json and record nurelcode godot replay with its inputs. For a web game also require test/journey.json (nurelcode help testing). Predict physical limits before modeling. Use a full test question for independent visual review. Recheck repairs with unchanged limits.",
    with: { blender: "Use verify_godot on Blender GLBs. Import res://models/ with check. Blender -Y exports as +Z. Align visual child to body forward. Assert model and clearView in replays.",
      image: "For missing surface detail, use workflow_image for reusable tileable albedo without baked light. Check seams and variation at play distance." },
    team: "Verify input and restart early. For web games include test/journey.json in the task paths and expose observed state through window.__nurelPlay. Wire the hero into gameplay before expanding levels. Split independent files across coders. Give scene, inputs and outcomes. Test blocked and clear paths, win and loss in both orders. Use t.terminal_cases for first outcome wins. Review changed inputs or relaxed limits. Export shots reach reviewers.",
  },
  artifacts: [{ kind: "screenshot", label: "screenshots of each Godot web build, under the task that exported it" }],
}
