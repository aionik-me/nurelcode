import { cellWidth, padCells, truncateCells } from "./ui/cells.js"
import { windowOf } from "./ui/layout.js"

// The session picker nurelcode remote shows on the Mac (src/companion-ssh.js), and the lines nurelcode
// host list prints on the host: a machine's NurelCode sessions from host list --json (src/host.js
// hostListing), newest first, with the projects whose host runs and the sessions whose agents work.

const NEW = "New session in a project…"

/**
 * One line per session of `listing`, numbered from 1: its title, project folder (~ for the host's
 * home), when it was last active, and what works there now.
 */
export function listingLines(listing, now = Date.now()) {
  const folder = (directory) => directory === listing.home || directory.startsWith(`${listing.home}/`) ? `~${directory.slice(listing.home.length)}` : directory
  const first = new Set(listing.projects.map((project) => listing.sessions.find((session) => session.directory === project.directory)?.id))
  const width = String(listing.sessions.length + 1).length
  return listing.sessions.map((session, index) => {
    const host = listing.projects.find((project) => project.directory === session.directory)?.host
    // A folder moved or removed since: the session cannot open there (nurelcode sessions prune --gone deletes such sessions).
    const marks = [...session.gone ? ["folder gone"] : [], ...session.working ? [`● ${session.working} working`] : [],
      ...first.has(session.id) && host?.up ? [`host up${host.tasks ? `, ${host.tasks} coder task${host.tasks === 1 ? "" : "s"} working` : ""}`] : []]
    // Titles, folders and agent names come from the host: no control character of theirs reaches the terminal.
    return `${String(index + 1).padStart(width)}  ${fit(session.title || "(untitled)", 36)}  ${fit(folder(session.directory), 26, true)}  ${ago(now - session.updated).padEnd(11)}${marks.join("  ")}`
      .replace(/[\x00-\x1f\x7f-\x9f]/g, "").trimEnd()
  })
}

/**
 * Asks which session to resume, on `input` (raw keys from a terminal, else the same bytes from a
 * pipe) and `output`: ↑/↓ (or k/j) and Enter, or a number and Enter; the last entry asks for a project
 * folder, `defaultFolder` unless one is typed. place(folder, create) says where a typed folder stands
 * on the machine (src/companion-ssh.js hostFolder): { folder } once it is one there (made first when
 * create is true), { missing } (the folder as shown) when it is not there yet, or { refused } (a line
 * saying why it cannot be one). A missing folder is offered once, Enter or y making it; n, or a
 * folder that cannot be one, asks for a folder again. Resolves { session } or { folder }, or undefined
 * when the user leaves (Ctrl+C, Esc, q). Input stops before it resolves: nothing reads keys after.
 */
