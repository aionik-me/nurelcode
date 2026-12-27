// Production mail appends a notice after a tool's structured result. Keep all
// other text subject to strict JSON parsing so fixture failures stay visible.
export function fixtureToolResult(output) {
  return JSON.parse(output.replace(/\n\n\[\d+ new messages? (?:from [^\r\n]+|\(first \d+ from [^\r\n]+\)) — read with workflow_inbox\]$/, ""))
}
