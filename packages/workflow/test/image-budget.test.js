import { test } from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { promptSize, summaryFits, rememberImages, restoreImages } from "../src/compaction-cache.js"
import { encodePNG } from "../src/png.js"

const image = (data, detail = "auto") => ({ type: "image_url", image_url: { url: "data:image/png;base64," + data, detail } })
const body = () => ({ messages: [{ role: "system", content: "Stable policy" }, { role: "user", content: [{ type: "text", text: "Inspect" }, image("A".repeat(2_000_000))] }], tools: [] })

test("image footprint excludes only actual image-part URLs, retaining ordinary text and tool schema examples", () => {
  const request = body()
  request.tools = [{ type: "function", function: { name: "example", parameters: { examples: [image("B")] } } }]
  request.messages.push({ role: "assistant", tool_calls: [{ function: { name: "example", arguments: JSON.stringify(image("C")) } }] })
  const size = promptSize(request)
  assert.equal(size.images.length, 64)
  assert.equal(size.textChars + size.encodedChars, JSON.stringify(request.messages).length + JSON.stringify(request.tools).length)
  assert.ok(size.textChars < 1000)
  const changed = structuredClone(request)
  changed.tools[0].function.parameters.examples[0] = image("DIFFERENT EXAMPLE")
  assert.equal(promptSize(changed).images, size.images)
  assert.ok(promptSize(changed).textChars > size.textChars)
  assert.match(JSON.stringify(request.messages), /AAAA/, "Measuring cannot mutate image bytes")
})

test("image fingerprint changes with payload, detail, order or duplication", () => {
  const request = body()
  const original = promptSize(request).images
  for (const parts of [[image("B")], [image("A".repeat(2_000_000), "high")], [image("B"), image("A".repeat(2_000_000))], [image("A".repeat(2_000_000)), image("A".repeat(2_000_000))]]) {
    const changed = structuredClone(request)
    changed.messages[1].content = parts
    assert.notEqual(promptSize(changed).images, original)
  }
  const pair = { messages: [{ role: "user", content: [image("A"), image("B")] }] }
  const reversed = { messages: [{ role: "user", content: [image("B"), image("A")] }] }
  assert.notEqual(promptSize(pair).images, promptSize(reversed).images)
})

test("same measured images fit by server input tokens and added text, without shrinking history", () => {
  const request = body()
  const before = JSON.stringify(request)
  const size = promptSize(request)
  const budget = { images: size.images, textChars: size.textChars, tokens: 400000 }
  const summary = { ...request, messages: [...request.messages, { role: "user", content: "Summarize the work." }] }
  assert.equal(summaryFits(summary, 524288, 3), false, "Baseline byte heuristic mistakes image transport for tokens")
  assert.equal(summaryFits(summary, 524288, 3, budget), true)
  assert.equal(JSON.stringify(request), before)
  const changed = structuredClone(summary)
  changed.messages[1].content[1].image_url.detail = "high"
  assert.equal(summaryFits(changed, 524288, 3, budget), false, "Old measurement must not authorize different image processing")
})

// A summary often carries an image its session's last request never had: the render or screenshot
// a tool returned just before the context filled. Counted by its base64 length, thousands of times
// what a vision model charges for it, every image of the session did too, and the summary shrank
// (images out, earlier reasoning out), losing the cached conversation: the server read it all again.
test("images the measurement did not see count by their pixel size, so a summary that adds a new render fits without shrinking", () => {
  // Noise keeps a PNG near its raw size, as a detailed render is.
  const render = (width, height) => `data:image/png;base64,${encodePNG({ width, height, data: randomBytes(width * height * 4) }).toString("base64")}`
  const request = { messages: [{ role: "system", content: "Stable policy" }, { role: "user", content: [{ type: "text", text: "Inspect the renders" },
    { type: "image_url", image_url: { url: render(600, 400) } }, { type: "image_url", image_url: { url: render(600, 400) } }] }], tools: [] }
  const size = promptSize(request)
  assert.ok(size.encodedChars > 1_500_000, "the renders' base64 alone is past the context")
  const budget = { images: size.images, textChars: size.textChars, tokens: 180000 }
  const summary = { ...request, messages: [...request.messages, { role: "user", content: [{ type: "text", text: "The latest render" }, { type: "image_url", image_url: { url: render(800, 600) } }] },
    { role: "user", content: "Summarize the work." }] }
  assert.equal(summaryFits(summary, 262144, 1.5, budget), true)
  // An image whose header names no size still counts by its base64 length.
  const unsized = { ...summary, messages: [...summary.messages.slice(0, -1), { role: "user", content: [image("A".repeat(2_000_000))] }, summary.messages.at(-1)] }
  assert.equal(summaryFits(unsized, 262144, 1.5, budget), false)
})

