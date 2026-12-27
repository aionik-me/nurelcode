import { appendFile } from "node:fs/promises"

// The real CLI has no injectable Fetch parameter. This preload is restricted to
// its private fixture process and refuses every URL outside this fixture.
globalThis.fetch = async (url, init = {}) => {
  const parsed = new URL(url)
  if (parsed.host !== "vision-launch-fixture.invalid") throw new Error(`Unexpected fixture endpoint ${parsed.origin}`)
  await appendFile(process.env.NUREL_TEST_METADATA_TRACE, `${JSON.stringify({ url: String(url), method: init.method ?? "GET" })}\n`)
  if (parsed.pathname === "/health") return Response.json({ status: "ok" })
  if (parsed.pathname === "/v1/models") return Response.json({ data: [{ id: "vision-launch" }] })
  if (parsed.pathname === "/slots") return Response.json([0, 1, 2].map((id) => ({ id, n_ctx: 524288 })))
  if (parsed.pathname === "/props") return Response.json({ modalities: { vision: process.env.NUREL_TEST_VISION !== "false" }, default_generation_settings: { n_ctx: 524288, params: { n_predict: -1 } } })
  throw new Error(`Unexpected fixture route ${parsed.pathname}`)
}
