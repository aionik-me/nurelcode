import { test } from "node:test"
import assert from "node:assert/strict"
import { councilBrief, turnText } from "../src/council-brief.js"

const input = () => ({
  consultation: { id: "council-0a1b2c3d", question: "Is the game done?", source: { commit: "a".repeat(40), tree: "b".repeat(40), dirty: ["src/game.js"], dirtyCount: 1 } },
  member: { name: "glimmer", letter: "B", description: "Independent reviewer on a different model" },
  goal: { goal: { id: "G1", statement: "Ship a playable game", constraints: ["No external assets"], nonGoals: ["Multiplayer"] },
    criteria: [{ id: "C1", text: "It loads in a browser", state: "met" }, { id: "C2", text: "Arrow keys move the player", state: "failing" }] },
  plan: { number: 4, milestones: [{ id: "M1", title: "Core loop", status: "done" }, { id: "M2", title: "Input", status: "active" }] }, planStatus: "signed",
  revisions: [{ number: 4, trigger: "council", change: "M2 active", reason: "Input was missing" }],
  tasks: [{ id: "task-" + "1".repeat(32), agent: "coder-e", state: "merged", title: "Core loop" }],
  objections: [{ id: "obj-00000001", severity: "high", member: "skeptic", text: "The canvas stays blank" }],
  sandbox: { path: "/work/.nurel/council/council-0a1b2c3d/glimmer", ready: true },
})

test("the cold brief carries goal, rules, plan, decisions, tasks, objections and source, and stays bounded", () => {
  const brief = councilBrief(input())
  for (const expected of ["[Council consultation council-0a1b2c3d · you are member B]", "Independent reviewer on a different model", "Question: Is the game done?",
    "Goal G1: Ship a playable game", "Rules: No external assets", "Not in scope: Multiplayer", "C2 failing — Arrow keys move the player",
    "Plan v4 (signed): M1 done \"Core loop\" · M2 active \"Input\"", "v4 (council): M2 active because Input was missing", "coder-e merged \"Core loop\"",
    "obj-00000001 high: The canvas stays blank", "commit aaaaaaaaaaaa", "uncommitted changes in: src/game.js", "/work/.nurel/council/council-0a1b2c3d/glimmer"])
    assert.ok(brief.includes(expected), `missing: ${expected}\n${brief}`)
  assert.doesNotMatch(brief.replace(input().sandbox.path, ""), /glimmer/, "the member's own name is not shown, only its letter and description")
  const long = input()
  long.tasks = Array.from({ length: 500 }, (_, index) => ({ id: `task-${String(index).padStart(32, "0")}`, agent: "coder-e", state: "merged", title: "x".repeat(300) }))
  assert.ok(councilBrief(long).length <= 12000)
})

