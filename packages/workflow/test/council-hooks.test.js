import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { restrictCall, COUNCIL_TOOLS, intoSandbox } from "../src/council-hooks.js"
import { removeLast } from "./fixtures/remove-last.js"

const scope = { workspace: "/work", temporary: ["/tmp", "/private/var/folders/x"], sandbox: { ready: true, path: "/work/.nurel/council/council-0a1b2c3d/skeptic" }, wrap: (command) => `SANDBOXED(${command})` }

test("members may read, run sandboxed checks and post; every changing or directing tool is refused", async () => {
  for (const tool of ["edit", "write", "patch", "apply_patch", "multiedit", "task", "todowrite", "workflow_task_start", "workflow_task_cancel", "workflow_task_integrate",
    "workflow_task_review", "workflow_task_resume", "workflow_goal_plan", "workflow_goal_record", "workflow_plan_set", "workflow_plan_revise", "workflow_plan_complete",
    "workflow_objection_resolve", "workflow_agent_start", "workflow_agent_propose", "workflow_council_ask", "workflow_message", "question", "workflow_git_init"])
    await assert.rejects(restrictCall({ tool }, {}, scope), /Council members cannot use/, tool)
  assert.ok(COUNCIL_TOOLS.has("workflow_app_view") && COUNCIL_TOOLS.has("workflow_council_post"))
  await assert.doesNotReject(restrictCall({ tool: "read" }, { filePath: "/work/src/game.js" }, scope))
  // A post whose arguments were not valid JSON reaches the member as the runtime's repair tool, so it
  // sees the parse error and posts again; a side fork too.
  await assert.doesNotReject(restrictCall({ tool: "invalid" }, { tool: "workflow_council_post", error: "JSON parsing failed" }, scope))
  await assert.doesNotReject(restrictCall({ tool: "invalid" }, {}, { ...scope, side: true }))
  await assert.doesNotReject(restrictCall({ tool: "grep" }, { pattern: "x", path: "src" }, scope))
  await assert.rejects(restrictCall({ tool: "read" }, { filePath: "/Users/me/.ssh/id_ed25519" }, scope), /inside the project/)
  await assert.rejects(restrictCall({ tool: "read" }, { filePath: "../../etc/passwd" }, scope), /inside the project/, "relative paths resolve against the project")
  await assert.rejects(restrictCall({ tool: "glob" }, { pattern: "*", path: "../.." }, scope), /inside the project/)
  await assert.doesNotReject(restrictCall({ tool: "read" }, { filePath: "/tmp/out.log" }, scope))
})

test("reads compare real locations, so a link inside the project that points outside is refused", async (t) => {
  // tmpdir() is itself behind a symlink on macOS (/var -> /private/var); the workspace is given
  // through it on purpose.
  const root = await mkdtemp(path.join(tmpdir(), "nurel-council-hooks-"))
  removeLast(t, root)
  const workspace = path.join(root, "work")
  await mkdir(path.join(workspace, "src"), { recursive: true })
  await mkdir(path.join(root, "secret"))
  await writeFile(path.join(workspace, "src", "game.js"), "export const score = 1\n")
  await writeFile(path.join(root, "secret", "key"), "secret\n")
  await symlink(path.join(root, "secret"), path.join(workspace, "linked"))
  const local = { ...scope, workspace, temporary: [] }
  await assert.doesNotReject(restrictCall({ tool: "read" }, { filePath: "src/game.js" }, local))
  await assert.doesNotReject(restrictCall({ tool: "read" }, { filePath: path.join(await realpath(workspace), "src", "game.js") }, local))
  await assert.rejects(restrictCall({ tool: "read" }, { filePath: path.join(workspace, "linked", "key") }, local), /inside the project/)
  await assert.rejects(restrictCall({ tool: "read" }, { filePath: "linked/key" }, local), /inside the project/)
  await assert.rejects(restrictCall({ tool: "grep" }, { pattern: "secret", path: "linked" }, local), /inside the project/)
  await assert.rejects(restrictCall({ tool: "read" }, { filePath: "linked/not-yet.txt" }, local), /inside the project/, "a missing file is located through its real folder")
})

test("bash runs in the member's sandbox, wrapped, with main's paths moved there, and is refused without a sandbox", async () => {
  const args = { command: "cd /work && npm test", description: "tests" }
  await restrictCall({ tool: "bash" }, args, scope)
  assert.equal(args.workdir, scope.sandbox.path)
  assert.equal(args.command, `SANDBOXED(cd ${scope.sandbox.path} && npm test)`)
  assert.equal(intoSandbox(`ls ${scope.sandbox.path}/src /work/src`, "/work", scope.sandbox.path), `ls ${scope.sandbox.path}/src ${scope.sandbox.path}/src`, "a path already in the sandbox is not moved twice")
  assert.equal(intoSandbox("cp /work-old/a /work/a /backup/work/a --to=/work", "/work", scope.sandbox.path), `cp /work-old/a ${scope.sandbox.path}/a /backup/work/a --to=${scope.sandbox.path}`, "only whole paths move")
  await assert.rejects(restrictCall({ tool: "bash" }, { command: "ls" }, { ...scope, sandbox: { ready: false, reason: "not a Git repository with a commit: read-only council" } }),
    { message: "Commands are unavailable: not a Git repository with a commit: read-only council. Instead, read the files and the brief; ask main for facts you need (request: { question }); mark command-dependent points unverified" },
    "the refusal gives its reason and what to do instead")
  await assert.rejects(restrictCall({ tool: "bash" }, { command: "ls" }, { ...scope, wrap: () => null }), /cannot be confined/)
})

test("a /btw side fork only reads, and a refused call tells it that it is the side fork and should just answer", async () => {
  const side = { ...scope, side: true, sandbox: { ready: false, reason: "a side question reads files and runs no commands" } }
  for (const tool of ["workflow_inbox", "workflow_task_status", "workflow_goal_status", "workflow_council_post", "bash", "edit", "task", "webfetch"])
    await assert.rejects(restrictCall({ tool }, { command: "ls" }, side), new RegExp(`^Error: You are the /btw side fork, not main, so ${tool} is not available here\\. Do not continue main's work: answer the user's side question`), tool)
  await assert.doesNotReject(restrictCall({ tool: "read" }, { filePath: "/work/src/game.js" }, side))
  await assert.doesNotReject(restrictCall({ tool: "grep" }, { pattern: "score", path: "src" }, side))
  await assert.rejects(restrictCall({ tool: "read" }, { filePath: "/Users/me/.ssh/id_ed25519" }, side), /inside the project/, "its reads keep the members' bounds")
})
