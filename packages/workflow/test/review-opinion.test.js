import assert from "node:assert/strict"
import { test } from "node:test"
import { readConnect, connectModels } from "../src/nurel-connect.js"
import { effortLevel, effortProfile } from "../src/effort-policy.js"
import { reviewEffort } from "../src/task-profiles.js"
import { opinionsForReview, reviewOpinion } from "../src/review-opinion.js"

function fixture({ wrong, offline = [], missing, policy = "low" } = {}) {
  const chain = ["one", "two", "three"]
  const provider = { baseURL: "http://localhost:18081/v1", kind: "nurel", apiKeyEnv: "TEST_ROLE" }
  const doc = { schema: "nurel.connect/v1", rev: 9, roles: { reviewer: chain }, models: chain.map((alias) => ({
    alias, display: alias, state: offline.includes(alias) ? "offline" : "ready", context: { window: 32000 },
    caps: { tools: true, reasoning: missing === alias ? undefined : { efforts: ["low", "high"], defaultEffort: "high" } },
  })) }
  const posts = []
  const transport = async (url, init) => {
    if (init.method === "GET") return Response.json(doc, { headers: { "x-nurel-role-efforts": JSON.stringify({ reviewer: policy }) } })
    const sent = JSON.parse(init.body)
    posts.push(sent)
    const id = init.headers["X-Request-Id"]
    assert.equal(init.headers["X-Nurel-No-Fallback"], "1")
    const served = { alias: sent.model, model: sent.model, backend: sent.model, ...wrong }
    return Response.json({ choices: [{ message: { content: "Test the error path." }, finish_reason: "stop" }] }, { headers: {
      "x-nurel-request": id, "x-request-id": id, "x-nurel-model": sent.model, "x-nurel-served": JSON.stringify(served),
    } })
  }
  const args = { provider, env: { TEST_ROLE: "test" }, transport, primary: { alias: "one", model: "one", backend: "a", checkpoint: "same" },
    author: "two", file: "ui.js", page: { text: "+ draw()", offset: 0 }, question: "What if draw fails?", reviewID: "r", commit: "a" }
  return { provider, args, posts }
}

test("the live role default is restricted to shared efforts, leaving direct offers and deliberate settings intact", async () => {
  for (const options of [{}, { missing: "two" }, { policy: "unpublished" }]) {
    const { provider, args } = fixture(options)
    const { doc } = await readConnect(provider, args.env, args.transport)
    const models = Object.fromEntries(connectModels(doc).map(({ name, model }) => [name, model]))
    const profile = effortProfile(provider, models.reviewer)
    assert.equal(models.one.effort.recommended, "high")
    if (options.missing) {
      assert.equal(profile, undefined)
      continue
    }
    assert.equal(effortLevel(profile), options.policy ? "high" : "low")
    assert.equal(effortLevel(profile, "high"), "high")
    const selected = { provider, model: models.reviewer }
    assert.equal(reviewEffort({}, "review", selected, "T1"), effortLevel(profile))
    assert.equal(reviewEffort({}, "review", selected, "T3"), effortLevel(profile))
  }
})

test("disputed patches select another ready reviewer, skip the author and share identical in-flight work", async () => {
  const { args, posts } = fixture()
  const consult = opinionsForReview()
  const [first, again] = await Promise.all([consult(args), consult(args)])
  assert.equal(first.consulted, "three")
  assert.equal(first, again)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].reasoning_effort, "low")
  assert.equal(posts[0].tools, undefined)
  assert.equal((await consult({ ...args, question: "What about retries?" })).advisory, true)
  assert.equal((await consult({ ...args, page: { ...args.page, offset: 20 } })).advisory, true)
  assert.match((await consult({ ...args, file: "other.js" })).unavailable, /Three/)
  assert.equal(posts.length, 3)
})

test("no second reviewer is fabricated from a missing identity, unavailable model or duplicate backend", async () => {
  const { args, posts } = fixture({ offline: ["three"] })
  assert.match((await reviewOpinion(args)).unavailable, /distinct/)
  assert.match((await reviewOpinion({ ...args, primary: undefined })).unavailable, /verify/)
  assert.equal(posts.length, 0)
  for (const wrong of [{ backend: "a" }, { model: "one" }, { alias: "one" }, { checkpoint: "same" }])
    await assert.rejects(reviewOpinion(fixture({ wrong }).args), /not independently verified/)
})

test("a different alias cannot disguise the known author engine", async () => {
  const authorEngine = { alias: "two", backend: "writer", model: "writer-model", checkpoint: "writer-build" }
  for (const wrong of [{ backend: "writer" }, { model: "writer-model" }, { checkpoint: "writer-build" }])
    await assert.rejects(reviewOpinion({ ...fixture({ wrong }).args, authorEngine }), /not independently verified/)
})

test("a failed-over primary is excluded and review budgets reset for the next candidate review", async () => {
  const { args, posts } = fixture({ offline: ["one"] })
  const { doc } = await readConnect(args.provider, args.env, args.transport)
  assert.equal(connectModels(doc).find(({ name }) => name === "reviewer").model.gateway.serves, "two")
  const options = { ...args, primary: { alias: "two", model: "two", backend: "b" }, author: "one" }
  const consult = opinionsForReview()
  for (const question of ["A", "B", "C"]) assert.equal((await consult({ ...options, question })).consulted, "three")
  assert.equal((await consult({ ...options, reviewID: "next" })).consulted, "three")
  assert.equal(posts.length, 4)
})

test("an unavailable advisory preserves the patch while caller cancellation propagates", async () => {
  const { args } = fixture()
  const consult = opinionsForReview(async () => { throw new Error("timed out") })
  assert.match((await consult({ ...args, signal: AbortSignal.abort() })).unavailable, /Do not count/)
  await assert.rejects(consult({ ...args, reviewID: "cancelled", cancel: AbortSignal.abort() }), /aborted/)
})
