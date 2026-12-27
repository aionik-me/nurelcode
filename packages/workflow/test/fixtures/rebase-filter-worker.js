import assert from "node:assert/strict"
import { rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { rebaseTask } from "./rebase-task.js"

// The parent supplies an unrelated GIT_INDEX_FILE only to this owned process.
// Fixture Git already strips it; the publisher's attribute reads must too.
const setup = await rebaseTask({ after() {} })
try {
  await setup.advance()
  const sentinel = path.join(setup.workspace, "filter-executed")
  await writeFile(path.join(setup.workspace, ".git/info/attributes"), "src/api/app.js filter=fixture\n")
  await setup.git(["config", "filter.fixture.clean", `touch ${sentinel}; cat`])
  await assert.rejects(setup.prepare(), { code: "NUREL_EXTERNAL_FILTER" })
  await assert.rejects(stat(sentinel), { code: "ENOENT" })
  assert.equal((await setup.store.records("rebase-operations").list()).length, 0)
} finally {
  await rm(setup.workspace, { recursive: true, force: true })
}
