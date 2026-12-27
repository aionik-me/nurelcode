// Node flags in NODE_OPTIONS that leave WebAssembly undefined. Node's fetch (undici) parses HTTP
// with WebAssembly, so under either one every fetch fails ("fetch failed": plugin add, a gateway's
// connect document, every model check). NurelCode removes them for itself and what it runs:
// bin/nurelcode before it starts Node, src/entry.js for a start that skipped it.
const HARMFUL = /(?<!\S)--(?:jitless|no-expose-wasm)(?!\S)/g

// The variable a launcher that removed them sets to what it removed, for doctor to say.
export const REMOVED_VARIABLE = "NURELCODE_NODE_OPTIONS_REMOVED"

/**
 * NODE_OPTIONS without the flags that break fetch: value (undefined when nothing else is left, so
 * the variable goes) and removed, the flags taken out. Everything else stays as written.
 */
export function safeNodeOptions(value = "") {
  const removed = value.match(HARMFUL) ?? []
  const rest = value.replace(new RegExp(`\\s*${HARMFUL.source}`, "g"), "").trim()
  return { value: removed.length ? rest || undefined : value || undefined, removed }
}

// The one line a launcher prints when it removed flags.
export function removedNotice(removed) {
  return `nurelcode: removed ${removed.join(" ")} from NODE_OPTIONS for NurelCode and what it runs: it leaves WebAssembly undefined, so Node's fetch fails.`
}

// Doctor's line about NODE_OPTIONS, from what the launcher removed or what is still set: empty when
// nothing in it breaks fetch.
export function nodeOptionsHealth(env = process.env) {
  const removed = env[REMOVED_VARIABLE]?.split(" ").filter(Boolean) ?? safeNodeOptions(env.NODE_OPTIONS).removed
  return removed.length ? `NODE_OPTIONS: ${removed.join(" ")} leaves WebAssembly undefined, which breaks Node's fetch; NurelCode removes it for itself and what it runs. Remove it from your shell's startup files to fix other Node programs too.\n` : ""
}
