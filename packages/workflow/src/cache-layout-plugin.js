import { SHELL_FOLDERS } from "./shell-workdir.js"
import { deferEnvironment, nativeEnvironment, userEnvironment } from "./cache-layout.js"
import { cacheLayoutStore } from "./cache-layout-store.js"
import { tmpdir } from "node:os"
import path from "node:path"
import { bashTemporaryFolder, fetchInit, hooks, requestSession, sessionInfo } from "./engine/index.js"
import { startupTimed } from "./startup.js"

const PREFIX = "<system-reminder>\nThe user sent the following message:\n"
const SUFFIX = "\n\nPlease address this message and continue with your tasks.\n</system-reminder>"
// The runtime's Bash description offers its own temporary folder, whose path carries the runtime's
// name. Main may work in the OS temporary folders without asking (src/config.js), so it reads of a
// folder of NurelCode's there instead; a coder's description names its scratch folder (src/team-plugin.js).
const TEMPORARY = `For temporary work outside the workspace use \`${path.join(tmpdir(), "nurelcode")}\` (create it with mkdir -p first).`

export default startupTimed("cache-layout-plugin", cacheLayoutPlugin)

async function cacheLayoutPlugin(input, options = {}) {
  const store = await cacheLayoutStore(options.workspace)
  const layouts = new Map()
  const layout = (id, block) => {
    if (!layouts.has(id)) layouts.set(id, (async () => {
      const saved = await store.load(id)
      if (saved) return saved
      const controller = new AbortController()
      const deadline = Promise.withResolvers()
      const timer = setTimeout(() => { controller.abort(); deadline.resolve(undefined) }, 2000)
      const session = await Promise.race([
        sessionInfo(input.client, id, { directory: input.directory, signal: controller.signal }).catch(() => undefined),
        deadline.promise,
      ]).finally(() => clearTimeout(timer))
      return store.admit(id, block, session?.createdAt)
    })())
    if (layouts.size > 64) layouts.delete(layouts.keys().next().value)
    return layouts.get(id)
  }
  return hooks({
    configure: async (config) => {
      if (!store) return
      for (const provider of Object.values(config.provider ?? {})) {
        provider.options ??= {}
        const transport = provider.options.fetch ?? fetch
        provider.options.fetch = async (url, initial = {}) => {
          const init = url instanceof Request ? await fetchInit(url, initial) : initial
          const id = requestSession(new Headers(init.headers))
          if (!/^[\w-]{1,200}$/.test(id ?? "") || !new URL(url instanceof Request ? url.url : url).pathname.endsWith("/chat/completions") || typeof init.body !== "string") return transport(url, init)
          const body = JSON.parse(init.body)
          const block = nativeEnvironment(body.messages?.[0]?.content, input)?.block
          const selected = await layout(id, block)
          const changed = selected?.layout === "user" ? userEnvironment(body, input, selected.block) : body
          return transport(url, changed === body ? init : { ...init, body: JSON.stringify(changed) })
        }
      }
    },
    rewriteSystem: async (_hook, output) => deferEnvironment(output.system, input),
    describeTool: async (hook, output) => {
      output.description = bashTemporaryFolder(hook.toolID, output.description, `${TEMPORARY} ${SHELL_FOLDERS}`)
    },
    rewriteHistory: async (_hook, output) => {
      const until = performance.now() + 2000
      for (const [index, message] of output.messages.entries()) {
        if (message.info.role !== "user" || !message.parts.some((part) => wrapped(part))) continue
        // Runtime 1.4.3 adds this reminder only on the first turn after a queued
        // message. Compare with durable text rather than stripping user-authored
        // tags. Subsequent turns and resumes then send the same original bytes.
        // In-process SDK transports may ignore abort. Race the deadline too,
        // so an optional cache optimization cannot block the provider turn.
        const remaining = until - performance.now()
        if (remaining <= 0) return
        const controller = new AbortController()
        const deadline = Promise.withResolvers()
        const timer = setTimeout(() => { controller.abort(); deadline.resolve(undefined) }, remaining)
        const response = await Promise.race([
          Promise.resolve().then(() => input.client.session.message({
            path: { id: message.info.sessionID, messageID: message.info.id },
            query: { directory: input.directory }, signal: controller.signal,
          })).catch(() => undefined),
          deadline.promise,
        ]).finally(() => clearTimeout(timer))
        if (controller.signal.aborted) return
        const stored = response?.data
        if (response?.error || stored?.info.role !== "user" || stored.info.id !== message.info.id || stored.info.sessionID !== message.info.sessionID || !Array.isArray(stored.parts)) continue
        output.messages[index] = { ...message, parts: message.parts.map((part) => {
          if (!wrapped(part)) return part
          const original = stored.parts?.find((candidate) => candidate.id === part.id && candidate.type === "text" && !candidate.synthetic && !candidate.ignored)
          return typeof original?.text === "string" && part.text === PREFIX + original.text + SUFFIX ? { ...part, text: original.text } : part
        }) }
      }
    },
  })
}

function wrapped(part) {
  return part.type === "text" && !part.synthetic && !part.ignored && typeof part.text === "string"
    && part.text.startsWith(PREFIX) && part.text.endsWith(SUFFIX)
}
