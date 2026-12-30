// Only a click on the displayed query reaches this fixed endpoint. No chat,
// project, Connect headers, microphone data or model-selected URLs go out.
export async function publicSources(query, signal, transport = fetch) {
  const response = await transport("https://mcp.exa.ai/mcp", {
    method: "POST", signal, redirect: "error", credentials: "omit",
    headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "web_search_exa", arguments: { query, numResults: 4 },
    } }),
  })
  if (!response.ok) throw new Error("Search unavailable")
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > 512000) throw new Error("Search response too large")
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString("utf8")
  const result = JSON.parse(text.match(/^data: (.+)$/m)?.[1] ?? text).result
  if (result?.isError) throw new Error("Search failed")
  return (result?.content ?? []).flatMap(item => item.text?.split(/^(?=Title: )/m) ?? []).flatMap(block => {
    const match = /^Title: (.+)\r?\nURL: (https:\/\/\S+)\r?\n([\s\S]+)/.exec(block)
    if (!match || !URL.canParse(match[2]) || match[2].length > 480) return []
    return [{ title: match[1].replace(/\p{C}/gu, "").slice(0, 160), url: new URL(match[2]).href,
      passage: match[3].replace(/\p{C}/gu, " ").slice(0, 1450) }]
  }).slice(0, 4)
}
