import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { nurelFolders } from "./folders.js"

// Permission prompts by project: the user's own choice for a folder, kept per user OUTSIDE every
// project (the per-user state folder, beside the testing.json trust ledger, src/test-tiers.js) and
// keyed by the folder's real path, so nothing a repository holds can turn prompts off, and a moved or
// renamed folder starts asking again. The levels:
//   ask   the default: every prompt shows.
//   skip  main's and the chat agents' asks become allows, as nurelcode --allow-all does for main;
//         what ALWAYS_ASK names still asks, every deny stays a deny, coders and reviewers keep their
//         limits and the production guard its rules (production steps are not permission prompts).
//         Two other ledgers of the user's are never touched: the testing.json trust (src/test-tiers.js:
//         commands from a version of the file the user has not allowed are refused everywhere but the
//         task start's testing_commands ask, which stays an ask) and the lessons acceptance
//         (lessons-trust.json, src/lessons.js): a skip accepts no lesson.
// Nothing goes beyond skip: no level removes a deny or the always-asks.
export const LEVELS = ["ask", "skip"]

// Permissions that ask even when prompts are skipped (allow-all or a project's skip), each because
// it grants something a skip must never hand over unseen: testing_commands runs the commands a
// repository's .nurel/testing.json names, once per content of that file (src/test-tiers.js
// testingTrust; nurelcode testing trust allows it without a task). outside_key_guard, the key
// guard's ask before a command runs outside the sandbox that hides NurelCode's saved provider keys
// (sudo, for one), joins them when it lands: allowing it grants reading those keys.
export const ALWAYS_ASK = ["testing_commands"]

// Commands that run as another user or change the machine rather than the project: main and chat
// agents are asked before them (src/config.js); coders, whom nobody can answer during a task, are
// refused them unless main granted it for the task (src/team-tools.js coderSystemRefusal).
export const PRIVILEGED = ["sudo *", "sudoedit *", "doas *", "su *", "pkexec *", "run0 *"]
// Installs for the whole machine or the user rather than the project.
export const GLOBAL_INSTALLS = ["npm install -g *", "npm i -g *", "npm install --global *", "npm i --global *", "pnpm add -g *", "pnpm add --global *",
  "yarn global *", "bun add -g *", "bun install -g *", "pip install --user *", "pip3 install --user *", "pip install --break-system-packages *", "pip3 install --break-system-packages *",
  "pipx install *", "brew install *", "apt install *", "apt-get install *", "dnf install *", "yum install *", "pacman -S *", "cargo install *", "gem install *", "go install *"]
// Unpacking system packages beside a program, as main once did for a browser's libraries, changes
// what runs outside the project too: NurelCode provides the browser (workflow_app_view).
export const SYSTEM_UNPACKING = ["apt-get download *", "apt download *", "dpkg-deb -x *", "dpkg-deb --extract *", "dnf download *", "rpm2cpio *", "patchelf *"]
export const MACHINE_COMMANDS = [...PRIVILEGED, ...GLOBAL_INSTALLS, ...SYSTEM_UNPACKING]

/**
 * An agent's permission without its prompts: each ask an allow, every deny and allow as it was, and
 * each ALWAYS_ASK permission an ask, last, so it wins over any rule before it.
 */
export function promptless(permission) {
  const allow = (action) => action === "ask" ? "allow" : action
  return { ...Object.fromEntries(Object.entries(permission).filter(([name]) => !ALWAYS_ASK.includes(name)).map(([name, value]) => [name,
    typeof value === "string" ? allow(value) : Object.fromEntries(Object.entries(value).map(([pattern, action]) => [pattern, allow(action)]))])),
  ...Object.fromEntries(ALWAYS_ASK.map((name) => [name, "ask"])) }
}

/** The level the user chose for this folder: "skip", or "ask" when they chose none. */
export async function projectLevel(workspace, env = process.env) {
  const saved = await readLedger(env)
  return saved[await realFolder(workspace)]?.level === "skip" ? "skip" : "ask"
}

/** Saves the level for this folder (ask removes its entry). Resolves the folder's real path. */
export async function setProjectLevel(workspace, level, env = process.env) {
  if (!LEVELS.includes(level)) throw new Error(`Unknown permission level ${level}: use ${LEVELS.join(" or ")}`)
  const key = await realFolder(workspace)
  const others = Object.fromEntries(Object.entries(await readLedger(env)).filter(([folder]) => folder !== key))
  await writeLedger(env, level === "ask" ? others : { ...others, [key]: { level, since: new Date().toISOString() } })
  return key
}

/** Every folder with a level of its own: { folder, level, since, exists }, by folder. */
export async function savedLevels(env = process.env) {
  return Object.entries(await readLedger(env)).map(([folder, entry]) => ({ folder, level: entry.level, since: entry.since, exists: existsSync(folder) }))
    .sort((a, b) => a.folder.localeCompare(b.folder))
}

/** Every folder back to asking. Resolves how many had a level of their own. */
export async function clearLevels(env = process.env) {
  const count = Object.keys(await readLedger(env)).length
  await writeLedger(env, {})
  return count
}

export const permissionsFile = (env = process.env) => path.join(nurelFolders(env).state, "permissions.json")

async function readLedger(env) {
  const saved = await readFile(permissionsFile(env), "utf8").then(JSON.parse).catch(() => ({}))
  return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {}
}

async function writeLedger(env, entries) {
  const file = permissionsFile(env)
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, file)
}

// A folder's real path, so a link to it is the same project; a folder that does not exist keeps its name.
const realFolder = (folder) => realpath(path.resolve(folder)).catch(() => path.resolve(folder))
