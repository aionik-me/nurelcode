/** A Target as src/assets.js computes one (IMPL-CONTRACT), with overrides, for the asset catalogue tests. */
export function assetTarget(overrides = {}) {
  return { id: "plane", role: "hero", phase: "base", size_m: 8, distance_m: 16, instances: 1, ppm: 54, px: 432, feature_m: 0.056, tris: 9500, prims: 5, atlas: 1024, maps: 1, decodedMB: 5.3,
    ceiling: { tris: 19000, prims: 10, decodedMB: 10.7 }, movers: [{ name: "propeller", pivot: "center", axis: "z" }], assumptions: [], ...overrides }
}
