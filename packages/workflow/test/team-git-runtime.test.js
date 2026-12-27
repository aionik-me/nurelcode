import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { cli } from "../src/engine/index.js"
import { privateEnvironment } from "../src/privacy.js"
import { runGit } from "../src/team-worktree.js"
import { seedRuntimePlugins, withRuntimeFixture } from "./fixtures/runtime-process.js"

const executable = process.env.NURELCODE_TEST_OPENCODE

test("installed runtime: coder Git keeps its worktree branch and distinguishes refs from file restores", { skip: !executable, timeout: 60000 }, (t) =>
  withRuntimeFixture({ name: "team-git-policy", runtime: executable, signal: t.signal, timeout: 55000, keep: Boolean(process.env.NUREL_KEEP_EVIDENCE) }, async ({ directory, run }) => {
    for (const folder of ["home", "config", "data", "cache", "state", "project"]) await mkdir(path.join(directory, folder), { recursive: true })
    await seedRuntimePlugins(directory)
    const project = path.join(directory, "project")
    await runGit(project, ["init", "-q", "-b", "main"])
    await runGit(project, ["config", "user.name", "Git policy fixture"])
    await runGit(project, ["config", "user.email", "fixture@invalid.example"])
    await mkdir(path.join(project, "src"))
    for (const file of ["LICENSE", "branch.js", "src/plain"]) await writeFile(path.join(project, file), "base\n")
    await writeFile(path.join(project, ".gitignore"), ".nurel/\n")
    await runGit(project, ["add", "."])
    await runGit(project, ["commit", "-qm", "fixture base"])
    await runGit(project, ["branch", "branch.js"])
    const checkout = path.join(project, ".nurel/worktrees/task-git")
    await mkdir(path.dirname(checkout), { recursive: true })
    await runGit(project, ["worktree", "add", "-qb", "nurel-git-fixture", checkout])
    await writeFile(path.join(checkout, "src/plain"), "task change\n")
    await runGit(checkout, ["add", "."])
    await runGit(checkout, ["commit", "-qm", "fixture task change"])
    const head = (await runGit(checkout, ["rev-parse", "HEAD"])).toString()
    const cases = [
      ["git reset main", true], ["git checkout branch.js", true],
      ["git checkout LICENSE", false], ["git checkout src", false],
      ["git reset LICENSE", false], ["git checkout -- branch.js", false],
      ["git -C src checkout plain", false], ["cd src && git checkout plain", false],
    ]
    const output = path.join(project, "git-policy-result.json")
    const plugin = path.join(project, "probe.mjs")
    // The plugin exports only its plugin. The policy remains an ordinary library, as in NurelCode.
    await writeFile(plugin, `import {writeFile} from "node:fs/promises"
import {coderGitRefusal} from ${JSON.stringify(new URL("../src/team-tools.js", import.meta.url).href)}
export default async function () {
  const results=[]
  for (const [command,expected] of ${JSON.stringify(cases)}) {
    const refusal=await coderGitRefusal(command,${JSON.stringify(checkout)})
    results.push({command,expected,refused:Boolean(refusal),reason:refusal??null})
  }
  await writeFile(${JSON.stringify(output)},JSON.stringify({pid:process.pid,executable:process.execPath,bun:process.versions.bun,results},null,2)+"\\n")
  return {}
}
`)
    const result = await run(executable, cli.config(), { cwd: project, env: { ...privateEnvironment(), HOME: path.join(directory, "home"), XDG_CONFIG_HOME: path.join(directory, "config"),
      XDG_DATA_HOME: path.join(directory, "data"), XDG_CACHE_HOME: path.join(directory, "cache"), XDG_STATE_HOME: path.join(directory, "state"), NURELCODE_KEY_STORE: "file",
      OPENCODE_DISABLE_PROJECT_CONFIG: "true", OPENCODE_CONFIG_CONTENT: JSON.stringify({ $schema: "https://opencode.ai/config.json", plugin: [pathToFileURL(plugin).href] }) } },
    { name: "native-git-policy", timeout: 35000, stdout: "file" })
    const seen = JSON.parse(await readFile(output, "utf8"))
    const api = JSON.parse(await readFile(path.join(directory, "config/opencode/package.json"), "utf8")).dependencies["@opencode-ai/plugin"]
    t.diagnostic(JSON.stringify({ directory, runnerPID: result.pid, nativePID: seen.pid, executable: seen.executable, nativeExit: result.code, api, output }))
    assert.ok(Number.isSafeInteger(seen.pid) && seen.pid > 0, "the configured runtime evaluated the fresh probe")
    assert.equal(result.code, 0)
    assert.deepEqual(seen.results.map((item) => [item.command, item.refused]), cases)
    assert.equal((await runGit(checkout, ["rev-parse", "HEAD"])).toString(), head)
    assert.equal((await runGit(checkout, ["symbolic-ref", "--short", "HEAD"])).toString().trim(), "nurel-git-fixture")
  }))
