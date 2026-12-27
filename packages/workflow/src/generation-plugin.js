import path from "node:path"
import { generationFetch, retainReasoning, boundReasoning, conversationalUser, keptCutoffs, reasoningCutoffs, pruneCutoff, pruneHistory } from "./generation-runtime.js"
import { timingStore } from "./request-timing.js"
import { appendTiming } from "./timing-log.js"
import { recordGuardStop } from "./guard-stops.js"
import { recordRuntimeDrift, runtimeDriftLines } from "./runtime-drift.js"
import { frozenInstance } from "./team-config.js"
import { summaryPrefixStore } from "./summary-prefix-store.js"
import { prefixState } from "./prefix-trace.js"
import { summaryFrames } from "./summary-frames.js"
import { trackSizes } from "./memory-sizes.js"
import { agentBudget } from "./nurel-leases.js"
import { currentID } from "./provider-models.js"
import { recordReasoning } from "./output-budget.js"
import { projectReader, updateRegistry } from "./registry.js"
import { identityText } from "./model-identity.js"
import { hooks, showToast } from "./engine/index.js"
import { startupTimed } from "./startup.js"

export default startupTimed("generation-plugin", generationPlugin)

async function generationPlugin(input, options) {
  // The team plugin runs a task or review Instance's own frozen generation policy.
  if (options.team && await frozenInstance(options.workspace, input.directory)) return {}
  const policies = options.models
  const read = options.registry && projectReader(options.registry)
  const project = options.runWindow?.explicit && options.registry && projectReader(options.registry, options.workspace)
  const store = timingStore(options.workspace, { label: options.label })
  // A reply with reasoning from a model nothing said thinks is recorded, once per model, so its
  // budgets and replayed reasoning follow from the next launch (src/output-budget.js).
  const learned = new Set()
  const onTiming = (record) => {
    if (record.reasoned && policies[record.reference]?.learnsThinking && !learned.has(record.reference) && read) {
      learned.add(record.reference)
      void learnThinking(options.registry, read, record.reference).catch(() => learned.delete(record.reference))
    }
    return store(record)
  }
  const prefixStore = summaryPrefixStore(options.workspace)
  const prefixes = prefixState(options.workspace)
  const frames = summaryFrames(input, options.workspace)
  // Each session's cutoffs are persisted, so a restarted harness replays the same prefix: where earlier
  // reasoning is left out (one an earlier emergency summary set is still honored), and where pruning starts (pruneCutoff).
  const cutoffs = keptCutoffs(reasoningCutoffs(options.workspace))
  const prunes = keptCutoffs(reasoningCutoffs(options.workspace, "prune-cutoffs"))
  // Sessions the runtime announced it is summarizing: its next messages transform for one is the
  // summary's head, which arrives without the compaction marker, so only this says what it is.
  const summarizing = new Set()
  // The runtime changes this process has told the user of (onGuard's runtime-drift).
  const drifted = new Set()
  // Current native file parts are the authority for restoration, also after a
  // restart. Keep references only until this generation ends, never image copies.
  const images = new Map()
  trackSizes("generation-plugin", { images, summarizing, learned }, (maps) => {
    const held = [...maps.images.values()].flat()
    return { imageRefs: held.length, imageUrlBytes: held.reduce((sum, item) => sum + item.url.length, 0) }
  })
  return hooks({
    ...(input.directory ? { directory: input.directory, onDispose() {
      frames.dispose()
      images.clear()
      cutoffs.clear()
      prunes.clear()
      summarizing.clear()
    } } : {}),
    configure: async (config) => {
      for (const id of options.providers) {
        const provider = config.provider?.[id]
        if (!provider) continue
        provider.options ??= {}
        const launched = Object.fromEntries(Object.entries(provider.models ?? {}).map(([alias, model]) => [alias, model.id]))
        provider.options.fetch = generationFetch(provider.options.fetch ?? fetch, policies, { provider: id, label: options.label, adaptive: options.adaptive,
          reviewID: options.reviewID,
          planningWindow: project && (async () => {
            const { planningWindow } = await import("./run-window.js")
            return planningWindow(options.workspace, options.runWindow, await project())
          }),
          onGatewayAttempt: options.reviewID && ((receipt) => appendTiming(options.workspace, {
            kind: "gateway-attempt", agent: options.label, reviewID: options.reviewID, ...receipt,
          })),
          gatewayBudget: read && (async (session, request) => {
            const registry = await read()
            if (registry?.providers?.[id]?.kind !== "nurel") return
            return agentBudget(session, { ...request, provider: id, label: options.label, gateway: registry?.providers?.[id],
              model: currentID(registry, id, launched, request.model) })
          }),
          onTiming, onLive: onTiming, prefixStore, roles: options.roles, prefixState: prefixes,
          // The words naming the family of the model a reply came from (src/model-identity.js), read
          // from the registry as model sync keeps it: a gateway role's by the alias that answered.
          markupName: read && (async (reference, answered) => {
            const registry = await read()
            const provider = registry?.providers?.[reference?.slice(0, reference.indexOf("/"))]
            const model = provider?.models?.[reference.slice(reference.indexOf("/") + 1)]
            if (!model) return undefined
            if (provider.kind !== "nurel" || !model.gateway?.role) return identityText(provider, model)
            const entry = answered && Object.values(provider.models).find((item) => item.id === answered && !item.gateway?.role)
            return entry ? identityText(provider, entry) : answered
          }),
          // What a guard did to a reply (a tool call recovered from text, a reply the thinking watchdog
          // stopped), one line each in the timing log beside the requests, so its rate per model and
          // server can be read. The user hears of main's or a chat agent's watchdog stops at once. A
          // repetition stop's evidence (model output, redacted) goes to its own bounded record instead,
          // and the team log names it (src/guard-stops.js): the timing log holds no prompt or reply text.
          onGuard: (entry) => {
            if (entry.guard === "thinking" && entry.role === "coordinator") void showToast(input.client, watchToast(entry))
            // A runtime whose summary request NurelCode no longer reads (src/runtime-drift.js): told once
            // per reason in this process, and recorded for doctor each time.
            if (entry.guard === "runtime-drift") {
              if (!drifted.has(entry.reason)) void showToast(input.client, { title: "Runtime changed", message: runtimeDriftLines([{ ...entry, count: 1, last: Date.now() }])[0], variant: "warning", duration: 20000 })
              drifted.add(entry.reason)
              if (options.workspace) void recordRuntimeDrift(options.workspace, { reason: entry.reason, runtime: entry.runtime }).catch(() => {})
            }
            const agent = options.label ?? entry.agent
            const stopped = entry.stop && options.workspace && recordGuardStop(options.workspace, { ...entry.stop, agent, ...options.task ? { task: options.task } : {},
              session: entry.session, role: entry.role, reference: entry.reference, model: entry.model, server: entry.server },
            { team: options.team || options.task ? path.join(options.workspace, ".nurel", "team") : undefined })
            return Promise.all([stopped, appendTiming(options.workspace, { kind: "guard", at: Date.now(), ms: 0, ...entry, stop: undefined, agent })])
          },
          images: (sessionID) => images.get(sessionID), forgetImages: (sessionID) => images.delete(sessionID),
          prepareFrame: (token, body, context) => frames.prepare(token, body, context), currentFrame: frames.current, forgetFrame: frames.forget,
        })
      }
    },
    headers: async (input, output) => {
      const reference = `${input.model.providerID}/${input.model.id}`
      if (policies[reference]) output.headers["x-nurel-generation"] = reference
      // The agent name marks summaries ("compaction") for the guard and cache continuation.
      output.headers["x-nurel-agent"] = input.agent
      if (policies[reference]) frames.headers(input, output.headers)
    },
    sampling: async (input, output) => {
      const policy = policies[`${input.model.providerID}/${input.model.id}`]
      if (!policy) return
      if (policy.sampling?.temperature !== undefined) output.temperature = policy.sampling.temperature
      if (policy.sampling?.topP !== undefined) output.topP = policy.sampling.topP
      if (policy.sampling?.topK !== undefined) output.topK = policy.sampling.topK
      if (Number.isSafeInteger(policy.maxOutputTokens)) output.maxOutputTokens = policy.maxOutputTokens
    },
    compacting: async (hook) => {
      summarizing.add(hook.sessionID)
      if (summarizing.size > 64) summarizing.delete(summarizing.values().next().value)
    },
    rewriteHistory: async (_input, output) => {
      const summary = summarizing.delete(output.messages[0]?.info?.sessionID)
      // The turns a failed summary hides from the model come back before anything reads the history.
      const messages = await frames.restore(output.messages) ?? output.messages
      frames.history(messages)
      // The installed runtime keeps the original array after invoking hooks.
      // Replace entries, not the array, without mutating stored message parts.
      const retained = retainReasoning(messages, policies)
      const lastUser = retained.findLast(conversationalUser)
      const policy = lastUser?.info.model && policies[`${lastUser.info.model.providerID}/${lastUser.info.model.modelID}`]
      const sessionID = lastUser?.info.sessionID
      if (sessionID) {
        images.delete(sessionID)
        if (policy?.vision) images.set(sessionID, retained.flatMap((message) => message.parts.flatMap((part, index) => {
          const files = part.type === "file" ? [part] : part.type === "tool" && part.state?.status === "completed" ? part.state.attachments ?? [] : []
          return files.filter((file) => typeof file.url === "string" && file.mime?.startsWith("image/")).map((file, attachment) => ({
            key: `${message.info.id}:${part.id ?? index}:${attachment}`, url: file.url, mime: file.mime,
          }))
        })))
        if (images.size > 64) images.delete(images.keys().next().value)
      }
      if (!sessionID || !policy) return output.messages.splice(0, output.messages.length, ...retained)
      const bounded = policy.reasoningRetention === "current-turn" ? retained : boundReasoning(retained, policy, await cutoffs.read(sessionID)).messages
      // Old reasoning and long results go a reply before the runtime would choose to compact, never in
      // a summary's head; the cutoff is saved before this request leaves, so every later one, a
      // summary's and a fork's too, repeats its bytes.
      const previous = await prunes.read(sessionID)
      const cutoff = pruneCutoff(bounded, policy, previous, { summary })
      if (cutoff !== previous) await prunes.write(sessionID, cutoff)
      output.messages.splice(0, output.messages.length, ...pruneHistory(bounded, cutoff))
    },
  })
}

