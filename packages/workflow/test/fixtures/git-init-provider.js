import { writeFile } from "node:fs/promises"
import { setTimeout } from "node:timers/promises"

// Answers the runtime's git_init permission prompts as a user would: options.replies in order
// ("reject", then "once"), and records each prompt and reply in options.trace.
export default async function gitInitPromptFixture(input, options) {
  const events = []
  const failures = []
  const save = () => writeFile(options.trace, JSON.stringify({ events, failures })).catch((error) => failures.push(String(error)))
  return {
    event: async ({ event }) => {
      if (event.type === "permission.asked") {
        const reply = options.replies[events.filter((item) => item.type === "permission.asked").length] ?? "reject"
        events.push({ type: event.type, request: event.properties, reply })
        await save()
        void setTimeout(50).then(() => input.client._client.post({ url: "/permission/{requestID}/reply", path: { requestID: event.properties.id },
          query: { directory: input.directory }, body: { reply }, headers: { "Content-Type": "application/json" } }))
          .then((response) => { if (response.error) failures.push(JSON.stringify(response.error)) }, (error) => failures.push(String(error)))
          .then(save)
      }
      if (event.type === "permission.replied") {
        events.push({ type: event.type, reply: event.properties })
        await save()
      }
    },
  }
}
