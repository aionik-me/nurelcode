// Which full-screen view holds the screen, and the views it was opened over, which Esc returns to.
// A screen is { name } (one of SCREENS) or an agent's live view, { name: "watch", id }; none is the chat.
export const SCREENS = ["mission", "workflow", "council", "bridge", "phone", "changes", "services", "screens", "plugins", "watch"]
// The views drawn beside the docked terminal, which leave it its room; the others give way to it.
export const DOCKED = ["mission", "workflow", "services", "screens", "plugins"]
export const CHAT = { screen: undefined, below: [] }
const DEPTH = 4

const same = (a, b) => a.name === b.name && a.id === b.id

// `next` takes the screen, and the view it covers waits below it, at most DEPTH deep. A view already
// below is returned to, as Esc would return to it: no view waits below twice.
export function showScreen(router, next) {
  if (router.screen && same(router.screen, next)) return router
  const found = router.below.findIndex((item) => same(item, next))
  if (found >= 0) return { screen: next, below: router.below.slice(0, found) }
  return { screen: next, below: [...router.below, ...router.screen ? [router.screen] : []].slice(-DEPTH) }
}

// Esc: the view below takes the screen again, or the chat once none waits.
export function backScreen(router) {
  return { screen: router.below.at(-1), below: router.below.slice(0, -1) }
}
