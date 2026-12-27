export const CONTROLS = ["layout", "depth"]

// The modes, by what each changes (Viggle Remake's --mode).
export const MODES = { swap: "recast people and characters", edit: "change objects, outfits, setting, weather, light or style" }

export function editLimits(offer) {
  const modes = Object.keys(MODES).filter((mode) => (!Array.isArray(offer?.modes) || offer.modes.includes(mode))
    && !(Array.isArray(offer?.unsupported_modes) && offer.unsupported_modes.includes(mode)))
  const references = offer?.inputs?.references
  const count = Number.isInteger(references?.images) ? Math.min(4, references.images) : 4
  const pins = Array.isArray(references?.frame_index) ? references.frame_index.filter(Number.isSafeInteger) : undefined
  const range = offer?.fps > 0 && offer.frames?.min > 0 && offer.frames.max >= offer.frames.min
    ? `${offer.frames.min}-${offer.frames.max} frames at ${offer.fps} fps` : undefined
  const controls = CONTROLS.filter((name) => Array.isArray(offer?.controls) && offer.controls.includes(name))
  return { modes, controls, count, pins, range }
}
