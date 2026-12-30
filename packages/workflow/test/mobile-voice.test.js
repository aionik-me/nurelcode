import { test } from "node:test"
import assert from "node:assert/strict"
import { spokenBrief, spokenReply, talkBrief } from "../src/mobile/voice.js"

const handoff = "Please check the details in the chat."
const background = "The old layout had a very wide sidebar on narrow screens. The settings panel used the same layout. The navigation also appeared on the left. The preview used the normal colors throughout."

test("brief public replies and questions keep their meaning and punctuation", () => {
  assert.equal(spokenReply("  The app is ready.   Should I start it?  "), "The app is ready. Should I start it?")
  assert.equal(spokenReply("Yes!"), "Yes!")
  assert.equal(spokenReply("Thirty-seven apples are left."), "Thirty-seven apples are left.")
  assert.equal(spokenReply("A two-step fix is ready."), "A two-step fix is ready.")
  assert.equal(spokenReply("The symbol → is on the screen."), handoff)
  assert.equal(spokenReply("The fix is ready.\n| Deployment | ❌ |"), handoff)
  assert.equal(spokenReply("No, it isn't live yet."), "No, it isn't live yet.")
  assert.equal(spokenReply("The result is 2.5 percent."), "The result is 2.5 percent.")
  assert.equal(spokenReply("¿Quieres continuar?"), "¿Quieres continuar?")
  assert.equal(spokenReply("準備ができました。"), "準備ができました。")
})

test("empty and nonpublic turns produce no speech", () => {
  for (const input of [null, 2, {}, [], "", " \n\t ", "…", "🔇", "## ---", "<think>invisible thoughts</think>",
    "**Reasoning:** choosing a tool.", "# Analysis\nInvisible thoughts.", "Thinking: a draft.",
    "User: hello\nAssistant: goodbye", "Speaker 2: please wait", "Tool output: All tests passed.",
    "<tool_result>File created.</tool_result>", "System: this is an instruction."]) {
    assert.equal(spokenReply(input), "")
  }
})

test("light formatting speaks as natural prose without source syntax", () => {
  assert.equal(spokenReply("## Summary\n\n- **Fixed** the layout.\n- All 12/12 tests passed."), "Fixed the layout. All 12 of 12 tests passed.")
  assert.equal(spokenReply("**Result:** The _weekly_ backup is ready."), "The weekly backup is ready.")
  assert.equal(spokenReply("Tests: 8/8 passed."), "8 of 8 tests passed.")
  assert.equal(spokenReply("Sure. The update is ready."), "The update is ready.")
  assert.equal(spokenReply("The report is ready.\n[Open report](https://reports.example.org)"), "The report is ready.")
})

test("a long reply retains the result, blocking condition, and decision in order", () => {
  const answer = "The fix is ready. Deployment is still blocked. Should I request approval?"
  assert.equal(spokenReply(background + " " + answer), answer)
  assert.equal(spokenReply("The repair is complete. " + background + " I couldn’t run the tests."),
    "The repair is complete. I couldn’t run the tests.")
  assert.equal(spokenReply("The new menu is ready. " + background + " It only works on desktop."),
    "The new menu is ready. It only works on desktop.")
  assert.equal(spokenReply(background + " Which color should I use for the menu?"), "Which color should I use for the menu?")
})

test("unsafe or overly complex material falls back without an invented success", () => {
  for (const text of ["I fixed it, but " + "the migration ".repeat(25) + "is still blocked.",
    "The fix is ready.\nThe release is blocked by `deploy.sh`.",
    "The fix is ready.\n~~~text\nERROR could not deploy\n~~~",
    "The report is ready.\n```js\nconst unfinished = true",
    "The release succeeded...\n[truncated]", "The backup is ready.\n" + "x".repeat(24000),
    "Do we ship? Can we wait? Do we cancel? Is tomorrow better?",
    "The preview is ready. " + background + " Which one do you want?",
    "Release notes: https://example.com/internal", "Text\u202Ehidden"]) {
    assert.equal(spokenReply(text), handoff)
  }
})

