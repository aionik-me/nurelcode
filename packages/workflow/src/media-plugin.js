import path from "node:path"
import { callerSeesImages } from "./app-shot.js"
import { cachedMedia } from "./plugins/connect.js"
import { machinePool } from "./machine-pool.js"
import { pluginTool } from "./plugin-api.js"
import { hooks, transcript } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// A plugin module exports only its plugin: the runtime calls every exported function as one.
// Main's (and chat agents') media tools, each while its NurelCode plugin is ready (src/plugins/catalog.js;
// options.plugins lists the ready ones of image, video and mesh): workflow_image draws an image
// (src/plugins/image/run.js), workflow_video makes a short video (src/plugins/video/run.js), from a
// film's storyboard when workflow_storyboard drew one (src/plugins/video/storyboard.js), and
// workflow_mesh a 3D model from an image (src/plugins/mesh/run.js); workflow_video_compose (the ffmpeg plugin) makes a finished
// video from videos in the project (src/plugins/ffmpeg/compose.js). Results go into the project or its
// .nurel/artifacts and are recorded for /screens. Coders have their own in their task Instances
// (src/team-tool-hooks.js), so these are only in main's own Instance.
export default startupTimed("media-plugin", mediaPlugin)

async function mediaPlugin(input, options) {
  const workspace = path.resolve(options.workspace)
  if (path.resolve(input.directory ?? workspace) !== workspace) return {}
  const tool = await pluginTool(input)
  const leads = [options.coordinator ?? "nurel", ...(options.chatAgents ?? [])]
  const ready = options.plugins ?? []
  const machine = machinePool({ registry: options.registry })
  // Each runs for the coordinator or a chat agent only; a caller whose own model sees images looks at
  // the pictures itself.
  const media = (name, run) => ({
    async execute(args, context) {
      if (!leads.includes(context.agent)) throw new Error(`Only the coordinator or a chat agent runs ${name} here`)
      const native = await callerSeesImages(input, context, options.visionModels ?? [])
      return JSON.stringify(await run({ workspace, directory: workspace, args, context, registry: options.registry, machine, native, canDraw: ready.includes("image"), requester: "main", findGate: options.assetFind === true }), null, 2)
    },
  })
  const image = ready.includes("image") ? await import("./plugins/image/run.js") : undefined
  const offers = await cachedMedia(options.registry, workspace, ready)
  const video = ready.includes("video") ? await import("./plugins/video/run.js") : undefined
  const storyboard = video ? await import("./plugins/video/storyboard.js") : undefined
  const videoEdit = ready.includes("video-edit") ? await import("./plugins/video-edit/run.js") : undefined
  const mesh = ready.includes("mesh") ? await import("./plugins/mesh/run.js") : undefined
  const compose = ready.includes("ffmpeg") ? await import("./plugins/ffmpeg/compose.js") : undefined
  // What the continuity supervisor found about this session's takes since (src/continuity.js), on
  // the lead's next message.
  const userMessage = async (hook, output) => {
    if (!(video || videoEdit || compose) || output.message?.role !== "user" || !leads.includes(output.message.agent ?? hook.agent)) return
    if (transcript.isCompactionUser({ info: output.message, parts: output.parts })) return
    const notes = await import("./continuity.js").then((module) => module.takeNotes(workspace, hook.sessionID), () => [])
    if (notes.length) transcript.addNote(hook, output, notes.join("\n"))
  }
  return hooks({
    userMessage,
    tools: {
      ...image ? { workflow_image: tool({ ...image.imageTool(tool.schema, { taskID: true, capabilities: offers.image }), ...media("workflow_image", image.runImage) }) } : {},
      ...video ? { workflow_video: tool({ ...video.videoTool(tool.schema, { taskID: true, capabilities: offers.video }), ...media("workflow_video", video.runVideo) }) } : {},
      ...video ? { workflow_storyboard: tool({ ...storyboard.storyboardTool(tool.schema), ...media("workflow_storyboard", storyboard.runStoryboard) }) } : {},
      ...videoEdit ? { workflow_video_edit: tool({ ...videoEdit.videoEditTool(tool.schema, { taskID: true, capabilities: offers["video-edit"] }), ...media("workflow_video_edit", videoEdit.runVideoEdit) }) } : {},
      ...compose ? { workflow_video_check: tool({ ...compose.videoCheckTool(tool.schema, { taskID: true }), ...media("workflow_video_check", compose.runVideoCheck) }) } : {},
      ...compose ? { workflow_video_compose: tool({ ...compose.composeTool(tool.schema, { taskID: true }), ...media("workflow_video_compose", compose.runCompose) }) } : {},
      ...mesh ? { workflow_mesh: tool({ ...mesh.meshTool(tool.schema, { taskID: true, canDraw: ready.includes("image"), capabilities: offers.mesh }), ...media("workflow_mesh", mesh.runMesh) }) } : {},
    },
  })
}
