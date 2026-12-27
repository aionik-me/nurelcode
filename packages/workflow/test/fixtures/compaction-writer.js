import { existsSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { createInterface } from "node:readline"

// A process that writes to the session database `file` while NurelCode compacts it (test/sessions.test.js):
// with `during`, it waits for the compacted copy to appear (the vacuum has begun), then opens the file
// and commits a row, waiting for SQLite's lock as long as it takes; with `before`, it opens the file and
// reads at once, and keeps it open. Each commit prints "committed NAME". A line on its input commits
// one more row, of that name, on the same connection, and "exit" ends it.
const [file, when] = process.argv.slice(2)
if (when === "during") {
  const until = Date.now() + 60000
  while (!existsSync(`${file}.compact`)) {
    if (Date.now() > until) throw new Error("the compaction never began")
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}
const database = new DatabaseSync(file)
database.exec("PRAGMA busy_timeout = 120000")
const commit = (name) => {
  database.prepare("INSERT INTO session (id, project_id, directory, title, time_created, time_updated) VALUES (?, 'p', '/', ?, 0, 0)").run(name, name)
  process.stdout.write(`committed ${name}\n`)
}
if (when === "during") commit("ses_during")
if (when === "before") process.stdout.write(`open ${database.prepare("SELECT COUNT(*) AS n FROM session").get().n}\n`)
for await (const line of createInterface({ input: process.stdin })) {
  if (line === "exit") break
  commit(line)
}
database.close()
// Its input stays open after the loop leaves it, which would keep it running.
process.exit(0)
