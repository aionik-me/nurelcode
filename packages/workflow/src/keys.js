import { spawn, spawnSync } from "node:child_process"
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import { chmod, link, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises"
import { homedir, hostname, userInfo } from "node:os"
import path from "node:path"
import { nurelFolders } from "./folders.js"
import { withLock } from "./lock.js"

export const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

// API keys saved with nurelcode key set, so every terminal, tmux pane and SSH login has them.
// On macOS each is a Keychain item (service = variable name, account = the user); elsewhere,
// or with NURELCODE_KEY_STORE=file (a locked Keychain over SSH), a file only the user can
// read. Values never reach the registry, generated config, logs or command lines.
// Each store has a marker that every save and removal, in any process, replaces (keysVersion),
// found by whatever names the store itself: the keys file is its own, under the config folder; the
// Keychain's is under the home the login Keychain belongs to, whatever XDG folders a process names,
// so every process that reads the same Keychain items watches the same marker.
export function keyStore({ platform = process.platform, env = process.env, run = security } = {}) {
  return platform === "darwin" && env.NURELCODE_KEY_STORE !== "file"
    ? keychain(run, env.USER || userInfo().username, path.join(env.HOME || homedir(), "Library", "Application Support", "NurelCode", "keychain.changed"))
    : keyFile(path.join(nurelFolders(env).config, "keys.json"))
}

// The key a variable names, as every request and check reads it, at the moment it asks: the
// environment's when the user's shell exported it (it always wins), else the key store's as saved
// now, else what the environment was given from the store before (loadKeys). Each lookup stats the
// store's marker, and the store is read again only once it changed, so a key saved by nurelcode key
// set or the TUI's set key, in any process, reaches every running process at its next request. The
// Keychain is asked then, once per change, only for a key this process took from it before (loadKeys,
// set key, or an environment given it from there); never for one it never read, never per request.
export function currentKey(name, env = process.env) {
  const given = env[name]
  if (given && !fromStore(name, given, env)) return given
  return keyStore({ env }).saved(name, Boolean(given)) || given || undefined
}

// Whether provider's key is here as its requests read it (currentKey); one that names no key needs none.
// Every check of a key's presence asks this.
export function keyReady(provider, env = process.env) {
  return !provider.apiKeyEnv || Boolean(currentKey(provider.apiKeyEnv, env))
}

// Changes whenever a key is saved or removed, in any process: what the launch's checks
// (src/connector.js watchConnections) and the runtime's configuration (src/live-config-plugin.js)
// watch to take the saved keys up again. A stat; undefined while the marker cannot be read.
export function keysVersion(env = process.env) {
  return markerVersion(keyStore({ env }).marker)
}

function markerVersion(marker) {
  try {
    const stat = statSync(marker, { throwIfNoEntry: false })
    // A marker is replaced, never written in place: a new inode each time, even within the
    // filesystem's timestamp resolution.
    return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}` : "none"
  } catch {
    // The folder can refuse even the stat.
    return undefined
  }
}

// Fills each variable the environment lacks from the saved keys, and brings one it was given from
// them before up to the key saved now (a key the user's shell exported stays): what a process it
// starts inherits, and what the runtime's configuration names. An unreadable store leaves it as it
// was, and the usual "Missing NAME" message then says how to save it. Returns the names whose value
// changed.
export async function loadKeys(names, env = process.env, store = keyStore({ env })) {
  const wanted = [...new Set(names)].filter((name) => KEY_NAME.test(name) && (!env[name] || fromStore(name, env[name], env)))
  const values = await Promise.all(wanted.map((name) => store.get(name).catch(() => undefined)))
  return wanted.filter((name, index) => {
    if (!values[index] || values[index] === env[name]) return false
    env[name] = values[index]
    env[SAVED_VARIABLE] = [...(env[SAVED_VARIABLE] ?? "").split(",").filter((item) => item && !item.startsWith(`${name}:`)), `${name}:${fingerprint(values[index])}`].join(",")
    return true
  })
}

// Which of the environment's keys came from the key store (loadKeys), by name and a fingerprint of the
// value, never the value: one the user's shell exported instead, even under the same name, differs.
// A process started with this environment inherits the word with the keys.
const SAVED_VARIABLE = "NURELCODE_SAVED_KEYS"
const fingerprint = (value) => createHash("sha256").update(value).digest("hex").slice(0, 16)

function fromStore(name, value, env) {
  return (env[SAVED_VARIABLE] ?? "").split(",").includes(`${name}:${fingerprint(value)}`)
}

// The machine NurelCode runs on, as user@host, when it is not the one the user sits at (reached over
// ssh, as the host nurelcode remote attaches to is): a key is saved on, and missing from, the machine
// whose processes read it. undefined on the user's own machine.
export function keyMachine(env = process.env) {
  return env.SSH_CONNECTION || env.SSH_CLIENT || env.NURELCODE_SSH_HOST ? `${env.USER || userInfo().username}@${hostname()}` : undefined
}

// The variables the registry's providers read their keys from.
export function registryKeyNames(registry) {
  return [...new Set(Object.values(registry.providers ?? {}).map((provider) => provider.apiKeyEnv).filter(Boolean))].sort()
}

// The variables well-known providers read their keys from, whether or not the registry names them.
const PROVIDER_KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GROQ_API_KEY", "MISTRAL_API_KEY", "DEEPSEEK_API_KEY", "XAI_API_KEY", "COHERE_API_KEY"]

// Every variable that may hold a key in a process started with env: the well-known providers', those the
// registry file names (a gateway's NUREL_CONNECT_KEY, any --key-env), and any taken from the key store
// (loadKeys). The runtime keeps them for its own requests; an agent's commands, and setup and test
// commands, run without them (src/services-plugin.js, src/team-command.js). The registry is read each
// time, so an agent added since launch counts; an unreadable one names none.
export async function keyVariables(registry, env = process.env) {
  const named = registry ? await readFile(registry, "utf8").then((text) => registryKeyNames(JSON.parse(text))).catch(() => []) : []
  return [...new Set([...PROVIDER_KEYS, ...named, ...(env[SAVED_VARIABLE] ?? "").split(",").filter(Boolean).map((item) => item.split(":")[0])])]
}

// What this process read from the Keychain, by marker, account and name, with the marker's version
// it was read at: { version, value }, value undefined when nothing was saved (currentKey).
const keychainKeys = new Map()

function keychain(run, account, marker) {
  const id = (name) => `${marker}\0${account}\0${name}`
  return {
    where: "the macOS Keychain",
    marker,
    async get(name) {
      // The version before the read: a save during it changes the marker again, and is read next.
      const version = markerVersion(marker)
      const result = await run(["find-generic-password", "-a", account, "-s", name, "-w"])
      if (result.code !== 0 && result.code !== 44) throw new Error(`The Keychain could not read ${name} (security exit ${result.code})`)
      const value = result.code === 0 ? result.stdout.replace(/\r?\n$/, "") : undefined
      keychainKeys.set(id(name), { version, value })
      return value
    },
    // currentKey's read, at every request: a stat of the marker, and the Keychain asked again only
    // once it changed. A marker that cannot be read is no saved key, as the keys file's folder is.
    // fromStore: the environment was given the key from the Keychain (here or by the process that
    // started this one).
    saved(name, fromStore) {
      const known = keychainKeys.get(id(name))
      const version = markerVersion(marker)
      if (version === undefined || (!known && !fromStore)) return undefined
      if (known?.version !== version) keychainKeys.set(id(name), { version, value: findNow(account, name) })
      return keychainKeys.get(id(name)).value
    },
    // The value reaches security on stdin, twice as its prompt asks, never as an argument. It is
    // read back, so a value security took from somewhere else is never reported as saved.
    async set(name, value) {
      const result = await run(["add-generic-password", "-U", "-a", account, "-s", name, "-w"], `${value}\n${value}\n`)
      if (result.code !== 0) throw new Error(`The Keychain could not save ${name} (security exit ${result.code})`)
      await replaceMarker(marker, `${name} is saved in the Keychain`)
      if (await this.get(name) !== value) throw new Error(`The Keychain did not keep the value entered for ${name}; run nurelcode key set ${name} again`)
    },
    async remove(name) {
      const result = await run(["delete-generic-password", "-a", account, "-s", name])
      if (result.code !== 0 && result.code !== 44) throw new Error(`The Keychain could not remove ${name} (security exit ${result.code})`)
      if (result.code === 0) await replaceMarker(marker, `${name} is removed from the Keychain`)
      return result.code === 0
    },
  }
}

// The marker holds nothing but the time; it is replaced (written aside, then renamed over), so every
// save gives it a new inode. done: what happened already, for the error that it could not be told.
async function replaceMarker(marker, done) {
  const temporary = `${marker}.${randomUUID()}.tmp`
  await mkdir(path.dirname(marker), { recursive: true, mode: 0o700 })
    .then(() => writeFile(temporary, `${Date.now()}\n`, { flag: "wx", mode: 0o600 }))
    .then(() => rename(temporary, marker))
    .catch(async (error) => {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw new Error(`${done}, but running NurelCode processes could not be told (${error.code ?? error.message} on ${marker}); they keep the key they had until started again`)
    })
}

// A lookup in the Keychain that currentKey, which answers at once, waits for: only once the marker
// changed, and never longer than the timeout. A failed one is as if nothing were saved.
function findNow(account, name) {
  // spawnSync waits for the child after its timeout signal; a child ignoring TERM must still end.
  const result = spawnSync("security", ["find-generic-password", "-a", account, "-s", name, "-w"], { input: "", encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], timeout: 5000, killSignal: "SIGKILL" })
  return result.status === 0 ? result.stdout.replace(/\r?\n$/, "") : undefined
}

// The keys files as currentKey last read them, by path, with the version they were read at.
const savedFiles = new Map()

// Off macOS each value in the keys file is sealed (AES-256-GCM) with a key of this machine kept in
// a file of its own beside it, both readable by the user alone: the keys file copied, backed up or
// committed by itself gives nothing away. It is no defense against someone who can act as the user.
// A file written before sealing is read as it is and sealed on the next save.
function keyFile(file) {
  const secretFile = `${file.replace(/\.json$/, "")}.secret`
  const noKey = `Saved API keys in ${file} are sealed with the machine key ${secretFile}, which is missing or damaged; NurelCode never replaces it while they need it. `
    + `Restore it from a backup, or remove ${file} and set the keys again`
  // Created (create, under the keys lock) complete and on disk before it is linked into place, so
  // neither a crash nor a power loss leaves it empty or leaves keys sealed with a key that is gone.
  // One of the wrong length (an older NurelCode's, cut short) is no key: it is made again, unless
  // sealed keys need it.
  const machineKey = async (create) => {
    const saved = await readFile(secretFile).catch((error) => { if (error.code === "ENOENT") return undefined; throw error })
    if (saved?.length === 32 || !create) return saved?.length === 32 ? saved : undefined
    if (await readFile(file, "utf8").then((text) => JSON.parse(text)?.version === 2).catch((error) => error.code !== "ENOENT")) throw new Error(noKey)
    const temporary = `${secretFile}.${randomUUID()}.tmp`
    const handle = await open(temporary, "wx", 0o600)
    await handle.writeFile(randomBytes(32)).then(() => handle.sync()).finally(() => handle.close())
      // One created meanwhile (by an older NurelCode, outside the lock) is taken as it is.
      .then(() => saved === undefined ? link(temporary, secretFile).catch((error) => { if (error.code !== "EEXIST") throw error }) : rename(temporary, secretFile))
      .finally(() => rm(temporary, { force: true }))
    const folder = await open(path.dirname(secretFile), "r").catch(() => undefined)
    await folder?.sync().catch(() => undefined).finally(() => folder.close())
    return machineKey(false).then((key) => key ?? Promise.reject(new Error(noKey)))
  }
  // Parse/schema errors may contain saved bytes. Never expose their messages or causes.
  const decode = (text, key) => {
    const parsed = JSON.parse(text)
    if (parsed?.version !== 2) return requireKeys(parsed)
    if (key?.length !== 32) throw Object.assign(new Error(noKey), { code: "NUREL_NO_MACHINE_KEY" })
    return requireKeys(Object.fromEntries(Object.entries(parsed.keys ?? {}).map(([name, sealed]) => [name, unseal(key, sealed)])))
  }
  const readNow = () => {
    try {
      return decode(readFileSync(file, "utf8"), statSync(secretFile, { throwIfNoEntry: false }) ? readFileSync(secretFile) : undefined)
    } catch {
      return {}
    }
  }
  const read = () => readFile(file, "utf8").then(async (text) => decode(text, await machineKey(false))).catch((error) => {
    if (error.code === "ENOENT") return {}
    if (error.code === "NUREL_NO_MACHINE_KEY") throw new Error(noKey)
    throw new Error("Saved API key file is unreadable or invalid")
  })
  const change = async (update) => {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    await chmod(path.dirname(file), 0o700)
    return withLock(`${file}.lock`, async () => {
      // The read belongs to the transaction, including across independent processes.
      const keys = update(await read())
      if (!keys) return false
      const key = await machineKey(true)
      const sealed = { version: 2, keys: Object.fromEntries(Object.entries(requireKeys(keys)).map(([name, value]) => [name, seal(key, value)])) }
      const temporary = `${file}.${randomUUID()}.tmp`
      await writeFile(temporary, `${JSON.stringify(sealed, null, 2)}\n`, { flag: "wx", mode: 0o600 })
        .then(() => rename(temporary, file)).catch(async (error) => {
          if (error.code !== "EEXIST") await rm(temporary, { force: true }).catch(() => undefined)
          throw new Error("Saved API keys could not be written")
        })
      return true
    }, { timeoutMs: 15000 })
  }
  return {
    where: file,
    // Every save and removal renames a new file over it (change).
    marker: file,
    async get(name) {
      const keys = await read()
      return Object.hasOwn(keys, name) ? keys[name] : undefined
    },
    // currentKey's read, at every request: a stat, and the file read again only once it changed.
    // A file that cannot be read or decoded, or whose folder refuses the stat, has no keys.
    saved(name) {
      const version = markerVersion(file)
      if (version === undefined) return undefined
      if (savedFiles.get(file)?.version !== version) savedFiles.set(file, { version, keys: readNow() })
      const keys = savedFiles.get(file).keys
      return Object.hasOwn(keys, name) ? keys[name] : undefined
    },
    async set(name, value) { await change((keys) => ({ ...keys, [name]: value })) },
    remove: (name) => change((keys) => {
      if (!Object.hasOwn(keys, name)) return
      delete keys[name]
      return keys
    }),
  }
}

function seal(key, value) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, iv)
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()])
  return [iv, cipher.getAuthTag(), data].map((part) => part.toString("base64url")).join(".")
}

function unseal(key, sealed) {
  const [iv, tag, data] = String(sealed).split(".").map((part) => Buffer.from(part, "base64url"))
  const decipher = createDecipheriv("aes-256-gcm", key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8")
}

function requireKeys(keys) {
  if (!keys || typeof keys !== "object" || Array.isArray(keys)
    || Object.entries(keys).some(([name, value]) => !KEY_NAME.test(name) || typeof value !== "string" || !value))
    throw new Error("Saved API key data is invalid")
  return keys
}

// security asks for a password on the terminal itself when it has one, ignoring stdin, so it runs
// in a session of its own, without a controlling terminal, and reads the value given here.
function security(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn("security", args, { stdio: ["pipe", "pipe", "ignore"], detached: true })
    const output = []
    child.stdout.on("data", (chunk) => output.push(chunk))
    child.once("error", reject)
    child.once("close", (code) => resolve({ code, stdout: Buffer.concat(output).toString("utf8") }))
    // A lookup that exits before reading stdin (an item that is not there) closes the pipe; its
    // exit code is the answer, and a save is read back, so a broken pipe is not an error.
    child.stdin.on("error", () => {})
    child.stdin.end(input ?? "")
  })
}

// A secret typed at a terminal is not echoed; one piped in is read whole. Either way it never
// becomes an argument, so it does not show in process listings or shell history.
export async function secretInput(prompt) {
  if (!process.stdin.isTTY) {
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "")
  }
  process.stderr.write(prompt)
  process.stdin.setRawMode(true)
  process.stdin.resume()
  try {
    return await new Promise((resolve, reject) => {
      const typed = []
      const read = (chunk) => {
        for (const char of chunk.toString("utf8")) {
          if (char === "\r" || char === "\n") { process.stdin.off("data", read); return resolve(typed.join("")) }
          if (char === "\u0003") { process.stdin.off("data", read); return reject(Object.assign(new Error("Cancelled; nothing was saved"), { exitCode: 130 })) }
          if (char === "\u007f" || char === "\b") typed.pop()
          else if (char >= " ") typed.push(char)
        }
      }
      process.stdin.on("data", read)
    })
  } finally {
    process.stdin.setRawMode(false)
    process.stdin.pause()
    process.stderr.write("\n")
  }
}
