import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { sizeReport, trackSizes } from "../src/memory-sizes.js"
import { summaryFrames } from "../src/summary-frames.js"
import { generationFetch } from "../src/generation-runtime.js"
import { prefixState } from "../src/prefix-trace.js"
import { teamStore } from "../src/team-store.js"
import { forgetCoder, noteActivity } from "../src/team-watch.js"
import "../src/image-library.js"
import imageReadPlugin from "../src/image-read-plugin.js"
import imageLibraryPlugin from "../src/image-library-plugin.js"
import generationPlugin from "../src/generation-plugin.js"
import { removeLast } from "./fixtures/remove-last.js"

test("tracked collections are reported by name and summed over their live instances; a failing measure is named and the rest stay", () => {
  const first = { items: new Map([["a", "xx"], ["b", "yyy"]]), seen: new Set([1]) }
  const second = { items: new Map([["c", "z"]]), seen: new Set() }
  const measure = (collections) => ({ itemBytes: [...collections.items.values()].reduce((sum, text) => sum + text.length, 0) })
  trackSizes("fixture-cache", first, measure)
  trackSizes("fixture-cache", second, measure)
  trackSizes("fixture-list", { list: [1, 2, 3] }, () => { throw new Error("measure failed") })
  const report = sizeReport()
  assert.deepEqual(report["fixture-cache"], { instances: 2, items: 3, seen: 1, itemBytes: 6 })
  assert.deepEqual(report["fixture-list"], { instances: 1, list: 3 })
  assert.ok(report.failed.includes("fixture-list"))
  first.items.set("d", "wwww")
  assert.equal(sizeReport()["fixture-cache"].itemBytes, 10, "each report reads the caches as they are now")
})

test("NurelCode's caches report their sizes as numbers", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-memory-sizes-"))
  removeLast(t, workspace)
  const frames = summaryFrames({ directory: workspace, client: {} }, workspace)
  t.after(() => frames.dispose())
  const fetcher = generationFetch(fetch, {}, { prefixState: prefixState(workspace) })
  const store = await teamStore(workspace)
  const plugins = await Promise.all([imageReadPlugin({ directory: workspace }, { workspace }), imageLibraryPlugin({ directory: workspace, client: {} }, { workspace }),
    generationPlugin({ directory: workspace, client: {} }, { workspace, models: {}, providers: [] })])
  noteActivity("task-sizes", "waiting", "request-1")
  t.after(() => forgetCoder("task-sizes"))
  const image = "data:image/png;base64,AAAA"
  frames.history([{ info: { id: "msg_1", role: "user", sessionID: "ses_sizes" }, parts: [{ id: "prt_1", sessionID: "ses_sizes", messageID: "msg_1", type: "text", text: "Evidence" },
    { id: "prt_2", sessionID: "ses_sizes", messageID: "msg_1", type: "file", mime: "image/png", url: image }] }])
  const report = sizeReport()
  for (const name of ["summary-frames", "generation-runtime", "prefix-memory", "prefix-state", "prefix-trace", "team-store", "team-watch",
    "image-library", "image-read", "image-library-plugin", "generation-plugin"]) {
    assert.ok(report[name]?.instances >= 1, `${name} is tracked`)
    assert.ok(Object.values(report[name]).every(Number.isFinite), `${name} reports numbers`)
  }
  assert.ok(report["team-watch"].signals >= 1 && report["team-watch"].entries >= 1)
  assert.ok(report["summary-frames"].histories >= 1 && report["summary-frames"].historyBytes > 0)
  assert.equal(report["summary-frames"].historyImageBytes, image.length, "a captured history's images are counted beside its measured bytes")
  assert.ok(fetcher && store && plugins.every(Boolean), "the tracked instances stay alive while the report is read")
})
