import { cacheLayoutStore } from "./cache-layout-store.js"
import { reasoningCutoffs } from "./generation-runtime.js"
import { prefixState } from "./prefix-trace.js"
import { lessonSnapshots } from "./lessons.js"

// A fork reuses main's cached context only if its request starts exactly like main's last one.
// The runtime copies main's messages under new ids, but two records kept per session shape the
// request too: the cache layout (where the environment block goes, frozen when the session first
// ran), the reasoning and prune cutoffs (before which reasoning or long results are left out), the prefix state (the system
// prompt and tools main's session was frozen to) and the project lessons in that system prompt. A new fork would get fresh ones, so it takes
// main's before its first prompt. messages(id) lists a session's messages.
export async function inheritPrefix({ workspace, parentID, childID, messages }) {
  await (await cacheLayoutStore(workspace))?.inherit(parentID, childID)
  await prefixState(workspace)?.inherit(parentID, childID)
  await lessonSnapshots(workspace).inherit(parentID, childID).catch(() => {})
  // Both cutoffs, where reasoning is left out and where pruning starts, move to the fork's copy of
  // their message: the fork holds main's messages in the same order, up to where it was forked.
  const stores = [reasoningCutoffs(workspace), reasoningCutoffs(workspace, "prune-cutoffs")]
  const cutoffs = await Promise.all(stores.map((store) => store.read(parentID)))
  if (!cutoffs.some(Boolean)) return
  const [parent, child] = await Promise.all([messages(parentID), messages(childID)])
  await Promise.all(stores.map(async (store, index) => {
    const copy = cutoffs[index] && child[parent.findIndex((message) => message.info.id === cutoffs[index])]
    if (copy) await store.write(childID, copy.info.id)
  }))
}
