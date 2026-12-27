import { test } from "node:test"
import assert from "node:assert/strict"
import { ASK_GRACE, askDetail, askPrompt, asksElsewhere } from "../src/ui/ask-model.js"

const ask = (id, sessionID, extra = {}) => ({ id, kind: "permission", sessionID, permission: "bash", patterns: ["git init /tmp/x"], ...extra })

test("an ask no chat on screen shows reaches NurelCode's prompt once it has waited out the grace, oldest first, unless put aside", () => {
  const asks = [ask("per_1", "ses_main"), ask("per_2", "ses_other"), ask("per_3", "ses_child")]
  const seen = new Map([["per_1", 1000], ["per_2", 1000], ["per_3", 1000 + ASK_GRACE]])
  const shown = (item) => item.sessionID === "ses_child"
  // A moment after it was asked, the council may still refuse it and the runtime may still draw it.
  assert.deepEqual(asksElsewhere(asks.slice(0, 2), { shown: () => false, seen, now: 1000 + ASK_GRACE - 1, aside: new Set() }), [])
  assert.deepEqual(asksElsewhere(asks.slice(0, 2), { shown: () => false, seen, now: 1000 + ASK_GRACE, aside: new Set() }).map((item) => item.id), ["per_1", "per_2"])
  // While the chat shows one, the user answers that first, in the runtime's own prompt.
  assert.deepEqual(asksElsewhere(asks, { shown, seen, now: 10000, aside: new Set() }), [])
  // Put aside with Esc, it stays out until /asks clears the set.
  assert.deepEqual(asksElsewhere(asks.slice(0, 2), { shown: () => false, seen, now: 10000, aside: new Set(["per_1"]) }).map((item) => item.id), ["per_2"])
  // One not seen before counts from now: it waits out its own grace.
  assert.deepEqual(asksElsewhere([ask("per_9", "ses_main")], { shown: () => false, seen, now: 10000, aside: new Set() }), [])
})

test("NurelCode's prompt names who asks, where and what, and answers as the runtime's prompt does or opens the chat that shows it", () => {
  const prompt = askPrompt(ask("per_1", "ses_main", { patterns: ["git init /tmp/x", "git init /tmp/y"] }), { title: "Fix the login form", agent: "nurel" })
  assert.equal(prompt.title, `Main needs your permission in "Fix the login form"`)
  assert.equal(prompt.what, "bash · git init /tmp/x, git init /tmp/y")
  assert.deepEqual(prompt.options.map((option) => option.value), ["once", "always", "reject", "open"])
  assert.equal(prompt.options[0].title, "Allow once")
  assert.match(prompt.options[1].description, /bash without asking again until NurelCode restarts/)
  assert.match(prompt.options[2].description, /Main is told you rejected it/)
  // An agent whose turn is not loaded yet, and a long session title, still read as a sentence.
  const unknown = askPrompt(ask("per_2", "ses_x", { permission: "external_directory", patterns: [] }), { title: "x".repeat(90) })
  assert.match(unknown.title, /^An agent needs your permission in "x{59}…"$/)
  assert.equal(unknown.what, "external_directory")
  assert.match(unknown.options[2].description, /the agent is told/)
  // A question is answered where the runtime draws it: its chat.
  const question = askPrompt({ id: "que_1", kind: "question", sessionID: "ses_main", questions: ["Which port should the server use?"] }, { title: "Fix the login form", agent: "nurel" })
  assert.equal(question.title, `Main has a question in "Fix the login form"`)
  assert.equal(question.what, "Which port should the server use?")
  assert.deepEqual(question.options.map((option) => option.value), ["open"])
})

test("an ask the runtime's prompt names only by its permission gets a toast saying what the call does", () => {
  assert.deepEqual(askDetail(ask("per_1", "ses_main", { permission: "git_init", patterns: ["git init /work/app, then commit its current files"] }), { title: "app", agent: "nurel" }),
    { title: "Permission required · git_init", message: "Main asks for: git init /work/app, then commit its current files" })
  assert.equal(askDetail(ask("per_2", "ses_main", { permission: "browser_install", patterns: [] }), { title: "app" }), undefined)
  assert.equal(askDetail({ id: "que_1", kind: "question", sessionID: "ses_main", questions: ["Which port?"] }, { title: "app" }), undefined)
})
