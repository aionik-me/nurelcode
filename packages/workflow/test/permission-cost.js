import { test } from "node:test"
import { fakeRegistry, permissionSession } from "./fixtures/permission-session.js"

// npm run check:permission-cost: what NurelCode's plugins add to each tool call, against the bare
// runtime on the same launch configuration with config.plugin removed. Opt-in (not a *.test.js): it
// starts the pinned runtime twice and takes minutes.
//
// A step is one user message to main carrying one scripted call (test/fixtures/permission-session.js):
// the runtime sends the fake model a request, the model answers with that one tool call, the tool
// runs (its permission check, every plugin's before and after hooks), then a second request gets the
// model's "done" and the turn ends. A step's time runs from posting the message to its HTTP answer,
// so it covers both model requests and the message-level hooks, not the tool call alone. Three kinds:
// read notes.md (allowed), bash `true` (allowed) and bash `sudo -n true`, which asks and is answered
// "once" by the fixture's user, who polls /permission every 40 ms. Each kind runs 12 times; the first
// three steps warm the runtime up and are left out; the medians are printed.
const executable = process.env.NURELCODE_TEST_OPENCODE
const SPECIALISTS = { chat: { kind: "agent", role: "primary", enabled: true, model: "fake/fake-model", description: "A chat agent", steps: 8 } }
const STEPS = [...Array(12)].flatMap(() => [{ tool: "read", args: { filePath: "notes.md" }, label: "read" }, { tool: "bash", args: { command: "true", description: "probe" }, label: "bash" },
  { tool: "bash", args: { command: "sudo -n true", description: "probe" }, label: "asked bash", answer: () => "once" }])

for (const plugins of [true, false]) test(`per-step time ${plugins ? "with NurelCode's plugins" : "on the bare runtime"}`, { skip: !executable, timeout: 400000 }, async (t) => {
  const run = await permissionSession(t, { name: `permission-cost-${plugins}`, timeout: 390000, registry: fakeRegistry(SPECIALISTS), plugins, steps: STEPS })
  const kinds = Object.groupBy(run.results.slice(3), (item) => item.step)
  const median = (list) => list.map((item) => item.elapsed).sort((a, b) => a - b)[Math.floor(list.length / 2)]
  t.diagnostic(`${plugins ? "plugins" : "bare"}: ${Object.entries(kinds).map(([kind, list]) => `${kind} median ${Math.round(median(list))} ms over ${list.length} (${[...new Set(list.map((item) => item.status))].join(", ")})`).join("; ")}`)
})
