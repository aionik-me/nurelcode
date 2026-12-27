import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { buildConfig } from "../src/config.js"
import { tools } from "../src/mcp.js"
import { resolveModel, saveRegistry } from "../src/registry.js"
import { RUNTIME_SKILL, runtimeTools, SUBAGENT_TOOL } from "../src/engine/index.js"
import { writerConfig, writerPermissions, writerSystem, WRITER } from "../src/team-writer.js"
import { reviewerConfig, reviewerSystem } from "../src/team-review-config.js"
import { COLD_PERMISSION } from "../src/council-engine.js"
import { agreesWithCapture, modelVisible, normalized, permitted, pluginDefinitions, pluginTools, skillListed, snapshotDiff, soloRegistry, withCouncil } from "./fixtures/model-visible.js"
import { RUNTIME_PROMPT } from "./fixtures/wire-capture.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { tunedLaunch } from "./fixtures/tuning-overlay.js"
import { freezeTask } from "../src/team-config.js"
import { resolveTesting } from "../src/test-tiers.js"
import { frozenTuning, tunedSkills } from "../src/tuning.js"
import { team } from "./fixtures/team-mail.js"
import { reviewTask } from "./fixtures/review-task.js"
import { runGit } from "../src/team-worktree.js"
import { removeLast } from "./fixtures/remove-last.js"

// Golden snapshots of what each role's model sees from NurelCode: its system prompt and the tools its
// requests carry, with every NurelCode tool's description and parameters. Any change to them shows
// here as a diff, because it changes what the model reads and starts a new cached prefix on its
// server. When a change is meant, regenerate them with UPDATE_GOLDENS=1 and review the diff.
const GOLDENS = new URL("./fixtures/model-visible/", import.meta.url)
const UPDATE = process.env.UPDATE_GOLDENS === "1"

// Each role's size ceiling in tokens (characters / 4, system prompt and NurelCode's tool text), a
// little above its measured size: growth past it is a decision, made by raising the number here.
const BUDGETS = {
  // The team guide's detailed sections are read on demand (src/team-guide.js), tool descriptions state
  // their call contract with the limits kept in their schemas, and main is offered only tools it can use.
  // Team main's planning guidance stays in its prompt: a model may plan without reading a section. Main is
  // offered the task tool only for a foreground agent (a background one's @mention gets a note instead), and
  // the skill tool only with a skill to load. workflow_goal_plan says a first goal applies at once, provisional.
  // workflow_image_check, for main, coders and reviewers (about 190 tokens with its schema), and one
  // clause on it in DELIVERY_CHECK and the reviewer's prompt.
  // Main's working rules and its finished-task report, which the runtime's base prompt it replaces carried (about 130 tokens),
  // and short section headings; main's sections and the team guide's core say each rule once.
  "main-solo": 4830,
  "main-solo-headless": 4540,
  // continue_from also names a merged task whose declared gaps NurelCode keeps as its follow-up.
  // The project setting testing.motion names the motion spec (design/motion-evidence.md §13).
  // workflow_asset_plan (about 250 tokens with its schema), workflow_task_start assets and one core
  // sentence on planning assets first (src/assets.js; design/asset-council/FINAL.md §8 measures it),
  // and workflow_asset_find (src/asset-find.js), about 160 tokens with its schema, registered at launch.
  // workflow_task_start's optional challenge argument (about 260 tokens, design/differential-council/FINAL.md)
  // only in a project whose testing settings name challenges, and its assets argument only with Blender;
  // workflow_task_tier's challenge_waive and the testing.challenges project setting.
  // workflow_task_paths (about 180 tokens with its schema and two guide clauses), so main adds a file
  // a coder needs to its task's paths instead of cancelling the task and starting it again.
  // Per-request task-start limit guidance in team-guide.js (about 120 tokens for main-team / 150 for headless).
  "main-team": 11220,
  "main-team-headless": 11100,
  // workflow_review_request takes a partial submission's shipped and gaps by item ID
  // (src/team-submission.js), and one clause says to submit as items go green.
  // workflow_asset_find and workflow_asset_use (src/asset-use.js), about 375 tokens with their schemas.
  // A coder's task carries the project's test tiers, as a started task's does (about 150 tokens).
  coder: 3600,
  // workflow_review_view takes a motion scenario and expectations (design/motion-evidence.md §14).
  // workflow_review_verdict takes structured issues by severity, and approval means none is blocking (about 160 tokens).
  reviewer: 3600,
  "council-member": 860,
  // With Godot and Blender ready: one line says what NurelCode provides that members cannot run.
  "council-member-plugins": 920,
  // A tuning overlay's always-on text is capped per role (src/tuning.js TUNING_LIMITS): main 1500
  // characters and the coder 1000, skills' descriptions on top for main.
  "main-solo-tuned": 4960,
  "coder-tuned": 3680,
  // Blender and Godot ready, in a project with no 3D or Godot files yet: main and coders carry their tools
  // all the same (about 2.1k tokens for main, 2.9k for a coder), so a request for them works from the first
  // turn instead of sending the model to search the disk for the programs.
  // +60 tokens for workflow_asset_find none_fit argument and find-before-build core rule in team-guide.js.
  "main-team-plugins": 13630,
  "coder-plugins": 6250,
  // In a 3D and Godot project the coder has both, each with its whole manual (about 2.6k tokens), and its
  // testing guidance names the full suite the gate detected: nurelcode godot test.
  "coder-3d": 6350,
}

