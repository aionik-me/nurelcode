// A node --test reporter for test/browser-docker.js: every test of every file with its outcome, the
// reason it was skipped or left to do, its time and, for a failure, the start of its error. Suites
// are left out; their tests are listed, at their nesting.
export default async function* results(source) {
  const files = {}
  for await (const event of source) {
    if (!["test:pass", "test:fail"].includes(event.type) || !event.data.file || event.data.details?.type === "suite") continue
    const data = event.data
    // skip and todo are true, or the reason given.
    const reason = data.skip ?? data.todo
    const error = event.type === "test:fail" ? data.details?.error : undefined
    ;(files[data.file] ??= []).push({
      name: data.name, nesting: data.nesting, ms: Math.round(data.details?.duration_ms ?? 0),
      outcome: data.skip !== undefined ? "skip" : data.todo !== undefined ? "todo" : event.type === "test:pass" ? "pass" : "fail",
      ...reason === undefined ? {} : { reason: typeof reason === "string" ? reason : "no reason given" },
      ...error ? { error: String(error.cause?.message ?? error.message).slice(0, 2000) } : {},
    })
  }
  yield JSON.stringify(files)
}
