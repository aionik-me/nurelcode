// The image plugin (src/plugins/catalog.js): images drawn from a prompt. It is backed by the image
// helper the user added (an enabled image specialist, which nurelcode plugin add image, /plugins and
// the agent manager's Add a helper all set through addHelper in src/agent-admin.js), else by the @image
// role a Nurel Connect gateway set up here offers (./run.js imageBacking). It keeps no settings of its
// own. workflow_image (./run.js) is main's in src/media-plugin.js and each coder's in
// src/team-tool-hooks.js; a PNG it draws shows under its task in /screens and goes to its reviewer.
export const image = {
  id: "image",
  title: "Image generation",
  description: "Images drawn from a prompt by an image model (an images endpoint, OpenRouter or Nurel Connect's @image), saved in the project",
  provides: "image generation",
  needs: { model: { kind: "image" }, role: "@image" },
  async state({ registry: file, workspace, env = process.env, transport = fetch, cached = false } = {}) {
    const { NO_REGISTRY, readRegistry } = await import("../media.js")
    const registry = await readRegistry(file, workspace)
    if (!registry) return { state: "needs-model", detail: NO_REGISTRY }
    const found = await (await import("./run.js")).imageBacking(registry, { env, transport, cached })
    if (!found.missing) return { state: "ready", detail: `Drawn by ${found.label}.`, backing: found.backing }
    const models = (await import("../../agent-admin.js")).selectableModels(registry, "image").map((model) => model.reference)
    return { state: "needs-model", detail: [`Nothing draws images yet: nurelcode plugin add image --model PROVIDER/ALIAS chooses an image model${models.length ? ` (set up here: ${models.join(", ")})`
      : "; none is set up here, so add an images endpoint first: nurelcode agent add NAME --kind image --provider-kind openai-images --url URL --model ID"}.`, found.missing].join("\n") }
  },
  // model: the image model to draw with (PROVIDER/ALIAS). Without one an image plugin already backed
  // stays as it is, and one that is not says how to choose.
  async add(context = {}) {
    if (!context.model) {
      const current = await image.state(context)
      if (current.state === "ready") return { already: true }
      throw new Error(current.detail)
    }
    await (await import("../../agent-admin.js")).addHelper(context.registry, "image", context.model)
    return {}
  },
  // Turns the image helper off (the agent manager can remove it); a gateway's @image stays the gateway's.
  async remove({ registry: file } = {}) {
    const names = await (await import("../../agent-admin.js")).removeHelpers(file, "image")
    return names.length ? `turned ${names.join(", ")} off` : undefined
  },
  tools: { main: ["workflow_image"], coder: ["workflow_image"] },
  guidance: {
    main: "Images a project needs (icons, illustrations, textures, backgrounds) are drawn from a prompt with workflow_image; give output to save one in the project (.png, .jpg or .webp). Each PNG shows under its task in /screens with what the vision model saw in it. Never call an image API or install an image generator yourself.",
    team: "Coders have workflow_image too: give a task that needs images to a coder with the prompt and the path.",
  },
  artifacts: [{ kind: "image", label: "each PNG drawn, under the task that asked for it" }],
}
