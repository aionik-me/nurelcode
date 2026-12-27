import { access, readFile, realpath } from "node:fs/promises"
import path from "node:path"
import { settingsFile } from "./bridge.js"
import { pluginTool } from "./plugin-api.js"
import { hooks } from "./engine/index.js"
import { configHosts, formatPlan, formatTransfer, listTransfers, planTransfer, runTransfer } from "./transfer.js"
import { startupTimed } from "./startup.js"

// Main's transfer tools (src/transfer.js): start one in the background and see how they went.
// Deleting at the destination is never main's to decide; the user runs nurelcode transfer --delete.
export default startupTimed("transfer-plugin", transferPlugin)

async function transferPlugin(input, options) {
  const workspace = path.resolve(options.workspace)
  if (path.resolve(input.directory ?? workspace) !== workspace) return {}
  // Main is offered transfers only where a copy has somewhere to go, since their schemas lengthen
  // every request: in a project that uses them (nurelcode transfer recorded one here) or bridges to a
  // peer, and in the terminal UI, where the user may ask main for a copy, while their SSH config
  // (options.sshConfig, src/config.js) names a host; a copy to a local folder needs no transfer. A
  // headless run, where nobody asks for one, needs the project to use them.
  const used = (await Promise.all([path.join(workspace, ".nurel", "transfers"), settingsFile(workspace)]
    .map((file) => access(file).then(() => true, () => false)))).some(Boolean)
  const target = used || !options.headless && (options.sshConfig === undefined || configHosts(await readFile(options.sshConfig, "utf8").catch(() => "")).length > 0)
  if (!target) return {}
  const tool = await pluginTool(input)
  const z = tool.schema
  const running = new Map()
  return hooks({
    directory: workspace,
    tools: {
      workflow_transfer: tool({
        description: "Copy a file or folder from this machine to another (host:path, a host in the user's ~/.ssh/config) or another local folder, with rsync over SSH: parallel streams, resumable, verified by checksum. plan: true only reports the files, size and streams. Starts in the background; check it with workflow_transfer_status. It never deletes anything at the destination. A source or local destination outside this project asks the user in a permission prompt.",
        args: { source: z.string(), destination: z.string(), streams: z.number().int().min(1).max(16).optional(), exclude: z.array(z.string()).max(50).optional(), plan: z.boolean().optional() },
        async execute(args, context) {
          // Neither endpoint may read as an rsync or ssh option, nor a remote path as shell syntax: the
          // remote shell of an rsync without --protect-args (macOS's own) splits and runs it.
          if ([args.source, args.destination].some((location) => location.trim().startsWith("-")))
            throw new Error("A transfer's source or destination never starts with -")
          if ([args.source, args.destination].some((location) => /[\x00-\x1f\x7f]/.test(location)))
            throw new Error("A transfer's source or destination has control characters")
          const hosts = options.sshConfig === undefined ? undefined : configHosts(await readFile(options.sshConfig, "utf8").catch(() => ""))
          const plan = await planTransfer({ source: args.source, destination: args.destination, streams: args.streams ?? 4, excludes: args.exclude ?? [] }, hosts ? { hosts } : {})
          if (plan.destination.host && [plan.destination.user ?? "", plan.destination.path].some((part) => part.startsWith("-")))
            throw new Error("A transfer's remote user or path never starts with -")
          if (plan.destination.host && !/^[\w./@%+=:,~-]*$/.test(plan.destination.path))
            throw new Error(`The remote path ${JSON.stringify(plan.destination.path)} has characters a remote shell would read; the user can run nurelcode transfer for it`)
          // A source, or a local destination, outside the project is the user's to allow, as with the
          // runtime's own tools (external_directory); a link inside the project counts where it leads.
          for (const [location, folder] of [[plan.source.local, plan.folder], [plan.destination.local, true]].filter(([location]) => location)) {
            const real = await realLocation(location)
            const root = await realLocation(workspace)
            if (real === root || real.startsWith(`${root}${path.sep}`)) continue
            const pattern = path.join(folder ? real : path.dirname(real), "*")
            await context.ask({ permission: "external_directory", patterns: [pattern], always: [pattern], metadata: { filepath: real, parentDir: folder ? real : path.dirname(real) } })
          }
          if (args.plan) return `Plan: ${formatPlan(plan)}. Start it with plan false.`
          const controller = new AbortController()
          const id = Math.random().toString(16).slice(2, 10)
          const job = runTransfer(plan, { workspace, id, signal: controller.signal }).finally(() => running.delete(id))
          running.set(id, { controller, job })
          void job.catch(() => undefined)
          return `Started transfer ${id}: ${formatPlan(plan)}. workflow_transfer_status shows its progress and result.`
        },
      }),
      workflow_transfer_status: tool({
        description: "The recent transfers: state (running, verifying, done, failed, cancelled), size, streams, time and speed, and any error.",
        args: {},
        async execute() {
          const records = (await listTransfers(workspace)).slice(0, 10)
          return records.length ? records.map(formatTransfer).join("\n") : "No transfers yet."
        },
      }),
    },
    onDispose: async () => { for (const entry of running.values()) entry.controller.abort() },
  })
}

// Where a path leads: the real path of its nearest folder that exists, then the rest of it as given.
async function realLocation(location) {
  const real = await realpath(location).catch(() => undefined)
  if (real) return real
  const parent = path.dirname(location)
  return parent === location ? location : path.join(await realLocation(parent), path.basename(location))
}
