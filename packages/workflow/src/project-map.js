import { execFile } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { gitBinary } from "./git-binary.js"

// A few hundred tokens that tell an agent where it is before its first read: the checkout's branch,
// whether it has uncommitted changes and its last commits, the project's top level, its entry points
// and how its tests run, as its manifests say (package.json, pyproject.toml, Cargo.toml, go.mod, a
// Makefile). Built from the files and git alone, no model; frozen with main's session lessons
// (src/lessons.js lessonSnapshots), and with a coder's assignment (src/goal-plugin.js), so a file or
// commit added later never changes a running session's prompt. "" for a project with nothing to map.
// A library.

const MAX_MAP = 2000
// The project instructions files the runtime reads from a checkout. A coder's worktree and a
// reviewer's checkout hold committed files only, so an uncommitted change to one never reaches them.
const INSTRUCTIONS = ["AGENTS.md", "CLAUDE.md"]
const COMMITS = 5
const run = promisify(execFile)
const MAX_ENTRIES = 40
const MAX_LISTING = 600
// Folders whose packages each name entry points of their own (a monorepo's).
const PACKAGE_FOLDERS = ["packages", "apps"]
const SKIPPED = new Set(["node_modules", "__pycache__", "target", "dist", "build", "coverage", "venv"])

/** The project map of `workspace`, or "". */
export async function projectMap(workspace) {
  const top = (await readdir(workspace, { withFileTypes: true }).catch(() => [])).filter((entry) => !entry.name.startsWith(".") && !SKIPPED.has(entry.name))
    .map((entry) => entry.isDirectory() ? `${entry.name}/` : entry.name).sort((a, b) => Number(!a.endsWith("/")) - Number(!b.endsWith("/")) || a.localeCompare(b))
  if (!top.length) return ""
  const nested = (await Promise.all(PACKAGE_FOLDERS.filter((folder) => top.includes(`${folder}/`)).map(async (folder) =>
    (await readdir(path.join(workspace, folder), { withFileTypes: true }).catch(() => [])).filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => `${folder}/${entry.name}`).sort()))).flat()
  const manifests = await Promise.all(["", ...nested].map(async (folder) => ({ folder, json: await readFile(path.join(workspace, folder, "package.json"), "utf8").then(JSON.parse).catch(() => undefined) })))
  const text = (name) => readFile(path.join(workspace, name), "utf8").catch(() => "")
  const [pyproject, cargo, gomod, makefile] = await Promise.all(["pyproject.toml", "Cargo.toml", "go.mod", "Makefile"].map(text))
  const entries = [...manifests.flatMap((manifest) => nodeEntries(manifest.folder, manifest.json)),
    ...[...(pyproject.split(/^\[/m).find((section) => section.startsWith("project.scripts]")) ?? "").matchAll(/^\s*([\w.-]+)\s*=\s*"([\w.:-]+)"\s*$/gm)]
      .map((match) => `${match[1]}: ${match[2]}`).slice(0, 5),
    ...cargo ? top.includes("src/") ? ["src/main.rs or src/lib.rs (Cargo)"] : ["Cargo.toml"] : [],
    ...gomod ? [top.includes("cmd/") ? "cmd/* (Go)" : "main package (Go)"] : []]
  const scripts = manifests[0].json?.scripts ?? {}
  const runner = top.includes("pnpm-lock.yaml") ? "pnpm" : top.includes("yarn.lock") ? "yarn" : top.includes("bun.lock") || top.includes("bun.lockb") ? "bun run" : "npm"
  const tests = [...typeof scripts.test === "string" ? [`${runner} test`] : [],
    ...pyproject && (/\[tool\.pytest/.test(pyproject) || top.includes("tests/")) ? ["pytest"] : [],
    ...cargo ? ["cargo test"] : [], ...gomod ? ["go test ./..."] : [], ...(/^test:/m.test(makefile) ? ["make test"] : [])]
  // A prefix of the listing within MAX_LISTING characters, the rest counted.
  const shown = top.slice(0, MAX_ENTRIES).filter((_, index, list) => list.slice(0, index + 1).join(", ").length <= MAX_LISTING)
  const map = [`Project map (${path.basename(workspace)}, as it was when this session started; read files for detail):`,
    ...await gitState(workspace),
    `Top level: ${shown.join(", ")}${top.length > shown.length ? `, and ${top.length - shown.length} more` : ""}`,
    ...nested.length ? [`Packages: ${nested.join(", ")}`] : [],
    ...entries.length ? [`Entry points: ${[...new Set(entries)].join("; ")}`] : [],
    `Tests: ${tests.join(", ") || "no test command in the project's manifests"}`].join("\n")
  return map.length > MAX_MAP ? `${map.slice(0, MAX_MAP - 1)}…` : map
}

// The checkout's git state: its branch, whether it has uncommitted changes, an instructions file
// whose changes other checkouts do not see, and its last few commit subjects; none outside a repository.
async function gitState(workspace) {
  const git = (args) => run(gitBinary(), ["-C", workspace, "--no-optional-locks", ...args], { timeout: 5000, maxBuffer: 1 << 20 }).then((result) => result.stdout.trimEnd())
  if (await git(["rev-parse", "--is-inside-work-tree"]).catch(() => "") !== "true") return []
  const [branch, status, log] = await Promise.all([git(["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => "(detached HEAD)"),
    git(["status", "--porcelain"]).catch(() => ""), git(["log", `-${COMMITS}`, "--format=%s"]).catch(() => "")])
  const changed = status.split("\n").filter(Boolean)
  const unshared = INSTRUCTIONS.filter((name) => changed.some((line) => line.slice(3) === name))
  return [`Git: branch ${branch}, ${changed.length ? `${changed.length} uncommitted change${changed.length === 1 ? "" : "s"}` : "no uncommitted changes"}`,
    ...unshared.length ? [`${unshared.join(" and ")} ${unshared.length === 1 ? "has" : "have"} uncommitted changes, which coders and reviewers do not see: their checkouts hold committed files only.`] : [],
    ...log ? [`Recent commits: ${log.split("\n").map((subject) => subject.length > 80 ? `${subject.slice(0, 79)}…` : subject).join("; ")}`] : []]
}

// A package.json's own entry points, named from the project's top: its commands (bin), its module
// (main, or exports as one path) and its start script.
function nodeEntries(folder, json) {
  if (!json) return []
  const at = (file) => path.posix.join(folder, file)
  const bins = typeof json.bin === "string" ? [`${json.name ?? "bin"}: ${at(json.bin)}`]
    : json.bin && typeof json.bin === "object" ? Object.entries(json.bin).filter(([, file]) => typeof file === "string").map(([name, file]) => `${name}: ${at(file)}`) : []
  const main = typeof json.main === "string" ? json.main : typeof json.exports === "string" ? json.exports : undefined
  return [...bins.slice(0, 6), ...main ? [`${json.name ?? folder} module: ${at(main)}`] : [],
    ...typeof json.scripts?.start === "string" ? [`${folder ? `${folder}: ` : ""}start: ${json.scripts.start}`] : []]
}
