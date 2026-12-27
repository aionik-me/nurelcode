import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { affectedTests } from "./affected.js"
import { removeLast } from "./fixtures/remove-last.js"

const packageDir = fileURLToPath(new URL("..", import.meta.url))
const python = spawnSync("python3", ["--version"]).status === 0 ? false : "python3 is needed to read the Python runners"
// The fixture packages' specifiers go in quoted by this helper, so this file's own text names no file
// they name (test/fixture-imports.js checks every relative specifier a test file's text shows).
const quoted = (name) => `"${name}"`

// Image paste must always work, and the --paste scenario is its only automated check: it drives
// the whole app through a Python PTY driver (test/fixtures/agent-manager-ui/run.py starts
// src/entry.js), so a change to anything the app runs selects it.
test("a change to the terminal UI or anything the paste scenario starts selects the image paste check", { skip: python }, async () => {
  const ui = (await readdir(path.join(packageDir, "src", "ui"))).map((name) => path.join("src", "ui", name))
  const files = [...ui, "src/tui.jsx", "src/tui-app.jsx", "src/tui-config.js", "src/entry.js", "src/cli.js", "src/engine/v1/tui.js",
    "src/attachment-plugin.js", "src/image-library.js", "test/tui-agent-manager.js", "test/fixtures/agent-manager-ui/run.py"]
  const result = affectedTests(packageDir, files.map((file) => path.join(packageDir, file)), ["test/tui-paste.test.js"])
  assert.deepEqual(result.unreached.map((file) => path.relative(packageDir, file)), [])
})

test("a plugin a launch config names reaches only the tests that can load it", { skip: python }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-affected-"))
  removeLast(t, directory)
  await write(directory, {
    "src/config.js": `export const plugins = [new URL(${quoted("./team-plugin.js")}, import.meta.url).href]\nexport const server = new URL(${quoted("./mcp.js")}, import.meta.url)\n`,
    "src/team-plugin.js": `import { shared } from ${quoted("./broker.js")}\nexport default async () => ({ shared })\n`,
    "src/broker.js": "export const shared = 1\n",
    "src/mcp.js": "",
    "test/builds.test.js": `import { plugins } from ${quoted("../src/config.js")}\n`,
    "test/runtime.test.js": `import { plugins } from ${quoted("../src/config.js")}\nconst runtime = process.env.NURELCODE_TEST_OPENCODE\n`,
    "test/stand-in.test.js": `import { plugins } from ${quoted("../src/config.js")}\nawait import(plugins[0])\n`,
    "test/tools.test.js": `import { load } from ${quoted("./fixtures/tools.js")}\n`,
    "test/fixtures/tools.js": `import { plugins } from ${quoted("../../src/config.js")}\nexport const load = () => Promise.all(plugins.map((url) => import(url)))\n`,
    "test/direct.test.js": `import plugin from ${quoted("../src/team-plugin.js")}\n`,
    "test/named.test.js": `import { readFileSync } from "node:fs"\nconst root = new URL(${quoted("../")}, import.meta.url)\nreadFileSync(new URL(${quoted("src/broker.js")}, root))\n`,
  })
  const tests = ["builds", "direct", "named", "runtime", "stand-in", "tools"].map((name) => `test/${name}.test.js`)
  const selected = (file) => affectedTests(directory, [path.join(directory, file)], tests).selected.map((name) => path.basename(name, ".test.js"))
  assert.deepEqual(selected("src/config.js"), ["builds", "runtime", "stand-in", "tools"])
  assert.deepEqual(selected("src/mcp.js"), ["builds", "runtime", "stand-in", "tools"], "a file a config names that is not a plugin stays an edge")
  assert.deepEqual(selected("src/team-plugin.js"), ["direct", "runtime", "stand-in", "tools"], "building the config runs no plugin")
  assert.deepEqual(selected("src/broker.js"), ["direct", "named", "runtime", "stand-in", "tools"], "a file named by its path from the package is reached")
})

test("a Python runner reaches the files it builds from its own location and the modules beside it", { skip: python }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-affected-"))
  removeLast(t, directory)
  await write(directory, {
    "src/entry.js": `import { plugins } from ${quoted("./config.js")}\n`,
    "src/config.js": `export const plugins = [new URL(${quoted("./tui.jsx")}, import.meta.url).href]\n`,
    "src/tui.jsx": `export default async () => import(${quoted("./tui-app.jsx")})\n`,
    "src/tui-app.jsx": "",
    "test/pty.test.js": `const runtime = process.env.NURELCODE_TEST_OPENCODE\nconst driver = new URL(${quoted("./fixtures/ui/run.py")}, import.meta.url)\n`,
    "test/fixtures/ui/run.py": 'import json\nimport screen\nfrom pathlib import Path\nENTRY = Path(__file__).parent.parent.parent.parent / "src/entry.js"\n',
    "test/fixtures/ui/screen.py": "",
    "test/fixtures/other.js": "",
  })
  const selected = (file) => affectedTests(directory, [path.join(directory, file)], ["test/pty.test.js"]).selected
  for (const file of ["src/tui-app.jsx", "src/entry.js", "test/fixtures/ui/screen.py", "test/fixtures/ui/run.py"]) assert.deepEqual(selected(file), ["test/pty.test.js"], file)
  assert.deepEqual(selected("test/fixtures/other.js"), [], "the folders a path is built through are not references")
})

// npm run test:affected fails for a changed source file no test reaches (test/untested.txt aside).
test("a test that scans the whole src folder runs for every change but leaves the modules it only reads unreached", { skip: python }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-affected-"))
  removeLast(t, directory)
  await write(directory, {
    "src/tested.js": "export const tested = 1\n",
    "src/plugins/tool/helper.py": "",
    "src/untested.js": "export const untested = 1\n",
    "test/tested.test.js": `import { tested } from ${quoted("../src/tested.js")}\nconst helpers = new URL(${quoted("../src/plugins/tool/")}, import.meta.url)\n`,
    "test/scan.test.js": `const src = new URL(${quoted("../src/")}, import.meta.url)\n`,
  })
  const changed = ["src/tested.js", "src/plugins/tool/helper.py", "src/untested.js"].map((file) => path.join(directory, file))
  const result = affectedTests(directory, changed, ["test/scan.test.js", "test/tested.test.js"])
  assert.deepEqual(result.selected, ["test/scan.test.js", "test/tested.test.js"])
  assert.deepEqual(result.unreached.map((file) => path.relative(directory, file)), ["src/untested.js"], "a folder below src still reaches its files")
})

async function write(directory, files) {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(directory, name)), { recursive: true })
    await writeFile(path.join(directory, name), text)
  }
}
