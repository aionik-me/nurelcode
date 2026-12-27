// Names each request's agent in a header for a test's model server, which tells main, coders,
// reviewers, council members and summaries apart by it. It adds no tool and no prompt text.
export default async function agentHeader() {
  return { "chat.headers": async (hook, output) => { output.headers["x-nurel-fixture-agent"] = hook.agent } }
}
