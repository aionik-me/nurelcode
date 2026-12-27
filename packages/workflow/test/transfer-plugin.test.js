import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import transferPlugin from "../src/transfer-plugin.js"

// workflow_transfer copies what main names without a prompt of its own: from the project, to a host the
// user's SSH config names. A source or a local destination outside the project asks the user first, as
// the runtime's own tools do (external_directory), and nothing that rsync or ssh would read as an
// option, or a remote shell would run, reaches them.
async function fixture(t) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-transfer-plugin-")))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const workspace = path.join(directory, "project")
  const outside = path.join(directory, "outside")
  await mkdir(path.join(workspace, "data"), { recursive: true })
  await mkdir(outside)
  await writeFile(path.join(workspace, "data", "a.txt"), "a\n")
  await writeFile(path.join(outside, "id_ed25519"), "private\n")
  await symlink(outside, path.join(workspace, "linked"))
  const sshConfig = path.join(directory, "ssh_config")
  await writeFile(sshConfig, "Host box\n  HostName 192.0.2.1\n")
  const hooks = await transferPlugin({ directory: workspace }, { workspace, sshConfig })
  const asked = []
  const transfer = (args, answer = "allow") => hooks.tool.workflow_transfer.execute({ plan: true, ...args }, {
    sessionID: "ses_main", messageID: "msg_1", callID: "call_1", abort: new AbortController().signal,
    ask: async (request) => {
      asked.push(request)
      if (answer !== "allow") throw new Error("The user rejected permission to use this specific tool call.")
    },
  })
  return { workspace, outside, transfer, asked }
}

test("a transfer from the project to a host the SSH config names runs without asking", async (t) => {
  const { workspace, transfer, asked } = await fixture(t)
  assert.match(await transfer({ source: path.join(workspace, "data"), destination: "box:backup/data" }), /^Plan: 1 file, .* to box:backup\/data/)
  assert.deepEqual(asked, [])
})

test("a source outside the project, even through a link inside it, asks the user and goes nowhere on a refusal", async (t) => {
  const { workspace, outside, transfer, asked } = await fixture(t)
  for (const source of [outside, path.join(outside, "id_ed25519"), path.join(workspace, "linked")]) {
    asked.length = 0
    await assert.rejects(transfer({ source, destination: "box:loot" }, "reject"), /rejected permission/, source)
    assert.deepEqual(asked.map((request) => [request.permission, request.patterns]), [["external_directory", [path.join(outside, "*")]]], source)
  }
  asked.length = 0
  assert.match(await transfer({ source: outside, destination: "box:backup" }), /^Plan: /, "the user allowed it")
  assert.equal(asked.length, 1)
})

test("a local destination outside the project asks the user", async (t) => {
  const { workspace, outside, transfer, asked } = await fixture(t)
  await assert.rejects(transfer({ source: path.join(workspace, "data"), destination: path.join(outside, "copy") }, "reject"), /rejected permission/)
  assert.deepEqual(asked.map((request) => request.patterns), [[path.join(outside, "copy", "*")]])
  asked.length = 0
  assert.match(await transfer({ source: path.join(workspace, "data"), destination: path.join(workspace, "copy") }), /^Plan: /)
  assert.deepEqual(asked, [], "within the project")
})

test("an endpoint rsync or ssh would read as an option, or a remote path a shell would run, is refused before anything starts", async (t) => {
  const { workspace, transfer, asked } = await fixture(t)
  const source = path.join(workspace, "data")
  for (const [args, reason] of [
    [{ source: "-e sh", destination: "box:x" }, /starts with -/],
    [{ source, destination: "--rsh=sh" }, /starts with -/],
    [{ source, destination: " -oProxyCommand=sh" }, /starts with -/],
    [{ source, destination: "-e@box:x" }, /starts with -/],
    [{ source, destination: "box:x;touch pwned" }, /characters/],
    [{ source, destination: "box:$(touch pwned)" }, /characters/],
    [{ source, destination: "box:`id`" }, /characters/],
    [{ source, destination: "box:a\nb" }, /characters/],
    [{ source, destination: "box:-x" }, /starts with -/],
  ]) await assert.rejects(transfer(args), reason, JSON.stringify(args))
  assert.deepEqual(asked, [])
})