export function pickSession({ input, output, listing, destination, defaultFolder, place = async (folder) => ({ folder }), now = Date.now() }) {
  const lines = [...listingLines(listing, now), `${String(listing.sessions.length + 1).padStart(String(listing.sessions.length + 1).length)}  ${NEW}`]
  // folder: what is typed at the folder prompt; missing: the folder whose making is asked about;
  // placing: a look at the machine under way; ordinary keys wait, cancellation does not.
  const state = { selected: 0, typed: "", folder: undefined, missing: undefined, placing: false, ready: undefined, queued: "", afterNo: false, skipLF: false, drawn: 0, done: false, pending: "", timer: undefined }
  const terminal = Boolean(output.isTTY)
  // In a terminal the list keeps to its size: as many rows as fit below the heading and above the
  // folder prompt, around the selected one, each cut to the screen's width (a wrapped row would
  // throw off drawing it again in place).
  const draw = () => {
    const room = terminal && output.rows ? Math.max(3, output.rows - 4) : lines.length
    const shown = windowOf(lines.length, state.selected, lines.length > room ? room - 1 : room)
    const clip = (text) => terminal && output.columns ? truncateCells(text, output.columns - 1) : text
    const listed = lines.slice(shown.start, shown.end).map((line, index) => shown.start + index === state.selected
      ? `${terminal ? "\x1b[7m" : ""}${clip(`› ${line}`)}${terminal ? "\x1b[0m" : ""}` : clip(`  ${line}`))
    const rows = lines.length > room ? [...listed, clip(`  ↑ ${shown.start} more · ↓ ${lines.length - shown.end} more`)] : listed
    // Drawn again in place in a terminal; a pipe gets the list once.
    if (state.drawn && !terminal) return
    output.write(`${state.drawn ? `\x1b[${state.drawn}A` : ""}${rows.map((row) => `${terminal ? "\x1b[2K" : ""}${row}\n`).join("")}`)
    state.drawn = rows.length
  }
  output.write(`NurelCode on ${destination}: choose a session (↑/↓ and Enter, or its number; Esc leaves)\n\n`)
  draw()
  return new Promise((resolve) => {
    const finish = (choice) => {
      if (state.done) return
      state.done = true
      state.pending = ""
      state.queued = ""
      clearTimeout(state.timer)
      input.removeListener("data", receive)
      if (input.isTTY) input.setRawMode(false)
      input.pause()
      resolve(choice)
    }
    const ask = () => output.write(`Project folder on ${destination}${defaultFolder ? ` [${defaultFolder}]` : ""}: `)
    const key = (token, length = token.length) => {
      if (state.skipLF) {
        state.skipLF = false
        if (token === "\n") return
      }
      if (state.missing !== undefined) return createKey(token)
      if (state.folder !== undefined) return folderKey(token, length)
      if (["\x03", "\x1b", "q"].includes(token)) return finish(undefined)
      if (token === "\x1b[A" || token === "k") state.selected = (state.selected + lines.length - 1) % lines.length
      if (token === "\x1b[B" || token === "j") state.selected = (state.selected + 1) % lines.length
      if (/^\d$/.test(token)) {
        state.typed = `${state.typed}${token}`.slice(-String(lines.length).length)
        const number = Number(state.typed)
        if (number >= 1 && number <= lines.length) state.selected = number - 1
      }
      if (!/^\d$/.test(token)) state.typed = ""
      if (token !== "\r" && token !== "\n") return draw()
      if (state.selected < listing.sessions.length) return finish({ session: listing.sessions[state.selected].id })
      state.folder = ""
      ask()
    }
    const folderKey = (token, length) => {
      if (["\x03", "\x1b"].includes(token)) return finish(undefined)
      if (token === "\r" || token === "\n") {
        // A raw n answers at once; its optional Enter belongs to that answer, not this prompt.
        if (state.afterNo) {
          state.afterNo = false
          state.skipLF = token === "\r" && length === 1
          return
        }
        output.write("\n")
        const folder = state.folder.trim() || defaultFolder
        if (!folder) return ask()
        return placed(folder, false)
      }
      if (token === "\x7f" || token === "\b") {
        if (state.folder) output.write("\b \b")
        state.folder = state.folder.slice(0, -1)
        return
      }
      // Arrow keys and other control sequences type nothing.
      if (token.startsWith("\x1b") || token < " ") return
      state.afterNo = false
      state.folder += token
      output.write(token)
    }
    // The question a missing folder gets: Enter or y makes it, n asks for a folder again.
    const createKey = (token) => {
      if (["\x03", "\x1b"].includes(token)) return finish(undefined)
      const answer = token === "\r" || token === "\n" ? "" : token.toLowerCase()
      if (!["", "y", "n"].includes(answer)) return
      output.write(`${answer}\n`)
      const folder = state.missing
      state.missing = undefined
      if (answer === "n") {
        state.folder = ""
        state.afterNo = true
        return ask()
      }
      placed(folder, true)
    }
    // Asks the machine where `folder` stands (made first when `create`); keys typed meanwhile wait.
    const placed = (folder, create) => {
      state.placing = true
      state.ready = undefined
      void place(folder, create).catch((error) => ({ refused: error.message })).then((where) => {
        if (state.done) return
        // Finish decoding an Esc that arrived before the answer: it may still be a cancel or an arrow.
        if (where.folder) {
          state.ready = where.folder
          // A partial key already owns its escape timer; the reply must not start a second one.
          return state.pending ? undefined : take()
        }
        state.placing = false
        clearTimeout(state.timer)
        state.pending = state.queued + state.pending
        state.queued = ""
        if (where.missing) {
          state.missing = folder
          output.write(`${where.missing} doesn't exist on ${destination}. Create it? [Y/n] `)
        }
        if (where.refused) {
          state.folder = ""
          output.write(`${where.refused}\n`)
          ask()
        }
        take()
      })
    }
    // A pipe or a fast typist sends several keys at once, and a key's bytes may arrive split between
    // reads: each whole key is taken in turn, until one decides; the start of one waits for the rest.
    const receive = (chunk) => {
      clearTimeout(state.timer)
      if (chunk.includes("\x03")) return finish(undefined)
      state.pending += chunk
      take()
    }
    const take = () => {
      while (state.pending && !state.done) {
        const next = nextKey(state.pending)
        // A lone Esc, or a sequence cut short, is a key once ESCAPE_WAIT_MS pass with nothing more.
        if (!next) {
          state.timer = setTimeout(() => {
            if (state.done) return
            const cut = state.pending[0]
            state.pending = state.pending.slice(1)
            key(cut)
            take()
          }, ESCAPE_WAIT_MS)
          return
        }
        const raw = state.pending.slice(0, next.length)
        state.pending = state.pending.slice(next.length)
        if (state.placing) {
          state.queued += raw
          continue
        }
        key(next.key, next.length)
      }
      if (!state.done && state.ready !== undefined) finish({ folder: state.ready })
    }
    if (input.isTTY) input.setRawMode(true)
    // Whole characters: a folder's name may arrive split between reads.
    input.setEncoding("utf8")
    input.on("data", receive)
    input.resume()
  })
}

// How long a lone Esc waits for the rest of an escape sequence, as terminals wait.
const ESCAPE_WAIT_MS = 50

/**
 * The key at the start of `text`: { key, length }, an arrow as ESC [ A to D (the application cursor
 * keys ESC O A to D too), Enter for \r\n; undefined when text is only the start of a key whose other
 * bytes are still to come (ESC, ESC [ and its parameters, ESC O).
 */
function nextKey(text) {
  if (text.startsWith("\r\n")) return { key: "\r", length: 2 }
  if (text[0] !== "\x1b") {
    const character = String.fromCodePoint(text.codePointAt(0))
    return { key: character, length: character.length }
  }
  if (text.length === 1) return undefined
  if (text[1] === "O") return text.length < 3 ? undefined : { key: `\x1b[${text[2]}`, length: 3 }
  if (text[1] !== "[") return { key: text.slice(0, 2), length: 2 }
  const sequence = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(text)?.[0]
  if (sequence) return { key: sequence, length: sequence.length }
  return /^\x1b\[[0-?]*[ -/]*$/.test(text) ? undefined : { key: "\x1b[", length: 2 }
}

// When, as a person says it: just now, 5 min ago, 3 h ago, 2 d ago.
function ago(ms) {
  if (ms < 60000) return "just now"
  if (ms < 3600000) return `${Math.floor(ms / 60000)} min ago`
  if (ms < 86400000) return `${Math.floor(ms / 3600000)} h ago`
  return `${Math.floor(ms / 86400000)} d ago`
}

// Cut to width cells: a title keeps its start, a folder its end (its name).
function fit(text, width, end = false) {
  if (!end || cellWidth(text) <= width) return padCells(text, width)
  const characters = Array.from(text)
  const start = characters.findIndex((_, index) => cellWidth(`…${characters.slice(index).join("")}`) <= width)
  return padCells(`…${characters.slice(start).join("")}`, width)
}
