import { after } from "node:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { recordFrame } from "../../src/vision-frame.js"
import { visionIdentity } from "../../src/vision.js"

/**
 * Gives this test file's process a state folder of its own (XDG_STATE_HOME, removed after), where
 * shots keep their describers' measured position frames (src/vision-frame.js), so no test writes the
 * user's.
 */
export async function privateStateHome() {
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-vision-state-"))
  process.env.XDG_STATE_HOME = folder
  after(() => rm(folder, { recursive: true, force: true }))
}

/** Records the model of provider as measured on the grid, so a fake describer is asked no calibration. */
export function measuredOnGrid(provider, model) {
  return recordFrame({ identity: visionIdentity(provider, model), frame: "grid", kx: 1, ky: 1, cx: 0, cy: 0, swapped: false, width: 1280, height: 800,
    checkedAt: new Date().toISOString(), sample: "" })
}
