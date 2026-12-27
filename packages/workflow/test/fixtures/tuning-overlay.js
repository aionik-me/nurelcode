import { adoptOverlay, loadTuning } from "../../src/tuning.js"

// The model every role of the example registries runs (lan/glm and its slot aliases).
export const GLM = "/weights/glm.gguf"

// An overlay as nurelcode tune would adopt one for that model: main's guidance naming its skill, the
// coder's guidance, tool guidance for both, the coder's default profile and one skill.
export function sampleOverlay() {
  return {
    "guidance/main.md": "Before you report work done, run the narrowest test that covers the change and quote its command and result: a write that succeeded is not a working change.\nWhen a change touches an HTTP route or handler, load the tune-http-route-check skill before you edit.",
    "guidance/coder.md": "Commit only after the narrowest test for your change passes. When a test fails twice the same way, read the failing assertion again before you edit anything.",
    "tools.md": "Search with grep for the symbol you need before reading a file, then read only the range around it; read a file again only after it changed.",
    "defaults.json": JSON.stringify({ coder: { profile: "focused" } }),
    "skills/tune-http-route-check/SKILL.md": "---\nname: tune-http-route-check\ndescription: Checks for a change that touches an HTTP route or handler.\n---\n1. Find where the route is registered and every caller of its handler with grep.\n2. Keep the request and response shapes the callers rely on.\n3. Run the tests that exercise the route, then call it once with the project's own client or test helper.\n",
  }
}

/** Adopts the sample overlay for GLM beside registryFile and resolves the overlays a launch would read. */
export async function tunedLaunch(registryFile, registry, files = sampleOverlay()) {
  await adoptOverlay(registryFile, GLM, { files, notes: ["kept -> guidance/main.md -> run-1 step 12"], editor: "lan/glm" })
  return (await loadTuning(registryFile, registry)).overlays
}
