import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildConfig, promptTools } from "../src/config.js"
import { tools as mcpTools } from "../src/mcp.js"
import { resolveModel, saveRegistry } from "../src/registry.js"
import { runtimeTools } from "../src/engine/index.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { permitted, pluginDefinitions } from "./fixtures/model-visible.js"
import { TEAM_GUIDE_SECTIONS, teamGuide } from "../src/team-guide.js"
import { COORDINATOR_MAIL_GUIDE } from "../src/team-mail.js"
import { rewardsGuide } from "../src/team-standing.js"
import { updateTeam } from "../src/team-config.js"
import { runGit } from "../src/team-worktree.js"
import { backgroundTools } from "../src/background.js"
import { admissionFixture } from "./fixtures/admission.js"
import { removeLast } from "./fixtures/remove-last.js"

const example = JSON.parse(await readFile(new URL("../registry.example.json", import.meta.url), "utf8"))
// The team guide names these as the coders' and reviewers' own tools, so main leaves their part to them.
const OTHERS = ["workflow_task_commit", "workflow_review_request", "workflow_task_done", "workflow_task_test", "workflow_review_view"]
const PLUGINS = ["browser", "blender", "image", "video", "video-edit", "ffmpeg", "mesh"]

// GLM main alone on its server: no coder, agent, helper or council member.
function solo() {
  const data = structuredClone(example)
  Object.assign(data.providers.lan.models.glm, { id: "/weights/glm.gguf", context: 131072, contextMode: "manual" })
  return data
}

function withVisionHelper(data) {
  data.providers.ollama.models.eyes = { id: "eyes:latest", tools: true, vision: true }
  Object.assign(data.specialists["image-to-text"], { enabled: true, model: "ollama/eyes" })
  return data
}

function withCouncil(data) {
  data.providers.ollama.models.second = { id: "second:latest", tools: true }
  data.council = { members: { second: { enabled: true, description: "Local second opinion", model: "ollama/second" } } }
  return data
}

// The configurations main's prompt is built for: launch options and ready plugins beside each registry.
const CONFIGURATIONS = {
  solo: { registry: solo },
  "solo, headless": { registry: solo, launch: { headless: true } },
  "solo with a vision helper": { registry: () => withVisionHelper(solo()) },
  "solo with gateway vision": { registry: () => {
    const data = solo()
    data.providers.lab = { kind: "nurel", baseURL: "http://localhost:8088/v1", apiKeyEnv: "LAB_KEY", models: {
      vision: { id: "@vision", vision: true, gateway: { role: "vision", serves: "qwen4", state: "ready", streams: 2 } },
    } }
    return data
  } },
  "solo with every plugin ready": { registry: solo, plugins: PLUGINS },
  "solo with Blender and no browser": { registry: solo, plugins: ["blender"] },
  "solo on a model that edits with apply_patch": { registry: () => {
    const data = solo()
    data.providers.lan.models.glm.id = "openai/gpt-5.1-codex"
    return data
  } },
  "solo with a council": { registry: () => withCouncil(solo()) },
  "solo with a council, headless": { registry: () => withCouncil(solo()), launch: { headless: true } },
  "background reviewer, no coder": { registry: () => {
    const data = solo()
    data.providers.ollama.models.review = { id: "review:latest", tools: true }
    Object.assign(data.specialists["code-review"], { enabled: true, background: true, model: "ollama/review" })
    return data
  } },
  "foreground subagent, no coder": { registry: () => {
    const data = solo()
    data.providers.ollama.models.review = { id: "review:latest", tools: true }
    Object.assign(data.specialists["code-review"], { enabled: true, model: "ollama/review" })
    return data
  } },
  team: { registry: teamRegistry },
  "team, headless": { registry: teamRegistry, launch: { headless: true } },
  "team with a council and every plugin ready": { registry: () => withVisionHelper(withCouncil(teamRegistry())), plugins: PLUGINS },
}

