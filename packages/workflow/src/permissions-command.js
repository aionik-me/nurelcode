import { startedByRuntime } from "./engine/index.js"
import { SERVICE_VARIABLE, readMarker } from "./services.js"
import { agentRole } from "./team-config.js"
import { clearLevels, permissionsFile, projectLevel, savedLevels, setProjectLevel } from "./permissions.js"

// nurelcode permissions, and /permissions in the terminal UI: what each kind of agent may do in this
// project, and the user's per-project choice to skip permission prompts (src/permissions.js).

export const PERMISSIONS_USAGE = "Use permissions [show], permissions skip on [--yes], permissions skip off, permissions list or permissions clear"

// What each kind of agent may do as the launch configuration builds it (src/config.js,
// src/team-writer.js, src/team-review-config.js), as test/permissions-runtime.test.js measures the
// runtime doing it. action: allow, ask or deny, or what decides instead. skip: what a skipped ask
// becomes (an always-ask keeps asking); only main's and the chat agents' asks are skipped.
export const PERMISSION_TABLE = [
  { who: "main", what: "edit and write in the project, run commands, search, fetch the web, the other tools", action: "allow" },
  { who: "main", what: "sudo, system-wide installs (npm -g, brew, apt, pip --user, cargo install...), unpacking system packages, git init", action: "ask", skip: "allow" },
  { who: "main", what: "read or write outside the project (the temp folders and ready plugins' installs are allowed)", action: "ask", skip: "allow" },
  { who: "main", what: "read .env files (.env.example is allowed)", action: "ask", skip: "allow" },
  { who: "main", what: "install NurelCode's browser; make the project a Git repository (workflow_git_init)", action: "ask", skip: "allow" },
  { who: "main", what: "start a task while .nurel/testing.json has commands you have not allowed in this version (coding team; elsewhere they are refused until nurelcode testing trust)", action: "ask", skip: "ask (always)" },
  { who: "main", what: "grant a task's coder sudo and system-wide installs (workflow_task_paths system_commands)", action: "ask", skip: "allow" },
  { who: "main", what: "a lesson a repository brought, or one you edited in lessons.md", action: "unused until you accept it in /lessons", skip: "unchanged" },
  { who: "main", what: "a production step (deploy, restart, remote change, migration...)", action: "main confirms it; you decide with production.json approval: user", skip: "unchanged (production grants pre-approve)" },
  { who: "main", what: "hand work to an agent (task tool)", action: "allow for foreground agents, else deny" },
  { who: "main", what: "the same call a third time in one reply", action: "ask (headless: allow)", skip: "ask (loop guard)" },
  { who: "chat agents", what: "sudo, system-wide installs, git init; outside the project; .env files; the browser install", action: "ask", skip: "allow" },
  { who: "chat agents", what: "hand work to an agent (task tool)", action: "as main" },
  { who: "chat agents", what: "everything else", action: "allow" },
  { who: "read-only agents", what: "read, glob, grep, list in the project", action: "allow" },
  { who: "read-only agents", what: "everything else, outside the project included", action: "deny" },
  { who: "council members", what: "read, search and list the project and temp folders; commands in their sandbox only; web fetch; the app view; the board", action: "allow" },
  { who: "council members", what: "everything else; any ask is refused for them", action: "deny" },
  { who: "coders", what: "edit within the task's paths; commands in their worktree (all, or the task's list)", action: "allow" },
  { who: "coders", what: "outside their worktree and scratch folder; the main checkout; rewriting git history; git init outside the worktree", action: "deny" },
  { who: "coders", what: "sudo and other privilege escalation, system-wide installs, unpacking system packages, through any wrapper", action: "deny unless main granted the task (which asks you)" },
  { who: "coders", what: "a production step", action: "waits for main's or your decision" },
  { who: "reviewers", what: "read the task's diff and files; give a verdict", action: "allow" },
  { who: "reviewers", what: "everything else", action: "deny" },
]

// A child process can have a terminal of its own. Check its origin before
// prompting, including agent commands that outlive a runtime session.
export function agentCommand(env) {
  return startedByRuntime(env) || readMarker(env[SERVICE_VARIABLE])?.kind === "agent"
}