test("measured visual input still reserves summary room and cannot be reclaimed as text", () => {
  const request = body()
  const size = promptSize(request)
  const budget = { images: size.images, textChars: size.textChars, tokens: 510000 }
  assert.equal(summaryFits(request, 524288, 3, budget), false)
})

test("native image placeholders restore only against current file identity and exact non-image prefix", () => {
  const request = body()
  const sources = [{ key: "file-A", url: request.messages[1].content[1].image_url.url, mime: "image/png" }]
  const prefix = rememberImages(request, sources)
  assert.ok(prefix)
  assert.ok(JSON.stringify(prefix).length < 1000)
  const compact = { ...request, messages: structuredClone([...request.messages, { role: "user", content: "Summarize the conversation" }]) }
  compact.messages[1].content[1] = { type: "text", text: "[Attached image/png: screenshot.png]" }
  const before = JSON.stringify(compact)
  const restored = restoreImages(compact, prefix, sources)
  assert.deepEqual(restored.messages.slice(0, request.messages.length), request.messages)
  assert.equal(restored.messages.at(-1).content, "Summarize the conversation", "Already restored images cannot be appended again")
  assert.equal(JSON.stringify(compact), before)
  assert.equal(restoreImages(compact, prefix, []), compact, "A cached record alone cannot recover or leak an image")
  const changed = structuredClone(compact)
  changed.messages[1].content[0].text = "The user changed the task"
  const changedResult = restoreImages(changed, prefix, sources)
  assert.deepEqual(changedResult.messages.slice(0, request.messages.length), changed.messages.slice(0, request.messages.length), "Changed non-image bytes must not be overwritten")
  const replacement = [{ ...sources[0], url: "data:image/png;base64,NEW" }]
  const replaced = restoreImages(compact, prefix, replacement)
  assert.equal(replaced, compact)
  assert.ok(!JSON.stringify(replaced).includes(sources[0].url), "Changed current image bytes must never recover an older image")
})

test("new current tool images append to the new instruction without changing cached history", () => {
  const request = body()
  const old = { key: "old-file", url: request.messages[1].content[1].image_url.url, mime: "image/png" }
  const fresh = { key: "tool-file", url: "data:image/png;base64,FRESH", mime: "image/png" }
  const prefix = rememberImages(request, [old])
  const compact = { ...request, messages: structuredClone([...request.messages, { role: "user", content: "Summarize" }]) }
  compact.messages[1].content[1] = { type: "text", text: "[Attached image/png: screenshot.png]" }
  const restored = restoreImages(compact, prefix, [old, fresh])
  assert.deepEqual(restored.messages.slice(0, request.messages.length), request.messages)
  assert.deepEqual(restored.messages.at(-1).content, [{ type: "text", text: "Summarize" }, { type: "image_url", image_url: { url: fresh.url } }])
})

test("unsupported wire image shapes and remote URLs are never captured as immutable images", () => {
  const request = body()
  assert.equal(rememberImages(request, []), undefined)
  const source = { key: "file", url: request.messages[1].content[1].image_url.url, mime: "image/png" }
  request.messages[1].content[1].image_url.detail = "unknown"
  assert.equal(rememberImages(request, [source]), undefined)
  request.messages[1].content[1].image_url = { url: "https://changing-image.invalid/a.png" }
  assert.equal(promptSize(request).immutable, false)
  assert.equal(rememberImages(request, [{ ...source, url: request.messages[1].content[1].image_url.url }]), undefined)
})