test("code, commands, tables, machine output and quoted speakers are not narrated", () => {
  for (const text of ["```js\nfunction run() { return 42 }\n```", "    console.log(42)", "Run `npm test` to check.",
    "$ npm test\nPASS run", "git status", "docker compose up", "const answer = 42", "src/mobile/status.js",
    "Traceback (most recent call last)", "[INFO] process started", "2026-12-25 DEBUG job started",
    "| id | score |\n|---|---|\n| x | 4 |", "> A quoted message", "Alice: Welcome.\nBob: Bye.",
    "Alex — Please listen to me.", "See docs.example.org for details.", "[Link](https://example.org)",
    '{"message":"private"}']) {
    assert.equal(spokenReply(text), handoff)
  }
  assert.equal(spokenReply("The checkout is fixed.\n```sh\nnpm test\n```\nAll 24 tests passed."),
    "The checkout is fixed. All 24 tests passed.")
})

test("sensitive content never becomes speech, even beyond a safe first line", () => {
  for (const sample of ["password is meadow", "My PIN is 1234", "Bearer examplecredential",
    "The API key is testvalue", "My access_token is testvalue", "Your verification code is 123456",
    "email somebody@example.org", "sk-live-example", "github_pat_example", "the secret is meadow"]) {
    assert.equal(spokenReply("I finished the update.\n" + sample + "."), "Please review the written reply in private.")
  }
})

test("the selector never cuts a word, a caveat, or a question to meet the bound", () => {
  const exact = "The migration is ready. " + "The next phase covers ".repeat(9) + "the login screen."
  assert.ok(exact.length <= 240)
  assert.equal(spokenReply(exact), exact)
  for (const size of [1, 20, 40, 70, 200, 1000]) {
    const answer = spokenReply("I fixed the layout. " + "A long note. ".repeat(size) + "The live check failed.")
    assert.ok(answer.length <= 240)
    assert.ok(answer === handoff || answer.endsWith("The live check failed."))
  }
})

test("soft wraps cannot detach negation or turn an unfinished blocker into good news", () => {
  assert.equal(spokenReply("I fixed the alert.\nI did not\npublish the release."), "I fixed the alert. I did not publish the release.")
  assert.equal(spokenReply(background + " The app is\nnot ready. Shall I investigate?"), "The app is not ready. Shall I investigate?")
  assert.equal(spokenReply("The update works.\nI couldn't\ncheck the backup."), "The update works. I couldn't check the backup.")
  assert.equal(spokenReply("The fix is ready.\nI did not\n`deploy` it."), handoff)
  assert.equal(spokenReply("The local tests passed.\nDeployment is blocked by\n[the release gate](https://example.org)."), handoff)
  assert.equal(spokenReply("The local tests passed.\nDeployment is blocked by"), handoff)
  assert.equal(spokenReply("I fixed the app. [See the notes](https://example.org)."), "I fixed the app.")
  assert.equal(spokenReply("The preview is ready.\nls -la\nThe release failed."), "The preview is ready. The release failed.")
})

test("local key forms and wrapped credential labels stay private", () => {
  for (const sample of ["nk-example", "NK-SHORT", "nk-\nexample", "the API\nkey is meadow", "access\ntoken is meadow"]) {
    assert.equal(spokenReply("The update is ready.\n" + sample), "Please review the written reply in private.")
  }
})

test("spoken summaries favor the delivery and user decision over routine checks", () => {
  assert.equal(spokenReply("The gallery is fixed. I updated twelve files. All 48 checks passed."), "The gallery is fixed.")
  assert.equal(spokenReply("The phone update is ready. I saved a snapshot. All tests passed. Safari is still unverified. Should I publish it?"),
    "The phone update is ready. Safari is still unverified. Should I publish it?")
  assert.equal(spokenReply("The dashboard is live. All six checks passed. The mobile tests failed."),
    "The dashboard is live. The mobile tests failed.")
})

test("spoken openings stay brief across tables, formulas, code and longer technical explanations", () => {
  const answer = "The build passed, but release is blocked. Which region should I use?"
  assert.equal(spokenBrief(answer + "\n\n| Check | Status |\n| Release | Blocked ⛔ |"), answer)
  assert.equal(spokenBrief("Air scatters blue light more strongly.\n\nThe sky is not violet.\n\nI ∝ 1/λ⁴"), "Air scatters blue light more strongly.")
  assert.equal(spokenBrief("There are 120 minutes.\n\n2 × 60 = 120"), "There are 120 minutes.")
  assert.equal(spokenBrief("The code is ready.\n\n```js\nconsole.log(1)\n```"), "The code is ready.")
  assert.equal(spokenBrief("The fix is ready.\n\nThe release failed."), "The fix is ready. The release failed.")
  assert.equal(spokenBrief("The fix is ready.\n\n| Production | ❌ |"), handoff)
  assert.equal(spokenBrief("The fix is ready.\n\nYour verification code is 123456."), "Please review the written reply in private.")
  assert.equal(spokenBrief("The fix is ready.\n\n<analysis>internal</analysis>"), "")
  assert.equal(spokenBrief("Very ".repeat(32) + "long."), handoff)
})

