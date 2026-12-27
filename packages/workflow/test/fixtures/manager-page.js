import assert from "node:assert/strict"
import { createContext, Script } from "node:vm"

// Execute the generated manager's code with its real HTTP endpoint. This minimal DOM records
// rendered values and the custom properties set on an element's style; it does not stand in for
// browser layout, file picking or event dispatch. A frame is a timer turn. Nothing scrolls, so the
// observer that adds rows as the list nears the view never sees it near; more() adds them. Motion
// is reduced, so the team's clock never ticks.
export async function managerPage(html, base) {
  const nodes = new Map()
  const held = { directory: undefined, entered: undefined, released: undefined, used: false }
  const location = { hash: "" }
  const context = createContext({
    document: { body: element("body"), documentElement: element("html"), createElement: element, addEventListener() {}, querySelectorAll: () => [], getElementById: (id) => {
      if (!nodes.has(id)) nodes.set(id, element(id))
      return nodes.get(id)
    } },
    location,
    requestAnimationFrame: (callback) => setTimeout(callback, 0),
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    clearInterval,
    IntersectionObserver: class { observe() {} unobserve() {} },
    atob,
    history: { replaceState: (_state, _unused, hash) => { location.hash = hash } },
    fetch: async (relative, options) => {
      const url = new URL(relative, base)
      const response = await fetch(url, options)
      if (!held.used && url.searchParams.get("dir") === held.directory) {
        held.used = true
        held.entered.resolve()
        await held.released.promise
      }
      return response
    },
    prompt: () => { throw new Error("The manager fixture never opens a prompt") },
    confirm: () => { throw new Error("The manager fixture never opens a confirmation") },
  })
  const run = (code) => new Script(code, { filename: "nurelcode-manager.js" }).runInContext(context, { timeout: 1000 })
  const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)]
  assert.equal(scripts.length, 1)
  await run(scripts[0][1])
  return {
    run,
    pause(directory) {
      Object.assign(held, { directory, entered: Promise.withResolvers(), released: Promise.withResolvers(), used: false })
      return held.entered.promise
    },
    release: () => held.released?.resolve(),
    get directory() { return run("state.dir") },
    get hash() { return location.hash },
    get status() { return nodes.get("status")?.children[0]?.textContent ?? "" },
    node: (id) => nodes.get(id),
  }
}

function element(tag) {
  const node = { tag, textContent: "", children: [], dataset: {}, style: { setProperty(key, value) { this[key] = value } }, classList: { add() {}, remove() {} }, addEventListener() {} }
  node.replaceChildren = (...children) => { node.children = children }
  node.append = (...children) => { node.children.push(...children) }
  node.appendChild = (child) => { node.children.push(child); return child }
  return node
}
