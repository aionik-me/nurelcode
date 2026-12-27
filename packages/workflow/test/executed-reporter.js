import { appendFileSync } from "node:fs"
import path from "node:path"

// A node --test reporter for test/run.js: for each test file, how many tests ran (passed or failed),
// the reasons of those skipped, and of those left to do. Node 22 reports a file that ran no test (it has
// none, or a name pattern matched none) as one passing test named after the file, at its first line;
// that one is marked empty instead of counted.
// It also appends a JSON line to NUREL_TEST_PROGRESS as each test begins running (test:dequeue) and as
// it ends (test:complete, with whether it passed and how it failed), with its file, name and nesting:
// node --test reports passes and failures in order, after the tests before them, and these two as they
// happen, so the runner can tell which test of a file runs now, and that the run still moves. (A third
// reporter makes Node warn of a listener leak.)
export default async function* executed(source) {
  const files = {}
  for await (const event of source) {
    if (process.env.NUREL_TEST_PROGRESS && ["test:dequeue", "test:complete"].includes(event.type) && event.data.file)
      appendFileSync(process.env.NUREL_TEST_PROGRESS, `${JSON.stringify({ type: event.type, file: event.data.file, name: event.data.name, nesting: event.data.nesting,
        passed: event.data.details?.passed, failure: event.data.details?.error?.failureType })}\n`)
    if (!["test:pass", "test:fail"].includes(event.type) || !event.data.file || event.data.details?.type === "suite") continue
    const data = event.data
    const file = files[data.file] ??= { ran: 0, skipped: [], todo: [], empty: false }
    if (event.type === "test:pass" && data.nesting === 0 && data.line === 1 && data.column === 1
      && (data.name === data.file || data.file.endsWith(path.sep + path.normalize(data.name)))) file.empty = true
    else if (data.skip !== undefined) file.skipped.push(data.skip)
    else if (data.todo !== undefined) file.todo.push(data.todo)
    else file.ran++
  }
  yield JSON.stringify(files)
}