for (const [name, setup] of Object.entries(CONFIGURATIONS)) {
  test(`main's prompt, and the team guide it reads on demand, name only tools main is offered: ${name}`, async (t) => {
    const { config, offered, definitions } = await launched(t, setup)
    const prompt = config.agent.nurel.prompt
    const team = name.startsWith("team")
    const guide = team ? await Promise.all(TEAM_GUIDE_SECTIONS.map((section) => definitions.workflow_team_guide.execute({ section }, MAIN))) : []
    const named = promptTools([prompt, ...guide].join("\n"))
    assert.deepEqual(named.filter((tool) => !offered.has(tool) && !(team && OTHERS.includes(tool))), [], `every tool the prompt names is offered (${[...offered].sort().join(", ")})`)
    assert.deepEqual(OTHERS.filter((tool) => offered.has(tool)), [], "the coders' and reviewers' own tools are not main's")
    assert.doesNotMatch(prompt, /\buse task\b/i, "the prompt names the task tool only as the task tool, which promptTools counts")
  })
}

test("a solo main works directly with its own tools; a coordinator gets the team's framing", () => {
  const prompt = (registry, launch) => buildConfig(registry, "/tmp/registry.json", "/tmp/project", {}, new Set(), launch, []).agent.nurel.prompt
  const alone = prompt(solo())
  // The opening never names the skill tool, which is offered only with skills to load.
  assert.match(alone, /^You work on this project directly with your own tools \(read, edit, write, bash, grep, glob, webfetch, todowrite\): implement the task yourself/)
  assert.doesNotMatch(alone, /coordinate|Delegate|specialist|council|coder|background agent/i)
  const patched = solo()
  patched.providers.lan.models.glm.id = "openai/gpt-5.1-codex"
  assert.match(prompt(patched), /^You work on this project directly with your own tools \(read, apply_patch, bash, grep, glob, webfetch, todowrite\)/)
  const team = prompt(teamRegistry())
  assert.match(team, /^You coordinate this workspace and its coding team\./)
  assert.match(team, /\nYou run the coding team\. Implementation work belongs to the coders/)
  // The team guide names workflow_app_view only while the browser plugin gives it, in the section main reads before judging work.
  assert.doesNotMatch(team, /workflow_app_view/)
  assert.doesNotMatch(buildConfig(teamRegistry(), "/tmp/registry.json", "/tmp/project", {}, new Set(), {}, ["browser"]).agent.nurel.prompt, /in-engine view/)
  assert.match(teamGuide({ browser: true }).sections.checking, /the in-engine view \(workflow_app_view, not only renders\)/)
  assert.doesNotMatch(teamGuide({}).sections.checking, /workflow_app_view/)
})

// Main's prompt replaces the runtime's base prompt, whose working rules nothing else restores.
test("every main has the working rules and ends a finished task with what changed, what was verified and what was not", () => {
  const prompt = (registry, launch) => buildConfig(registry, "/tmp/registry.json", "/tmp/project", {}, new Set(), launch, []).agent.nurel.prompt
  for (const [registry, launch] of [[solo(), {}], [solo(), { headless: true }], [teamRegistry(), {}]]) {
    const text = prompt(registry, launch)
    for (const rule of ["Do not commit, push, reset or discard the user's changes unless they ask.", "Read a file before you edit it.", "run the project's tests, lint and typecheck where it has them",
      "Say plainly when something failed or was skipped", "\nChanged: ", "\nVerified: each check you ran, as command → result.", "\nNot verified or skipped: ", "\nNext: "])
      assert.ok(text.includes(rule), rule)
  }
  assert.match(prompt(teamRegistry(), {}), /Check each cited file:line before acting on a finding\./)
})

test("a headless run never asks and waits: main proceeds on stated assumptions, and the council and proposals stay out", () => {
  const prompt = (registry, launch) => buildConfig(registry, "/tmp/registry.json", "/tmp/project", {}, new Set(), launch, []).agent.nurel.prompt
  const interactive = prompt(withCouncil(solo()), {})
  // A plain request is simply done: nothing asks for a goal first.
  assert.doesNotMatch(interactive, /ask for it once and wait/)
  assert.match(interactive, /Ask the council \(workflow_council_ask\)/)
  assert.match(interactive, /propose it with workflow_goal_plan/)
  for (const registry of [withCouncil(solo()), teamRegistry()]) {
    const headless = prompt(registry, { headless: true })
    assert.doesNotMatch(headless, /\bask\b[^.]*\band wait\b/i)
    assert.match(headless, /Nobody can answer questions during this run: proceed on the stated task with reasonable assumptions, and list them in your final reply\./)
  }
  // A headless run ends with main's turn, and its coders with it: main waits for them instead of ending its turn.
  const team = prompt(teamRegistry(), { headless: true })
  assert.match(team, /call workflow_team_wait instead of ending your turn/)
  assert.doesNotMatch(team, /end your turn once tasks are started|when the user returns/)
  assert.doesNotMatch(prompt(teamRegistry(), {}), /workflow_team_wait/)
  // The team guide still names what only the user decides for the team (its settings, budgets above their ceiling).
  assert.doesNotMatch(prompt(withCouncil(solo()), { headless: true }), /ask the user|ask the council|the user (?:confirms|approves|accepts)|\/pause/i)
})

