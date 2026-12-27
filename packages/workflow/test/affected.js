import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// The test files of `tests` (paths from the package) that reach one of the `changed` files (absolute
// paths), for npm run test:affected (test/run.js), and the changed files no test reaches. A test
// reaches a file through:
// - static and dynamic imports with a relative specifier, and `new URL("…", import.meta.url)`
//   references (fixtures, spawned entry points, data folders, Python runners);
// - in a test or fixture, a string naming a package file by its path from the package or the
//   checkout, which it loads through a root the specifiers above do not show (`root + "src/x.js"`,
//   `new URL("src/config.js", source)`);
// - in a Python runner, the paths it builds from its own location and the modules it imports from
//   beside it (test/fixture-references.py): a PTY driver starts src/entry.js this way.
// A folder reached stands for every file in it.
//
// A src module's `new URL` reference to a runtime plugin (a *-plugin.js file or tui.jsx, the
// modules the runtime loads from a launch config) is a launch edge: a test follows it only when it
// can load what a launch config names. It does when it starts the runtime (NURELCODE_TEST_OPENCODE),
// or when one of its own files imports a module by a computed specifier, as a stand-in runtime
// importing a config's plugin URL does, or a fixture loading the tool plugins a config names. Any
// other test only builds a config, which names each plugin without running it: no src module
// imports a plugin URL (src's computed imports load a challenge's subject, the runtime's tool API,
// its SDK client and a fresh copy of the adapter itself). Without this, every test that builds a
// launch config reached the whole product through the plugins (half the suite for any change).
//
// A test that names the whole src folder (a scan of every module's text, a copy of the package) runs
// for any change, but tests none of them: `unreached` leaves that reach out, so a changed module only
// such tests reach is still named.
export function affectedTests(packageDir, changed, tests) {
  const graph = importGraph(packageDir)
  const sources = path.join(packageDir, "src")
  const reached = new Set()
  const selected = tests.filter((test) => {
    const start = path.join(packageDir, test)
    const seen = reach(graph, start, false)
    const closure = [...seen].some((file) => graph.get(file)?.loads) ? reach(graph, start, true) : seen
    const within = (file, dependency) => file === dependency || file.startsWith(dependency + path.sep)
    const hits = changed.filter((file) => [...closure].some((dependency) => within(file, dependency)))
    hits.filter((file) => [...closure].some((dependency) => dependency !== sources && within(file, dependency))).forEach((file) => reached.add(file))
    return hits.length > 0
  })
  return { selected, unreached: changed.filter((file) => !reached.has(file)) }
}

// file -> its edges, its launch edges, and whether it can load what a launch config names.
function importGraph(packageDir) {
  const patterns = [
    /(?:^|[\s;])(?:import|export)\s[^'"`;]*?\sfrom\s*["'](\.[^"']+)["']/g,
    /(?:^|[\s;])import\s*["'](\.[^"']+)["']/g,
    /import\(\s*["'](\.[^"']+)["']\s*\)/g,
  ]
  const url = /new URL\(\s*["'](\.[^"']+)["']\s*,\s*import\.meta\.url\s*\)/g
  const named = /["'`](?:packages\/workflow\/)?((?:src|test)\/[^"'`\s$]+?\.(?:js|jsx|mjs|py))["'`]/g
  // An import() or require() of anything but a string literal (a variable, an expression, a template
  // with a placeholder).
  const computed = /\b(?:import|require)\(\s*(?!["'][^"']*["']\s*\)|`[^`$]*`\s*\))/
  const plugin = /(?:^|[/\\])(?:[^/\\]+-plugin\.js|tui\.jsx)$/
  const test = path.join(packageDir, "test") + path.sep
  const files = ["src", "test"].flatMap((folder) => readdirSync(path.join(packageDir, folder), { recursive: true }).map((name) => path.join(packageDir, folder, name)))
    .filter((file) => !file.includes(`${path.sep}node_modules${path.sep}`) && statSync(file).isFile())
  // A folder holding the package (new URL("../../../", …) names the checkout) is not a dependency.
  const dependency = (file) => !(packageDir + path.sep).startsWith(file + path.sep)
  const scripts = files.filter((file) => /\.(?:js|jsx|mjs)$/.test(file)).map((file) => {
    const text = readFileSync(file, "utf8")
    // Names and markers count in code, not in line comments that mention them.
    const code = text.replace(/^\s*\/\/.*$/gm, "")
    const references = [...text.matchAll(url)].map((match) => path.resolve(path.dirname(file), match[1])).filter(dependency)
    const launches = file.startsWith(test) ? [] : references.filter((reference) => plugin.test(reference))
    const edges = [...patterns.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => path.resolve(path.dirname(file), match[1]))).filter(dependency),
      ...references.filter((reference) => !launches.includes(reference)),
      ...file.startsWith(test) ? [...code.matchAll(named)].map((match) => path.join(packageDir, match[1])).filter((name) => existsSync(name)) : []]
    const loads = file.startsWith(test) && (code.includes("NURELCODE_TEST_OPENCODE") || computed.test(code))
    return [file, { edges, launches, loads }]
  })
  return new Map([...scripts, ...runnerEdges(files.filter((file) => file.endsWith(".py"))).map((runner) =>
    [runner.file, { edges: [...runner.paths, ...runner.modules].filter((name) => name !== runner.file && dependency(name)), launches: [], loads: false }])])
}

function runnerEdges(runners) {
  if (!runners.length) return []
  const result = spawnSync("python3", ["-I", fileURLToPath(new URL("./fixture-references.py", import.meta.url)), ...runners], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(`The affected tests need python3 to read the Python runners' references (test/fixture-references.py): ${(result.error?.message ?? result.stderr).trim()}`)
  return result.stdout.trim().split("\n").map((line) => JSON.parse(line))
}

function reach(graph, start, launching) {
  const seen = new Set()
  const pending = [start]
  while (pending.length) {
    const file = pending.pop()
    if (seen.has(file)) continue
    seen.add(file)
    const node = graph.get(file)
    pending.push(...node?.edges ?? [], ...launching ? node?.launches ?? [] : [])
  }
  return seen
}
