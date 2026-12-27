import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { niceCommand } from "../src/machine-pool.js"
import { checkShellLaunch } from "../src/shell-workdir.js"
import { removeLast } from "./fixtures/remove-last.js"

test("the folder check advises on literal returns only and never changes the command", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-folder-check-")))
  removeLast(t, workspace)
  await mkdir(path.join(workspace, "one folder"))
  await symlink("one folder", path.join(workspace, "link"))
  const command = 'cd "one folder" && pwd && cd ..'
  const args = Object.freeze({ command: niceCommand(command, 5), workdir: workspace })
  await assert.rejects(checkShellLaunch(workspace, args), /Nothing ran.*one folder/)
  for (const command of ["cd ..", "cd link && cd ..", "cd missing && cd ..", 'cd "$dir" && cd ..',
    "cd 'one folder' && cd .. && cd ..", "echo 'cd demo && cd ..'", "(cd 'one folder' && pwd) && cd ..",
    "cat <<EOF\ncd 'one folder'\ncd ..\nEOF", "cd 'one folder' || exit; cd .."])
    await checkShellLaunch(workspace, Object.freeze({ command }))
  await checkShellLaunch(workspace, { workdir: "one folder", command: "cd .." })
})

test("agent previews require an explicit address before starting a Python server", async () => {
  for (const command of [
    "cd .nurel/worktrees/task-example && (nohup python3 -m http.server 8931 >preview.log 2>&1 & echo started) && sleep 1",
    "env X=1 python -m http.server --directory build",
    "python3 -u -m http.server --bind=0.0.0.0 8040",
    "bash -c 'python3 -m http.server 8040 -b ::'",
  ]) await assert.rejects(checkShellLaunch(process.cwd(), Object.freeze({ command })), /Nothing ran.*--bind 127\.0\.0\.1/, command)
  for (const command of [
    "python3 -m http.server 8040 --bind 127.0.0.1 --directory out",
    "python3 -m http.server -b ::1", "python -m http.server --help",
    "echo 'python3 -m http.server'", "python -c 'import http.server'", "grep http.server README.md",
  ]) await checkShellLaunch(process.cwd(), Object.freeze({ command }))
})