test("a provisional goal reads as main's, not yet confirmed by the user", () => {
  const brief = councilBrief({ ...input(), goal: { ...input().goal, goal: { ...input().goal.goal, provisional: true } } })
  assert.match(brief, /^Goal G1 \(provisional: main set it from the user's request; the user has not confirmed it\): Ship a playable game$/m)
})

test("source identity, uncommitted changes and the sandbox survive truncation; only the long lists are cut", () => {
  const long = input()
  long.consultation.question = "q".repeat(3000)
  long.tasks = Array.from({ length: 500 }, (_, index) => ({ id: `task-${String(index).padStart(32, "0")}`, agent: "coder-e", state: "merged", title: "x".repeat(300) }))
  long.plan.milestones = Array.from({ length: 500 }, (_, index) => ({ id: `M${index}`, title: "m".repeat(300), status: "active" }))
  long.goal.criteria = Array.from({ length: 200 }, (_, index) => ({ id: `C${index}`, text: "c".repeat(300), state: "open" }))
  const brief = councilBrief(long)
  assert.ok(brief.length <= 12000 + long.member.description.length, `${brief.length} characters`)
  const persona = councilBrief({ ...long, member: { ...long.member, description: "p".repeat(4000) } })
  assert.ok(persona.includes("p".repeat(4000)) && persona.length - brief.length === 4000 - long.member.description.length, "a long persona is kept whole and costs the lists nothing")
  assert.match(brief, /brief truncated at 12000 characters/)
  for (const expected of ["Independent reviewer on a different model", "You never change the project", "Question: qqq", "Source: commit aaaaaaaaaaaa tree bbbbbbbbbbbb",
    "uncommitted changes in: src/game.js", "treat checks of them as unverified", "Your sandbox: /work/.nurel/council/council-0a1b2c3d/glimmer"])
    assert.ok(brief.includes(expected), `missing: ${expected}`)
  const unverified = councilBrief({ ...long, consultation: { ...long.consultation, source: { reason: "not a Git repository with a commit" } }, sandbox: { ready: false, reason: "no command sandbox: read-only council" } })
  assert.ok(unverified.length <= 12000 + long.member.description.length)
  for (const expected of ["Source: not a Git repository with a commit; members read main's files directly and checks are unverified.", "no command sandbox: read-only council", "mark command-dependent points unverified"])
    assert.ok(unverified.includes(expected), `missing: ${expected}`)
})

test("the brief never reads provider settings or the environment, and says when commands cannot run", () => {
  const leaky = { ...input(), registry: { providers: { cloud: { apiKey: "sk-live-123" } } }, env: { OPENROUTER_API_KEY: "sk-or-456" } }
  const brief = councilBrief(leaky)
  assert.doesNotMatch(brief, /sk-live|sk-or|apiKey|Authorization/)
  assert.match(councilBrief({ ...input(), sandbox: { ready: false, reason: "no command sandbox: read-only council" } }), /no command sandbox: read-only council/)
  // A sandbox whose setup failed still runs commands, and says what failed.
  const note = "the sandbox setup failed (exit 1): missing dependency; install what a check needs in the sandbox, or mark that point unverified"
  const noted = { ...input().sandbox, note }
  assert.ok(councilBrief({ ...input(), sandbox: noted }).includes(`Your sandbox: ${noted.path} (commands run there; you cannot change main's files). Note: ${note}`))
  assert.ok(turnText({ kind: "opening", letter: "A", question: "Q?", sandbox: noted }).includes(`Your sandbox: ${noted.path}. Note: ${note}`))
  assert.equal(councilBrief(input()), councilBrief(input()), "deterministic")
})

test("turn texts name the phase, the letter and the one tool call that ends the turn", () => {
  assert.match(turnText({ kind: "opening", letter: "A", description: "Skeptic", question: "Q?" }), /member A[\s\S]*Q\?[\s\S]*workflow_council_post once/)
  assert.match(turnText({ kind: "discussion", letter: "A", board: "B (concerns): x" }), /B \(concerns\): x[\s\S]*pass/)
  assert.match(turnText({ kind: "closing", letter: "A" }), /workflow_council_report/)
  assert.match(turnText({ kind: "reminder", letter: "A", tool: "workflow_council_post" }), /did not call workflow_council_post/)
  // Reminders follow an opening or a closing, which both need a verdict; a report has no pass at all.
  for (const tool of ["workflow_council_post", "workflow_council_report"]) {
    const reminder = turnText({ kind: "reminder", letter: "A", tool })
    assert.match(reminder, new RegExp(`Call ${tool} now with your position and verdict, then stop\\.$`))
    assert.doesNotMatch(reminder, /pass/)
  }
})

test("a side question's turn tells the fork it is a side fork, not main: no team tools, reads only, a concise answer, the question last", () => {
  const text = turnText({ kind: "btw", question: "What does score() return?" })
  assert.match(text, /^\[Side question · \/btw\]/)
  assert.match(text, /You are a side fork of main's session/)
  assert.match(text, /You are not main\. Do not continue main's work/)
  assert.match(text, /Read project files \(read, glob, grep, list\) only when the answer needs them/)
  assert.match(text, /Do not call workflow_\* tools, edit files, run commands or start agents/)
  assert.match(text, /concisely/)
  assert.ok(text.endsWith("Question: What does score() return?"))
  assert.ok(!/workflow_council_post|verdict/.test(text), "a side question is not a council turn")
})
