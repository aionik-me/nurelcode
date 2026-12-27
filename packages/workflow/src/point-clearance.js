import { visibleElement } from "./app-view.js"

// Measure the transformed box, including pointer-events:none overlays.
// Axis-aligned bounds would flag empty corners of a rotated element.
export async function measureClearPoint(page, check, viewport) {
  const [obstacle, target] = await Promise.all([box(page, check.obstacle), check.target && box(page, check.target)])
  if (!obstacle || check.target && !target)
    return { problem: `Cannot measure ${!obstacle ? check.obstacle : check.target}. Select one visible DOM box in the viewport. Canvas contents need visual inspection.` }
  const point = check.point ?? [0, 1].map((axis) => target.reduce((sum, corner) => sum + corner[axis] / 4, 0))
  if (point[0] < 0 || point[1] < 0 || point[0] >= viewport.width || point[1] >= viewport.height)
    return { problem: `The center of ${check.target} lies outside the viewport.` }
  const sides = obstacle.map(([x, y], index) => {
    const [nextX, nextY] = obstacle[(index + 1) % 4]
    const dx = nextX - x
    const dy = nextY - y
    const u = point[0] - x
    const v = point[1] - y
    const t = Math.max(0, Math.min(1, (u * dx + v * dy) / (dx * dx + dy * dy)))
    return { side: u * dy - v * dx, distance: Math.hypot(u - t * dx, v - t * dy) }
  })
  const inside = sides.every((s) => s.side >= 0) || sides.every((s) => s.side <= 0)
  const distance = Math.min(...sides.map((s) => s.distance)) * (inside ? -1 : 1)
  const result = { point: point.map((v) => Number(v.toFixed(2))), distance: Number(distance.toFixed(2)) }
  if (inside || distance < (check.margin ?? 0))
    result.problem = `Point [${result.point}] must be outside ${check.obstacle} with at least ${check.margin ?? 0}px clearance. Measured ${result.distance}px (negative inside).`
  return result
}

async function box(page, selector) {
  const expression = `((nodes, visible) => nodes.length === 1 && nodes[0].localName !== 'canvas' && visible(nodes[0]) && nodes[0])(document.querySelectorAll(${JSON.stringify(selector)}),${visibleElement})`
  const { result, exceptionDetails } = await page("Runtime.evaluate", { expression, timeout: 1000 })
  if (exceptionDetails || result?.subtype !== "node") return
  const objectId = result.objectId
  const { quads } = await page("DOM.getContentQuads", { objectId })
    .finally(() => page("Runtime.releaseObject", { objectId }))
  if (quads.length !== 1 || quads[0].length !== 8 || !quads[0].every(Number.isFinite)) return
  const corners = [0, 2, 4, 6].map((i) => quads[0].slice(i, i + 2))
  // Perspective can collapse or invert a box. Only accept a convex projection.
  const turns = corners.map(([x, y], i) => {
    const [a, b] = corners[(i + 1) % 4]
    const [c, d] = corners[(i + 2) % 4]
    return (a - x) * (d - y) - (b - y) * (c - x)
  })
  if (turns.every((t) => t > 0) || turns.every((t) => t < 0)) return corners
}
