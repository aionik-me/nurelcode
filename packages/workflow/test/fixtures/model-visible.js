import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { pluginTool } from "../../src/plugin-api.js"
import { RUNTIME_PROMPT, sha } from "./wire-capture.js"

const example = JSON.parse(await readFile(new URL("../../registry.example.json", import.meta.url), "utf8"))

// Every NurelCode plugin module a configuration can list that gives agents tools. One missing here
// can only make a prompt's tool look unoffered, never hide one that is.
export const TOOL_PLUGINS = ["image-library-plugin.js", "team-plugin.js", "goal-plugin.js", "orchestration-plugin.js", "council-plugin.js", "agents-plugin.js",
  "view-plugin.js", "blender-plugin.js", "godot-plugin.js", "media-plugin.js", "background-plugin.js", "mail-plugin.js", "transfer-plugin.js", "bridge-plugin.js"]

// GLM main alone on its server: no coder, agent, helper or council member.
export function soloRegistry() {
  const data = structuredClone(example)
  Object.assign(data.providers.lan.models.glm, { id: "/weights/glm.gguf", context: 131072, contextMode: "manual" })
  return data
}

// The registry with one council member on another server.
export function withCouncil(data) {
  data.providers.ollama.models.second = { id: "second:latest", tools: true }
  data.council = { members: { second: { enabled: true, description: "Local second opinion", model: "ollama/second" } } }
  return data
}

/**
 * The tools `config`'s plugins register in the Instance at `directory`, as each plugin module gives
 * them (a coder's or reviewer's directory gets that Instance's tools): by name, each with its
 * description and its parameters as JSON Schema.
 */
export async function pluginTools(t, config, directory, client) {
  const schema = (await pluginTool({ directory })).schema
  return Object.fromEntries(Object.entries(await pluginDefinitions(t, config, directory, client))
    .map(([name, definition]) => [name, { description: definition.description, parameters: schema.toJSONSchema(schema.object(definition.args ?? {})) }]))
}

/** The tool definitions `config`'s plugins register in the Instance at `directory`, by name, with their execute. */
export async function pluginDefinitions(t, config, directory, client = { session: {}, app: { log: async () => ({}) }, tui: {} }) {
  const plugins = await Promise.all(config.plugin.filter(([url]) => TOOL_PLUGINS.includes(path.basename(new URL(url).pathname))).map(async ([url, options]) => {
    const hooks = await (await import(url)).default({ directory, worktree: directory, client }, options)
    t.after(() => hooks.dispose?.())
    return Object.entries(hooks.tool ?? {})
  }))
  return Object.fromEntries(plugins.flat())
}

// The rules every agent of the runtime starts from, before the configuration's and its own.
const RUNTIME_DEFAULTS = { "*": "allow", doom_loop: "ask", external_directory: { "*": "ask" }, question: "deny", plan_enter: "deny", plan_exit: "deny",
  read: { "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" } }

/**
 * The names an agent's requests carry, under the runtime's rule. Its rules are the runtime's defaults,
 * then each of `permissions` in turn: the configuration's own permission, the agent's, and the rules
 * its session was created with (a cold council member's COLD_PERMISSION), each a permission as
 * configured or a list of { permission, pattern, action } rules. A tool is left out when the last
 * rule that matches it denies it everywhere (pattern "*"); edit and write share the edit permission,
 * and a rule's permission may be a wildcard ("*"). A pattern rule (edit: { "src/**": "allow" }) keeps
 * the tool offered.
 */
export function permitted(names, ...permissions) {
  const rules = runtimeRules(permissions)
  return names.filter((name) => {
    const tool = ["write", "apply_patch"].includes(name) ? "edit" : name
    const rule = rules.findLast((item) => matches(tool, item.permission))
    return rule?.pattern !== "*" || rule.action !== "deny"
  })
}

/**
 * Whether the runtime lists the skill `name` to an agent (its permissions as permitted takes them,
 * without the session's, which the runtime leaves out here): while its skill tool is offered, unless
 * the last rule for that skill denies it.
 */
export function skillListed(name, ...permissions) {
  return permitted(["skill"], ...permissions).length > 0
    && runtimeRules(permissions).findLast((rule) => matches("skill", rule.permission) && matches(name, rule.pattern))?.action !== "deny"
}

function runtimeRules(permissions) {
  return [RUNTIME_DEFAULTS, ...permissions].flatMap((permission) => Array.isArray(permission) ? permission
    : Object.entries(permission ?? {}).flatMap(([name, value]) => typeof value === "string" ? [{ permission: name, pattern: "*", action: value }]
      : Object.entries(value).map(([pattern, action]) => ({ permission: name, pattern, action }))))
}

// The runtime's wildcard match: * stands for any text.
function matches(text, pattern) {
  return new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(text)
}