test("native cache fallback never appends historic images without a matched prefix", () => {
  const request = { messages: [{ role: "system", content: "Policy" }, { role: "user", content: [{ type: "text", text: "Inspect" }, ...["A", "B", "C"].map((value) => image(value.repeat(600000)))] }] }
  const sources = request.messages[1].content.filter((part) => part.type === "image_url").map((part, index) => ({ key: `file-${index}`, url: part.image_url.url, mime: "image/png" }))
  const prefix = rememberImages(request, sources)
  const compact = { messages: structuredClone([...request.messages, { role: "user", content: "Summarize" }]) }
  compact.messages[1].content = compact.messages[1].content.map((part) => part.type === "image_url" ? { type: "text", text: "[Attached image/png: frame.png]" } : part)
  assert.equal(summaryFits(compact, 393216), true)
  assert.equal(restoreImages(compact, undefined, sources) === compact, true, "No prefix cannot prove any image is new")
  const changed = structuredClone(compact)
  changed.messages[1].content[0].text = "Different task"
  assert.equal(restoreImages(changed, prefix, sources) === changed, true, "Mismatched history must remain native")
  const alreadyVisual = { messages: structuredClone([...request.messages, { role: "user", content: "Summarize" }]) }
  alreadyVisual.messages[1].content[0].text = "Changed even though the image bytes still match"
  assert.equal(restoreImages(alreadyVisual, prefix, [...sources, { key: "new", url: "data:image/png;base64,NEW", mime: "image/png" }]) === alreadyVisual, true)
})

test("historic unrendered images are known history, while a matched prefix admits one truly new tool image", () => {
  const request = body()
  const old = { key: "old-file", url: request.messages[1].content[1].image_url.url, mime: "image/png" }
  const pruned = { key: "old-pruned-tool", url: "data:image/png;base64,PRUNED", mime: "image/png" }
  const fresh = { key: "new-tool", url: "data:image/png;base64,FRESH", mime: "image/png" }
  const prefix = rememberImages(request, [old, pruned])
  const compact = { messages: structuredClone([...request.messages, { role: "user", content: "Summarize" }]) }
  compact.messages[1].content[1] = { type: "text", text: "[Attached image/png: old.png]" }
  const restored = restoreImages(compact, prefix, [old, pruned, fresh])
  const appended = restored.messages.at(-1).content.filter((part) => part.type === "image_url").map((part) => part.image_url.url)
  assert.deepEqual(appended, [fresh.url])
  assert.deepEqual(restored.messages.slice(0, request.messages.length), request.messages)
})

test("ambiguous duplicate image sources cannot establish a native file identity", () => {
  const request = body()
  const source = { key: "old-pruned", url: request.messages[1].content[1].image_url.url, mime: "image/png" }
  assert.equal(rememberImages(request, [source, { ...source, key: "visible-file" }]), undefined)
})

test("a text-only native turn establishes the boundary for its first new tool image", () => {
  const request = { messages: [{ role: "system", content: "Policy" }, { role: "user", content: "Implement the UI, then inspect it" }] }
  const pruned = { key: "old-pruned", url: "data:image/png;base64,OLD", mime: "image/png" }
  const fresh = { key: "new-first-image", url: "data:image/png;base64,NEW", mime: "image/png" }
  const prefix = rememberImages(request, [pruned])
  assert.deepEqual(prefix.parts, [])
  const compact = { messages: [...request.messages, { role: "user", content: "Summarize" }] }
  const restored = restoreImages(compact, prefix, [pruned, fresh])
  assert.deepEqual(restored.messages.slice(0, request.messages.length), request.messages)
  assert.deepEqual(restored.messages.at(-1).content, [{ type: "text", text: "Summarize" }, { type: "image_url", image_url: { url: fresh.url } }])
})
