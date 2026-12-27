import { formatSize } from "./files-model.js"
import { firewallNote, forwardCommand } from "./services-model.js"

// What the Files panel's link panel (^d download, ^u manage; ./file-links.jsx) says and offers, apart from the
// screen. A link opens in any browser, whatever machine the user sits at, so the panel lists every
// way to reach it from there, as /services and /screens do: the Mac companion's browser, this
// machine's own, the link copied, the ssh -L command that forwards it, the network share, and for a
// download the plain scp command.

/**
 * The panel for a link (src/file-links.js create's result) served at localhost:port. shared is the
 * gallery's network share ({ host, port }) while one runs; ssh the session's ssh target (sshTarget),
 * when over SSH; mac whether the Mac companion opens pages; browser whether this machine has a
 * browser to open it; lan the network address a share would use, when there is one; absolute the
 * path on this machine; firewall what lan-share read of it. Resolves { title, intro, ways, items,
 * footer, texts, start, opening, reach }: ways are [key, label, action], items the text shown to
 * select, texts what the copy actions copy. A manager link opens at once where a browser can take it
 * (^u means open it): start is the way that does (open-mac or open-here) and opening what the panel
 * says meanwhile; where none can, reach says exactly how to get to the page instead.
 */
export function linkPanel({ link, port, shared, ssh, mac, browser, lan, absolute, firewall, limit }) {
  const local = `http://localhost:${port}${link.href}`
  const network = shared && `http://${shared.host}:${shared.port}${link.href}`
  const forward = ssh && forwardCommand({ port, addresses: ["127.0.0.1"] }, ssh)
  const scp = ssh && link.kind === "download" && !link.count ? scpCommand(ssh, absolute, { folder: link.folder }) : undefined
  const blocked = shared && firewallNote(firewall, shared.port)
  const until = clock(link.expires)
  const where = link.relative ? `${link.relative}/` : "the project folder"
  const opens = mac ? "open-mac" : browser ? "open-here" : undefined
  return {
    title: link.count ? `Download ${link.name}` : link.kind === "manage" ? `Manage ${where} in a browser` : `Download ${link.relative}${link.folder ? `/ as ${link.name}` : ""}`,
    intro: link.kind === "manage"
      ? `A private page for ${where} and the folders below it, in a browser on any machine (a Mac, Windows, Linux, a phone): upload files and whole folders (Upload files, or drop or paste them, up to ${formatSize(limit)} a file), download, rename, move, make folders and delete to NurelCode's trash with undo. Nothing is overwritten, and Files here shows each change. It works until 15 minutes after its last use (now until ${until}, at most 8 hours).`
      : link.count ? `A private ZIP of ${link.count} selected ${link.count === 1 ? "item" : "items"}, with relative paths preserved and overlapping folders included once. The link expires at ${until}.`
      : `A private link for 15 minutes, until ${until}, to ${link.folder ? `${where} alone, packed as ${link.name} without .git, .nurel, the runtime's own folder and files that may hold credentials (.env, keys)` : `${link.relative} alone`}. Open it in a browser on any machine (a Mac, Windows, Linux, a phone): it lands in that browser's downloads folder.`,
    ways: [
      ...opens ? [["o", opens === "open-mac" ? "open it in your Mac's browser, its port forwarded over this ssh connection" : "open it in this machine's browser", opens]] : [],
      ["c", shared ? "copy the link on your network" : "copy the link", "copy"],
      ...forward ? [["f", "copy the ssh -L command: run it on your own machine, then open the link there", "forward"]] : [],
      ...shared ? [["n", "stop sharing on your network", "unshare"]] : lan ? [["n", `share it on your network (${lan}), after asking, for a phone or a computer that reaches this machine`, "share"]] : [],
      ...scp ? [["s", "copy the scp command, the plain fallback: run it on your own machine", "scp"]] : [],
      ...link.kind === "manage" ? [["l", "set this machine's upload limit per file", "limit"]] : [],
      ["x", "revoke the link now", "revoke"],
    ],
    items: [
      { label: shared ? "link on this machine" : "link", text: local },
      ...network ? [{ label: "link on your network", text: network }] : [],
      ...blocked ? [{ label: "firewall", text: blocked }] : [],
      ...forward ? [{ label: "forward it first, on your own machine (then open the link there)", text: forward }] : [],
      ...scp ? [{ label: "or copy it with scp, on your own machine", text: scp }] : [],
    ],
    footer: `Esc closes this (↑↓ scroll it); the link works ${link.kind === "manage" ? "while it is used" : `until ${until}`} (x revokes it). Until then the mouse selects text in your terminal, not in NurelCode.`,
    texts: { copy: network || local, forward, scp },
    ...link.kind === "manage" && opens ? { start: opens, opening: `Opening the file manager for ${where} in ${opens === "open-mac" ? "your Mac's" : "this machine's"} browser…` } : {},
    ...link.kind === "manage" && !opens ? { reach: shared ? "Open the link on your network in a browser there (c copies it)."
      : forward ? `To open it from your own machine, run the ssh -L command below there (f copies it), then open the link there (c copies it). With the Mac companion (on your Mac, once: nurelcode companion install ${ssh.host}), ^u opens it on your Mac.`
        : "Open the link below in a browser on this machine (c copies it)." } : {},
  }
}

/**
 * What the link panel says once its link opened in a browser: on the Mac (mac, at url) or on this
 * machine. A manager's says what its page does.
 */
export function linkOpened(link, { mac, url }) {
  const where = link.relative ? `${link.relative}/` : "the project folder"
  const browser = mac ? `your Mac's browser${url ? ` at ${url}` : ""}` : "this machine's browser"
  if (link.kind === "manage") return `Opened the file manager for ${where} in ${browser}: upload, download, rename and move files there.`
  return `Opened the link to ${link.relative || link.name} in ${browser}${mac ? ": it lands in your Mac's Downloads folder" : ""}`
}

/**
 * The link panel's status once o tried this machine's browser: outcome is src/open-locally.js
 * openLocally's. A handoff the browser has not confirmed is not called opened; a failure says why,
 * and both say what reaches the link instead.
 */
export function linkOpenedHere(link, outcome) {
  if (outcome.state === "opened") return { text: linkOpened(link, { mac: false }), variant: "success" }
  if (outcome.state === "handed-off") return { text: "Sent to this machine's browser; it has not confirmed it opened. c copies the link if nothing appeared.", variant: "warning" }
  return { text: `It did not open in this machine's browser (${outcome.reason}): c copies the link to open in a browser yourself`, variant: "warning" }
}

/**
 * The panel where no link can be made: this machine does not hold the project's files (the panel
 * is attached to a runtime elsewhere). `reason` says so; server names that machine as ssh reaches
 * it, when known. It offers the scp command that copies the path (`absolute`, the server's) from or
 * into the user's own machine; the panel's own keys still organise the files there.
 */
export function linkElsewhere({ kind, relative, folder, absolute, reason, server }) {
  const where = relative ? `${relative}/` : "the project folder"
  const scp = kind === "manage" ? scpCommand(server && { host: server, alias: true }, absolute, { into: true }) : scpCommand(server && { host: server, alias: true }, absolute, { folder })
  return {
    title: kind === "manage" ? `Manage ${where} in a browser` : `Download ${relative}${folder ? "/" : ""}`,
    intro: `${reason} A link made here could not serve it: run nurelcode on the machine that holds the project (ssh there, best in tmux) and press ${kind === "manage" ? "^u in its Files panel, which opens a page to upload and download there in your browser, or copy files there" : "^d in its Files panel, or copy it"} with scp from your own machine.${kind === "manage" ? " The Files panel here still makes folders, renames, moves, duplicates and deletes there (^f, ^e, ^y, ^k)." : ""}`,
    ways: [["c", "copy the scp command", "scp"]],
    items: [{ label: `scp, on your own machine${server ? "" : " (SERVER is how you reach that machine)"}${kind === "manage" ? "; FILE is what to upload" : ""}`, text: scp }],
    footer: "Esc closes this (↑↓ scroll it). Until then the mouse selects text in your terminal, not in NurelCode.",
    texts: { scp },
  }
}

/** The question before the network share starts from the link panel. */
export function linkShareQuestion(lan, port) {
  return { title: "Share NurelCode's links on your network?",
    message: [`NurelCode serves its links at http://${lan}:${port} (or another free port) while it runs, so a phone or another computer on your network opens them without ssh. The review gallery is there too, behind its own token.`,
      "Only someone who can reach that address and has a link, with its private token, can use it; it is plain HTTP, so anyone watching your network can read a link. Whoever has a manager link can upload, rename, move and delete files in its folder. n again stops it, as does NurelCode exiting."].join("\n") }
}

/**
 * The scp command run on the user's own machine: copying `file` (a folder with -r) from the
 * target into the current folder, or, `into`, FILE into that folder. target is sshTarget's; without
 * one the host is SERVER.
 */
export function scpCommand(target, file, { folder = false, into = false } = {}) {
  const host = !target ? "SERVER" : target.alias ? target.host : `${target.user}@${target.host.includes(":") && !target.host.startsWith("[") ? `[${target.host}]` : target.host}`
  const port = target && !target.alias && target.port !== 22 ? ` -P ${target.port}` : ""
  const remote = (text) => `${host}:${/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`}`
  return into ? `scp${port} FILE ${remote(`${file}/`)}` : `scp${port}${folder ? " -r" : ""} ${remote(file)} .`
}

function clock(at) {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}
