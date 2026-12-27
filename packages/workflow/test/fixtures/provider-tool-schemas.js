import { createHash } from "node:crypto"

const ASSETS = new Set(["workflow_asset_plan", "workflow_asset_find", "workflow_asset_use"])

// Metadata from the actual received HTTP body or SDK fetch body. No message text, headers or fake
// provider usage is retained; schema sizes are UTF8 JSON bytes, never estimated model tokens.
export function providerToolSchemas(body, raw) {
  const tools = body.tools ?? []
  const toolBytes = Buffer.byteLength(JSON.stringify(tools))
  const assets = tools.filter((tool) => ASSETS.has(tool.function?.name ?? tool.name))
    .toSorted((a, b) => (a.function?.name ?? a.name).localeCompare(b.function?.name ?? b.name))
  return {
    requestBodyBytes: Buffer.byteLength(raw), requestBodySHA256: createHash("sha256").update(raw).digest("hex"),
    toolCount: tools.length, toolsCanonicalJSONBytes: toolBytes,
    assetToolNames: assets.map((tool) => tool.function?.name ?? tool.name),
    assetSchemasSHA256: createHash("sha256").update(JSON.stringify(assets)).digest("hex"),
    assetSchemaContributionJSONBytes: toolBytes
      - Buffer.byteLength(JSON.stringify(tools.filter((tool) => !ASSETS.has(tool.function?.name ?? tool.name)))),
  }
}
