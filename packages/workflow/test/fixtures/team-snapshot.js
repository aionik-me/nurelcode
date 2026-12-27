// Synthetic S1 snapshot data shared by store and scheduler contract tests. Its coder has a time
// limit the user set (timeLimited), so deadlines apply; a default coder has none (src/team-config.js).
export function snapshot(agent = "backend") {
  return {
    version: 1, rosterDigest: "1".repeat(16), agent, role: "coder",
    model: { reference: "lan/writer", providerID: "lan", alias: "writer", upstreamID: "fixture-model",
      destination: "http://fixture.invalid:8090", lane: "fixture.invalid:8090#1",
      provider: { kind: "openai-compatible", baseURL: "http://fixture.invalid:8090/v1", contextSource: "llama.cpp", parallelSlots: 3, apiKeyEnv: "FIXTURE_KEY",
        models: { writer: { id: "fixture-model", slot: 1, tools: true, context: 524288, contextMode: "manual" } } } },
    profile: "Frozen backend specialty", prompt: null, effort: null, compaction: null,
    permission: { maximumPaths: ["src/**"], taskPaths: ["src/api/**"], bash: ["pwd"] },
    bounds: { modelRequests: 64, toolCalls: 256, timeoutMs: 1800000, timeLimited: true, steps: 32, setupTimeoutMs: 600000 },
    team: { setup: null, test: null, reviewRounds: 3, queueLimit: 8, merge: "auto", target: null, concurrency: 1, prefillLimit: 0, reconcile: "manual" }
  }
}