const ROLES = {
  "main-solo": (t) => main(t, "main, solo", soloRegistry()),
  "main-solo-headless": (t) => main(t, "main, solo, headless", soloRegistry(), { headless: true }),
  // A team works in a repository with a commit for its tasks to branch from.
  "main-team": (t) => main(t, "main, team", teamRegistry(), {}, { committed: true }),
  "main-team-headless": (t) => main(t, "main, team, headless", teamRegistry(), { headless: true }, { committed: true }),
  // The same main with the sample overlay nurelcode tune adopted for its model: its guidance and the
  // tool guidance close its prompt, and the runtime lists the overlay's skill.
  "main-solo-tuned": async (t) => {
    const directory = await workspace(t)
    const registry = soloRegistry()
    const overlays = await tunedLaunch(path.join(directory, "registry.json"), registry)
    const config = await launch(directory, registry, {}, overlays)
    return visible(t, { title: "main, solo, tuned", registry, config, directory, agent: config.agent.nurel,
      model: resolveModel(registry, registry.main).model.id, folder: directory, skills: tunedSkills(Object.values(overlays)[0]) })
  },
  // A coder on that model: its frozen task carries the overlay's coder guidance and tool guidance.
  "coder-tuned": async (t) => {
    const setup = await team(t)
    const registry = teamRegistry()
    const overlays = await tunedLaunch(path.join(setup.workspace, "registry.json"), registry)
    const config = await launch(setup.workspace, registry, {}, overlays)
    const task = { ...setup.task, snapshot: freezeTask(registry, "glm-coder", { testing: await projectTesting(setup.workspace, registry), tuning: frozenTuning(Object.values(overlays)[0], "coder") }) }
    return visible(t, { title: "coder (team writer), tuned", registry, config, directory: setup.task.worktree, agent: writerConfig(task, setup.workspace, {}, { system: writerSystem(task) }).agent[WRITER],
      session: writerPermissions(task), model: task.snapshot.model.upstreamID, folder: setup.workspace })
  },
  // Its task frozen as workflow_task_start freezes one, with the project's test settings.
  coder: async (t) => {
    const setup = await team(t)
    const registry = teamRegistry()
    const config = await launch(setup.workspace, registry)
    const task = { ...setup.task, snapshot: freezeTask(registry, "glm-coder", { testing: await projectTesting(setup.workspace, registry) }) }
    return visible(t, { title: "coder (team writer)", registry, config, directory: setup.task.worktree, agent: writerConfig(task, setup.workspace, {}, { system: writerSystem(task) }).agent[WRITER],
      session: writerPermissions(task), model: task.snapshot.model.upstreamID, folder: setup.workspace })
  },
  reviewer: async (t) => {
    const setup = await reviewTask(t)
    const config = await launch(setup.workspace, setup.registry)
    return visible(t, { title: "reviewer (team review)", registry: setup.registry, config, directory: setup.review.directory, agent: reviewerConfig(setup.review, setup.workspace, {}, reviewerSystem(setup.review)).agent[setup.review.reviewer.agent],
      model: setup.review.reviewer.snapshot.model.upstreamID, folder: setup.workspace })
  },
  // A member that starts cold runs as the council agent in main's Instance; a forked one runs as main.
  "council-member": async (t) => {
    const directory = await workspace(t)
    const registry = withCouncil(soloRegistry())
    const config = await launch(directory, registry)
    return visible(t, { title: "council member (cold start)", registry, config, directory, agent: config.agent.council, session: COLD_PERMISSION, model: resolveModel(registry, registry.council.members.second.model).model.id, folder: directory })
  },
  // In a project that shows 3D and Godot work.
  "council-member-plugins": async (t) => {
    const directory = await workspace(t)
    await gameProject(directory)
    const registry = withCouncil(soloRegistry())
    const config = await launch(directory, registry, {}, {}, ["blender", "godot"])
    return visible(t, { title: "council member (cold start), Godot and Blender ready", registry, config, directory, agent: config.agent.council, session: COLD_PERMISSION, model: resolveModel(registry, registry.council.members.second.model).model.id, folder: directory })
  },
  // Blender and Godot set up on this machine, in a project with no 3D or Godot files yet: main and
  // coders carry their tools all the same, so a request for them works from the first turn.
  "main-team-plugins": (t) => main(t, "main, team, Blender and Godot ready, web project", teamRegistry(), {}, { committed: true, plugins: ["blender", "godot"] }),
  "coder-plugins": async (t) => {
    const setup = await team(t)
    const registry = teamRegistry()
    const config = await launch(setup.workspace, registry, {}, {}, ["blender", "godot"])
    const task = { ...setup.task, snapshot: freezeTask(registry, "glm-coder", { testing: await projectTesting(setup.workspace, registry) }) }
    return visible(t, { title: "coder (team writer), Blender and Godot ready, web project", registry, config, directory: setup.task.worktree,
      agent: writerConfig(task, setup.workspace, {}, { system: writerSystem(task) }).agent[WRITER], session: writerPermissions(task), model: task.snapshot.model.upstreamID, folder: setup.workspace })
  },
  // The same in a project that shows 3D and Godot work: the coder has both, each with its whole manual.
  "coder-3d": async (t) => {
    const setup = await team(t)
    await gameProject(setup.workspace)
    const registry = teamRegistry()
    const config = await launch(setup.workspace, registry, {}, {}, ["blender", "godot"])
    const task = { ...setup.task, snapshot: freezeTask(registry, "glm-coder", { testing: await projectTesting(setup.workspace, registry) }) }
    return visible(t, { title: "coder (team writer), Blender and Godot ready, 3D and Godot project", registry, config, directory: setup.task.worktree,
      agent: writerConfig(task, setup.workspace, {}, { system: writerSystem(task) }).agent[WRITER], session: writerPermissions(task), model: task.snapshot.model.upstreamID, folder: setup.workspace })
  },
}

