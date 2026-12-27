import { realpath, writeFile } from "node:fs/promises"
import { listenForTeamExit } from "../../../src/team-exit.js"

// Watch has UI-only coder state and no backend broker. This probe exercises the
// native worker exit protocol; it cannot prove active coder/request draining.
export default async function exitProbe(input, options) {
  const directory = await realpath(input.directory)
  const close = listenForTeamExit(directory, () => writeFile(options.trace,
    JSON.stringify({ version: 1, kind: "ui-only-exit", workspace: directory }), { flag: "wx" }))
  return {
    dispose: close,
    event: ({ event }) => {
      if (event?.type === "server.instance.disposed" && [input.directory, directory].includes(event.properties?.directory)) close()
    },
  }
}