// The toast for a reply of main's (or a chat agent's) the thinking watchdog stopped: asked again once,
// or, the second time in a row, reported.
function watchToast(entry) {
  const who = entry.agent === "nurel" ? "Main" : entry.agent
  const thought = `${who}'s reply thought for about ${entry.tokens.toLocaleString("en-US")} tokens without acting`
  return entry.outcome === "reported"
    ? { title: "NurelCode", variant: "error", duration: 20000, message: `${thought} again after NurelCode asked once more, so it stopped there. Ask for a smaller first step, or raise its limit (${entry.threshold.toLocaleString("en-US")}) with nurelcode generation set --thinking.` }
    : { title: "NurelCode", variant: "info", duration: 8000, message: `${thought}; NurelCode stopped it and asked again${entry.effort ? ` at effort ${entry.effort.to}` : ""}, to think briefly and act.` }
}

// Records that a reply of the model at reference (provider/alias) carried reasoning, as observed on
// the server and upstream model the registry names for it now.
async function learnThinking(filename, read, reference) {
  const registry = await read()
  const provider = registry?.providers?.[reference.slice(0, reference.indexOf("/"))]
  const model = provider?.models?.[reference.slice(reference.indexOf("/") + 1)]
  if (!model?.id) return
  await updateRegistry(filename, (current) => recordReasoning(current, [{ model: reference, reasoning: { source: "reasoning in a reply", observed: { baseURL: provider.baseURL, id: model.id } } }]), { machine: true })
}
