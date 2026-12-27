import { decodePNG } from "./png.js"

// A distinct solid region, e.g. a painted hub. Locate it without giving the
// tracker the predicted location. Count the whole mask, including outliers.
export function screenMarker(bytes, color) {
  const image = decodePNG(bytes, { maxPixels: 2400000 })
  const rgb = Number.parseInt(color.slice(1), 16)
  const data = image.data
  const matches = (offset) => data[offset + 3] >= 240 && Math.abs(data[offset] - (rgb >> 16)) <= 24
    && Math.abs(data[offset + 1] - (rgb >> 8 & 255)) <= 24 && Math.abs(data[offset + 2] - (rgb & 255)) <= 24
  let pixels = 0
  let x = 0
  let y = 0
  for (let offset = 0; offset < data.length; offset += 4) {
    if (!matches(offset)) continue
    pixels++
    x += (offset / 4) % image.width + 0.5
    y += Math.floor(offset / 4 / image.width) + 0.5
  }
  if (pixels < 9) return { pixels, problem: `cannot locate ${color} (${pixels} matching pixels). Check occlusion, lighting and identity.` }
  const center = [x / pixels / image.width, y / pixels / image.height]
  // Two separate highlights can average to the predicted location even
  // when the subject has vanished. Require a solid center.
  if (!matches((Math.floor(y / pixels) * image.width + Math.floor(x / pixels)) * 4))
    return { pixels, center, problem: `ambiguous ${color} marker. Use one solid region with a visible center.` }
  return { pixels, center }
}
