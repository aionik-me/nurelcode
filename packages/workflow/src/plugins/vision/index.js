// The vision plugin (src/plugins/catalog.js): what reads images for NurelCode, as src/vision.js
// visionBacking decides it, the one place every reader asks (main's prompt, attached images, the app
// view's and a reviewer's screenshots, Blender's renders and generated media). Main's own model reads
// images while its image input is on; a vision helper is only for a user who wants another model to
// read them, and is never set up by default. add sets one through addHelper (src/agent-admin.js), as
// /plugins and the agent manager's Add a helper do. It keeps no settings of its own.
export const vision = {
  id: "vision",
  title: "Image reading",
  description: "Reads screenshots, renders and pasted images for agents: a vision helper, main when it takes images, or an available gateway vision model",
  needs: { model: { kind: "vision" } },
  async state({ registry: file, workspace } = {}) {
    const { NO_REGISTRY, readRegistry } = await import("../media.js")
    const registry = await readRegistry(file, workspace)
    if (!registry) return { state: "needs-model", detail: NO_REGISTRY }
    const { visionBacking, visionReport } = await import("../../vision.js")
    const { resolveModel, resolveSpecialist } = await import("../../registry.js")
    const backing = visionBacking(registry)
    const main = registry.main === null ? undefined : resolveModel(registry, registry.main, false)
    if (backing?.specialist) {
      const selected = resolveSpecialist(registry, backing.specialist)
      return { state: "ready", detail: `The vision helper ${backing.specialist} reads them with ${backing.model} (${selected.model.name ?? selected.model.id}, ${new URL(selected.provider.baseURL).host})${main?.model.vision === true ? "; main's own model reads what it is given itself" : ""}.`,
        backing: { specialist: backing.specialist, model: backing.model, provider: selected.providerID }, tools: { main: [`workflow_specialist_${backing.specialist.replaceAll("-", "_")}`] } }
    }
    if (backing?.gateway) return { state: "ready", detail: `Nurel Connect reads images with ${backing.model} for visual checks and captions.`,
      backing: { model: backing.model, provider: backing.model.split("/")[0], gateway: true } }
    if (backing?.main) return { state: "ready", detail: `Main's own model ${backing.model} reads them. A vision helper is only for reading them with another model: nurelcode plugin add vision --model PROVIDER/ALIAS.`,
      backing: { main: true, model: backing.model, provider: main.providerID } }
    const reported = main && visionReport(registry, registry.main).available === true
    return { state: "needs-model", detail: reported ? `Main's server reports image input for ${registry.main}, which is off: nurelcode model vision ${registry.main} on lets main read images itself.`
      : `${main ? `Main's model ${registry.main} takes no images` : "There is no main model yet"}: agents get screenshots as text only. A model that takes images as main reads them (nurelcode model vision PROVIDER/ALIAS on), or add a vision helper: nurelcode plugin add vision lists the models that can.` }
  },
  // model: the model that reads images (PROVIDER/ALIAS, or PROVIDER/ID of a model a server serves that
  // is not set up yet). Without one an image reader already there stays, and otherwise the choices are listed.
  async add(context = {}) {
    const { addHelper, adoptServerModel, selectableModels, serverModels, suggestedChoice } = await import("../../agent-admin.js")
    const registry = await (await import("../../registry.js")).loadRegistry(context.registry)
    const env = context.env ?? process.env
    // A model set up here (PROVIDER/ALIAS) goes to addHelper, which checks that it takes images.
    const split = context.model?.indexOf("/") ?? -1
    if (split > 0 && Object.hasOwn(registry.providers, context.model.slice(0, split)) && Object.hasOwn(registry.providers[context.model.slice(0, split)].models, context.model.slice(split + 1)))
      return addHelper(context.registry, "vision", context.model).then(() => ({}))
    if (!context.model && (await vision.state(context)).state === "ready") return { already: true }
    const set = selectableModels(registry, "vision")
    const offered = await serverModels(context.registry, "vision", env, context.transport ?? fetch)
    const choice = context.model && offered.find((model) => `${model.provider}/${model.id}` === context.model)
    if (choice) return addHelper(context.registry, "vision", await adoptServerModel(context.registry, choice)).then(() => ({}))
    const suggested = suggestedChoice("vision", set, offered)
    throw new Error([context.model ? `${context.model} is no model set up here or served by your servers that takes images.` : "Choose the model that reads images:",
      ...set.map((model) => `  nurelcode plugin add vision --model ${model.reference}   ${model.name} on ${model.destination}${model === suggested ? " (suggested)" : ""}`),
      ...offered.map((model) => `  nurelcode plugin add vision --model ${model.provider}/${model.id}   on ${model.destination}, not set up yet${model === suggested ? " (suggested)" : ""}`),
      ...(set.length || offered.length ? [] : ["  No server you set up serves a model that takes images. Load one there (Ollama: a model whose ollama show lists vision), or add a server with nurelcode endpoint add URL."])].join("\n"))
  },
  // Turns the vision helper off; main's own image input is nurelcode model vision's.
  async remove({ registry: file } = {}) {
    const names = await (await import("../../agent-admin.js")).removeHelpers(file, "vision")
    return names.length ? `turned ${names.join(", ")} off` : undefined
  },
  tools: {},
  artifacts: [{ kind: "screenshot", label: "what it saw in each screenshot, render and generated image, beside the picture in /screens" }],
}
