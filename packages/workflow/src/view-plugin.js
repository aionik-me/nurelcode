import { pluginTool } from "./plugin-api.js"
import { hooks } from "./engine/index.js"
import { localURL } from "./app-view.js"
import { callerSeesImages, shootApp, viewArgs } from "./app-shot.js"
import { recordShot, shotTask } from "./screenshots.js"
import { startupTimed } from "./startup.js"

// A plugin module exports only its plugin: the runtime calls every exported function as one.
// The coordinator (and chat agents and council members) can look at a local app the way a person would: a
// headless browser screenshot, described by the configured vision model, with the page's
// console errors, exceptions and failed requests. Each view is recorded beside its frames for the
// screenshots gallery (/screens, src/screenshots.js): who took it, for which task and review.
// Reviewers look at the exact candidate they review with workflow_review_view instead
// (src/team-review-view.js), which serves it from their review checkout. A configuration has this
// module only while the browser plugin is ready (src/plugins/catalog.js).
export default startupTimed("view-plugin", viewPlugin)

async function viewPlugin(input, options) {
  const tool = await pluginTool(input)
  const z = tool.schema
  // Cold council members look too: the completion check asks them to start the app and check it.
  const viewers = [options.coordinator ?? "nurel", ...(options.chatAgents ?? []), "council"]
  return hooks({
    tools: {
      workflow_app_view: tool({
        description: "Open a local web app (localhost, 127.x or ::1) in a headless browser, take a screenshot, and get it described by the vision model, plus console errors, page exceptions and failed requests. Use it to verify that UI work actually renders before reporting it done; tests and builds cannot see rendering. When checking a team task's work, give its task_id: the screenshot then shows with that task and its review in the user's screenshots gallery. For motion, take several frames (frames, interval_ms): identical frames mean no visual change was detected at those moments. To test input, give actions run before the frames, e.g. [{type:'down',key:'w'}] holds W while the frames are taken (released afterwards), or press, up, click (selector for a unique visible control, or x and y for canvas), type (text), wait (ms); held Shift, Control, Alt or Meta apply to later keys and clicks. A canvas under a HUD or panels also gets a scene-only shot (overlays): judge models and materials from it, UI from the screenshot. To judge a scene rather than check that it renders, shoot it as a reviewer would: frame the subject with the app's own camera keys or controls (actions) or a review query it offers (such as ?review=1&focus=biplane), take several angles, and add scale 2 or a region for detail, cropping further with workflow_image_view. A wide shot shows integration (placement, scale against the scene, lighting, motion), not an asset's small detail (textures, spokes, bevels): that needs close renders of the model. When you know several fixes, apply them all before the next screenshot, and save screenshots for verifying a batch.",
        args: {
          url: z.string().describe("Local URL of the running app, for example http://localhost:5173"),
          task_id: z.string().describe("The team task whose work this checks (task-…), if any").optional(),
          ...viewArgs(z),
        },
        async execute(args, context) {
          if (!viewers.includes(context.agent)) throw new Error("Only the coordinator, a chat agent or a council member can view the app")
          const url = localURL(args.url)
          // Before the browser starts, so a wrong task id costs nothing.
          const owner = await shotTask(options.workspace, { sessionID: context.sessionID, directory: input.directory, taskID: args.task_id })
          // A caller whose own model sees images looks at the frames itself.
          const native = await callerSeesImages(input, context, options.visionModels ?? [])
          const shot = await shootApp({ workspace: options.workspace, registry: options.registry, context, url, args, native })
          const recorded = await recordShot(options.workspace, shot.id, { source: "agent", agent: context.agent, session: context.sessionID ?? null,
            message: context.messageID ?? null, call: context.callID ?? null, ...owner, ...shot.fields })
          return JSON.stringify({ ...shot.result, ...(recorded.images.length ? { images: recorded.images } : {}) }, null, 2)
        },
      }),
    },
  })
}