// The roles whose requests test/model-visible-runtime.test.js captures from the pinned runtime: each
// golden must be what the runtime sends.
const CAPTURED = ["main-team", "coder", "reviewer", "council-member", "main-team-plugins", "coder-plugins"]

for (const [role, build] of Object.entries(ROLES)) {
  test(`what ${role}'s model sees matches its golden snapshot${CAPTURED.includes(role) ? ", which is what the runtime sends it," : ""} and stays within its token budget`, async (t) => {
    const snapshot = await build(t)
    const golden = new URL(`${role}.md`, GOLDENS)
    if (UPDATE) await writeFile(golden, snapshot.text)
    const expected = await readFile(golden, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error })
    assert.ok(snapshot.text === expected, `${role}'s model-visible prompt or tools changed (- golden, + now):\n${snapshotDiff(expected, snapshot.text)}\n\n`
      + `If the change is meant, regenerate the goldens with UPDATE_GOLDENS=1 node test/run.js test/model-visible.test.js and commit them.`)
    assert.ok(snapshot.tokens <= BUDGETS[role], `${role} is ${snapshot.tokens} tokens (characters / 4), over its budget of ${BUDGETS[role]}: shorten it, or raise its budget in test/model-visible.test.js`)
    if (CAPTURED.includes(role)) agreesWithCapture(snapshot.parts, JSON.parse(await readFile(new URL(`wire/${role}.json`, GOLDENS), "utf8")))
  })
}

