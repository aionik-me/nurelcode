import { pluginTool } from "./plugin-api.js"
import { teamStore } from "./team-store.js"
import { sendMail, readInbox, markInboxRead, mailNotice, mailAdmission, rosterNotice } from "./team-mail.js"
import { INTENTS } from "./team-log.js"
import { forwardQuestions, waitingForCoordinatorInTransaction } from "./team-questions.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// Mail is best effort around native work: a failed notice or snapshot never breaks a
// tool result or a message. Identity always comes from the team store.
export default startupTimed("mail-plugin", mailPlugin)

async function mailPlugin(input, options) {
  const tool = await pluginTool(input)
  const store = await teamStore(options.workspace)
  // The team runtime's broker provides wake and admission hooks. A missing or broken
  // broker fails plugin loading rather than silently dropping urgent delivery.
  const broker = options.broker ?? await import("./team-broker.js")
  // Keyed per workspace, so each Instance replaces rather than adds a mail hook.
  broker.registerAdmissionHook(async (actor, admission) => mailAdmission(store, actor, admission?.id), { workspace: store.workspace, key: "mail" })
  // Whether a detached reviewer's review is still active is checked by each mail operation.
  const member = (sessionID) => store.actor({ sessionID, directory: input.directory })
    .then((actor) => { if (!["coordinator", "coder"].includes(actor.role) && !(actor.role === "reviewer" && actor.reviewID)) throw new Error("not a mail member"); return actor })
    .catch(() => { throw new Error("Team mail is available to the coordinator, its coders and active reviewers only") })
  // Each workflow_inbox call's page, by call, until the runtime has its output.
  const unread = new Map()
  return hooks({
    tools: {
      workflow_message: {
        description: "Message an agent name, task ID, review ID or coordinator. urgent wakes idle, unfrozen coders. cc quietly copies Main.",
        args: {
          to: tool.schema.string(),
          body: tool.schema.string(),
          intent: tool.schema.enum(INTENTS).optional(),
          re: tool.schema.string().describe("Omit for new messages. For replies copy id from workflow_inbox.").optional(),
          urgent: tool.schema.boolean().optional(),
          cc: tool.schema.boolean().optional(),
        },
        async execute(args, context) {
          const actor = await member(context.sessionID)
          const sent = await sendMail(store, actor, args, { wake: broker.wake })
          // A question goes to the main session that manages the task (src/team-mail.js), named with that mailbox;
          // a reply goes to a task the sending main session manages.
          const question = actor.role === "coder" && args.intent === "question" && sent.to?.startsWith("coordinator-")
          const taskID = question ? actor.taskID : actor.role === "coordinator" && args.intent === "reply" && /^task-[a-f0-9]{32}$/.test(sent.to ?? "") ? sent.to : undefined
          if (taskID && sent.id) await store.withStoreLock(async () =>
            waitingForCoordinatorInTransaction(store, await store.task(taskID), question ? { questionID: `${sent.to}/${sent.id}` } : { replyID: sent.id })).catch(() => undefined)
          if (sent.urgent && sent.to.startsWith("coordinator-"))
            Promise.resolve().then(() => input.client.tui.showToast({ body: { title: `Urgent from ${actor.agent ?? "coordinator"}`, message: args.body.slice(0, 200), variant: "warning", duration: 8000 } })).catch(() => {})
          return JSON.stringify(sent)
        },
      },
      workflow_inbox: {
        description: "Read unread team messages, oldest first. For coder and reviewer replies use replyTo as to and the message id as re. A null replyTo means the message is historical.",
        args: { limit: tool.schema.number().int().min(1).max(50).optional() },
        async execute(args, context) {
          const actor = await member(context.sessionID)
          if (actor.role === "coordinator") await forwardQuestions(store, actor.sessionID).catch(() => undefined)
          // The page is read once the runtime has this call's output (afterTool): a call aborted, or a
          // runtime that stops first, leaves it unread for the next call.
          const page = await readInbox(store, actor, { limit: args.limit, consume: !context.callID })
          if (context.callID && page.messages.length) unread.set(context.callID, { actor, through: page.messages.at(-1).id })
          return JSON.stringify(page)
        },
      },
    },
    afterTool: async (call, output) => {
      if (call.tool === "workflow_inbox") {
        const read = unread.get(call.callID)
        unread.delete(call.callID)
        // One that cannot be marked is shown again, never lost.
        if (read) await markInboxRead(store, read.actor, read.through).catch(() => undefined)
        return
      }
      if (call.tool === "workflow_message" || typeof output?.output !== "string") return
      // A council member is no team member, so it never gets mail notices.
      const actor = await store.actor({ sessionID: call.sessionID, directory: input.directory }).catch(() => undefined)
      if (!actor || actor.role === "council") return
      // A coder also hears of coders who started after its assignment.
      const notes = [await mailNotice(store, actor, call.callID).catch(() => undefined),
        actor.role === "coder" ? await rosterNotice(store, actor, call.callID).catch(() => undefined) : undefined].filter(Boolean)
      if (notes.length) output.output = `${output.output}\n\n${notes.join("\n\n")}`
    },
    admit: async (turn, message) => {
      if (![options.coordinator ?? "nurel", ...(options.chatAgents ?? [])].includes(turn.agent) || message.role !== "user") return
      const text = await store.actor({ sessionID: turn.sessionID, directory: input.directory })
        .then(async (actor) => {
          if (actor.role !== "coordinator") return
          await forwardQuestions(store, actor.sessionID).catch(() => undefined)
          return mailAdmission(store, actor, turn.messageID)
        }).catch(() => undefined)
      if (text) message.addText(text)
    },
  })
}