/**
 * One role's model-visible parts as a golden file's text: its system prompt as the runtime composes it
 * (the runtime's own default prompt shown as its marker, counted at its size) and the tools its
 * requests carry. A NurelCode tool shows its description and parameter schema; the runtime's own tools
 * are named only (their text is compiled into the runtime). skills, the skills the runtime lists to it
 * ({ name, description }), are listed as such.
 */
export function modelVisible({ title, system, runtime, tools, skills = [] }) {
  const nurel = Object.entries(tools).sort(([a], [b]) => a.localeCompare(b))
    .map(([name, definition]) => `### ${name}\n\n${definition.description}\n\n${JSON.stringify(definition.parameters)}`)
  const text = nurel.join("\n\n")
  const listed = skills.map((skill) => `${skill.name}: ${skill.description}`).join("\n")
  const runtimePrompt = system.startsWith(RUNTIME_PROMPT.marker) ? RUNTIME_PROMPT.chars - RUNTIME_PROMPT.marker.length : 0
  return {
    tokens: Math.ceil((system.length + runtimePrompt + text.length + listed.length) / 4),
    text: [`# ${title}`, "", "## System prompt", "", system, "", `## Runtime tools (${runtime.length})`, "", ...[...runtime].sort(), "",
      `## NurelCode tools (${nurel.length})`, "", ...nurel.length ? [text, ""] : [], ...skills.length ? [`## Skills (${skills.length})`, "", listed, ""] : []].join("\n"),
  }
}

/**
 * Volatile parts of a snapshot replaced by stable placeholders: the run's temporary folders, task
 * and review ids, Git object ids and dates.
 */
// This checkout, which a prompt names where it runs NurelCode itself (a Godot project's detected test command).
const CHECKOUT = fileURLToPath(new URL("../../../../", import.meta.url))

export function normalized(text, folders) {
  return [...folders].sort((a, b) => b.length - a.length).reduce((current, folder) => current.replaceAll(folder, "<tmp>"), text.replaceAll(CHECKOUT, "<checkout>/"))
    .replace(/\btask-[a-f0-9]{32}\b/g, "<task-id>").replace(/\breview-[a-f0-9]{32}\b/g, "<review-id>").replace(/\b[a-f0-9]{40}\b/g, "<git-id>")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?\b/g, "<date>")
}

/**
 * A readable diff of two snapshots: changed lines, each long line split at its sentences so one
 * edited sentence of a long paragraph shows on its own, with two lines of context.
 */
export function snapshotDiff(expected, actual) {
  const pieces = (text) => text.split("\n").flatMap((line) => line.split(/(?<=[.:;]) (?=[A-Z`"(])/))
  const a = pieces(expected)
  const b = pieces(actual)
  // Longest common subsequence lengths from each position to the end.
  const lengths = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1))
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    lengths[i][j] = a[i] === b[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1])
  // Walk both, keeping common pieces, removed ones before added ones.
  const lines = []
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    const same = i < a.length && j < b.length && a[i] === b[j]
    const removed = !same && i < a.length && (j === b.length || lengths[i + 1][j] >= lengths[i][j + 1])
    lines.push(same ? ["  ", a[i]] : removed ? ["- ", a[i]] : ["+ ", b[j]])
    if (same || removed) i++
    if (same || !removed) j++
  }
  const near = (index) => lines.slice(Math.max(0, index - 2), index + 3).some(([mark]) => mark !== "  ")
  return lines.map(([mark, line], index) => near(index) ? `${mark}${line}` : undefined)
    .filter((line, index, all) => line !== undefined || index === 0 || all[index - 1] !== undefined).map((line) => line ?? "  …").join("\n")
}

/**
 * Checks a golden's parts (system, runtime tool names, NurelCode tools, listed skills) against what the
 * pinned runtime sent for that role (test/model-visible-runtime.test.js wireView): the same tools with
 * the same descriptions and parameters, the agent's prompt as the system's first section, and no other
 * section but the runtime's list of the golden's skills while the skill tool is offered.
 */
export function agreesWithCapture(parts, capture) {
  assert.deepEqual(Object.keys(capture.tools).sort(), [...parts.runtime, ...Object.keys(parts.tools)].sort(), "the runtime offers exactly the golden's tools")
  for (const [name, tool] of Object.entries(parts.tools))
    assert.deepEqual(capture.tools[name], { sha256: sha(tool.description), parameters: Object.keys(tool.parameters.properties ?? {}).sort() }, `${name} reaches the model as the golden holds it`)
  assert.deepEqual(capture.system[0], { section: "agent prompt", sha256: sha(parts.system) }, "the system the model receives starts with the golden's system prompt")
  const sections = capture.system.slice(1)
  assert.deepEqual(sections.map((section) => section.section), parts.runtime.includes("skill") ? ["skills"] : [], "the runtime adds no system section but its skills list")
  assert.deepEqual(sections.flatMap((section) => [...section.text.matchAll(/<name>([^<]+)<\/name>/g)].map((match) => match[1])), parts.skills.map((skill) => skill.name),
    "the runtime lists the golden's skills")
}