// A cold council member was offered the goal, plan and agent status tools, and every call came back
// "Only the nurel coordinator or a chat agent can …": tools it could not use, in every request.
test("a cold council member is offered no NurelCode tool that refuses its agent", async (t) => {
  const directory = await workspace(t)
  const registry = withCouncil(soloRegistry())
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  // With the browser plugin: the completion check asks members to look at the app.
  const config = await buildConfig(registry, filename, directory, {}, new Set(), {}, ["browser"])
  const definitions = await pluginDefinitions(t, config, directory)
  const offered = permitted(Object.keys(definitions), config.permission, config.agent.council.permission, COLD_PERMISSION)
  const context = { agent: "council", sessionID: "ses_member", messageID: "msg_member", callID: "call_member", abort: new AbortController().signal, metadata() {}, ask: async () => {} }
  const refused = (await Promise.all(offered.map(async (name) => [name, await Promise.resolve().then(() => definitions[name].execute({}, context)).then(() => "", (error) => String(error.message))])))
    .filter(([, message]) => /coordinator or a chat agent can/.test(message))
  assert.ok(offered.includes("workflow_council_post") && offered.includes("workflow_app_view"), "the member still has its board and its look at the app")
  assert.deepEqual(refused, [])
})

// A cold member's session once began with an allow-all rule, which the runtime applies after the
// agent's: every tool main had reached each member request (about 10k tokens), the goldens blind to it.
test("a cold council member's session leaves it exactly the tools its agent allows", async (t) => {
  const directory = await workspace(t)
  const registry = withCouncil(soloRegistry())
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  const config = await buildConfig(registry, filename, directory, {}, new Set(), {}, ["browser", "blender", "godot"])
  const names = [...runtimeTools(resolveModel(registry, registry.council.members.second.model).model.id), SUBAGENT_TOOL, ...Object.keys(await pluginDefinitions(t, config, directory))]
  assert.deepEqual(permitted(names, config.permission, config.agent.council.permission, COLD_PERMISSION), permitted(names, config.permission, config.agent.council.permission))
})

// The runtime's built-in skill configures the runtime itself: listed, it named the runtime and its
// configuration files in main's and the council's prompts, beside a skill tool for it.
test("no NurelCode agent is listed the runtime's built-in skill", async (t) => {
  const directory = await workspace(t)
  const registry = withCouncil(teamRegistry())
  registry.specialists.chat = { kind: "agent", role: "primary", enabled: true, model: registry.main, description: "Chat" }
  const config = await launch(directory, registry)
  const agents = Object.entries(config.agent).filter(([, agent]) => !agent.disable)
  assert.ok(agents.some(([name]) => name === "chat") && agents.some(([name]) => name === "council"))
  assert.deepEqual(agents.filter(([, agent]) => skillListed(RUNTIME_SKILL, config.permission, agent.permission)).map(([name]) => name), [])
})

test("the snapshot diff names the changed sentence of a long line and keeps the rest out", () => {
  const before = `# main\n\n${Array.from({ length: 40 }, (_, index) => `Sentence ${index} stays.`).join(" ")}\nTail.`
  const diff = snapshotDiff(before, before.replace("Sentence 20 stays.", "Sentence 20 changed."))
  assert.match(diff, /^- Sentence 20 stays\.$/m)
  assert.match(diff, /^\+ Sentence 20 changed\.$/m)
  assert.doesNotMatch(diff, /Sentence (?:5|35) stays/)
  assert.equal(snapshotDiff(before, before), "  …")
})

