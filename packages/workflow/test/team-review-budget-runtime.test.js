import { test } from "node:test"
import assert from "node:assert/strict"
import { REVIEW_TOOLS_REFUSED, WRAP_UPS, wrapUpText } from "../src/team-budget.js"
import { VERDICT_REMINDER } from "../src/team-review-recovery.js"
import { teamStore } from "../src/team-store.js"
import { transcript } from "../src/engine/index.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { call, converse, teamReply, wireServer, workspace } from "./fixtures/wire-capture.js"
import { withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE
const STEPS = 4

// Reviewers read until the runtime's step limit took their tools away, then wrote their verdict as
// text, which records nothing: 98% of verdict reminders. This reviewer reads until it is asked for its
// verdict, reads once more, which is refused, and then publishes it, before the runtime's own limit.
test("installed runtime: a reviewer at its step budget is asked for its verdict, its other tools are refused, and it publishes without a reminder", { skip: !executable, timeout: 300000 }, (t) =>
  withRuntimeFixture({ name: "team-review-budget", timeout: 300000, signal: t.signal, runtime: executable, keep: process.env.NUREL_KEEP_EVIDENCE === "1" }, async ({ directory, run }) => {
    const asked = (body) => JSON.stringify(body.messages).includes(wrapUpText("review"))
    const refused = (body) => JSON.stringify(body.messages).includes(REVIEW_TOOLS_REFUSED)
    const published = (body) => body.messages.some((message) => message.tool_calls?.some((item) => item.function?.name === "workflow_review_verdict"))
    const review = (body) => published(body) ? { content: "Approved." }
      : refused(body) ? call("workflow_review_verdict", { approved: true, findings: "No defects in src/capture.txt; I could not check anything past my budget." })
        : call("read", { filePath: "src/capture.txt", offset: body.messages.length }, `call_read_${body.messages.length}`)
    const server = await wireServer(t, teamReply({ review }), Object.values(teamRegistry().providers.lan.models).map((model) => model.id))
    const project = await workspace(directory, { committed: true })
    const registry = teamRegistry()
    registry.providers.lan.baseURL = server.url
    registry.specialists["code-review"].steps = STEPS
    await converse({ runtime: executable, directory, run, project, registry, servers: [server], messages: [{ agent: "nurel", text: "Capture: start the coding task." }],
      done: () => server.requests.some((request) => request.agent === "code-review" && published(request.body)) })
    const requests = server.requests.filter((request) => request.agent === "code-review").map((request) => request.body)
    // The runtime's own limit, WRAP_UPS requests later, ends the turn with its notice in place of NurelCode's.
    const limit = (body) => JSON.stringify(body.messages).includes(JSON.stringify(transcript.stepLimitNotice).slice(1, 60))
    assert.deepEqual(requests.map((body) => [asked(body), refused(body), published(body), limit(body)]), [
      [false, false, false, false], [false, false, false, false], [false, false, false, false],
      [true, false, false, false], [true, true, false, false], [false, true, true, true]], "asked at its budget's last request, its read past it refused, its verdict published before the runtime's limit")
    assert.equal(requests.length, STEPS + WRAP_UPS)
    assert.ok(requests.every((body) => !JSON.stringify(body.messages).includes(VERDICT_REMINDER)), "no verdict reminder was needed")
    const verdicts = (await teamStore(project)).records("review-verdicts")
    assert.deepEqual(await Promise.all((await verdicts.list()).map(async (name) => (await verdicts.read(name)).approved)), [true], "the verdict is recorded")
  }))
