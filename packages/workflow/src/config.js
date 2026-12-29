import path from "node:path"
import { existsSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { creativeModel, resolveModel, resolveSpecialist, validateRegistry, modelCost, modelOptions, routingOptions, physicalKey, isOpenRouterGateway, goodFor, DEFAULT_AGENT_STEPS, NO_MAIN } from "./registry.js"
import { effortProfile } from "./effort-policy.js"
import { compactionContext, compactionInput, compactionTrigger, outputLimit, turnCompactionPoint } from "./compaction.js"
import { contextStrategy } from "./context-strategy.js"
import { KEEP_REASONING, gatewayThinkingPolicy, selfHosted, templateReasoning, thinkingWatch } from "./generation.js"
import { TEAM_DEFAULTS, agentRole, freezeReviewer, laneProblem, mainReserve, renderTeam, teamPolicy, teamRoster } from "./team-config.js"
import { teamGuide } from "./team-guide.js"
import { rewardsGuide } from "./team-standing.js"
import { councilMembers, councilSettings, renderCouncil } from "./council-config.js"
import { RULES } from "./council-brief.js"
import { COUNCIL_TOOLS } from "./council-hooks.js"
import { CAPABILITIES, RUNTIME_SKILL, SKILL_FOLDERS, SKILL_TOOL, SUBAGENT_TOOL, attachmentConfig, providerTimeouts, runtimeFolders, runtimeTools } from "./engine/index.js"
import { outputBudget, outputBudgets, outputCap, outputRole, thinks } from "./output-budget.js"
import { workflowRoster } from "./status.js"
import { installAccess, pluginCapabilities, pluginGuidance } from "./plugins/catalog.js"
import { visionBacking } from "./vision.js"
import { imageSettings } from "./image-library.js"
import { capabilityCard } from "./task-profiles.js"
import { TUNED_SKILLS, roleTuning, tunedDefaults, tunedSkills } from "./tuning.js"
import { modelIdentity } from "./model-identity.js"
import { providerBounds } from "./reply-bounds.js"
import { keyReady } from "./keys.js"
import { listed } from "./launch-choice.js"
import { APPROACH } from "./approach-loop.js"
import { MACHINE_COMMANDS, promptless } from "./permissions.js"

// Emit the V1 schema used by this checkout's default opencode CLI, not the
// incompatible provider/settings schema from the newer hosted V2 docs.
// The runtime expands {env:NAME} only while it reads config text. Providers a plugin's config
// hook adds afterwards (frozen coder and reviewer instances) need the key itself, kept in memory
// only; left as the placeholder, a keyed server answers 401 Invalid API Key.
export function withKeys(providers, env = process.env) {
  return Object.fromEntries(Object.entries(providers).map(([id, provider]) => {
    const name = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(provider.options?.apiKey ?? "")?.[1]
    return [id, name ? { ...provider, options: { ...provider.options, apiKey: env[name] ?? "" } } : provider]
  }))
}

// The NurelCode plugins whose tools src/media-plugin.js gives main.
const MEDIA = ["image", "video", "video-edit", "mesh", "ffmpeg"]


// Main's and the coders' check before non-trivial work: weigh approaches by how sure each is to work,
// and leave one that keeps failing the same way, at the count src/approach-loop.js advises at.
export const APPROACH_CHECK = `Prefer a proven method you can check directly. Build the hardest part early. For visual work, render the focal detail at its intended scale before repeating it. For local-only assets, use original or supplied materials, including fonts. Switch after ${APPROACH.failures} identical failures.`

// Main's and the coders' check before they deliver: the tools to run and compare a deliverable exist,
// but nothing else makes an agent use them before it reports (puzzle audit, 2026-10-29: a
// placeholder array that crashed, a decoder whose polarity failed an honest transcript). Visual work
// goes to workflow_image_check, whose checker never saw the plan: a model judging its own renders
// called roundels standing through the wings "working perfectly".
export const DELIVERY_CHECK = "Before you report work as done, run it on a real case (its test, the command, the page) and check the result against the task's words: names, units, order, direction. Check visual work with workflow_image_check. Never deliver a placeholder or stub as finished work."

// The rules a coding agent's base prompt gives, which main's own prompt replaces.
const WORKING_RULES = ["- Do not commit, push, reset or discard the user's changes unless they ask.", "- Follow the project's conventions: its instructions file, code style and layout.",
  "- Read a file before you edit it.", "- After changes, run the project's tests, lint and typecheck where it has them.", "- Say plainly when something failed or was skipped; never report unchecked work as done."].join("\n")

// How main ends a finished task, so the user sees what was checked apart from what was only done.
const REPORT_SHAPE = ["Keep replies concise. When the requested work is finished, end with this report and stop:", "Changed: the files and what changed in each.", "Verified: each check you ran, as command → result.",
  "Not verified or skipped: what you could not check, and why.", "Next: what remains, or none."].join("\n")

// A read-only agent's prompt when the user gave it none: what it can and cannot do (its permission
// below), and a reply main can act on.
const READ_ONLY_PROMPT = ["You are a read-only agent working for NurelCode's main agent. You can read, search and list files in this workspace (read, glob, grep, list); you cannot edit files, run commands or reach the network, so say what you could not check instead of guessing.",
  "Inspect the supplied context, and read each file before you cite it. Reply in this form:", "Findings: one per line, most important first, as file:line, the problem, the fix; or none.",
  "Checked: what you read or searched.", "Not checked: what you could not verify, and why."].join("\n")

// The runtime's own rule for reading environment files, which every agent starts from: it asks
// before reading one.
const RUNTIME_READ = { "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" }

// launch: what this launch changed from the registry as saved, which a reload repeats (see
// src/live-config-plugin.js): agent, the --agent it selected; fallback { saved, used }, the main it
// ran instead of an unusable saved one; node, the Node.js that runs NurelCode's MCP server (a
// reload builds the configuration inside the runtime, whose own executable is not Node.js);
// allowAll, main without permission prompts (nurelcode --allow-all, src/allow-all.js); skip, the
// project's saved choice to run main and the chat agents without them (src/permissions.js); headless, a
// run nobody answers (the runtime's run subcommand), so main's prompt never asks and waits and the
// runtime answers no permission ask; terminal, a launch of NurelCode's terminal UI (not a runtime
// subcommand such as run or serve), where every model choice goes through NurelCode, so main's and
// the chat agents' turns run on their models as saved (src/live-config-plugin.js).
// learned, the team's record by model for main's capability card (src/team-outcomes.js launchRecord),
// read once at launch so the prompt stays the same for the session.
// plugins: the NurelCode plugins ready now (src/plugins/catalog.js readyPlugins), read again for each
// launch and reload. Every ready plugin gives agents its tools and main its guidance, whatever the
// project holds so far: a user who asks for Blender or Godot in an empty folder gets their tools on the
// first turn. (Offering them only once the project showed 3D or Godot files left main told the
// programs were set up with no tool to run them, so it searched the disk and tried to install them.)
// tuning: the overlays nurelcode tune adopted, by model (src/tuning.js loadTuning), read again for
// each launch and reload like plugins, so a model's prompt changes only between sessions: main's
// role guidance, tool guidance and skills, a reviewer agent's guidance and main's default effort.
export function buildConfig(saved, filename, workspace, env = process.env, discovered = new Set(), launch = {}, plugins = [], tuning = {}) {
  validateRegistry(saved)
  if (saved.main === null) throw new Error(NO_MAIN)
  // An agent whose server's key this machine lacks sits out, built as disabled (keyNotes says why), and
  // the reload that follows its key's save (src/live-config-plugin.js) brings it in. Main is built as
  // it is: the session starts, and offers set key.
  const keyless = keylessAgents(saved, env)
  const registry = keyless.length ? { ...saved, ...keyless.includes(saved.defaultAgent) ? { defaultAgent: "nurel" } : {},
    specialists: Object.fromEntries(Object.entries(saved.specialists).map(([id, item]) => [id, keyless.includes(id) ? { ...item, enabled: false } : item])) } : saved
  const main = resolveModel(registry, registry.main)
  if (!main.model.tools || main.provider.kind === "openai-images")
    throw new Error("The main model must support chat and tool calling")
  const active = Object.entries(registry.specialists).filter(([, item]) => item.enabled)
  // Coders are never read-only background reviewers, although slots configure marks
  // every agent it configures background: true.
  const reviewers = active.filter(([, item]) => item.background && agentRole(item) !== "coder")
  // Team runtime pieces load only with an enabled coder; reviewer-only setups are unchanged.
  const coders = active.some(([, item]) => item.kind === "agent" && agentRole(item) === "coder")
  const selections = [main, ...active.map(([id]) => resolveSpecialist(registry, id))]
  // Models offered for switching are configured like the active ones (context, output,
  // slot, generation, effort), so main and a message can switch to one without restarting the harness.
  const offered = offeredModels(registry).filter((selected) => keyReady(selected.provider, env))
  const native = [...selections.filter((item) => !item.specialist || item.specialist.kind === "agent"), ...offered]
  // Switching a coordinator never consumes a worker's dedicated slot or an unpinned
  // worker server. Aliases of the coordinator's own slot are safe to switch between.
  // Chat agents (role primary) talk in the coordinator's session, so their models are
  // coordinator lanes too, under the same rule.
  // A reviewer without a lane of its own is left out of the team (launch warns), so it does not
  // occupy one here either.
  const misplaced = new Set(coders ? active.filter(([name, item]) => agentRole(item) === "reviewer" && laneProblem(registry, name)).map(([, item]) => item) : [])
  // Agents that review coding tasks, as the team runs them (a misplaced reviewer is left out);
  // project-check reviews milestones instead.
  const taskReviewers = active.filter(([id, item]) => item.kind === "agent" && agentRole(item) === "reviewer" && id !== "project-check" && !misplaced.has(item)).map(([id]) => id)
  const workers = native.filter((selected) => selected.specialist?.kind === "agent" && agentRole(selected.specialist) !== "primary" && !misplaced.has(selected.specialist))
  const chat = native.filter((selected) => selected.specialist && agentRole(selected.specialist) === "primary")
  const reference = (selected) => `${selected.providerID}/${selected.alias}`
  // Enabled council members' models are configured like offered ones, so a consultation can
  // prompt them. A member whose key is unset or whose model has no upstream id sits out (launch
  // warns) and never fails launch; members are neither coordinator lanes nor workers.
  const members = councilMembers(registry).filter((member) => member.enabled).map((member) => resolveModel(registry, member.model, false))
    .filter((selected) => selected.model.id && keyReady(selected.provider, env))
  const configured = [...native, ...new Map(members.filter((selected) => !native.some((item) => reference(item) === reference(selected)))
    .map((selected) => [reference(selected), selected])).values()]
  const coordinatorLanes = [main, ...[...new Map([...offered, ...chat].filter((selected) => reference(selected) !== reference(main))
    .map((selected) => [reference(selected), selected])).values()].filter((selected) => workers.every((worker) =>
    isOpenRouterGateway(worker.provider, worker.model) && isOpenRouterGateway(selected.provider, selected.model)
      || physicalKey(worker.provider.baseURL) !== physicalKey(selected.provider.baseURL)
      || worker.model.slot !== undefined && selected.model.slot !== undefined && worker.model.slot !== selected.model.slot))]
  // What reads images (the vision plugin's backing): the vision helper the user added, which main asks
  // when its own model takes no images, else main's own model while it reads images.
  const backing = visionBacking(registry)
  const vision = backing?.specialist
  // Models the user tagged with what they are good for (nurelcode model strengths), among those
  // main can hand work to or ask.
  const tagged = [...active.filter(([, item]) => item.kind === "agent").map(([, item]) => item.model), ...councilMembers(registry).filter((member) => member.enabled).map((member) => member.model)]
    .some((model) => goodFor(resolveModel(registry, model, false)))
  const ollama = native.some((selected) => selected.provider.kind === "ollama")
  // Agents main may hand work to: its task permission allows them, so the runtime offers it the task
  // tool. It starts background ones with workflow_agent_start instead: src/background.js refuses main
  // a task for one and points it there.
  const delegates = active.filter(([, item]) => item.kind === "agent" && !["coder", "primary"].includes(agentRole(item)))
  const foreground = delegates.filter(([, item]) => !item.background).map(([id]) => id)
  // Text and vision helpers: tools of NurelCode's MCP server (workflow_specialist_<id>). An image
  // helper backs workflow_image (src/media-plugin.js) instead.
  const helpers = active.filter(([, item]) => !["agent", "image"].includes(item.kind))
  // Main's prompt names only the tools and agents this configuration gives it. It offers the council
  // only while a member can take part, and never in a headless run, where nothing wakes main once its
  // turn ends. asks: main hands work to or asks someone (a coder, an agent or a helper).
  const council = members.length > 0 && !launch.headless
  const clock = launch.headless && launch.runWindow ? { runWindow: launch.runWindow } : {}
  const asks = coders || delegates.length > 0 || helpers.length > 0
  const solo = main.provider.kind === "ollama" && !active.length && launch.headless
  const overlay = (selected) => tuning[modelIdentity(selected.provider, selected.model)]
  // The skills an agent may load: never the runtime's built-in one (RUNTIME_SKILL), and main's tuned
  // skills only for main: the other agents that load skills (chat agents, cold council members) leave
  // them out, since they were written for main's model.
  const skills = tunedSkills(overlay(main))
  // The skill tool is offered only where there is a skill to load: with none its description is all it
  // adds to every request. folderSkills: a skill folder the runtime may read exists (skillFolders).
  const folderSkills = skillFolders(workspace, env).some((folder) => existsSync(folder))
  const otherSkills = folderSkills ? { "*": "allow", [RUNTIME_SKILL]: "deny", ...skills.length ? { [TUNED_SKILLS]: "deny" } : {} } : "deny"
  const provider = {}
  for (const selected of configured) {
    const item = selected.provider
    const verified = discovered.has(`${selected.providerID}/${selected.alias}`)
    // A local server's first prefill of the coordinator prompt alone can take minutes (about 5 on a
    // 27B Ollama model); the bound covers the whole request. A gateway reply in extend mode may think
    // for up to its offer's wall clock (an operator's default included) before it answers, and stay
    // quiet for its contract's no-byte bound while it folds: the whole request's bound adds the
    // longest wall its offers publish (src/nurel-leases.js grows it to the wall a reply's own contract
    // grants), the wait between chunks covers the no-byte bound, and the wait for headers keeps the
    // bound (src/reply-bounds.js providerBounds).
    const bounds = providerBounds(item)
    provider[selected.providerID] ??= {
      name: selected.providerID,
      npm: item.kind === "openrouter" ? "@openrouter/ai-sdk-provider" : "@ai-sdk/openai-compatible",
      options: {
        baseURL: item.baseURL.replace(/\/$/, ""),
        ...(item.apiKeyEnv ? { apiKey: `{env:${item.apiKeyEnv}}` } : { apiKey: "local" }),
        ...providerTimeouts(bounds.bound, bounds.whole, bounds.between),
      },
      models: {},
    }
    provider[selected.providerID].models[selected.alias] = {
      id: selected.model.id,
      name: selected.model.name ?? selected.alias,
      tool_call: selected.model.tools === true,
      reasoning: thinks(selected.model, item) === true,
      // Earlier reasoning goes back as reasoning_content, which the chat template renders (1.4.3
      // sends it that way without this too; the setting keeps it so across runtime versions).
      ...(selected.model.interleaved !== undefined ? { interleaved: selected.model.interleaved }
        : thinks(selected.model, item) === true && selfHosted(item) ? { interleaved: { field: "reasoning_content" } } : {}),
      attachment: selected.model.vision === true,
      // USD per million tokens, from the prices catalog import saved: the runtime prices each reply
      // with it, so usage and spend show what a metered model costs instead of $0.
      ...(modelCost(selected.model) ? { cost: modelCost(selected.model) } : {}),
      modalities: { input: selected.model.vision ? ["text", "image"] : ["text"], output: ["text"] },
      limit: {
        // Native treats 0 as unknown and disables its usage threshold. A saved
        // fallback cannot establish a currently allocated discovered context.
        context: compactionContext(selected.model, item, verified) ?? 0,
        output: outputLimit(selected.model),
        // A separate per-model trigger budget leaves room for summary generation.
        ...(compactionInput(registry, selected.model, item, verified) !== undefined ? { input: compactionInput(registry, selected.model, item, verified) } : {}),
      },
      // The compatible SDK drops a raw reasoning_effort from model options and sends its
      // camel-case option instead, so a body's level would otherwise never reach the server.
      // OpenRouter's provider routing and fallback models go in each request's body (routingOptions).
      options: { ...modelOptions(selected.model), ...routingOptions(item, selected.model), ...(selected.provider.kind !== "openrouter" && selected.model.body?.reasoning_effort !== undefined
        ? { reasoningEffort: selected.model.body.reasoning_effort } : {}) },
    }
  }
  const installs = installAccess(plugins, { workspace: path.resolve(workspace), env })
  const mainPermission = {
    // The task tool only for foreground agents: it refuses main a background one (src/background.js),
    // so offered for those alone it cost every request its description for nothing. A user's @agent
    // mention of a background agent, which tells main to call the task tool, gets a note pointing it to
    // workflow_agent_start instead (src/background.js).
    task: Object.fromEntries([["*", "deny"], ...foreground.map((id) => [id, "allow"])]),
    // Scratch experiments in the OS temp folders never stop an unattended run for a prompt, and
    // neither does reading a ready plugin's install, such as Blender's bundled glTF exporter.
    external_directory: { "*": "ask", ...Object.fromEntries([...new Set(["/tmp", "/private/tmp", tmpdir()])].map((folder) => [`${folder}/*`, "allow"])),
      ...Object.fromEntries(installs.read.map((pattern) => [pattern, "allow"])) },
    // Writing into a plugin's install still asks, as writing outside the project always does.
    ...(installs.write.length ? { edit: { "*": "allow", ...Object.fromEntries(installs.write.map((pattern) => [pattern, "ask"])) } } : {}),
    // System-wide installs and sudo change the machine, not the project: the runtime asks the user
    // when main runs one, as before making a folder a Git repository (workflow_git_init asks git_init itself).
    bash: { "*": "allow", ...Object.fromEntries([...MACHINE_COMMANDS, "git init *", ...installs.write].map((pattern) => [pattern, "ask"])) },
    // workflow_app_view installs NurelCode's own browser only once the user allows it in the runtime's prompt.
    browser_install: "ask", ...(coders ? { git_init: "ask", coder_system_commands: "ask" } : {}),
    // Main loads every skill but the runtime's built-in one, its tuned ones included.
    skill: skills.length || folderSkills ? { [RUNTIME_SKILL]: "deny" } : "deny",
    // The runtime asks before the third identical call in one reply, and a refused ask there ends
    // the turn even where continue_loop_on_deny keeps others going. A headless run refuses every
    // ask, so a reply repeating a call ended the run; the repeat-call reminders and their refusal
    // of a longer loop (src/repeat-calls-plugin.js) answer a loop there instead.
    ...(launch.headless ? { doom_loop: "allow" } : {}) }
  const agent = {
    nurel: {
      mode: "primary",
      model: registry.main,
      description: "Coordinate development using the activated specialists.",
      // Short headed sections, each rule once; a section only a configuration needs comes with it.
      prompt: [
        coders ? "You coordinate this workspace and its coding team."
          // The skill tool, offered only with skills to load, is left out, so the text stays the same either way.
          : `You work on this project directly with your own tools (${runtimeTools(main.model.id).filter((name) => name !== SKILL_TOOL).join(", ")}): implement the task yourself.`,
        ...delegates.length && !coders ? ["Your specialists only read: they review and investigate, and never change files."] : [],
        // The runtime's own prompt, which agent.prompt replaces, carried these rules; nothing else restores them.
        "## Working rules",
        WORKING_RULES,
        "Start from the request and project files. Use the supplied tools and roster for discovery. Avoid searching parent folders, other projects or system files unless the task requires them. Install dependencies only in the project.",
        ...launch.headless ? [] : ["A tool call that needs the user's approval (reading or writing outside this project, git init) shows them a permission prompt when you make it: make the call instead of asking for approval in text first, and if they reject it, do without it or ask what they want instead."],
        "Give long commands enough time. Use line-buffered filters (grep --line-buffered) so progress stays visible.",
        APPROACH_CHECK,
        DELIVERY_CHECK,
        ...main.provider.kind === "ollama" ? ["For a behavior change, test a boundary the supplied examples miss. For rounding, run exact decimal half-way cases at small and large magnitudes against independently calculated expectations. Avoid fixed epsilon corrections. Recheck after fixes and describe only verified coverage."] : [],
        "## Decisions",
        `Make the decisions the work needs: choose between reasonable options yourself${council ? ", and when a choice is risky, unclear or about access, ask the council and follow its answer" : ""}, saying in your reply what was decided and why. ${launch.headless
          ? "Nobody can answer questions during this run: proceed on the stated task with reasonable assumptions, and list them in your final reply. Skip a step that needs the user's authority (credentials, spending, deleting or publishing anything outside this project, or sending prompts to a server NurelCode is not configured to use) and say what you skipped."
          : "Ask the user only for what needs their authority: credentials, spending, deleting or publishing anything outside this project, or sending prompts to a server NurelCode is not configured to use (read-only metadata such as a model list or health check needs no approval). Ask once, say what you do meanwhile, and keep working. Never ask about a step that is not needed yet; raise it when the work reaches it."}`,
        ...council ? ["Ask the council (workflow_council_ask) for an independent check before risky changes, when unsure, when a plan stalls, or on a hard or high-stakes problem where approaches disagree or one failed twice; it costs more than deciding alone. It runs in the background; its result and any investigation request wake you. Answer requests with workflow_council_reply and objections with workflow_objection_resolve."] : [],
        ...active.some(([, item]) => item.role === "coder" && creativeModel(resolveModel(registry, item.model, false))) ? [`Use the team roster to route frontend, animation and visual design by specialty. Ask for committed previews and visual refinement. Require direct vision only when the coder must see images itself. Pass shot IDs and interfaces to follow-up coders after integration.${council ? " For visual council advice include the preview evidence and ask a member with matching strengths." : ""}`] : [],
        ...tagged ? ["When choosing council members, discovery or ideation helpers, prefer those whose model is tagged good for that kind of work."] : [],
        ...council ? renderCouncil(registry) : [],
        ...solo ? [
          "For an active goal, check workflow_goal_status, sign off a workflow_plan_set plan, link work to criteria and record checks and inspected files with workflow_goal_record. Revise a stalled plan with workflow_plan_revise. Recheck stale evidence and report outstanding criteria before finishing. Keep todowrite current.",
        ] : [
          "## Goals and plans",
          "Long-horizon work is tracked in the goal ledger. A user message may end with a goal snapshot; call workflow_goal_status for the current state.",
          // Goal proposals wait for the user's confirmation, which a headless run never gives.
          ...launch.headless ? [] : [
            "When the user states a goal in ordinary chat, propose it with workflow_goal_plan: a statement, 2-8 testable acceptance criteria and only stated constraints. The user confirms it; meanwhile work on the request. Do not propose goals for one-off questions, investigations or reviews.",
            "An admission note saying the user set a goal means it is already confirmed by their /goal command. If it needs acceptance criteria, add 1-5 measurable criteria with workflow_goal_plan action add; do not replace the goal or treat an empty criterion list as completion.",
          ],
          "For a goal with acceptance criteria, write the plan with workflow_plan_set and sign it off; revise it with workflow_plan_revise as soon as evidence shows a dead end or a better path.",
          `Record evidence with workflow_goal_record (the exact command of a check you ran, the files you inspected${reviewers.length ? ", a background review's task_id" : ""}); a criterion is met only by passing evidence and turns stale when its inspected files change.`,
          "Link work to criteria. Propose scope changes. Checkpoint milestones. Before finishing, call workflow_goal_status and report open, failing, stale or unknown criteria. Verify the original request. Add gaps and continue the same goal.",
          `Mark each todo step completed as soon as it is done, and mark the next one in_progress with todowrite before starting it.${launch.headless ? "" : " The user may have set a pause there with /pause; if you stop there or the harness stops you, say what is ready to test and that the user's next reply continues."}`,
        ],
        "## Images",
        // Availability never changes this text, so an offline optional server keeps the cached prompt prefix.
        ...main.model.vision === true && !backing?.gateway ? []
          : vision
            ? [`Images the user attaches, or that read returns, reach you as descriptions written by a separate vision model, with a copy saved under .nurel/attachments. For details a description does not cover, or to inspect a new screenshot, call workflow_specialist_${vision.replaceAll("-", "_")} with an image_path inside the workspace (PNG, JPEG or WebP) and a specific question. If it reports an unreachable server, continue without it and say so.`]
            : backing?.gateway ? ["A gateway vision model can inspect images with workflow_image_check. Use the image library and its captions for screenshots, renders and attachments. Require evidence before claiming a visual pass."]
            : [`No vision model is configured, so you cannot see images. Attached images are saved under .nurel/attachments; verify visual output programmatically${launch.headless ? "" : " or ask the user to describe it"}.`],
        solo ? "Use the image library to recall earlier images by IMG-id." : `Every image agents see here (pasted, screenshots, renders, generated or read) is kept in the project's image library, named by a reference line [IMG-id · source · caption · size]. Only the newest few stay in your context in full: to see an earlier one again, part of one, or one beside its previous version, call workflow_image_view with its id (crop, compare) instead of reading its file again; workflow_image_find searches the library by caption, tag, text, source or task.${coders ? " When a coder's task depends on an image, name its IMG id in the task." : ""}`,
        ...asks ? [
          "## Delegation",
          ...foreground.length ? [`Use the task tool to hand ${foreground.join(", ")} work whose result you need before you can continue${reviewers.length ? "; prefer background agents for independent checks" : ""}.`] : [],
          ...helpers.some(([, item]) => item.kind === "text") ? ["Workflow MCP text tools use their own configured models."] : [],
          `Give each delegation the relevant paths, requirements and context${delegates.length ? " (for a code review, the diff or the changed files: specialists share this workspace)" : ""}. Check each cited file:line before acting on a finding. If a specialist fails or returns no final answer, report the failure; do not repeatedly resume or recreate the same task without resolving the cause. A remote inference endpoint does not give the specialist a remote filesystem.`,
          ...reviewers.length ? [
            `Background agents: ${reviewers.map(([id]) => id).join(", ")}. Prefer them for investigations, reviews and discovery, and run them only with workflow_agent_start${foreground.length ? ": the task tool refuses them, because a foreground task holds your turn, and the user's next message, until the child ends" : ""}. Give one a precise prompt with file paths and the exact revision, keep working meanwhile without editing the files under review, and collect its findings with workflow_agent_result (wait: true) before reporting completion.`,
            "When a wait returns with the agent still running, answer the user first if they wrote, and collect it again later. Do not poll repeatedly or start duplicate reviews; cancel one you no longer need with workflow_agent_cancel.",
          ] : [],
          ...reviewers.some(([id]) => id === "project-check") ? [
            "For substantial multi-step work, record the user's goal, acceptance criteria and actionable tasks with todowrite. Keep the list current when scope changes, jobs finish or blockers appear; a child finishing is not proof that a task is complete.",
            "At meaningful milestones and before reporting completion, start project-check in the background with the goal, acceptance criteria, exact files/revision and available test evidence. It receives a fresh snapshot of this session's todos automatically, but not the full conversation; include any requirements it needs.",
            "When code-review and project-check have different assigned slots and both checks are useful, start both before waiting, then continue independent work. Skip redundant checks for trivial work; do not keep workers running merely to occupy slots.",
            "Collect both checks before completion. Evaluate their findings, update todowrite with verified completions, unresolved blockers and follow-ups, and explain remaining uncertainty. Only you update the parent task list; do not let a reviewer silently redefine the user's goal.",
            "Recheck only findings affected by new changes or evidence. Do not repeatedly audit an unchanged revision, poll, auto-continue or repeat handoff summaries while waiting for the user.",
          ] : [],
          ...coders && taskReviewers.length ? [`Coding-task reviews go to ${taskReviewers.length > 1 ? `your code reviewers (${taskReviewers.join(", ")}); NurelCode picks one with room for each submission` : taskReviewers[0]}.`,
            ...reviewers.some(([id]) => id === "project-check") ? ["project-check checks milestones and acceptance, not a task's diff."] : []] : [],
          ...helpers.map(([id, item]) => `${id} (${item.kind}): ${item.description ?? id}`),
        ] : [],
        "## Agents and models",
        solo ? "Use workflow_agents_status for availability. Never change server models or the agent registry." : `workflow_agents_status shows each agent's health as its server reports it (reachable, model listed${ollama ? ", Ollama loaded" : ""}). Check it before concluding a model is missing${ollama ? "; an unloaded Ollama model is loaded automatically when a review or task starts" : ""}. A plain request without the server's API key proves only that the port answers.${launch.headless ? "" : " To add, move, swap, re-role or disable an agent, use workflow_agent_propose; the user approves it."} Never change models on the inference servers or edit the agent registry yourself.`,
        // Team settings are the coding team's (its setup, gate and checks). Main sets this project's at
        // once, headless too; the registry's, for every project, stay the user's.
        ...coders ? ["When a project test setting blocks the work (a setup the tests need, build output the checks must allow, a test or check command), set it with workflow_team_propose."] : [],
        ...pluginGuidance(plugins, coders),
        "## Reporting",
        REPORT_SHAPE,
        launch.headless ? "Do not repeat status reports or handoff summaries." : "Do not repeat status reports or handoff summaries unless requested.",
        ...renderTeam(registry),
        ...(coders ? capabilityCard(registry, launch.learned) : []),
        // The team guide's core; its detailed sections main reads with workflow_team_guide (src/team-guide.js).
        ...(coders ? [teamGuide({ browser: plugins.includes("browser"), assets: plugins.includes("blender"), headless: launch.headless === true, rewards: rewardsGuide(registry) }).core] : []),
        ...[roleTuning(overlay(main), "main")].filter(Boolean),
      ].join("\n"),
      // Under allow-all, or in a project whose prompts the user skips, each of main's asks is an allow,
      // the runtime's own environment-file reads too; its tool asks (browser_install, git_init) follow
      // these rules, so they pass at once. The always-asks stay (src/permissions.js ALWAYS_ASK), and so
      // does the runtime's check of a call repeated three times: a loop guard, not a permission.
      permission: launch.allowAll || launch.skip ? promptless({ ...mainPermission, read: RUNTIME_READ }) : mainPermission,
    },
  }
  for (const [id, item] of Object.entries(registry.specialists)) {
    // Coders run as tasks on a generic writer agent (team runtime), never as read-only agents.
    if (item.kind !== "agent" || agentRole(item) === "coder") continue
    // A chat agent is one the user switches to (Tab) and talks with, with the runtime's usual tools.
    // Without a prompt of its own it gets NurelCode's (chatPrompt): the runtime's default names the runtime.
    if (item.enabled && agentRole(item) === "primary") {
      agent[id] = { mode: "primary", model: item.model, description: item.description ?? id,
        prompt: item.prompt ?? chatPrompt(id, item.description, coders), steps: item.steps ?? DEFAULT_AGENT_STEPS,
        // Its bash asks before sudo, system-wide installs and git init as main's does (allow-all is main's alone);
        // the runtime's default would run them unasked. Its task tool reaches main's foreground agents
        // only: by the runtime's default it could start any subagent, the council's agent too, whose
        // commands then run unasked and outside the members' sandbox, which only a consultation sets up.
        // In a project whose prompts the user skips, its asks are allows as main's are, the runtime's
        // own (outside the project, environment files) included.
        permission: { skill: otherSkills, ...launch.skip ? promptless({ bash: mainPermission.bash, task: mainPermission.task, external_directory: { "*": "ask" }, read: RUNTIME_READ,
          browser_install: "ask", ...(coders ? { git_init: "ask", coder_system_commands: "ask" } : {}) }) : { bash: mainPermission.bash, task: mainPermission.task } } }
      continue
    }
    agent[id] = item.enabled ? {
      // In a coding team a reviewer runs only as the coordinator's team actor, so it is not
      // offered as an agent to switch to.
      mode: coders ? "subagent" : "all",
      model: item.model,
      // The runtime's task tool lists agents by description; main picks them from it.
      description: [item.description ?? id, goodFor(resolveModel(registry, item.model, false))].filter(Boolean).join(" · "),
      prompt: [item.prompt ?? READ_ONLY_PROMPT, roleTuning(overlay(resolveModel(registry, item.model, false)), "reviewer")].filter(Boolean).join("\n\n"),
      steps: item.steps ?? DEFAULT_AGENT_STEPS,
      permission: { "*": "deny", read: "allow", glob: "allow", grep: "allow", list: "allow" },
    } : { disable: true }
  }
  // Cold council members run as this agent; forks run as nurel. validateRegistry reserves the
  // name, so no specialist entry is ever replaced here. It is offered only tools it can use: the
  // goal, plan and agent status tools serve main and chat agents, and its brief carries the goal
  // and the plan.
  // Members cannot run the ready plugins' tools: a line says what NurelCode provides, so they never
  // go looking for the programs (a fork reads it in its opening turn, src/council-brief.js).
  const capabilities = pluginCapabilities(plugins, COUNCIL_TOOLS)
  agent.council ??= { mode: "subagent", description: "Council member (cold start)",
    prompt: [RULES, "Your persona is in your first message of each consultation. Each turn ends with exactly one call: workflow_council_post on the board, workflow_council_report when closing.", ...capabilities ? [capabilities] : []].join("\n"),
    steps: councilSettings(registry).stepsPerTurn,
    permission: { "*": "deny", ...Object.fromEntries(["read", "glob", "grep", "list", "bash", "webfetch",
      "workflow_app_view", "workflow_council_post", "workflow_council_report", "workflow_lessons"].map((tool) => [tool, "allow"])), skill: otherSkills } }
  // Auxiliary inference must not replace a pinned main conversation's prefix, and with a
  // team it would run beside a turn under that turn's identity, so it is off there too.
  if (main.provider.kind === "ollama" || coders || native.some((item) => item.model.slot !== undefined)) {
    agent.title = { disable: true }
    agent.summary = { disable: true }
  }
  // The runtime's own agents are never NurelCode's: in a team every generation belongs to a registered
  // actor (native agents outside that roster would be refused), and without one they only showed up
  // beside nurel in the agent picker and in Tab's cycle, unrelated to the user's agents.
  for (const name of ["build", "plan", "general", "explore"]) agent[name] = { disable: true }
  // The team plugin comes first: its config hook configures task and review Instances and
  // routes every provider through the team scheduler before any later fetch wrapper.
  const team = coders ? { team: true, workspace: path.resolve(workspace) } : {}
  // Chat agents talk in the coordinator's session: its admission hooks treat them as nurel.
  const chatAgents = active.filter(([, item]) => item.kind === "agent" && agentRole(item) === "primary").map(([id]) => id)
  // Models that see images themselves, as configured for this launch: they read screenshots and renders directly.
  const visionModels = [...new Set(configured.filter((selected) => selected.model.vision === true).map(reference))]
  const plugin = [
    // First, so an inline /btw or /goal it refuses never reaches another plugin's chat.message admission.
    [new URL("./inline-commands-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), coordinator: "nurel", chatAgents, ...team }],
    // Next, so every later chat.message hook sees the model it gives a turn. It applies agent changes
    // while NurelCode runs: a turn of main or of a chat agent runs on its model as saved when this
    // configuration has it (switchable), or, outside the terminal UI, on another model it may run on
    // that its sender chose, and a reload takes up the rest once nothing runs. roster is the team this configuration runs, for the terminal UI.
    [new URL("./live-config-plugin.js", import.meta.url).href, { registry: path.resolve(filename), workspace: path.resolve(workspace),
      roster: workflowRoster(registry), discovered: [...discovered].sort(),
      defaults: Object.fromEntries([["nurel", registry.main], ...chatAgents.map((id) => [id, registry.specialists[id].model])]),
      switchable: [...new Set((coders ? coordinatorLanes : configured.filter((selected) => selected.model.tools)).map(reference))],
      launch: { ...launch, node: launch.node ?? process.execPath } }],
    // Before the team plugin: its fetch must be the innermost, so the team scheduler checks
    // the id the session started with and only the outgoing request names the current one.
    // node: what runs a tune the idle policy starts (src/tune-triggers.js).
    [new URL("./model-sync-plugin.js", import.meta.url).href, { registry: path.resolve(filename), workspace: path.resolve(workspace), coordinator: "nurel", chatAgents, node: launch.node ?? process.execPath,
      ...(Object.keys(provider).some((id) => registry.providers[id].kind === "nurel") ? { gateways: Object.keys(provider).filter((id) => registry.providers[id].kind === "nurel") } : {}) }],
    // The image library in every Instance's requests: the live-image budget and current reference
    // lines, before the generation plugin captures a request for its summary; main's image tools,
    // pasted images and the IMG ids and #tags a message names.
    [new URL("./image-library-plugin.js", import.meta.url).href, { registry: path.resolve(filename), workspace: path.resolve(workspace), coordinator: "nurel", chatAgents,
      live: imageSettings(registry).live, visionModels }],
    // Interrupted tool calls read as of unknown outcome, a reply cut short by a killed process keeps
    // the text it had streamed, and a message after a long gap ends with the current time. Before the
    // plugins that capture a request's history (the team plugin's coders, the generation plugin's
    // summary frames), so what they capture is what the model is sent. workspace: where a reply's
    // streamed text is kept until the runtime stores it.
    [new URL("./resume-plugin.js", import.meta.url).href, { ...team, workspace: path.resolve(workspace), coordinator: "nurel", chatAgents }],
    // Before the team plugin, whose tool hooks refuse calls: a refused call still counts as a repeat.
    // workspace: its reminders go to the workspace's timing log.
    // repeatLimit, cycleLimit: when it refuses a loop (team set --repeat-limit, --cycle-limit).
    [new URL("./repeat-calls-plugin.js", import.meta.url).href, { ...team, ...clock, workspace: path.resolve(workspace), coordinator: "nurel", chatAgents,
      ...registry.team?.repeatLimit ? { repeatLimit: registry.team.repeatLimit } : {}, ...registry.team?.cycleLimit ? { cycleLimit: registry.team.cycleLimit } : {} }],
    ...(coders ? [[new URL("./team-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), registry: path.resolve(filename), coordinator: "nurel",
      chatAgents, plugins, ...clock, ...(launch.headless ? { headless: true, ...(launch.headlessCommandDigest ? { headlessCommandDigest: launch.headlessCommandDigest } : {}) } : {}),
      lanes: coordinatorLanes.map((selected) => ({ main: selected === main, coordinator: true,
        // A lane uses its selected model. Copying the gateway catalog here made an
        // unrelated model's effort options restart every project on that gateway.
        reference: `${selected.providerID}/${selected.alias}`, model: selected.model,
        provider: selected.provider.kind === "nurel" ? { ...selected.provider, models: { [selected.alias]: selected.model } } : selected.provider,
        policy: teamPolicy(registry, selected.provider), ...(selected === main ? { reserve: mainReserve(registry) } : {}) })),
      // Each keyed server's key variable by root URL, coders' and reviewers' included (they are
      // not coordinator lanes), so lane recovery can read that server's /slots.
      slotKeys: Object.fromEntries(configured.filter((selected) => selected.provider.apiKeyEnv)
        .map((selected) => [selected.provider.baseURL.replace(/\/v1\/?$/, "").replace(/\/$/, ""), selected.provider.apiKeyEnv])) }]] : []),
    [new URL("./effort-plugin.js", import.meta.url).href, {
      ...team,
      registry: path.resolve(filename),
      workspace: path.resolve(workspace),
      ...(main.provider.kind === "ollama" && !coders && main.model.effort?.source === "ollama"
        && main.model.body?.reasoning_effort === undefined && main.model.body?.think === undefined && main.model.reasoning !== false
        ? { ollamaMain: registry.main } : {}),
      profiles: Object.fromEntries(configured.map((selected) => [`${selected.providerID}/${selected.alias}`, effortProfile(selected.provider, selected.model) ?? null])),
      // Main's default effort on each model whose overlay sets one, below the level the user set.
      ...(configured.some((selected) => tunedDefaults(overlay(selected), "main").effort) ? { tuned: Object.fromEntries(configured
        .filter((selected) => tunedDefaults(overlay(selected), "main").effort).map((selected) => [reference(selected), tunedDefaults(overlay(selected), "main").effort])) } : {}),
    }],
    ...(configured.some((item) => item.model.outputMode === "server") ? [[new URL("./output-plugin.js", import.meta.url).href, {
      ...team,
      models: configured.filter((item) => item.model.outputMode === "server").map((item) => `${item.providerID}/${item.alias}`),
    }]] : []),
    [new URL("./generation-plugin.js", import.meta.url).href, {
      ...team,
      ...launch.runWindow?.explicit ? clock : {},
      registry: path.resolve(filename),
      providers: Object.keys(provider),
      // Reasoning bounds and summary shrinking need the allocated context, known only once verified.
      // Each request's output budget follows the role of the agent sending it (src/output-budget.js).
      models: Object.fromEntries(configured.map((selected) => [`${selected.providerID}/${selected.alias}`, { ...selected.model.generation,
        // What runs under the model's name, as its server reported it (src/model-identity.js).
        ...(selected.model.served?.identity ? { identity: selected.model.served.identity } : {}),
        ...(templateReasoning(selected.provider, selected.model) === "keep" ? { templateKwargs: KEEP_REASONING } : {}),
        ...(selected.model.vision === true ? { vision: true } : {}), context: compactionContext(selected.model, selected.provider, discovered.has(`${selected.providerID}/${selected.alias}`)),
        // Where the runtime compacts: just before it would, old reasoning and long results are pruned
        // (src/generation-runtime.js), as the model's context strategy decides (src/context-strategy.js).
        trigger: contextStrategy(registry, selected.provider, selected.model, { verified: discovered.has(`${selected.providerID}/${selected.alias}`) }).trigger,
        budgets: outputBudgets(selected.model, selected.provider),
        // Nothing says whether it thinks: a reply with reasoning is recorded (src/generation-plugin.js).
        ...(thinks(selected.model, selected.provider) === undefined ? { learnsThinking: true } : {}),
        // An open-weight model on the user's own server can write a tool call as text that its
        // server's parser misses; a final one is made a native call (src/tool-markup.js).
        ...(selfHosted(selected.provider) || selected.provider.kind === "ollama" ? { toolMarkup: true } : {}),
        // Where nothing caps its thinking, a reply that reasons past its role's limit before acting is
        // asked again once (src/thinking-watch.js), one effort level lower where its levels allow.
        ...(selected.provider.kind === "nurel" ? { autoWatch: ["coordinator", "coder", "reviewer"].filter((role) =>
          (selected.model.generation?.roles?.[role]?.thinkingTokens ?? selected.model.generation?.thinkingTokens) === undefined) } : {}),
        ...(thinkingWatch(selected.provider, selected.model) ? { watch: thinkingWatch(selected.provider, selected.model) } : {}),
        ...(effortProfile(selected.provider, selected.model) ? { effort: effortProfile(selected.provider, selected.model) } : {}),
        // On a nurel gateway: the X-Nurel-Thinking each role the user opted in sends (src/generation.js
        // gatewayThinkingPolicy).
        ...(gatewayThinkingPolicy(selected.provider, selected.model) ? { thinking: gatewayThinkingPolicy(selected.provider, selected.model) } : {}),
        // What it asks for should its server refuse the thinking cap it was found to take.
        ...(selected.model.thinking ? { uncapped: outputBudgets({ ...selected.model, thinking: undefined }, selected.provider) } : {}) }])),
      // Coders run as nurel-writer in their task Instances; cold council members as council.
      roles: { nurel: "coordinator", "nurel-writer": "coder", council: "council",
        ...Object.fromEntries(active.filter(([, item]) => item.kind === "agent").map(([id, item]) => [id, outputRole(item)])) },
      workspace: path.resolve(workspace),
    }],
    [new URL("./cache-layout-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace) }],
    [new URL("./tool-timing-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace) }],
    ...(active.some(([, item]) => item.kind === "agent") ? [[new URL("./task-plugin.js", import.meta.url).href, {}]] : []),
    [new URL("./roster-plugin.js", import.meta.url).href, { registry: path.resolve(filename), workspace: path.resolve(workspace), coordinator: "nurel", chatAgents, launch: teamRoster(registry) }],
    ...(coders ? [[new URL("./mail-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), coordinator: "nurel", chatAgents }]] : []),
    ...(coders ? [[new URL("./integrate-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace) }]] : []),
    ...(coders ? [[new URL("./team-actors-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace),
      // A reviewer without a lane of its own is left out; the launch warning names it.
      reviewers: Object.fromEntries(active.filter(([, item]) => agentRole(item) === "reviewer" && !misplaced.has(item)).map(([name]) => [name, freezeReviewer(registry, name)])) }]] : []),
    [new URL("./goal-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), registry: path.resolve(filename), coordinator: "nurel", chatAgents, team: coders }],
    // Main's own production steps are confirmed before they run (src/production-plugin.js); a coder's wait for a decision.
    [new URL("./production-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), registry: path.resolve(filename), coordinator: "nurel", chatAgents }],
    // File tools whose path leads outside the project through a link, and a read-only agent's reads
    // outside it that an "always" answered for another agent would let through (src/path-guard-plugin.js).
    [new URL("./path-guard-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), plugins,
      readOnly: active.filter(([, item]) => item.kind === "agent" && !["coder", "primary"].includes(agentRole(item))).map(([id]) => id),
      allowed: [path.join(runtimeFolders({ ...env, HOME: env.HOME ?? homedir() }).data.active, "tool-output")] }],
    // council: a member can take part in this launch, so main has the council's tools (and its objections').
    [new URL("./orchestration-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), coordinator: "nurel", chatAgents, council, team: coders }],
    // Lazy: it creates no team state until a consultation is asked for. A member forked from main runs
    // as main's agent, so under allow-all or a skip it keeps main's asks as its own session's rules (forkAsks).
    [new URL("./council-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), registry: path.resolve(filename), coordinator: "nurel", chatAgents, council,
      ...(capabilities ? { capabilities } : {}), ...(launch.allowAll || launch.skip ? { forkAsks: forkAsks(mainPermission, env) } : {}) }],
    [new URL("./pause-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), coordinator: "nurel", chatAgents,
      ...(launch.headless ? { headless: true, ...(launch.headlessCommandDigest ? { headlessCommandDigest: launch.headlessCommandDigest } : {}) } : {}) }],
    // sshConfig: where the user names the hosts a transfer may go to; while it names none, main is not
    // offered transfers in a project that has not used them.
    [new URL("./transfer-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), ...(launch.headless ? { headless: true } : {}),
      sshConfig: path.join(env.HOME || homedir(), ".ssh", "config") }],
    // Adds nothing unless .nurel/bridge.json turns bridge mode on.
    [new URL("./bridge-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), coordinator: "nurel" }],
    // Continues once a turn of main's that its output cap cut off while it was still thinking, or that
    // filled the context. Each model's context as the runtime has it, and the cap main's requests ask
    // within: a set cap, or the server's own output limit (cap) for one that asks for its room.
    // It also continues a turn a model outage ended, once the model serves again (src/model-outage.js),
    // and compacts, then continues once, a turn that ended past compactAt (src/compaction.js turnCompactionPoint).
    [new URL("./cut-off-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), registry: path.resolve(filename), coordinator: "nurel", chatAgents,
      models: Object.fromEntries(configured.map((selected) => {
        const verified = discovered.has(reference(selected))
        const compactAt = turnCompactionPoint(compactionTrigger(registry, selected.model, selected.provider, verified))
        return [reference(selected), { context: compactionContext(selected.model, selected.provider, verified) ?? 0,
          ...outputCap(outputBudget(selected.model, "coordinator", selected.provider), selected.model), ...compactAt !== undefined ? { compactAt } : {} }]
      })),
      autoCompaction: registry.compaction?.auto !== false }],
    [new URL("./agents-plugin.js", import.meta.url).href, { registry: path.resolve(filename), workspace: path.resolve(workspace), coordinator: "nurel", chatAgents }],
    // The ready plugins' tools: workflow_app_view (browser), main's workflow_blender (blender),
    // workflow_godot (godot) and its media tools; coders get theirs from the team plugin.
    ...(plugins.includes("browser") ? [[new URL("./view-plugin.js", import.meta.url).href, { registry: path.resolve(filename), workspace: path.resolve(workspace), coordinator: "nurel", chatAgents, visionModels }]] : []),
    // builds: main builds 3D and Godot work itself, without coders, so its tools' descriptions hold the whole manual.
    ...(plugins.includes("blender") ? [[new URL("./blender-plugin.js", import.meta.url).href, { registry: path.resolve(filename), workspace: path.resolve(workspace), coordinator: "nurel", chatAgents, visionModels, builds: !coders }]] : []),
    ...(plugins.includes("godot") ? [[new URL("./godot-plugin.js", import.meta.url).href, { registry: path.resolve(filename), workspace: path.resolve(workspace), coordinator: "nurel", chatAgents, visionModels, builds: !coders }]] : []),
    // Main's workflow_image, workflow_video, workflow_video_edit, workflow_mesh and workflow_video_compose (ffmpeg), each while its plugin is ready.
    ...(MEDIA.some((id) => plugins.includes(id)) ? [[new URL("./media-plugin.js", import.meta.url).href, { registry: path.resolve(filename), workspace: path.resolve(workspace), coordinator: "nurel", chatAgents,
      visionModels, plugins: MEDIA.filter((id) => plugins.includes(id)), assetFind: Boolean(coders && plugins.includes("blender")) }]] : []),
    // Images an agent reads reach its model at review size, and only once while still shown.
    [new URL("./image-read-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace) }],
    // A runtime tool's result past about 12.5k tokens keeps its ends; the whole goes to .nurel/spill.
    [new URL("./spill-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace) }],
    // Text-only native models get images as cached descriptions instead of the runtime's read error.
    ...(configured.some((item) => item.model.vision !== true) ? [[new URL("./attachment-plugin.js", import.meta.url).href, {
      registry: path.resolve(filename), workspace: path.resolve(workspace),
      textOnly: configured.filter((item) => item.model.vision !== true).map((item) => `${item.providerID}/${item.alias}`),
      ...(backing ? { vision: backing } : {}),
    }]] : []),
    ...(reviewers.length > 0 ? [[new URL("./background-plugin.js", import.meta.url).href, {
      agents: Object.fromEntries(reviewers.map(([id, item]) => {
        const selected = resolveSpecialist(registry, id)
        return [id, { model: item.model, destination: selected.provider.baseURL, slot: selected.model.slot, timeoutMs: selected.provider.timeoutMs ?? 900000, ...(id === "project-check" ? { includeTasks: true, includeGoal: true } : {}) }]
      })),
      workspace: path.resolve(workspace),
    }]] : []),
    // Marks what agents and server terminals start, for the services view (/services).
    [new URL("./services-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), registry: path.resolve(filename) }],
    // The process's memory every 5 minutes in .nurel/memory.jsonl, for nurelcode memory.
    [new URL("./memory-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace) }],
    // What sessions leave behind, tidied in the background once per launch (src/sessions.js tidySessions).
    [new URL("./session-hygiene-plugin.js", import.meta.url).href, { workspace: path.resolve(workspace), sessionDays: registry.team?.sessionDays ?? TEAM_DEFAULTS.sessionDays }],
    // Ends the runtime with its launcher, one killed outright too.
    [new URL("./launcher-plugin.js", import.meta.url).href, {}],
    // After every other chat.message hook, so a message another plugin refuses never counts.
    [new URL("./user-waiting-plugin.js", import.meta.url).href, { coordinator: "nurel", chatAgents }],
    [new URL("./privacy-plugin.js", import.meta.url).href, {}],
  ]
  const instructions = projectInstructions(workspace)
  return {
    $schema: "https://opencode.ai/config.json",
    model: registry.main,
    small_model: registry.main,
    // In a coding team only nurel and chat agents can start a session.
    default_agent: !coders || agentRole(registry.specialists[registry.defaultAgent] ?? {}) === "primary" ? registry.defaultAgent ?? "nurel" : "nurel",
    autoupdate: false,
    share: "disabled",
    ...attachmentConfig(),
    // Team state has its own bounded observer. Internal publications must
    // not wake the runtime's project file and Git change listeners too.
    watcher: { ignore: [".nurel/team/**", ".nurel/connect/**", ".nurel/goal.json.lock*"] },
    // A headless run rejects every permission ask; the rejection goes back to the model as the
    // tool's result instead of ending the session (in the terminal UI the user's no still stops it).
    experimental: { openTelemetry: false, ...(launch.headless && CAPABILITIES.continueOnDeny ? { continue_loop_on_deny: true } : {}) },
    // The registry's providers and no others: ~/.opencode and a project's own runtime config, which the
    // runtime reads on --project-config, can neither add a provider nor turn one of the registry's off.
    enabled_providers: Object.keys(provider),
    disabled_providers: [],
    compaction: { auto: registry.compaction?.auto ?? true, prune: registry.compaction?.prune ?? false, reserved: 0 },
    provider,
    agent,
    ...(instructions.length ? { instructions } : {}),
    // The skills main's overlay ships, which the runtime lists for main to load on demand.
    ...(skills.length ? { skills: { paths: [path.join(overlay(main).folder, "skills")] } } : {}),
    // NurelCode's browser is installed, workflow_git_init runs, and a project's testing.json commands
    // first run (src/test-tiers.js testingTrust), only once the user allows it in the runtime's prompt,
    // whichever agent asks.
    permission: { browser_install: "ask", ...(coders ? { git_init: "ask", testing_commands: "ask", coder_system_commands: "ask" } : {}) },
    ...(plugin.length ? { plugin } : {}),
    mcp: {
      workflow: {
        type: "local",
        command: [launch.node ?? process.execPath, fileURLToPath(new URL("./mcp.js", import.meta.url)), "--registry", path.resolve(filename), "--workspace", path.resolve(workspace)],
        enabled: helpers.length > 0,
        timeout: Math.max(180000, ...selections.map((item) => item.provider.timeoutMs ?? 180000)) + 10000,
      },
    },
  }
}

// The project's instruction files as the runtime finds them with the project's own config, which a
// launch leaves off (src/cli.js): every AGENTS.md from the workspace up to its repository's top (any
// folder up to / outside one), else every CLAUDE.md, else every CONTEXT.md, nearest first.
function projectInstructions(workspace) {
  const parts = path.resolve(workspace).split(path.sep)
  const folders = parts.map((_, index) => parts.slice(0, parts.length - index).join(path.sep) || path.sep)
  const top = folders.findIndex((folder) => existsSync(path.join(folder, ".git")))
  const searched = top < 0 ? folders : folders.slice(0, top + 1)
  return ["AGENTS.md", "CLAUDE.md", "CONTEXT.md"].map((name) => searched.map((folder) => path.join(folder, name)).filter((file) => existsSync(file)))
    .find((found) => found.length) ?? []
}

// A chat agent's prompt when the user gave it none. It talks in main's session, so main's notes (team
// wakes and mail, goal snapshots) reach it too: it tells the user what matters and leaves running the
// team to main unless asked. team: the configuration has coders.
function chatPrompt(id, description, team) {
  return [`You are ${id}, an assistant the user talks with directly in NurelCode${description && description !== id ? ` (${description})` : ""}. Answer the user and do the work they ask for in this project with your own tools.`,
    "## Working rules", WORKING_RULES,
    "Work inside this project's folder: install dependencies project-locally, never globally.",
    `Notes from NurelCode in this conversation (${team ? "team wakes and mail, " : ""}goal snapshots, roster changes) are for main, the agent named nurel: mention what matters to the user${team ? ", and leave running the coding team to main unless the user asks you" : ""}.`,
    "## Reporting", REPORT_SHAPE].join("\n")
}

// The folders the runtime may read skills from: the project's, NurelCode's runtime's own configuration
// folder's, and those of other harnesses it reads when the user lets it (a launch turns that off by
// default, src/cli.js); a folder that exists counts, whether or not it is read, so a skill is never hidden.
function skillFolders(workspace, env) {
  const own = env.HOME ? runtimeFolders(env)?.config.own : undefined
  return [path.join(workspace, ".opencode"), ...own ? [own] : [], path.join(workspace, ".claude"), ...env.HOME ? [path.join(env.HOME, ".claude"), path.join(env.HOME, ".agents")] : []]
    .flatMap((folder) => SKILL_FOLDERS.map((name) => path.join(folder, name)))
}

// What a council fork keeps of main's permission under allow-all or a skip, as the runtime's rule list, which
// it applies after the agent's rules: each of main's entries that asks, whole, so the allows after an
// ask (the temp folders, .env.example) still apply, then the allowance the runtime itself adds after
// every agent's rules, for the tool output it saves in its data folder (the one runtimeFolders names active).
function forkAsks(permission, env) {
  return [...Object.entries({ ...permission, read: RUNTIME_READ })
    .filter(([, value]) => typeof value === "string" ? value === "ask" : Object.values(value).includes("ask"))
    .flatMap(([name, value]) => typeof value === "string" ? [{ permission: name, pattern: "*", action: value }]
      : Object.entries(value).map(([pattern, action]) => ({ permission: name, pattern, action }))),
  { permission: "external_directory", pattern: path.join(runtimeFolders({ ...env, HOME: env.HOME ?? homedir() }).data.active, "tool-output", "*"), action: "allow" }]
}

/**
 * The tools a prompt names, as main's prompt names them: workflow_ tools, the runtime's tools whose
 * names no prose uses, and task, which it names only as "the task tool" (a task is also work). Every
 * one must be a tool main is offered: test/main-prompt.test.js checks each configuration, and
 * `nurelcode runtime verify` (C24) a real request.
 * @param {string} text
 */
export function promptTools(text) {
  return [...new Set([...[...text.matchAll(/\b(?:workflow_[a-z0-9_]+|todowrite|todoread|webfetch|websearch|codesearch|apply_patch)\b/g)].map((match) => match[0]),
    ...(/\bthe task tool\b/i.test(text) ? [SUBAGENT_TOOL] : [])])].sort()
}

// A launch in a terminal without a main model to talk to: the runtime with no model at all, so
// its UI comes up and the workflow UI there adds a model server (src/ui/endpoint-dialog.jsx). No
// provider is enabled, not even one the runtime finds in its own settings: a new installation
// only talks to servers its user names.
export function onboardingConfig() {
  return {
    $schema: "https://opencode.ai/config.json",
    default_agent: "nurel",
    autoupdate: false,
    share: "disabled",
    ...attachmentConfig(),
    experimental: { openTelemetry: false },
    enabled_providers: [],
    provider: {},
    agent: { nurel: { mode: "primary", description: "Coordinate development using the activated specialists." }, build: { disable: true }, plan: { disable: true } },
    plugin: [[new URL("./launcher-plugin.js", import.meta.url).href, {}], [new URL("./privacy-plugin.js", import.meta.url).href, {}]],
  }
}

function offeredModels(registry) {
  const active = new Set([registry.main, ...Object.values(registry.specialists).filter((item) => item.enabled).map((item) => item.model)])
  return Object.entries(registry.providers).flatMap(([providerID, provider]) => Object.entries(provider.models)
    .filter(([alias, model]) => model.offered && model.id && model.tools && provider.kind !== "openai-images" && !active.has(`${providerID}/${alias}`))
    .map(([alias]) => resolveModel(registry, `${providerID}/${alias}`)))
}

/**
 * What a launch leaves out for want of a key this machine lacks, as launch notes (src/launch-choice.js),
 * one for each key: main starts on it all the same and cannot answer until it is set, while the agents
 * (keylessAgents), council members and offered models it serves sit out. A key set meanwhile, with set
 * key or nurelcode key set, applies once nothing runs (src/live-config-plugin.js).
 */
export function keyNotes(registry, env = process.env) {
  const keyless = (selected) => !keyReady(selected.provider, env)
  const main = registry.main === null ? undefined : resolveModel(registry, registry.main, false)
  const out = [
    ...keylessAgents(registry, env).map((id) => ({ key: resolveSpecialist(registry, id).provider.apiKeyEnv, name: id })),
    ...councilMembers(registry).filter((member) => member.enabled).map((member) => ({ member, selected: resolveModel(registry, member.model, false) }))
      .filter((item) => keyless(item.selected)).map((item) => ({ key: item.selected.provider.apiKeyEnv, name: `council member ${item.member.name}` })),
    ...offeredModels(registry).filter(keyless).map((selected) => ({ key: selected.provider.apiKeyEnv, name: `offered model ${selected.providerID}/${selected.alias}` })),
  ]
  const waiting = main && keyless(main) ? main.provider.apiKeyEnv : undefined
  return [...new Set([waiting, ...out.map((item) => item.key)].filter(Boolean))].map((key) => {
    const names = out.filter((item) => item.key === key).map((item) => item.name)
    const sitting = names.length ? `${listed(names)} ${names.length === 1 ? "sits" : "sit"} out of this session` : undefined
    const waits = key === waiting ? `main's model ${registry.main} cannot answer until it is` : undefined
    const taken = waits ? `main takes it up${names.length ? " and the others join" : ""}` : names.length === 1 ? "it joins" : "they join"
    return { group: "models", text: `${key} is not set on this machine: ${[waits, sitting].filter(Boolean).join(", and ")}.`,
      fix: `Set it with /key or nurelcode key set ${key}: ${taken} once nothing runs, with no restart.` }
  })
}

// The enabled agents whose server's key this machine lacks: a launch leaves them out (buildConfig).
function keylessAgents(registry, env) {
  return Object.entries(registry.specialists).filter(([id, item]) => item.enabled && !keyReady(resolveSpecialist(registry, id).provider, env)).map(([id]) => id)
}
