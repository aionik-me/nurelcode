// Counts entry into the real store implementation in a disposable test child. No implementation
// or return value is replaced, and the repository's source file is never edited by this probe.
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context)
  if (!url.endsWith("/src/team-store.js")) return loaded
  const marker = "export async function teamStore(workspace, { initialize = true } = {}) {"
  const source = Buffer.from(loaded.source).toString("utf8")
  if (!source.includes(marker) || !process.env.NURELCODE_TEST_STORE_OPEN_LOG) throw new Error("The real store-open counting probe could not bind")
  return { ...loaded, source: source.replace(marker, `${marker}\n  await (await import("node:fs/promises")).appendFile(${JSON.stringify(process.env.NURELCODE_TEST_STORE_OPEN_LOG)}, "open\\n")`) }
}
