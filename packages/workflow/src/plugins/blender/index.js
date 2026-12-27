import path from "node:path"
import { BLENDER_APP, pluginHome } from "../homes.js"

// The Blender plugin (src/plugins/catalog.js): 3D assets built by script. It is ready when a
// Blender workflow_blender can run is there: NURELCODE_BLENDER, NurelCode's own pinned build
// (./install.js, which add installs and remove removes), or on macOS /Applications/Blender.app.
// workflow_blender (./run.js) is main's in src/blender-plugin.js and each coder's in
// src/team-tool-hooks.js; a task's renders reach its reviewer as review input (src/team-plugin.js).
export const blender = {
  id: "blender",
  title: "Blender",
  description: "3D models, materials and lighting built by Python script, exported as glTF for three.js and rendered for review",
  provides: "Blender for 3D assets",
  needs: { install: "the pinned Blender LTS, its official portable build, checked against Blender's SHA-256 (about 400 MB to download, 1.2 GB unpacked)" },
  lock: async ({ env = process.env } = {}) => path.join((await import("./install.js")).blenderHome(env), "install"),
  // Every Blender workflow_blender may run, with its addons and the glTF exporter it bundles: a
  // NURELCODE_BLENDER inside a macOS app is that app, any other its folder.
  installs: ({ env = process.env, platform = process.platform } = {}) => [pluginHome("blender", env),
    ...env.NURELCODE_BLENDER ? [/^(.+\.app)\/Contents\/MacOS\//.exec(env.NURELCODE_BLENDER)?.[1] ?? path.dirname(env.NURELCODE_BLENDER)] : [],
    ...platform === "darwin" ? [BLENDER_APP] : []],
  async state({ env = process.env, platform = process.platform, arch = process.arch, application } = {}) {
    const { BLENDER, blenderDetail, blenderTarget, findBlender, readBlender } = await import("./install.js")
    if (env.NURELCODE_BLENDER) return findBlender({ env }).then((found) => ({ state: "ready", detail: `Uses ${found.label}.` }), (error) => ({ state: "broken", detail: error.message }))
    const supported = Boolean(BLENDER.archives[`${platform}-${arch}`])
    const record = supported ? await readBlender({ env, platform, arch }) : undefined
    if (record) return { state: "ready", detail: blenderDetail(record), installed: true }
    const offer = supported ? `NurelCode's ${BLENDER.label} is not installed: nurelcode plugin add blender installs it into ${blenderTarget({ env, platform, arch }).folder} (about 400 MB, no root).`
      : `NurelCode has no Blender build for ${platform}-${arch} (it installs the Linux x64 and macOS arm64 builds); set NURELCODE_BLENDER to a Blender executable.`
    const found = await findBlender({ env, platform, arch, ...(application ? { application } : {}) })
    return found ? { state: "ready", detail: `Uses ${found.label}.\n${offer}` } : { state: "not-installed", detail: offer }
  },
  async add({ env = process.env, progress, signal } = {}) {
    return (await import("./install.js")).installBlender({ env, progress, signal })
  },
  async remove({ env = process.env } = {}) {
    return (await import("./install.js")).removeBlender({ env })
  },
  async health({ env = process.env } = {}) {
    return (await import("./install.js")).blenderHealth({ env })
  },
  tools: { main: ["workflow_blender"], coder: ["workflow_blender"] },
  guidance: {
    main: "Blender ready via workflow_blender for models, rigs, mechanics or repairs. Start with renders.mode draft. Inspect the set via workflow_image_view by shot id. Skip PATH probes, installs and library searches. Propose lasting 3D rules with workflow_lesson_propose.",
    with: { browser: "Judge an asset's integration (placement, scale, lighting, motion) from workflow_app_view's scene-only shot with the subject framed, since a far app camera shows no detail." },
    team: "Give coders the shared asset and script paths. Preserve named moving parts and rigs. Read milestones and renders in workflow_task_status.",
  },
  artifacts: [{ kind: "render", label: "labelled renders of each exported model: four turntable views, a material close-up and a wireframe" }],
}
