// A run record names the completed lead replies through NurelCode's backend
// boundary. Console model labels alone cannot distinguish two providers' aliases.
export function providerRunProof(record, main) {
  if (record?.version !== 1 || record.registry?.main !== main)
    throw new Error(`The run record does not name the requested main ${main}`)
  if (record.outcome?.exitCode !== 0)
    throw new Error("The recorded run did not exit successfully")
  const replies = record.outcome.replies
  if (!Array.isArray(replies) || !replies.length || replies.some((reply) => typeof reply.messageID !== "string" || !reply.messageID))
    throw new Error("The run record has no complete lead-reply evidence")
  if (replies.some((reply) => reply.model !== main))
    throw new Error(`The completed replies used ${[...new Set(replies.map((reply) => reply.model))].join(", ")}, rather than main ${main}`)
  if (replies.at(-1).finish !== "stop" || record.outcome.last?.finish !== "stop" || record.outcome.last.cut || record.outcome.last.stopped)
    throw new Error("The recorded final reply did not finish normally")
  return { used: replies.at(-1).model, finish: replies.at(-1).finish, completedReplies: replies.length }
}