test("Talk speaks the standalone answer even when screen-only details contain paths or unrelated negations", () => {
  const greeting = "Doing well, thanks for asking — ready to help with whatever you're working on today."
  assert.equal(talkBrief(greeting + "\n\nNothing was run or changed yet: the workspace (/example/project) hasn't been touched. No checks were needed."), greeting)
  const answer = "Nothing intentional changed — same two-part format each time; the difference was on the harness side, likely timing."
  assert.equal(talkBrief(answer + "\n\nI can't confirm the playback timing. Nothing else was altered."), answer.replace(";", ","))
  const screen = "Not directly — I can't see your screen; I can read a screenshot or local web app if you share one."
  assert.equal(talkBrief(screen + "\n\nWhat I checked: the library is empty."), screen.replace(";", ","))
  assert.notEqual(talkBrief("The release is ready.\n\nProduction failed."), "The release is ready.")
  assert.notEqual(talkBrief("The release is ready.\n\nDo you approve?"), "The release is ready.")
  assert.equal(talkBrief("Your access token is 123456.\n\nDetails."), "Please review the written reply in private.")
  assert.equal(talkBrief("The work is done.\n\n<analysis>internal</analysis>"), "")
})

test("long terminal answers speak the result and a specific pointer, including a failed rollout", () => {
  const guide = "Use a staged pilot, then ring rollout; no blocker found, and rollback plus checks are below."
  const table = "| Ring gate | Incident review | No critical incidents, failures below two percent | Release owner |\n".repeat(400)
  assert.equal(talkBrief(guide + "\n\n## Rollback\n\n" + table), guide.replace(";", ","))
  const blocked = "Launch is blocked: 4,800 devices are staged and verified, but restore testing failed and no rollout occurred. Recovery details are below."
  assert.equal(talkBrief(blocked + "\n\nMissing timestamps. Recovery requires signoff.\n" + table), blocked.replace(":", ","))
  assert.notEqual(talkBrief("The build is ready.\n\nIt hasn't passed."), "The build is ready.")
  assert.equal(spokenBrief(guide + "\n\n" + table), handoff)
})

test("Talk reads a passing summary over zero failure counts but preserves real caveats", () => {
  const lead = "The build passed."
  const report = lead + "\n\n- Tests: 234 passed, 0 failures.\n- See `build.json`."
  assert.equal(talkBrief(report), lead)
  assert.equal(talkBrief(lead + "\n\nZero errors, 0 failed.\n\n| Status | Success |"), lead)
  for (const problem of ["10 failures", "Production failed.", "Approval pending.", "Do you approve?", "1 error"]) {
    assert.notEqual(talkBrief(report + "\n" + problem), lead)
  }
})

test("Talk keeps a complete spoken opening before a friendly sign-off or adjacent written section", () => {
  const greeting = "I'm doing well, thanks for asking!"
  assert.equal(talkBrief(greeting + " 😊\n\nHow are you today?"), greeting + " How are you today?")
  const answer = "The Moon’s phases change as we see more or less of its sunlit half."
  for (const separator of ["\n\n", "\n### Why it happens\n", "\n**Details**\n", "\n- ", "\n|"]) {
    assert.equal(talkBrief(answer + " 🌙" + separator + "Sunlight and shadow | Phase | Details |\n".repeat(700)), answer)
  }
  assert.notEqual(talkBrief("The release passed. ❌\n\nTests failed."), "The release passed.")
  assert.notEqual(talkBrief("The release passed.\n- Deployment failed."), "The release passed.")
  assert.notEqual(talkBrief("The release passed.\n### Details\nApproval pending."), "The release passed.")
  assert.equal(talkBrief("Your password is example. 😊\n### Details\nMore text."), "Please review the written reply in private.")
})

test("screen-only discussion of reasoning cannot erase a separate safe spoken opening", () => {
  const lead = "Interrupting the audio leaves your task running."
  assert.equal(talkBrief(lead + "\n\nThe controls do not change my internal reasoning."), lead)
  assert.equal(talkBrief("My internal reasoning follows.\n\n" + lead), "")
  assert.equal(talkBrief(lead + "\n\n<analysis>hidden</analysis>"), "")
})
