import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { removeLast } from "./fixtures/remove-last.js"

const execute = promisify(execFile)
const script = fileURLToPath(new URL("./fixture-imports.js", import.meta.url))
const flags = ["--experimental-vm-modules", "--disable-warning=ExperimentalWarning", script]
const python = spawnSync("python3", ["--version"]).status === 0 ? false : "python3 is needed to read the Python runners"

test("every file a test, fixture, probe driver or Python runner names resolves without running it", { skip: python }, async () => {
  const result = await execute(process.execPath, flags)
  assert.match(result.stdout, /Checked \d+ JavaScript files \(\d+ relative references\) and \d+ Python runners \(\d+ references\)/)
})

test("the fixture guard catches a removed adapter import while leaving top-level code unevaluated", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-fixture-imports-"))
  removeLast(t, directory)
  await mkdir(path.join(directory, "fixtures/tui-stress"), { recursive: true })
  await mkdir(path.join(directory, "src/engine"), { recursive: true })
  await writeFile(path.join(directory, "src/engine/index.js"), "export const RUNTIME = {}\n")
  const provider = path.join(directory, "fixtures/tui-stress/provider.js")
  await writeFile(provider, 'import { RUNTIME } from "../../src/runtime-adapter.js"\nthrow new Error("Provider must not execute")\n')
  await assert.rejects(execute(process.execPath, [...flags, path.join(directory, "fixtures")]), (error) => {
    assert.match(error.stderr, /missing fixture import .*runtime-adapter\.js/)
    return true
  })
  await writeFile(provider, 'export { RUNTIME } from "../../src/engine/index.js"\nimport "runtime-owned-package"\nthrow new Error("Provider must not execute")\n')
  assert.match((await execute(process.execPath, [...flags, path.join(directory, "fixtures")])).stdout, /Checked 1 JavaScript files \(1 relative references\) and 0 Python runners \(0 references\)/)
})

test("the fixture guard catches a dynamic import or URL to a file that is gone, in code no test reaches", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-fixture-imports-"))
  removeLast(t, directory)
  await mkdir(path.join(directory, "fixtures/data"), { recursive: true })
  const fixture = path.join(directory, "fixtures/runtime-only.test.js")
  const guard = () => execute(process.execPath, [...flags, path.join(directory, "fixtures")])
  // The fixtures' paths go in quoted by this helper, so this file's own text names no missing file.
  const quoted = (name) => `"${name}"`
  for (const [line, message] of [[`export const later = () => import(${quoted("./gone.js")})`, /missing dynamic import \.\/gone\.js/],
    [`export const data = new URL(${quoted("./data/gone.json")}, import.meta.url)`, /missing file reference \.\/data\/gone\.json/]]) {
    await writeFile(fixture, `throw new Error("A skipped test must not execute")\n${line}\n`)
    await assert.rejects(guard(), (error) => {
      assert.match(error.stderr, message)
      return true
    })
  }
  await writeFile(fixture, `throw new Error("A skipped test must not execute")\nexport const data = new URL(${quoted("./data/")}, import.meta.url)\nexport const later = () => import(\`./\${"x"}.js\`)\n`)
  assert.match((await guard()).stdout, /Checked 1 JavaScript files \(1 relative references\)/, "a folder may be named; a computed path is not a literal reference")
})

test("the fixture guard reads a Python runner's paths from __file__ and its imports without running it", { skip: python }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-fixture-imports-"))
  removeLast(t, directory)
  await mkdir(path.join(directory, "fixtures/ui"), { recursive: true })
  await mkdir(path.join(directory, "src"), { recursive: true })
  await writeFile(path.join(directory, "fixtures/ui/setup.js"), "export {}\n")
  await writeFile(path.join(directory, "fixtures/ui/helper.py"), "VALUE = 1\n")
  await writeFile(path.join(directory, "src/driver.py"), "")
  const runner = path.join(directory, "fixtures/ui/run.py")
  const guard = () => execute(process.execPath, [...flags, path.join(directory, "fixtures")])
  const header = 'raise SystemExit("A runner must not run")\nimport json, os\nfrom pathlib import Path\n'
  for (const [line, message] of [['Path(__file__).with_name("gone.js")', /run\.py: missing file reference gone\.js/],
    ['Path(__file__).resolve().parents[2] / "src/gone.py"', /run\.py: missing file reference \.\.\/\.\.\/src\/gone\.py/],
    ['os.path.join(os.path.dirname(__file__), "gone.py")', /run\.py: missing file reference gone\.py/],
    ["import not_a_module_anywhere", /run\.py: imports not_a_module_anywhere, neither in Python's standard library nor beside it/]]) {
    await writeFile(runner, `${header}${line}\n`)
    await assert.rejects(guard(), (error) => {
      assert.match(error.stderr, message)
      return true
    })
  }
  await writeFile(runner, `${header}import helper\nPath(__file__).with_name("setup.js")\nPath(__file__).resolve().parents[2] / "src/driver.py"\nos.path.join(os.path.dirname(__file__), "helper.py")\n`)
  assert.match((await guard()).stdout, /and 2 Python runners \(\d+ references\)/)
})
