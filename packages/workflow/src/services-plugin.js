import { realpath } from "node:fs/promises"
import { RUNTIME_PRIVATE_VARIABLES, hooks } from "./engine/index.js"
import { commandStarted } from "./memory-guard.js"
import { SERVICE_VARIABLE, serviceMarker } from "./services.js"
import { LAUNCHER_VARIABLE } from "./signals.js"
import { startupTimed } from "./startup.js"

// A plugin module exports only its plugin: the runtime calls every exported function as one.
// Every command the runtime runs for this project carries a marker naming the project and, for an
// agent's Bash call, its session and call and the launch that runs it (the last of the launchers
// the runtime ends with, src/signals.js); whatever the command starts (a dev server sent to the
// background, its children) inherits it. The services view reads it to say which agent started a
// listening process and to stop only what NurelCode's agents started (src/services.js), and what
// a launch's agents left running stops when it ends or at the next start (src/team-services.js).
// Where git has no identity, an agent's command also gets NurelCode's (src/git-identity.js), so a
// git commit main or a coder makes in Bash works; asked per command, so an identity the user sets
// meanwhile applies to the next one. A shell the user opens keeps git's own answer. An agent's command
// runs without the provider keys (keyVariables in src/keys.js); a shell the user opens keeps them.
// Neither gets the runtime's own database, configuration and server login (RUNTIME_PRIVATE_VARIABLES).
export default startupTimed("services-plugin", servicesPlugin)

async function servicesPlugin(_input, options) {
  const project = await realpath(options.workspace).catch(() => options.workspace)
  const owner = (process.env[LAUNCHER_VARIABLE] ?? "").split(" ").at(-1)
  return hooks({
    shellEnv: async (hook, output) => {
      // The memory guard looks while it runs (src/memory-guard.js).
      commandStarted()
      output.env[SERVICE_VARIABLE] = serviceMarker({ project, kind: hook.sessionID ? "agent" : "shell", session: hook.sessionID ?? "", call: hook.callID ?? "", owner: hook.sessionID ? owner : "" })
      // No command gets the runtime's session database, configuration or server login: a runtime it
      // started (a newer one, fetched with npx) would open the live database and could migrate it.
      for (const name of RUNTIME_PRIVATE_VARIABLES) output.env[name] = undefined
      if (!hook.sessionID) return
      // The keys the runtime's own requests read stay out of an agent's commands: the runtime starts a
      // command with its environment and then these variables, where undefined leaves one out.
      const { keyVariables } = await import("./keys.js")
      for (const name of await keyVariables(options.registry)) output.env[name] = undefined
      const { identityEnv } = await import("./git-identity.js")
      // A git that cannot answer leaves the command as it was; its own commit then says why.
      Object.assign(output.env, await identityEnv(hook.cwd ?? project, { ...process.env, ...output.env }).catch(() => ({})))
    },
  })
}