test("a call the user must allow is made, its permission prompt asking them: main never asks for a yes in text first, and still asks for what has no prompt", () => {
  for (const registry of [solo(), teamRegistry()]) {
    const prompt = buildConfig(registry, "/tmp/registry.json", "/tmp/project", {}, new Set(), {}, ["browser"]).agent.nurel.prompt
    assert.match(prompt, /A tool call that needs the user's approval \(reading or writing outside this project, git init\) shows them a permission prompt when you make it: make the call instead of asking for approval in text first/)
    assert.match(prompt, /when the browser here cannot start, the tool itself shows the user a permission prompt to install NurelCode's own, so call it without asking first/)
    // Credentials, spending and publishing have no prompt: main asks for those itself.
    assert.match(prompt, /Ask the user only for what needs their authority: credentials, spending, deleting or publishing anything outside this project/)
    assert.doesNotMatch(prompt, /NurelCode asks the user first|user's yes|on their yes|said yes|asking the user once/i)
  }
  // A headless run answers no prompt: the runtime rejects each ask, so the line stays out.
  assert.doesNotMatch(buildConfig(solo(), "/tmp/registry.json", "/tmp/project", {}, new Set(), { headless: true }, []).agent.nurel.prompt, /permission prompt/)
})

test("main's prompt is decided by the configuration alone, so a reload of the same launch keeps its cached prefix", () => {
  const build = () => buildConfig(withVisionHelper(withCouncil(teamRegistry())), "/tmp/registry.json", "/tmp/project", {}, new Set(), { headless: true }, PLUGINS)
  const config = build()
  assert.equal(build().agent.nurel.prompt, config.agent.nurel.prompt)
  // A reload rebuilds the configuration with the launch's own options (src/live-config-plugin.js).
  assert.deepEqual(config.plugin.find(([url]) => url.endsWith("/live-config-plugin.js"))[1].launch.headless, true)
})

test("main is offered only tools it can use here: the council's while a member can take part, transfers where a copy can go, team settings with coders", async (t) => {
  const tools = async (setup) => [...(await launched(t, setup)).offered].sort()
  const alone = await tools({ registry: solo })
  assert.deepEqual(alone, ["bash", "edit", "glob", "grep", "read", "todowrite", "webfetch", "workflow_agent_propose", "workflow_agents_status",
    "workflow_goal_plan", "workflow_goal_record", "workflow_goal_status", "workflow_image_check", "workflow_image_find", "workflow_image_view", "workflow_lesson_propose", "workflow_lessons",
    "workflow_plan_complete", "workflow_plan_revise", "workflow_plan_set", "workflow_plan_status", "write"])
  const council = ["workflow_council_ask", "workflow_council_post", "workflow_council_reply", "workflow_council_report", "workflow_council_result", "workflow_objection_resolve"]
  assert.deepEqual((await tools({ registry: () => withCouncil(solo()) })).filter((tool) => !alone.includes(tool)), council)
  assert.deepEqual((await tools({ registry: () => withCouncil(solo()), launch: { headless: true } })).filter((tool) => !alone.includes(tool)), [], "nothing wakes a headless main for a council's result")
  // A consultation held before the council lost its members stays readable, and its objections resolvable, as main's digest names them.
  const held = (directory) => mkdir(path.join(directory, ".nurel", "team", "council", "council-0123abcd"), { recursive: true })
  assert.deepEqual((await tools({ registry: solo, prepare: held })).filter((tool) => !alone.includes(tool)), ["workflow_council_result", "workflow_objection_resolve"])
  // Transfers go where the user's SSH config names a host (HOME is the project folder here), or where the project
  // uses them or bridges to a peer; a headless run, where nobody asks for a copy, only in such a project.
  const transfers = ["workflow_transfer", "workflow_transfer_status"]
  const ssh = (config) => async (directory) => {
    await mkdir(path.join(directory, ".ssh"))
    await writeFile(path.join(directory, ".ssh", "config"), config)
  }
  const host = ssh("Host *\n  ServerAliveInterval 30\nHost lab-gpu\n  HostName 192.0.2.10\n")
  assert.deepEqual((await tools({ registry: solo, prepare: host })).filter((tool) => !alone.includes(tool)), transfers)
  assert.deepEqual(await tools({ registry: solo, prepare: ssh("Host *\n  ServerAliveInterval 30\n") }), alone, "a pattern names no host to copy to")
  const quiet = await tools({ registry: solo, launch: { headless: true }, prepare: host })
  assert.deepEqual(quiet, alone)
  assert.deepEqual((await tools({ registry: solo, launch: { headless: true }, prepare: (directory) => mkdir(path.join(directory, ".nurel", "transfers"), { recursive: true }) })).filter((tool) => !quiet.includes(tool)), transfers)
  assert.deepEqual((await tools({ registry: solo, launch: { headless: true }, prepare: async (directory) => {
    await mkdir(path.join(directory, ".nurel"), { recursive: true })
    await writeFile(path.join(directory, ".nurel", "bridge.json"), JSON.stringify({ version: 1, enabled: false, exchange: path.join(directory, "exchange"), as: "alpha", peers: ["beta"] }))
  } })).filter((tool) => !quiet.includes(tool)), transfers)
  // With coders: team settings and the team guide; git init while the project has no commit for a task to branch
  // from; workflow_reward while the user rewards something.
  const team = await tools({ registry: teamRegistry })
  assert.deepEqual(["workflow_team_propose", "workflow_team_guide", "workflow_git_init", "workflow_reward"].filter((tool) => !team.includes(tool)), [])
  const inRepository = await tools({ registry: teamRegistry, prepare: committed })
  assert.deepEqual(team.filter((tool) => !inRepository.includes(tool)), ["workflow_git_init"])
  const unrewarded = await tools({ registry: () => updateTeam(teamRegistry(), { reward: ["none"] }) })
  assert.deepEqual(team.filter((tool) => !unrewarded.includes(tool)), ["workflow_reward"])
})

// The task tool refuses main a background agent (src/background.js): offered for those alone, it cost every
// request its description for nothing. A user's @agent mention, which tells main to call the task tool, gets a
// note pointing main to workflow_agent_start instead.
test("main is offered the task tool only for foreground agents, and a user's @mention of a background agent points main to workflow_agent_start", async (t) => {
  assert.equal(teamRegistry().specialists["code-review"].background, true, "the team's only agent runs in the background")
  const team = await launched(t, { registry: teamRegistry })
  const permission = team.config.agent.nurel.permission
  assert.deepEqual(permitted(["task"], permission), [], "the runtime does not offer main the task tool")
  assert.ok(!team.offered.has("task"))
  assert.doesNotMatch(team.config.agent.nurel.prompt, /the task tool/i)
  for (const name of ["team, headless", "background reviewer, no coder", "solo"]) assert.ok(!(await launched(t, CONFIGURATIONS[name])).offered.has("task"), name)
  const foreground = await launched(t, CONFIGURATIONS["foreground subagent, no coder"])
  assert.ok(foreground.offered.has("task"), "a foreground agent is handed work with the task tool")
  assert.equal(foreground.config.agent.nurel.permission.task["code-review"], "allow")
  // The mention reaches the launch's background plugin, whose note sends main to workflow_agent_start.
  const options = team.config.plugin.find(([url]) => url.endsWith("/background-plugin.js"))[1]
  const background = admissionFixture(backgroundTools({ client: { session: { messages: async () => ({ data: [] }) } }, directory: options.workspace }, options))
  const mention = { message: { role: "user", id: "msg_mention", sessionID: "ses_main", agent: "nurel" }, parts: [
    { type: "text", text: "@code-review check the login change" }, { type: "agent", name: "code-review" },
    { type: "text", synthetic: true, text: "Use the above message and context to generate a prompt and call the task tool with subagent: code-review" }] }
  await background.admit({ sessionID: "ses_main", messageID: "msg_mention", agent: "nurel" }, mention)
  assert.match(mention.parts.at(-1).text, /^\[NurelCode\] code-review runs in the background: start it with workflow_agent_start \(not the task tool\)/)
  assert.equal(mention.parts.at(-1).synthetic, true)
  // A main that also has a foreground agent may still call the task tool for the background one: it is refused with the pointer.
  await assert.rejects(background.before({ tool: "task", sessionID: "ses_main" }, { args: { subagent_type: "code-review" } }),
    { message: "Start code-review with workflow_agent_start so you stay responsive to the user; collect its findings with workflow_agent_result." })
})

// The challenge argument alone was about 260 tokens of every team request in projects that never use it.
test("workflow_task_start takes challenge only in a project that uses derivation challenges, and assets only with the 3D tools", async (t) => {
  const args = async (setup) => Object.keys((await launched(t, setup)).definitions.workflow_task_start.args)
  const plain = await args({ registry: teamRegistry })
  assert.deepEqual(["challenge", "assets"].filter((name) => plain.includes(name)), [])
  const challenged = await launched(t, { registry: teamRegistry, prepare: async (directory) => {
    await mkdir(path.join(directory, ".nurel"), { recursive: true })
    await writeFile(path.join(directory, ".nurel", "testing.json"), JSON.stringify({ challenges: {} }))
  } })
  assert.ok(Object.keys(challenged.definitions.workflow_task_start.args).includes("challenge"))
  assert.match(await challenged.definitions.workflow_team_guide.execute({ section: "tiers" }, MAIN), /add challenge in workflow_task_start/)
  assert.doesNotMatch(await (await launched(t, { registry: teamRegistry })).definitions.workflow_team_guide.execute({ section: "tiers" }, MAIN), /challenge/)
  assert.ok((await args({ registry: teamRegistry, plugins: ["blender"] })).includes("assets"))
})

// A chat agent without a prompt got the runtime's default one, which names the runtime (about 2.1k tokens).
test("a chat agent without a prompt of its own gets NurelCode's, with the working rules and main's notes left to main; one with a prompt keeps it", () => {
  const registry = teamRegistry()
  registry.specialists.chat = { kind: "agent", role: "primary", enabled: true, model: registry.main, description: "Quick questions" }
  registry.specialists.own = { kind: "agent", role: "primary", enabled: true, model: registry.main, description: "Own", prompt: "Answer in French." }
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp/project", {}, new Set(), {}, [])
  const prompt = config.agent.chat.prompt
  assert.match(prompt, /^You are chat, an assistant the user talks with directly in NurelCode \(Quick questions\)\./)
  assert.ok(prompt.includes("Read a file before you edit it.") && prompt.includes("\nVerified: each check you ran, as command → result."))
  assert.match(prompt, /are for main, the agent named nurel: mention what matters to the user, and leave running the coding team to main unless the user asks you\./)
  assert.doesNotMatch(prompt, /opencode/i)
  assert.equal(config.agent.own.prompt, "Answer in French.")
  const alone = solo()
  alone.specialists.chat = { kind: "agent", role: "primary", enabled: true, model: alone.main, description: "chat" }
  const quiet = buildConfig(alone, "/tmp/registry.json", "/tmp/project", {}, new Set(), {}, []).agent.chat.prompt
  assert.match(quiet, /^You are chat, an assistant the user talks with directly in NurelCode\. /)
  assert.doesNotMatch(quiet, /coding team|team wakes/)
})

test("a read-only agent without a prompt of its own is told what it can and cannot do, and replies with findings, what it checked and what it did not", () => {
  const registry = solo()
  registry.specialists.scout = { kind: "agent", enabled: true, background: true, model: registry.main, description: "Scout" }
  const config = buildConfig(registry, "/tmp/registry.json", "/tmp/project", {}, new Set(), {}, [])
  assert.deepEqual(Object.keys(config.agent.scout.permission), ["*", "read", "glob", "grep", "list"])
  const prompt = config.agent.scout.prompt
  assert.match(prompt, /You can read, search and list files in this workspace \(read, glob, grep, list\); you cannot edit files, run commands or reach the network/)
  assert.match(prompt, /\nFindings: one per line, most important first, as file:line, the problem, the fix; or none\.\nChecked: [^\n]+\nNot checked: /)
})

// The skill tool lists the skills an agent may load; with none, its description is all it adds.
test("main and the council are offered the skill tool only where there is a skill to load", async (t) => {
  const tools = async (setup) => (await launched(t, setup)).offered
  assert.ok(!(await tools({ registry: solo })).has("skill"))
  assert.ok((await tools({ registry: solo, prepare: (directory) => mkdir(path.join(directory, ".opencode", "skills", "deploy"), { recursive: true }) })).has("skill"), "a project's skill folder")
  const council = (await launched(t, { registry: () => withCouncil(solo()) })).config.agent.council.permission.skill
  assert.equal(council, "deny")
})

test("main reads the team guide's detailed sections on demand: its permission lets workflow_team_guide through, its prompt's index names each one, and each returns the guidance moved out of every request", async (t) => {
  const registry = teamRegistry()
  const { config, definitions } = await launched(t, { registry: teamRegistry, plugins: ["browser"] })
  const prompt = config.agent.nurel.prompt
  assert.deepEqual(permitted(["workflow_team_guide"], config.agent.nurel.permission), ["workflow_team_guide"])
  const read = (section) => definitions.workflow_team_guide.execute({ section }, MAIN)
  const sections = teamGuide({ browser: true, rewards: rewardsGuide(registry) }).sections
  for (const section of TEAM_GUIDE_SECTIONS) {
    assert.match(prompt, new RegExp(`[:,] ${section} \\(`), `the index names ${section}`)
    assert.equal(await read(section), sections[section])
  }
  for (const [section, moved] of [["tiers", "Match each task's thinking to the work with profile"], ["tiers", "The gate runs T0 lint and typecheck only"], ["checking", "the in-engine view (workflow_app_view, not only renders)"],
    ["checking", "Prefer those shots for a task's UI checks"], ["supervision", "listed with heldBy in workflow_task_status"], ["supervision", "change its budget with workflow_task_budget"],
    ["pause", "suggest /team pause"], ["rewards", rewardsGuide(registry)], ["mail", COORDINATOR_MAIL_GUIDE]]) {
    assert.ok((await read(section)).includes(moved), `${section} holds: ${moved}`)
    assert.ok(!prompt.includes(moved), `no request carries it: ${moved}`)
  }
  await assert.rejects(read("everything"), /There is no section everything: choose one of tiers, checking, supervision, pause, rewards, mail$/)
  // With rewards off its section says so, and the index leaves it out.
  const off = await launched(t, { registry: () => updateTeam(teamRegistry(), { reward: ["none"] }) })
  assert.doesNotMatch(off.config.agent.nurel.prompt, /rewards \(/)
  assert.match(await off.definitions.workflow_team_guide.execute({ section: "rewards" }, MAIN), /^Rewards are off/)
})

// Whether a model reads a section before it plans cannot be relied on, so planning is in every team request.
test("a team main plans with the guidance in its prompt, in the TUI and headless: the team guide has no planning section to read", async (t) => {
  for (const launch of [{}, { headless: true }]) {
    const { config, definitions } = await launched(t, { registry: teamRegistry, launch })
    const prompt = config.agent.nurel.prompt
    for (const planning of [
      "Handle questions and ideation directly when you can. Delegate only work the request needs.",
      "Read workflow_task_status for the request mode and remaining starts. Direct builds can open automatically. A goal the user sets or confirms follows goal rules.",
      "Start the independent tasks a request needs in the same turn within the limit so they run in parallel. An idle coder needs no work.",
      "Start with a small working baseline and a test of real behavior. For games, get one playable character moving on screen before expanding the roster",
      "Give both coders the same concrete example and expected result.",
      "give the owner a specific failing check before retrying.",
      "verify the example end to end on merged main with real components.",
      "When you have specified module interfaces and the limit allows",
      "they decide where work goes, not how much to start.",
      "resume work already started, and replace a task or start a planned task a merge unblocks when the same request still needs it and the limit allows.",
      "Never add work to occupy idle coders, and a routine merge needs no new task.",
      "At the limit, collect results and stop retries. Report what works, what remains and missing evidence. Only if required work is blocked, give the current refill option shown by workflow_task_status.",
      "Bundle several tiny edits",
      "placed says so",
    ])
      assert.ok(prompt.includes(planning), `${launch.headless ? "headless" : "TUI"} main's prompt holds: ${planning}`)
    for (const removed of ["Keep every coder busy", "Size the work so every coder has some", "keep the coders busy", "docs/research/**"])
      assert.ok(!prompt.includes(removed), `${launch.headless ? "headless" : "TUI"} main's prompt omits: ${removed}`)
    if (launch.headless) assert.match(prompt, /call workflow_team_wait instead of ending your turn[\s\S]*start planned work that was waiting, and wait again\. End your turn only once no task of yours that has started is still working/)
    assert.doesNotMatch(prompt, /\bplanning \(/, "the index names no planning section")
    assert.ok(!definitions.workflow_team_guide.args.section.options.includes("planning"), "workflow_team_guide does not offer planning")
    await assert.rejects(definitions.workflow_team_guide.execute({ section: "planning" }, MAIN), /There is no section planning/)
  }
})

// The coders' checkouts live inside the project, so a project's npm test also ran every coder's copy (live: 78 test files instead of 8).
test("a team main keeps the project's test runners, type checkers and linters out of .nurel, in the TUI and headless", () => {
  const prompt = (registry, launch) => buildConfig(registry, "/tmp/registry.json", "/tmp/project", {}, new Set(), launch, []).agent.nurel.prompt
  const rule = "Test runners, type checkers and linters that scan the whole project must exclude .nurel/, where the coders' checkouts live: set that once in the project's config and commit it on main."
  for (const launch of [{}, { headless: true }]) assert.ok(prompt(teamRegistry(), launch).includes(rule), `${launch.headless ? "headless" : "TUI"} team main's prompt holds the rule`)
  assert.ok(!prompt(solo(), {}).includes(rule), "a solo main has no coders' checkouts")
})

test("main's prompt stays the same bytes whatever the project holds: its repository, SSH hosts and the team guide change only the tools a launch offers", async (t) => {
  const plain = await launched(t, { registry: teamRegistry })
  const changed = await launched(t, { registry: teamRegistry, prepare: async (directory) => {
    await committed(directory)
    await mkdir(path.join(directory, ".ssh"))
    await writeFile(path.join(directory, ".ssh", "config"), "Host lab-gpu\n")
  } })
  const folder = (config) => config.plugin.find(([url]) => url.endsWith("/live-config-plugin.js"))[1].workspace
  assert.equal(changed.config.agent.nurel.prompt.replaceAll(folder(changed.config), "<project>"), plain.config.agent.nurel.prompt.replaceAll(folder(plain.config), "<project>"))
  assert.notDeepEqual([...changed.offered].sort(), [...plain.offered].sort())
  for (const section of TEAM_GUIDE_SECTIONS) assert.ok(!plain.config.agent.nurel.prompt.includes(await plain.definitions.workflow_team_guide.execute({ section }, MAIN)), section)
})

// A project with a first commit for its tasks to branch from.
async function committed(directory) {
  await runGit(directory, ["init", "-q"])
  await runGit(directory, ["-c", "user.name=Fixture", "-c", "user.email=fixture@invalid.example", "-c", "maintenance.auto=false", "commit", "-q", "--allow-empty", "-m", "initial"])
}

// A tool call as main's agent makes it.
const MAIN = { agent: "nurel", sessionID: "ses_main", messageID: "msg_main", callID: "call_main", abort: new AbortController().signal, metadata() {}, ask: async () => {} }

// The configuration a launch builds for `setup`, in a folder of its own that is also its HOME (no SSH
// config of this machine's decides what is offered), and the tools main is offered there: the
// runtime's own (task while main may start a subagent), the MCP server's while it is enabled, and
// those NurelCode's plugins register in main's Instance, as each plugin module gives them (definitions).
async function launched(t, setup) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-main-prompt-")))
  removeLast(t, directory)
  await setup.prepare?.(directory)
  const registry = setup.registry()
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const config = buildConfig(registry, filename, directory, { HOME: directory }, new Set(), setup.launch ?? {}, setup.plugins ?? [])
  const runtime = permitted([...runtimeTools(resolveModel(registry, registry.main).model.id), "task"], config.agent.nurel.permission)
  const mcp = config.mcp.workflow.enabled ? mcpTools(registry).map((tool) => `workflow_${tool.name}`) : []
  const definitions = await pluginDefinitions(t, config, directory)
  return { config, definitions, offered: new Set([...runtime, ...mcp, ...Object.keys(definitions)]) }
}
