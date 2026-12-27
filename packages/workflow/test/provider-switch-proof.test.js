import { test } from "node:test"
import assert from "node:assert/strict"
import { newRegistry } from "../src/endpoint-setup.js"
import { runRecord } from "../src/headless-run.js"
import { providerRunProof } from "./fixtures/provider-run-proof.js"

async function recorded(replies, options = {}) {
  const main = options.main ?? "first/shared"
  return runRecord({
    registry: { ...await newRegistry(), main, providers: { first: { kind: "openai-compatible", baseURL: "http://fixture.invalid/v1", models: {
      shared: { id: "upstream-shared", context: 131072 }, "group/shared": { id: "upstream-group", context: 131072 },
    } } } },
    versions: { nurelcode: "fixture", runtime: "fixture" }, args: ["run", "fixture"], exitCode: options.exitCode ?? 0,
    replies: replies.map((reply, index) => ({ messageID: `msg_fixture_${index}`, agent: "nurel", providerID: "first", modelID: "shared", finish: "stop", ...reply })),
  })
}

test("the provider checker accepts completed tool and final replies on the requested full model reference", async () => {
  assert.deepEqual(providerRunProof(await recorded([{ finish: "tool-calls" }, {}]), "first/shared"), {
    used: "first/shared", finish: "stop", completedReplies: 2,
  })
})

test("the provider checker refuses another provider with the same model alias", async () => {
  const record = await recorded([{ providerID: "second" }])
  assert.throws(() => providerRunProof(record, "first/shared"), /second\/shared.*rather than main first\/shared/)
})

test("a correct final reply does not hide an earlier completed reply from another provider", async () => {
  const record = await recorded([{ providerID: "second", finish: "tool-calls" }, {}])
  assert.throws(() => providerRunProof(record, "first/shared"), /second\/shared.*rather than main first\/shared/)
})

for (const scenario of [
  { name: "no completed replies", replies: [], error: /no complete lead-reply evidence/ },
  { name: "an unfinished final reply", replies: [{ finish: null }], error: /did not finish normally/ },
  { name: "a cut-off final reply", replies: [{ cut: "output" }], error: /did not finish normally/ },
  { name: "a failed process", replies: [{}], options: { exitCode: 1 }, error: /did not exit successfully/ },
]) test(`the provider checker refuses ${scenario.name}`, async () => {
  const record = await recorded(scenario.replies, scenario.options)
  assert.throws(() => providerRunProof(record, "first/shared"), scenario.error)
})

test("a run recorded with another main cannot prove the requested one", async () => {
  const record = await recorded([{}])
  assert.throws(() => providerRunProof(record, "first/group/shared"), /does not name the requested main/)
})

test("full model references retain model aliases containing a slash", async () => {
  const record = await recorded([{ modelID: "group/shared" }], { main: "first/group/shared" })
  assert.equal(providerRunProof(record, "first/group/shared").used, "first/group/shared")
})
