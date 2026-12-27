import { findBrowser } from "../../src/app-view.js"

// Headless executables can still disturb the macOS desktop. Real-browser tests run on Linux, and on
// any other platform only when NURELCODE_BROWSER names a browser (an explicit opt-in); other runs
// retain the discovery-only tests without selecting a browser to launch.
export async function testBrowser(env = process.env, platform = process.platform) {
  if (platform !== "linux" && !env.NURELCODE_BROWSER) return undefined
  return findBrowser(env, platform)
}
