import { test } from "node:test"
import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

// The runtime's names live in generation adapter modules (spec §5.1,
// docs/superpowers/specs/2026-10-16-runtime-adapter-and-conformance.md), so a runtime upgrade
// changes them and not their callers. Paths are relative to src/.
const adapter = (file) => /^engine\/v\d+\//.test(file)

// Runtime names an adapter owns, by the slice that moved them there. A match in any other
// source file is a missed adapter site: use the adapter's vocabulary instead.
const NAMES = [
  // Slice 1, runtime-adapter.js: environment, CLI flags, exit epilogue and packages.
  { name: "environment variable", pattern: /\bOPENCODE_[A-Z0-9_]+/g },
  { name: "CLI flag", pattern: /"--(?:version|format|agent|session|continue)"/g },
  { name: "exit epilogue", pattern: /opencode -s |█▀▀█ █▀▀█ █▀▀█ █▀▀▄/g },
  { name: "package", pattern: /@opencode-ai\/plugin|opencode-ai@/g },
  // Slice 5, runtime-adapter.js: provider timeout options and session headers.
  { name: "provider timeout option", pattern: /\b(?:headerTimeout|chunkTimeout)\b/g },
  { name: "session header", pattern: /x-session-affinity|x-parent-session-id|x-session-id|x-opencode-[a-z-]+/gi },
  // Slice 4: cross-directory transport belongs to the adapter, never a consumer.
  { name: "global session stream", pattern: /\.global\.event\b/g },
  // Slice 7, runtime-adapter.js: stored compaction evidence and native text.
  { name: "compaction agent or mode", pattern: /\b(?:agent|mode)\s*(?:===|!==|:)\s*"compaction"/g },
  { name: "continuation text", pattern: /Continue if you have next steps, or stop and ask for clarification/g },
  { name: "step-limit text", pattern: /CRITICAL - MAXIMUM STEPS REACHED/g },
  { name: "summary request text", pattern: /Provide a detailed prompt for continuing our conversation/g },
  { name: "native failure", pattern: /\b(?:MessageAbortedError|ContextOverflowError|ContentFilterError)\b/g },
  // Slice 2, ui/runtime-tui.js: the TUI's names (keybind and command API, slots, kv keys ...).
  // Slice 3, runtime-adapter.js: plugin hook keys (plugins return hooks({ ... })), the Instance's
  // disposed event (onDispose) and the plugin client's request client (writePart).
  { name: "hook key", pattern: /"(?:chat\.(?:message|params|headers)|tool\.execute\.(?:before|after)|experimental\.chat\.(?:messages|system)\.transform|experimental\.[a-z.]+)"/g },
  // A bare hook key starts a line of a hook object: config, event or dispose with a function, tool with its map.
  { name: "hook key", pattern: /^\s*(?:(?:config|event|dispose)\s*:\s*(?:async\b|\(|[\w$.]+,?$)|(?:dispose|event),?$|tool\s*:\s*(?:\{$|[\w$.]+,?$))/g },
  { name: "event type", pattern: /server\.instance\.disposed/g },
  { name: "event type", pattern: /tui\.command\.execute|permission\.(?:asked|updated)|file\.(?:edited|watcher\.updated)/g },
  { name: "plugin client internals", pattern: /\b_client\b|\/session\/\{sessionID\}/g },
  // The runtime's built-in skill (RUNTIME_SKILL), which every NurelCode agent denies.
  { name: "built-in skill", pattern: /customize-opencode/g },
]

// Matches of the names above that a later slice moves into an adapter, by file. Each slice
// deletes its entries when it lands; the list only shrinks.
const LATER = {
  // defineTool (spec §5.2, Tools): resolving the plugin API's tool() helper.
  "plugin-api.js": ["@opencode-ai/plugin"],
}

// Another program's flag that shares its literal with a runtime flag.
const OTHER_PROGRAMS = {
  "team-rebase.js": ['"--continue"'], // git rebase --continue
  "team-tools.js": ['"--format"', '"--version"'], // git branch/tag --format, read-only forms a coder may run; git --help/--version are never refused
  "rea-runtime.js": ['"--format"'], // docker container ls --format
  "plugins/browser/container.js": ['"--format"'], // podman info --format and docker info --format
  "start-cost.js": ['"--version"'], // git --version and node --version, timed as program starts
  "transfer.js": ['"--version"'], // rsync --version, to pick the rsync engine
  "git-binary.js": ['"--version"'], // /usr/bin/git --version, to use Apple's git only when it runs
  "plugins/godot/docs.js": ['"--version"'], // godot --version, to keep the docs index of the Godot that runs
  "installation.js": ['"--version"'], // probe the NurelCode entry point after migration
  "cli.js": ['"--continue"', '"--session"'], // nurelcode's own --continue and --session, rewritten for a restart from the UI
  "launch-screen.js": ['"--continue"', '"--session"'], // nurelcode's own, read to tell a plain terminal launch before the CLI loads
  "companion-ssh.js": ['"--session"'], // nurelcode host attach's own --session, which nurelcode remote runs over ssh
}

const src = fileURLToPath(new URL("../src/", import.meta.url))
const files = (await readdir(src, { recursive: true })).filter((file) => /\.(?:js|jsx|mjs)$/.test(file) && !adapter(file)).sort()
const matches = (await Promise.all(files.map(async (file) => (await readFile(path.join(src, file), "utf8")).split("\n")
  .flatMap((line, index) => NAMES.flatMap((entry) => [...line.matchAll(entry.pattern)].map((match) => ({ file, line: index + 1, name: entry.name, text: match[0] }))))))).flat()

test("runtime names appear only in the runtime adapters", () => {
  const missed = matches.filter((match) => ![...(LATER[match.file] ?? []), ...(OTHER_PROGRAMS[match.file] ?? [])].includes(match.text))
  assert.deepEqual(missed.map((match) => `${match.file}:${match.line} ${match.name} ${match.text}`), [],
    "Use the vocabulary of src/engine/index.js or src/engine/ui.js instead of these runtime names")
})

test("every allowance still matches, so the list of sites left for later slices stays true", () => {
  const stale = Object.entries({ ...LATER, ...OTHER_PROGRAMS }).flatMap(([file, texts]) => texts
    .filter((text) => !matches.some((match) => match.file === file && match.text === text)).map((text) => `${file} ${text}`))
  assert.deepEqual(stale, [], "Remove allowances whose names have moved into an adapter")
})

test("team event consumers use the adapter's event vocabulary", async () => {
  const consumers = ["team-plugin.js", "team-tool-hooks.js", "team-view-runtime.js"]
  for (const file of consumers) assert.doesNotMatch(await readFile(path.join(src, file), "utf8"),
    /["'](?:server\.connected|session\.(?:created|updated|deleted|idle|status|error)|message\.(?:updated|part\.updated))["']/,
    `${file}: consume EVENTS and watchSessions from the runtime adapter`)
})

// The runtime calls every exported function of a plugin module as a plugin.
test("plugin modules export only their plugin", async () => {
  const plugins = files.filter((file) => /(?:^|\/)(?:[^/]+-plugin\.js|tui\.jsx)$/.test(file))
  assert.ok(plugins.includes("tui.jsx") && plugins.includes("privacy-plugin.js"))
  const named = (await Promise.all(plugins.map(async (file) => [...(await readFile(path.join(src, file), "utf8")).matchAll(/^export (?!default\b).*/gm)]
    .map((match) => `${file}: ${match[0]}`)))).flat()
  assert.deepEqual(named, [])
})
