import { agentResult } from "./background.js"
import { alive } from "./lock.js"
import { transcript } from "./engine/index.js"

const MARKER = "[Background reviews not collected"

// Only new coordinator user messages receive a persisted snapshot. Reading the
// parent's durable tool parts recovers reviews after restart without a task DB,
// changing an old prompt prefix or injecting updates between tool turns.
export async function reviewReminder(input, options, claimed, turn, admitted, reported = () => false) {
  if (turn.agent !== (options.coordinator ?? "nurel") || admitted.role !== "user") return
  if (admitted.parts.some((part) => part.synthetic && part.type === "text" && part.text.startsWith(MARKER))) return
  const controller = new AbortController()
  const rows = []
  const deadline = Promise.withResolvers()
  const timer = setTimeout(() => {
    controller.abort()
    deadline.resolve({ incomplete: true })
  }, options.reminderTimeoutMs ?? 1000)
  const messageID = turn.messageID
  const scan = async () => {
    const terminal = new Set()
    const seen = new Set()
    const interrupted = new Set()
    const uncertain = new Set()
    const cursors = new Set()
    const told = new Set()
    let before
    for (let page = 0; page < 100; page++) {
      const response = await input.client.session.messages({ path: { id: turn.sessionID }, query: { directory: input.directory, limit: 50, ...(before ? { before } : {}) }, signal: controller.signal })
      if (controller.signal.aborted) return { incomplete: true }
      if (response?.error || !Array.isArray(response?.data)) return { incomplete: true }
      for (const message of [...response.data].reverse()) {
        if (message.info?.id === messageID) {
          const frozen = message.parts?.find((part) => part.synthetic && part.type === "text" && part.text.startsWith(MARKER))
          if (frozen) return { frozen }
          if (message.info.role === "user") return { empty: true }
        }
        for (const part of message.parts ?? []) if (part.synthetic && part.type === "text" && part.text?.startsWith(MARKER))
          for (const match of part.text.matchAll(/\b(ses_[\w-]{1,124}) \((?:timed out|no final answer)\)/g)) told.add(match[1])
        for (const part of [...(message.parts ?? [])].reverse()) {
          if (part.type !== "tool") continue
          const state = part.state
          if (part.tool === "workflow_agent_result" || part.tool === "workflow_agent_cancel") {
            const id = state?.input?.task_id
            if (state?.status === "completed") {
              const status = state.metadata?.status ?? agentResult(state.output)?.status
              if (status === "cancelled" || (part.tool === "workflow_agent_result" && status === "done")) terminal.add(id)
            }
            if (part.tool === "workflow_agent_result" && state?.status === "error") {
              if (/aborted|interrupt/i.test(state.error ?? "")) interrupted.add(id)
              if (definitiveFailure(state.error)) terminal.add(id)
              if (!/aborted|interrupt/i.test(state.error ?? "") && !definitiveFailure(state.error)) uncertain.add(id)
            }
            continue
          }
          if (part.tool !== "workflow_agent_start" || state?.status !== "completed") continue
          const id = state.metadata?.sessionId ?? state.metadata?.sessionID ?? agentResult(state.output)?.task_id
          const agent = state.input?.agent
          if (typeof id !== "string" || !/^ses_[\w-]{1,124}$/.test(id) || typeof agent !== "string" || !/^[\w-]{1,80}$/.test(agent) || seen.has(id)) continue
          seen.add(id)
          if (terminal.has(id) || reported(id)) continue
          const session = await input.client.session.get({ path: { id }, query: { directory: input.directory }, signal: controller.signal })
          if (controller.signal.aborted) return { incomplete: true }
          if (session?.error?.name === "NotFoundError" || session?.response?.status === 404) continue
          if (!session?.data) return { incomplete: true }
          if (session.data.parentID !== turn.sessionID) continue
          const owner = options.workspace ? await claimed(id) : undefined
          if (controller.signal.aborted) return { incomplete: true }
          if (owner?.ended === "cancelled") continue
          // A review that timed out or ended without an answer is main's to know of, once: a later
          // reminder (found above it, as the history reads newest first) already told it.
          if (owner?.ended === "timed out" || owner?.ended === "no final answer") {
            if (told.has(id)) continue
            rows.push(`${agent} ${id} (${owner.ended})`)
            if (rows.length === 8) return {}
            continue
          }
          if (uncertain.has(id) || owner === undefined && !interrupted.has(id)) {
            // A live process can return an unprefixed provider error. Inspect the
            // stored last step before treating arbitrary error wording as final.
            // A graceful runtime exit can remove its runner claim after saving
            // an aborted reply; that reply still proves the review was interrupted.
            const child = await input.client.session.messages({ path: { id }, query: { directory: input.directory, limit: 1 }, signal: controller.signal })
            if (controller.signal.aborted) return { incomplete: true }
            if (child?.error?.name === "NotFoundError" || child?.response?.status === 404) continue
            if (child?.error || !Array.isArray(child?.data)) return { incomplete: true }
            const last = child.data.at(-1)?.info
            if (last?.role === "assistant" && last.error) {
              if (transcript.failure(last)?.kind === "aborted") interrupted.add(id)
              if (uncertain.has(id) && transcript.failure(last)?.kind !== "aborted") continue
            }
          }
          rows.push(`${agent} ${id} (${reviewState(owner, interrupted.has(id))})`)
          if (rows.length === 8) return {}
        }
      }
      const next = response.response?.headers?.get("x-next-cursor")
      if (!next) return {}
      if (cursors.has(next)) return { incomplete: true }
      cursors.add(next)
      before = next
    }
    return { incomplete: true }
  }
  const result = await Promise.race([scan().catch(() => ({ incomplete: true })), deadline.promise]).finally(() => clearTimeout(timer))
  if (result.frozen) {
    admitted.restoreText(result.frozen)
    return
  }
  if (result.empty) return
  if (!rows.length && !result.incomplete) return
  const text = [`${MARKER} (newest up to 8 shown):`, ...rows,
    ...(result.incomplete ? ["Could not verify all background reviews; do not assume there are no other outstanding tasks."] : []),
    ...(rows.some((row) => /\((?:timed out|no final answer)\)$/.test(row)) ? ["A review that timed out or ended with no final answer is listed this once: it returned no findings, its partial work is in its child session, and a narrower review may be started if one is still needed."] : []),
    "Use workflow_agent_result with the task_id to collect findings before claiming the review is complete. Interrupted reviews may be resumed by that tool if safe. Cancel unneeded work explicitly. Respect the current user request; do not start duplicate reviews.]"].join("\n")
  admitted.addText(text)
}

function reviewState(owner, interrupted) {
  if (owner?.unreadable) return "runner state unknown"
  if (owner?.ended === "done") return "ready"
  // A cancelled collection wait leaves the child running in its owning process.
  if (owner?.pid) return alive(owner.pid, owner.host, owner) ? "running" : "interrupted"
  return interrupted ? "interrupted" : "uncollected"
}

function definitiveFailure(error) {
  if (typeof error !== "string" || /aborted|interrupt/i.test(error)) return false
  // These are stored-review failures for which the collector explicitly refuses
  // retry. Unknown ownership and arbitrary transport/lock errors can recover;
  // orphan() even maps a transient session.get failure to "Unknown background task".
  return /\bBackground task [\w-]+ failed:|stopped twice without a final answer|Agent did not produce a complete final answer|NurelCode repetition guard stopped/.test(error)
}
