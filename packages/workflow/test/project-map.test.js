import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { applyLesson, lessonSnapshots } from "../src/lessons.js"
import { goalTools } from "../src/goal-tools.js"
import { projectMap } from "../src/project-map.js"
import { admissionFixture } from "./fixtures/admission.js"
import goalPlugin from "../src/goal-plugin.js"
import { admissionHooks } from "../src/team-admission-hooks.js"
import { runGit } from "../src/team-worktree.js"

async function project(t, files) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-project-map-")))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await Promise.all(Object.entries(files).map(async ([name, text]) => {
    await mkdir(path.dirname(path.join(directory, name)), { recursive: true })
    await writeFile(path.join(directory, name), text)
  }))
  return directory
}

test("the project map names the top level, each package's entry points and the test command, in a few hundred tokens", async (t) => {
  const directory = await project(t, {
    "package.json": JSON.stringify({ name: "shop", scripts: { test: "node test/run.js", start: "node server.js" }, workspaces: ["packages/*"] }),
    "pnpm-lock.yaml": "", "README.md": "# Shop", ".env": "SECRET=1", "node_modules/left-pad/index.js": "", "src/server.js": "",
    "packages/api/package.json": JSON.stringify({ name: "@shop/api", main: "src/index.js", bin: { "shop-api": "bin/api.js" } }),
    "packages/web/package.json": JSON.stringify({ name: "@shop/web", exports: "./dist/index.js" }),
    ".nurel/goal.json": "{}",
  })
  assert.equal(await projectMap(directory), [
    `Project map (${path.basename(directory)}, as it was when this session started; read files for detail):`,
    "Top level: packages/, src/, package.json, pnpm-lock.yaml, README.md",
    "Packages: packages/api, packages/web",
    "Entry points: start: node server.js; shop-api: packages/api/bin/api.js; @shop/api module: packages/api/src/index.js; @shop/web module: packages/web/dist/index.js",
    "Tests: pnpm test",
  ].join("\n"), "hidden files, installed modules and the harness's own folder are left out")
  const python = await project(t, { "pyproject.toml": "[project]\nname = \"tool\"\n\n[project.scripts]\ntool = \"tool.cli:main\"\n\n[tool.ruff]\nline-length = \"100\"\n", "tests/test_cli.py": "", "Makefile": "test:\n\tpytest\n" })
  assert.match(await projectMap(python), /\nEntry points: tool: tool\.cli:main\nTests: pytest, make test$/, "only [project.scripts] names entry points")
  const go = await project(t, { "go.mod": "module example.com/x", "cmd/x/main.go": "", "Cargo.toml": "[package]", "src/main.rs": "" })
  assert.match(await projectMap(go), /Entry points: src\/main\.rs or src\/lib\.rs \(Cargo\); cmd\/\* \(Go\)\nTests: cargo test, go test \.\/\.\.\.$/)
  const bare = await project(t, { "notes.txt": "" })
  assert.match(await projectMap(bare), /Tests: no test command in the project's manifests$/)
  assert.equal(await projectMap(await project(t, { ".nurel/goal.json": "{}" })), "", "nothing to map")
  const crowded = await project(t, Object.fromEntries(Array.from({ length: 300 }, (_, n) => [`file-with-a-rather-long-name-${String(n).padStart(3, "0")}.md`, ""])))
  const map = await projectMap(crowded)
  assert.ok(map.length <= 1500, `${map.length} characters`)
  assert.match(map, /^Top level: (?:file-with-a-rather-long-name-\d{3}\.md, )+and \d+ more$/m)
})

test("the map is frozen with the session's lessons and joins main's system prompt before the environment block; a new session sees today's project", async (t) => {
  const directory = await project(t, { "package.json": JSON.stringify({ scripts: { test: "vitest" } }), "src/app.js": "", ".nurel/goal.json": "{}" })
  await applyLesson(directory, { text: "Run the tests before a commit." })
  const snapshots = lessonSnapshots(directory)
  const frozen = await snapshots.take("ses_a")
  assert.ok(frozen.startsWith(`${await projectMap(directory)}\n\nProject lessons`), frozen)
  await writeFile(path.join(directory, "added.js"), "")
  assert.equal(await lessonSnapshots(directory).take("ses_a"), frozen, "a restarted process reads the frozen map")
  assert.match(await snapshots.take("ses_b"), /Top level: src\/, added\.js, package\.json/, "a new session maps the project as it is")
  const environment = `You are powered by the model named m. The exact model ID is m.\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: ${directory}\n  Workspace root folder: ${directory}\n  Is directory a git repo: no\n  Platform: darwin\n  Today's date: Tue Oct 20 2026\n</env>`
  const goal = admissionFixture(goalTools({ client: {}, directory, worktree: directory }, { workspace: directory, coordinator: "nurel" }))
  await goal.admit({ sessionID: "ses_a", agent: "nurel" }, { message: { id: "msg_a", role: "user" }, parts: [{ type: "text", text: "Fix the app" }], sessionID: "ses_a", agent: "nurel" })
  const output = { system: [`You are nurel.\n${environment}`] }
  await goal.system({ sessionID: "ses_a" }, output)
  assert.equal(output.system[0], `You are nurel.\n${frozen}\n\n${environment}`)
})

// A checkout's branch, its uncommitted work and its last commits were left for the agent to find with git.
test("in a git checkout the map names the branch, uncommitted changes, an instructions file other checkouts miss, and the last commits", async (t) => {
  const directory = await project(t, { "package.json": JSON.stringify({ scripts: { test: "vitest" } }), "src/app.js": "" })
  const git = (...args) => runGit(directory, ["-c", "user.name=Fixture", "-c", "user.email=fixture@invalid.example", "-c", "maintenance.auto=false", ...args])
  await git("init", "-q", "-b", "main")
  await git("add", ".")
  await git("commit", "-qm", "Add the app")
  await writeFile(path.join(directory, "src/app.js"), "export {}\n")
  await git("commit", "-qam", "Export nothing yet")
  const clean = await projectMap(directory)
  assert.match(clean, /^Project map \([^\n]+\nGit: branch main, no uncommitted changes\nRecent commits: Export nothing yet; Add the app\nTop level: src\//)
  await writeFile(path.join(directory, "AGENTS.md"), "Use tabs.\n")
  assert.match(await projectMap(directory), /\nGit: branch main, 1 uncommitted change\nAGENTS\.md has uncommitted changes, which coders and reviewers do not see: their checkouts hold committed files only\.\n/)
})

test("a coder's assignment carries the project map of its worktree, taken once per admission", async (t) => {
  const workspace = await project(t, { "package.json": JSON.stringify({ scripts: { test: "vitest" } }) })
  const worktree = await project(t, { "package.json": JSON.stringify({ scripts: { test: "vitest" } }), "src/feature.js": "" })
  const hooks = await goalPlugin({ directory: workspace, client: {} }, { workspace, team: true, coordinator: "nurel" })
  t.after(() => hooks.dispose?.())
  const notes = async (actor, admission) => (await Promise.all(admissionHooks(workspace).map((callback) => callback(actor, admission, {})))).filter(Boolean)
  const coder = { role: "coder", directory: worktree, taskID: "task-1" }
  const [map] = await notes(coder, { id: "adm_1", kind: "task" })
  assert.equal(map, await projectMap(worktree))
  assert.match(map, /Top level: src\/, package\.json/)
  await writeFile(path.join(worktree, "added.js"), "")
  assert.deepEqual(await notes(coder, { id: "adm_1", kind: "task" }), [map], "a retry before the input freezes gives the same map")
  assert.deepEqual(await notes(coder, { id: "adm_2", kind: "mail" }), [], "only its assignment")
  assert.deepEqual(await notes({ role: "reviewer", directory: worktree }, { id: "adm_3", kind: "review" }), [])
})
