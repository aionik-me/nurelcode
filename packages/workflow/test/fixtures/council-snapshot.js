// A council member's frozen snapshot as the engine registers it, shared by council tests.
// It lives here rather than in a test file: importing a test file runs its tests again.
export const councilSnapshot = (overrides = {}) => ({ version: 1, role: "council", member: "skeptic", consultation: "council-0a1b2c3d", start: "fork", agent: "nurel", owner: "ses_main", rank: 1,
  model: { reference: "lan/glm", providerID: "lan", alias: "glm", upstreamID: "glm", lane: "fixture.invalid:8090", provider: { baseURL: "http://fixture.invalid:8090/v1", models: { glm: { id: "glm", tools: true } } } },
  team: { concurrency: 2, prefillLimit: 0, reconcile: "manual" }, bounds: { modelRequests: 40, timeoutMs: 1200000 }, effort: "default", ...overrides })
