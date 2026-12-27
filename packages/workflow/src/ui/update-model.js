import { updateLines } from "../update.js"
import { TUI_COMMANDS } from "../engine/ui.js"

// NurelCode's /update (src/update.js), under the name of the runtime's own update command, which it
// takes the place of in the palette and the slash list (TUI_COMMANDS.update). The UI registers it
// with its run, and so does the probe `nurelcode runtime verify` runs, whose check C16 finds it there.
export const UPDATE_COMMAND = {
  id: TUI_COMMANDS.update, title: "Update NurelCode", category: "Session", slash: "update",
  description: "Look for a newer NurelCode and, if you choose, update it in place, then restart on this session",
}

/**
 * What the /update dialog shows for `update`, the check or the update in progress or done ({ check,
 * plan, progress, result }): lines, what it found, does or did (src/update.js updateLines); offer,
 * whether to ask before updating, which a check that found a newer release does (nothing updates
 * without the user's yes); and restart, whether to offer restarting, which a finished update does,
 * and so does one found current while this UI still runs an older version (`running`) than the
 * checkout holds.
 */
export function updateView(update, running) {
  if (!update.result) return { lines: [...update.plan ? updateLines({ state: update.check ? "available" : "updating", ...update.plan }).slice(0, update.check ? -1 : undefined) : ["Looking for a newer NurelCode…"],
    ...update.progress.length ? ["", ...update.progress.slice(-6)] : []], offer: false, restart: false }
  const result = update.result
  const stale = result.state === "current" && result.from.version !== running
  // The command-line hint that ends an available release's lines is the dialog's own question here.
  if (result.state === "available") return { lines: [...updateLines(result).slice(0, -1), "", result.migration ? "Switch launchers now? Reopen with nurelcode after work finishes." : "Update now? NurelCode keeps this session and offers a restart when done."], offer: true, restart: false }
  return { lines: [...updateLines(result), ...stale ? [`This NurelCode still runs ${running}: restart it to use ${result.from.version}.`] : []],
    offer: false, restart: !result.migration && (result.state === "updated" || stale) }
}