test("a snapshot names no run's folder, id or date", () => {
  const text = normalized("/tmp/x/a/.nurel/worktrees/task-0123456789abcdef0123456789abcdef review-0123456789abcdef0123456789abcdef 0123456789abcdef0123456789abcdef01234567 on 2026-10-23T08:01:02Z", ["/tmp/x/a", "/tmp/x"])
  assert.equal(text, "<tmp>/.nurel/worktrees/<task-id> <review-id> <git-id> on <date>")
})

async function workspace(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-model-visible-")))
  removeLast(t, directory)
  return directory
}

// HOME is the workspace, so no SSH config names a host there: a snapshot never depends on this machine's.
// plugins: the NurelCode plugins ready on this machine, each offered in every project.
async function launch(directory, registry, options = {}, tuning = {}, plugins = []) {
  const filename = path.join(directory, "registry.json")
  await saveRegistry(filename, registry)
  return buildConfig(registry, filename, directory, { HOME: directory }, new Set(), options, plugins, tuning)
}

// A project that shows 3D and Godot work: a model file and a Godot project.
async function gameProject(directory) {
  await writeFile(path.join(directory, "project.godot"), "config_version=5\n")
  await writeFile(path.join(directory, "ship.glb"), "glTF")
}

// The project's test settings, as a task started there freezes them (src/team-broker.js).
async function projectTesting(workspace, registry) {
  return (await resolveTesting(workspace, { registryTest: registry.team?.test ?? null, registrySetup: registry.team?.worktreeSetup ?? null })).settings
}

async function main(t, title, registry, options, { committed = false, plugins = [] } = {}) {
  const directory = await workspace(t)
  if (committed) for (const args of [["init", "-q"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@invalid.example", "-c", "maintenance.auto=false", "commit", "-q", "--allow-empty", "-m", "initial"]])
    await runGit(directory, args)
  const config = await launch(directory, registry, options, {}, plugins)
  return visible(t, { title, registry, config, directory, agent: config.agent.nurel, model: resolveModel(registry, registry.main).model.id, folder: directory })
}

// The role's snapshot. Its system prompt as the runtime composes it: its agent's prompt, or without one
// the runtime's own default prompt, then the system its turns send of their own (turn). The runtime's
// own tools for its model and the task tool, the MCP server's while it is enabled, and the tools
// NurelCode's plugins register in its Instance, as far as the runtime's rules let them through: the
// configuration's permission, the agent's, then the rules its session was created with (session). The
// skills the runtime lists to it: its own built-in skill and the tuning overlay's (skills), as far as
// the agent's rules let each through. parts: the same, for agreesWithCapture.
async function visible(t, { title, registry, config, directory, agent, turn, session = [], model, folder, skills = [] }) {
  const folders = [folder, await realpath(folder)]
  const offered = { ...config.mcp.workflow.enabled ? Object.fromEntries(tools(registry).map((tool) => [`workflow_${tool.name}`, { description: tool.description, parameters: tool.inputSchema }])) : {},
    ...await pluginTools(t, config, directory) }
  const runtime = permitted([...runtimeTools(model), SUBAGENT_TOOL], config.permission, agent.permission, session)
  const nurel = new Set(permitted(Object.keys(offered), config.permission, agent.permission, session))
  const builtIn = { name: RUNTIME_SKILL, description: "(the runtime's own skill, for configuring the runtime)" }
  const parts = { system: normalized([agent.prompt ?? RUNTIME_PROMPT.marker, turn].filter(Boolean).join("\n"), folders), runtime,
    skills: [builtIn, ...skills].filter((skill) => skillListed(skill.name, config.permission, agent.permission)),
    tools: Object.fromEntries(Object.entries(offered).filter(([name]) => nurel.has(name)).map(([name, tool]) => [name, { ...tool, description: normalized(tool.description, folders) }])) }
  return { ...modelVisible({ title, ...parts }), parts }
}