/** Runs a permissions subcommand; resolves the text to print. io: { ask(question) } when a terminal can answer. */
export async function permissionsCommand({ workspace, registry, env = process.env, io = {} }, positionals, values) {
  const [, verb, setting, extra] = positionals
  if (extra !== undefined) throw new Error(PERMISSIONS_USAGE)
  if (verb === undefined || verb === "show") return permissionsText({ workspace, registry, level: await projectLevel(workspace, env) })
  if (verb === "list") {
    const saved = await savedLevels(env)
    return saved.length ? [`Projects whose permission prompts are skipped (${permissionsFile(env)}):`, ...saved.map((item) => `  ${item.folder} · since ${item.since?.slice(0, 10) ?? "?"}${item.exists ? "" : " · folder gone"}`),
      "nurelcode permissions clear turns prompts back on for all of them."].join("\n") + "\n" : "No project skips permission prompts: every one asks.\n"
  }
  if (verb === "clear") return `${await clearLevels(env)} project(s) back to asking. A running session keeps what it launched with until /restart.\n`
  if (verb !== "skip" || !["on", "off"].includes(setting)) throw new Error(PERMISSIONS_USAGE)
  if (setting === "off") {
    await setProjectLevel(workspace, "ask", env)
    return `Permission prompts are back on in ${workspace}. A running session keeps what it launched with until /restart.\n`
  }
  // An agent's command (the runtime marks the processes it starts) never turns prompts off, --yes or not.
  if (agentCommand(env)) throw new Error("Permission prompts are turned off by you, not from an agent's command: run nurelcode permissions skip on in your own terminal, or use /permissions")
  if (!values.yes) {
    if (!io.ask) throw new Error(`Nothing changed: turning prompts off needs your confirmation, and there is no terminal to give it in. Read what it means (nurelcode permissions -h), then run it again with --yes.`)
    if (!/^yes$/i.test((await io.ask(`${skipConfirmation(workspace)}\nType yes to turn prompts off: `)).trim())) return "Nothing changed: prompts still show.\n"
  }
  const folder = await setProjectLevel(workspace, "skip", env)
  return `Permission prompts are skipped in ${folder} from its next launch (/restart applies it now). nurelcode permissions skip off turns them back on.\n`
}

/**
 * What turning prompts off means, said before the user confirms it (here and in /permissions).
 */
export function skipConfirmation(folder) {
  return [`Skip permission prompts in ${folder}?`,
    "Main and the chat agents will then run without asking you first: sudo and system-wide installs, reading and writing outside this folder, reading .env files, git init and installing NurelCode's browser.",
    "Still asked or refused: denies stay denies; coders and reviewers keep their worktree and role limits; production steps still need main's confirmation or your decision (production grants pre-approve them); a new or changed .nurel/testing.json's commands still wait for your allowing them; lessons a repository brings still wait for your acceptance.",
    "It is saved for you on this machine, for this folder only, by its real path: moving or renaming the folder turns it off. Every launch here says it is on. nurelcode permissions skip off turns it off."].join("\n")
}

/** The table for this project: its level, then what each kind of agent it runs may do. */
export function permissionsText({ workspace, registry, level }) {
  // The kinds this project's registry runs (every kind without one): main and the council always.
  const roles = Object.values(registry?.specialists ?? {}).filter((item) => item.enabled && item.kind === "agent").map(agentRole)
  const present = new Set(["main", "council members", ...!registry || roles.includes("primary") ? ["chat agents"] : [], ...!registry || roles.includes("coder") ? ["coders", "reviewers"] : [],
    ...!registry || roles.some((role) => !["primary", "coder"].includes(role)) ? ["read-only agents"] : []])
  const rows = PERMISSION_TABLE.filter((row) => present.has(row.who)).map((row) => [row.who, row.what, level === "skip" && row.skip ? row.skip : row.action])
  const width = Math.max(...rows.map((row) => row[0].length))
  return [`Permissions in ${workspace} · prompts: ${level === "skip" ? "skipped (saved for this folder; nurelcode permissions skip off)" : "ask (the default; nurelcode permissions skip on skips them)"}`, "",
    ...rows.map((row) => `${row[0].padEnd(width)}  ${row[2].padEnd(10)}  ${row[1]}`), "",
    "Answering a prompt: once allows that call; always allows it and every call matching its pattern (a command's first words, such as sudo *, or a folder) for every agent in this project until NurelCode restarts; reject refuses it and ends the agent's turn.",
    "--allow-all (or NURELCODE_ALLOW_ALL=1) skips main's prompts for one launch. A headless run answers no prompt: what would ask is refused and the model is told, unless prompts are skipped."].join("\n") + "\n"
}
