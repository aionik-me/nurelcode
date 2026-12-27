/** @jsxImportSource @opentui/solid */
import { Index, Show, createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { realpath } from "node:fs/promises"
import { networkInterfaces } from "node:os"
import { cellWidth, truncateCells, padCells, stripControl } from "./cells.js"
import { windowOf } from "./layout.js"
import { screenKeys } from "./key-bindings.js"
import { DesignBox, KeyHints, colorOf, plain } from "./blocks.jsx"
import { listServices, projectKey, serviceListening } from "../services.js"
import { defaultInterface, readFirewall, shareAddresses, startShare } from "../lan-share.js"
import { addressChoice, endedShares, firewallNote, serviceRows, servicesSummary, shareQuestion, shareRefusal, shareTarget, uptimeLabel, forwardCommand } from "./services-model.js"

// The services of this project: the ports its agents' and terminals' processes listen on
// (src/services.js reads them, src/ui/services-model.js says who started each). They are read
// every `cadence()` ms (0: not at all), so only while the view or the sidebar shows them, never
// two reads at once; refresh() reads at once (after a stop, or an agent's Bash call ending).
// context() names what attributes them (serviceRows' context, without root and key: the project
// root is resolved here to its real path, as the server plugin marks it).
// A service shared on the network (share(row, address): src/lan-share.js forwards one of this
// machine's network addresses to its loopback one) follows its process: the ports are read every
// 3 s at least while a share runs, and a share ends (onEnded(share)) once its process no longer
// listens on that port or its pid is another process's; each new connection also checks that
// identity before forwarding any bytes. Every share ends with the UI. The addresses a share can
// listen on and what the firewall lets in are read on n and after a share starts (readNetwork()),
// and with the ports every 10 s while a share runs (every 30 s otherwise): lan() is the address
// offered first, firewall() what was read last.
// A service opened on the user's Mac (forward(row): mac.open, the Mac companion forwarding its port
// through the session's ssh connection, src/companion.js) follows its process the same way, and is
// closed (mac.close) when it ends (onEnded(forward, "mac")), when unforward(row) asks, or with the UI;
// dropForwards() forgets them all once the companion has gone, which took them along.
export function createServices({ root, cadence, context, onDispose, onEnded, mac }) {
  const [found, setFound] = createSignal({ services: [], at: 0, error: undefined, read: false })
  const [all, setAll] = createSignal(false)
  const [real, setReal] = createSignal(root)
  const [shares, setShares] = createSignal([])
  const [forwards, setForwards] = createSignal([])
  // Listeners of shares that ended, until a read no longer lists them.
  const [closing, setClosing] = createSignal([])
  const [network, setNetwork] = createSignal({ route: undefined, firewall: undefined })
  const state = { busy: false, again: false, at: 0, cache: new Map(), alive: true, networkAt: 0 }
  void realpath(root).then(setReal, () => {})
  // A public address is never "the network": rows and the review gallery's share use private ones only.
  const lan = () => shareAddresses(process.env, networkInterfaces(), network().route).find((entry) => !entry.public)?.address
  // Never rejects: an unreadable route or firewall is undefined.
  const readNetwork = () => {
    state.networkAt = Date.now()
    return Promise.all([defaultInterface(), readFirewall()]).then(([route, firewall]) => {
      if (state.alive) setNetwork({ route, firewall })
      return { addresses: shareAddresses(process.env, networkInterfaces(), route), firewall }
    })
  }
  const unshare = (share) => {
    setShares((list) => list.filter((item) => item !== share))
    setClosing((list) => [...list, { host: share.host, listen: share.listen }])
    return share.close()
  }
  const refresh = () => {
    if (!state.alive) return
    if (state.busy) return void (state.again = true)
    state.busy = true
    state.again = false
    state.at = Date.now()
    if (Date.now() - state.networkAt >= (shares().length ? 10000 : 30000)) void readNetwork()
    listServices({ cache: state.cache }).then((services) => {
      if (!state.alive) return
      setClosing((list) => list.filter((item) => services.some((service) => service.port === item.listen && service.addresses.includes(item.host))))
      endedShares(shares(), services).forEach((share) => { void unshare(share); onEnded?.(share) })
      endedShares(forwards(), services).forEach((entry) => { void closeForward(entry); onEnded?.(entry, "mac") })
      setFound({ services, at: Date.now(), error: undefined, read: true })
    }, (error) => {
      if (state.alive) setFound((before) => ({ ...before, at: Date.now(), error: error.message, read: true }))
    }).finally(() => {
      state.busy = false
      if (state.again && state.alive) refresh()
    })
  }
  const timer = setInterval(() => {
    const every = shares().length || forwards().length ? Math.min(cadence() || 3000, 3000) : cadence()
    if (every && Date.now() - state.at >= every) refresh()
  }, 500)
  onDispose(() => {
    state.alive = false
    clearInterval(timer)
    shares().forEach((share) => void share.close())
    forwards().forEach((entry) => void mac?.close(entry.port).catch(() => {}))
  })
  // Each read is attributed once: context() is read untracked, so a streamed reply, which changes the
  // sessions it reads, attributes nothing again. Nothing is attributed before the first read.
  const rows = createMemo(() => found().read ? serviceRows(found().services, { ...untrack(context), root: real(), key: projectKey(real()), all: all(), shares: shares(), closing: closing(), lan: lan() })
    .map((row) => ({ ...row, mac: forwards().find((entry) => entry.pid === row.pid && entry.port === row.port) })) : [])
  const shareOf = (row) => shares().find((item) => item.pid === row.pid && item.port === row.port)
  // Starts sharing a row's service on address (one of shareAddresses': { address, name, label })
  // once: a share it has already is kept. Refused as shareRefusal says; resolves the share.
  const share = async (row, address) => {
    if (shareOf(row)) return shareOf(row)
    const host = address?.address
    const refusal = shareRefusal(row, host)
    if (refusal) throw new Error(refusal)
    const target = shareTarget(row)
    const started = await startShare({ host, port: row.port, target,
      valid: () => state.alive && serviceListening({ pid: row.pid, port: row.port, start: row.service.process.start, host: target.host }),
      onInvalid: () => {
        const share = shareOf(row)
        if (!share) return
        void unshare(share)
        onEnded?.(share, "unverified")
      } })
    if (!state.alive || shareOf(row)) return void started.close()
    const entry = { pid: row.pid, port: row.port, start: row.service.process.start, name: row.name, host, address, listen: started.port, url: started.url, close: started.close }
    setShares((list) => [...list, entry])
    return entry
  }
  const unshareRow = (row) => shareOf(row) ? unshare(shareOf(row)) : Promise.resolve()
  const forwardOf = (row) => forwards().find((entry) => entry.pid === row.pid && entry.port === row.port)
  const closeForward = (entry) => {
    setForwards((list) => list.filter((item) => item !== entry))
    return mac.close(entry.port).catch(() => {})
  }
  // Opens a row's service on the Mac (once: one it has open already is kept), at its own address and
  // page (the review gallery's carries its token); resolves the forward, { url, local } on the Mac.
  const forward = async (row) => {
    if (forwardOf(row)) return forwardOf(row)
    // The Mac reaches only this machine's loopback address, where a service on every interface listens too.
    if (row.scope.kind === "address") throw new Error(`it listens only on ${row.addresses.join(", ")}, not on this machine's loopback address`)
    const target = shareTarget(row) ?? { host: "localhost", port: row.port }
    const page = URL.canParse(row.url) ? new URL(row.url) : undefined
    const opened = await mac.open({ host: target.host, port: target.port, path: page ? `${page.pathname}${page.search}${page.hash}` : "/" })
    if (!state.alive) return undefined
    const entry = { pid: row.pid, port: row.port, start: row.service.process.start, name: row.name, url: opened.url, local: opened.port }
    setForwards((list) => [...list.filter((item) => item.pid !== row.pid || item.port !== row.port), entry])
    return entry
  }
  return { found, rows, all, setAll, refresh, root: real, shares, share, unshare: unshareRow, lan, readNetwork, firewall: () => network().firewall, summary: createMemo(() => found().read ? servicesSummary(rows()) : undefined),
    forward, unforward: (row) => forwardOf(row) ? closeForward(forwardOf(row)) : Promise.resolve(), dropForwards: () => setForwards([]) }
}

// Full screen, for /services: the list (port, address, process, who started it, where, uptime)
// and the selected one's details: its URL, command, origin, folder, the ssh command that forwards
// it when NurelCode runs over SSH (props.ssh), and its log when NurelCode has it (props.logOf).
// Every key is taken while it shows, and only while no dialog is open above it.
export function ServicesScreen(props) {
  // The room it is given (a docked terminal beside it takes the rest), else the whole terminal.
  const dimensions = props.dimensions ?? useTerminalDimensions()
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  const fit = (text, cells) => truncateCells(plain(glyphs(), stripControl(String(text ?? ""))), Math.max(0, cells), glyphs().ellipsis)
  const width = () => dimensions().width - 4
  const [selectedID, setSelectedID] = createSignal()
  const [log, setLog] = createSignal()
  const rows = () => props.services.rows()
  const index = createMemo(() => Math.max(0, rows().findIndex((row) => row.id === selectedID())))
  const selected = () => rows()[index()]
  const select = (next) => setSelectedID(rows()[Math.max(0, Math.min(rows().length - 1, next))]?.id)
  const forward = () => selected() && props.ssh ? forwardCommand(selected(), props.ssh) : undefined
  // The log follows the selection and each read of the list (a live log grows).
  createEffect(on(() => [selected()?.id, props.services.found().at], () => {
    const row = selected()
    if (!row) return setLog(undefined)
    // A read for a row selected before says nothing about the one selected now, whatever it found.
    void Promise.resolve(props.logOf(row)).then((read) => read, (error) => ({ source: "", lines: [], error: error.message }))
      .then((read) => { if (selected()?.id === row.id) setLog(read) })
  }))
  const actions = {
    "?": () => props.onKeys("Services keys", hints()),
    up: () => select(index() - 1), down: () => select(index() + 1), k: () => select(index() - 1), j: () => select(index() + 1),
    home: () => select(0), end: () => select(rows().length - 1),
    // c copies the address the user can open: the network's when it reaches the service, else the URL.
    c: () => selected() && (selected().network ? props.onCopy(selected().network.url, "network URL") : props.onCopy(selected().url, "URL")),
    f: () => forward() && props.onCopy(forward(), "ssh command"), return: () => selected() && props.onShow(selected(), forward()),
    t: () => selected() && props.onTerminal(selected()), n: () => selected() && props.onShare(selected()),
    v: () => selected() && props.onCheck(selected()), x: () => selected() && props.onStop(selected()), o: () => selected() && props.onOpen?.(selected()),
    a: () => props.services.setAll((value) => !value), r: () => props.services.refresh(), escape: () => props.onBack(),
  }
  onCleanup(screenKeys(props, actions))
  const waiting = () => props.waiting?.()
  const listHeight = () => Math.max(3, Math.min(rows().length + 1, Math.floor((dimensions().height - 6) * 0.45)))
  const span = () => windowOf(rows().length, index(), listHeight() - 1)
  // A shared row's address is the network URL it is shared at, which widens the column.
  const address = (row) => row.network?.kind === "shared" ? plain(glyphs(), `⇄ ${row.network.url}`) : row.scope.label
  const columns = () => {
    const scope = Math.min(34, Math.max(16, ...rows().filter((row) => row.network?.kind === "shared").map((row) => cellWidth(address(row)) + 2)))
    const rest = Math.max(30, width() - 7 - scope - 8)
    return { port: 7, scope, process: Math.floor(rest * 0.3), origin: Math.floor(rest * 0.3), where: rest - Math.floor(rest * 0.3) * 2, up: 8 }
  }
  const counts = () => {
    const ours = rows().filter((row) => row.ours && row.origin.kind !== "self").length
    const failure = props.services.found().error
    if (failure) return [`Could not read the listening ports: ${failure}`, "error"]
    if (!props.services.found().read) return ["Reading the listening ports…", "textMuted"]
    return [`${ours} listening for this project${props.services.all() ? ` · ${rows().length - ours} other of yours` : ""}${props.elsewhere ? ` · this UI is attached to ${props.elsewhere}: the ports shown are this machine's` : ""}`, props.elsewhere ? "warning" : "textMuted"]
  }
  // The most used first: the full list stays available with ? on a narrow terminal.
  const hints = () => [...props.opener?.() ? [["o", selected()?.mac ? "close on Mac" : props.opener() === "mac" ? "open on your Mac" : "open in browser", actions.o]] : [],
    ["c", selected()?.network ? "copy network URL" : "copy URL", actions.c], ...props.ssh ? [["f", "copy ssh -L", actions.f]] : [],
    ["n", selected()?.network?.kind === "shared" ? "stop sharing" : "share on network", actions.n], [plain(glyphs(), "⏎"), "copy any field", actions.return], ["t", "terminal here", actions.t],
    ["x", "stop", actions.x], ["v", "app view", actions.v], ["a", props.services.all() ? "this project" : "all of yours", actions.a], ["r", "refresh", actions.r], [plain(glyphs(), "↑↓"), "move"], ["?", "keys", actions["?"]], ["esc", "back", actions.escape]]
  return <box width="100%" height="100%" flexDirection="column" backgroundColor={theme().background}>
    <Show when={waiting()}>
      <box paddingLeft={1} flexShrink={0} backgroundColor={theme().warning}>
        <text selectable={false} wrapMode="none" fg={theme().background}>{fit(`${waiting().agent} is waiting for you: ${waiting().what} · Esc returns to the chat`, dimensions().width - 2)}</text>
      </box>
    </Show>
    <DesignBox design={props.design()} theme={theme()} grow={1} color={theme().borderActive ?? theme().primary}
      title={fit(` SERVICES · ${props.services.root()}${props.ssh ? ` · over SSH on ${props.ssh.alias ? props.ssh.host : `${props.ssh.user}@${props.ssh.host}`}` : ""} `, Math.max(10, dimensions().width - 6))}>
      <text selectable={false} wrapMode="none" height={1} fg={colorOf(theme(), counts()[1])}>{fit(counts()[0], width())}</text>
      {/* Whole, wrapped: a share's note names where to open it and how to let the firewall pass it. */}
      <Show when={props.note()}><text selectable={false} wrapMode="word" flexShrink={0} fg={colorOf(theme(), props.note().variant)}>{plain(glyphs(), stripControl(props.note().text))}</text></Show>
      <box flexDirection="column" height={listHeight()} flexShrink={0} onMouseScroll={(event) => {
        const step = { up: -1, down: 1 }[event.scroll?.direction]
        if (step) select(index() + step)
      }}>
        <text selectable={false} wrapMode="none" fg={theme().textMuted}>
          <b>{padCells("PORT", columns().port)}{padCells("ADDRESS", columns().scope)}{padCells("PROCESS", columns().process)}{padCells("STARTED BY", columns().origin)}{padCells("WHERE", columns().where)}{"UP"}</b>
        </text>
        <Show when={rows().length} fallback={<text selectable={false} wrapMode="none" fg={theme().textMuted}>{fit(props.services.found().read
          ? "Nothing of this project listens on a TCP port. A dev server an agent or a terminal starts shows here; a lists all of yours." : "", width())}</text>}>
          <Index each={rows().slice(span().start, span().end)}>{(row) => {
            const chosen = () => row().id === selected()?.id
            const tone = () => row().owned ? theme().text : theme().textMuted
            return <box height={1} backgroundColor={chosen() ? theme().backgroundElement : undefined} onMouseUp={props.rt.input.click(() => setSelectedID(row().id))}>
              <text selectable={false} wrapMode="none">
                <span style={{ fg: chosen() ? theme().primary : theme().accent }}>{padCells(`${chosen() ? plain(glyphs(), "▸") : " "}${row().port}`, columns().port)}</span>
                <span style={{ fg: row().network?.kind === "shared" ? theme().success : row().scope.kind === "loopback" ? theme().textMuted : theme().warning }}>{padCells(fit(address(row()), columns().scope - 1), columns().scope)}</span>
                <span style={{ fg: tone() }}>{padCells(fit(`${row().name} (${row().pid})`, columns().process - 1), columns().process)}</span>
                <span style={{ fg: row().owned ? theme().secondary : theme().textMuted }}>{padCells(fit(row().origin.label, columns().origin - 1), columns().origin)}</span>
                <span style={{ fg: theme().textMuted }}>{padCells(fit(row().where.label, columns().where - 1), columns().where)}</span>
                <span style={{ fg: theme().textMuted }}>{uptimeLabel(row().uptime)}</span>
              </text>
            </box>
          }}</Index>
        </Show>
      </box>
      <Show when={selected()}>
        <box flexDirection="column" flexGrow={1} border={["top"]} borderColor={theme().border}>
          <text selectable={false} wrapMode="none" height={1}>
            <span style={{ fg: theme().primary }}><b>{fit(selected().url, 40)}</b></span>
            <span style={{ fg: theme().textMuted }}>{fit(`  ${selected().addresses.join(", ")} · pid ${selected().pid} · up ${uptimeLabel(selected().uptime)}`, width() - 40)}</span>
          </text>
          <Show when={selected().mac}><Detail label="your Mac" text={`${selected().mac.url}   open on your Mac through ssh while you stay connected · o closes it`} theme={theme} fit={fit} width={width} accent /></Show>
          <Show when={selected().network}><Detail label="network" text={`${selected().network.url}${selected().network.kind === "shared"
            ? `${selected().network.address ? ` · ${selected().network.address.name} · ${selected().network.address.label}` : ""}   shared by NurelCode while it runs · n stops it` : "   it listens on the network itself"}`} theme={theme} fit={fit} width={width} accent /></Show>
          <Show when={selected().network}>
            <Detail label="browsers" text={`${{ mac: "o opens it at localhost on your Mac", here: "o opens it at localhost in your browser" }[props.opener?.()] ?? "Open it at localhost"}: over this network address browsers block Godot and other secure-context features (service workers, clipboard, WebGPU)`} theme={theme} fit={fit} width={width} warn />
          </Show>
          <Show when={selected().network?.kind === "shared" && firewallNote(props.services.firewall(), selected().network.port)}>
            <Detail label="firewall" text={firewallNote(props.services.firewall(), selected().network.port)} theme={theme} fit={fit} width={width} warn />
          </Show>
          <Detail label="command" text={selected().command} theme={theme} fit={fit} width={width} />
          <Detail label="started by" text={[selected().origin.label, selected().origin.command].filter(Boolean).join(" · ")} theme={theme} fit={fit} width={width} />
          <Detail label="where" text={[selected().where.label, selected().cwd].filter(Boolean).join(" · ")} theme={theme} fit={fit} width={width} />
          <Show when={selected().removed}><Detail label="removed" text={selected().removed} theme={theme} fit={fit} width={width} warn /></Show>
          <Show when={forward()}><Detail label="forward" text={`${forward()}   then open ${selected().origin.gallery ? selected().url : `http://localhost:${selected().port}`}`} theme={theme} fit={fit} width={width} accent /></Show>
          <Show when={!selected().owned}><Detail label="stop" text={selected().origin.kind === "self" ? "this is NurelCode itself" : "NurelCode did not start it: stop it where it runs"} theme={theme} fit={fit} width={width} /></Show>
          <text selectable={false} wrapMode="none" height={1} fg={theme().textMuted}><b>{fit(log()?.source ? `LOG · ${log().source}` : "LOG", width())}</b></text>
          <box flexDirection="column" flexGrow={1} overflow="hidden">
            <Show when={log()?.lines?.length} fallback={<text selectable={false} wrapMode="word" fg={log()?.error ? theme().error : theme().textMuted}>{log()?.error ?? log()?.empty ?? "NurelCode has no output of this process: it writes to no file NurelCode can read."}</text>}>
              <Index each={log().lines.slice(-Math.max(1, dimensions().height - listHeight() - 14))}>{(line) => <text selectable={false} wrapMode="none" fg={theme().text}>{fit(line(), width())}</text>}</Index>
            </Show>
          </box>
        </box>
      </Show>
      <box height={1} flexShrink={0}>
        <KeyHints theme={theme()} click={props.rt.input.click} width={width()} keep={2} keys={hints()} />
      </box>
    </DesignBox>
  </box>
}

/**
 * The question before n shares a service (shareQuestion's, for the chosen address): the addresses
 * it can listen on (props.addresses, shareAddresses' order, at most 9), the first chosen, ←/→ or
 * 1–9 (or a click) choosing another, and what this machine's firewall lets in (props.firewall).
 * Enter or share closes it and starts the share once, after this key is handled
 * (props.onShare(address)); Esc or cancel closes it. A public address (shareAddresses' public, the
 * only kind offered when this machine has no private one) takes Enter or share twice, the first
 * saying that it is reachable from the internet.
 */
export function ShareDialog(props) {
  const theme = () => props.rt.colors
  const text = (value) => plain(props.design()?.glyphs ?? {}, value)
  const depth = props.rt.dialog.depth()
  const choices = props.addresses.slice(0, 9)
  const [chosen, setChosen] = createSignal(0)
  // A public address (reachable from the internet) is shared only on a second Enter or click.
  const [armed, setArmed] = createSignal(false)
  const question = () => shareQuestion(props.row, choices[chosen()].address, props.firewall, choices[chosen()].public === true)
  const pick = (index) => {
    setArmed(false)
    setChosen(Math.max(0, Math.min(choices.length - 1, index)))
  }
  const asked = { done: false }
  const share = () => {
    if (question().again && !armed()) return void setArmed(true)
    if (asked.done) return
    asked.done = true
    props.rt.dialog.close()
    setTimeout(() => props.onShare(choices[chosen()]), 0)
  }
  onCleanup(props.rt.input.overlay((event) => {
    if (event.defaultPrevented || props.rt.dialog.depth() !== depth || event.ctrl || event.meta || event.super || event.shift) return
    const digit = /^[1-9]$/.test(event.name ?? "") && Number(event.name) <= choices.length ? Number(event.name) - 1 : undefined
    const action = event.name === "return" ? share : event.name === "left" ? () => pick(chosen() - 1) : event.name === "right" ? () => pick(chosen() + 1)
      : digit !== undefined ? () => pick(digit) : undefined
    if (!action) return
    event.preventDefault()
    event.stopPropagation()
    action()
  }, () => props.rt.dialog.depth() === depth))
  return <box paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
    <box flexDirection="row" justifyContent="space-between">
      <text fg={theme().text}><b>{question().title}</b></text>
      <text fg={theme().textMuted} onMouseUp={() => props.rt.dialog.close()}>esc</text>
    </box>
    <text fg={theme().textMuted} wrapMode="word">{text(question().message)}</text>
    <box flexDirection="column">
      <text fg={theme().textMuted} wrapMode="none">{text(choices.length > 1 ? `Address · ←/→ or 1–${choices.length} chooses another` : "Address")}</text>
      <Index each={choices}>{(entry, index) => <box height={1} onMouseUp={props.rt.input.click(() => pick(index))}>
        <text wrapMode="none" fg={index === chosen() ? theme().primary : theme().text}>{text(`${index === chosen() ? "▸" : " "} ${index + 1}  ${addressChoice(entry())}`)}</text>
      </box>}</Index>
    </box>
    <Show when={question().firewall}><text fg={theme().warning} wrapMode="word">{text(question().firewall)}</text></Show>
    <box flexDirection="row" justifyContent="space-between">
      <text fg={armed() ? theme().warning : theme().textMuted}>{text(armed() ? question().again : question().again ? "⏎ then ⏎ again shares on the internet · esc cancels" : "⏎ shares · esc cancels")}</text>
      <box flexDirection="row" gap={2}>
        <box paddingLeft={2} paddingRight={2} onMouseUp={() => props.rt.dialog.close()}><text fg={theme().textMuted}>cancel</text></box>
        <box paddingLeft={3} paddingRight={3} backgroundColor={theme().primary} onMouseUp={props.rt.input.click(share)}><text fg={theme().background}>share</text></box>
      </box>
    </box>
  </box>
}

function Detail(props) {
  return <text selectable={false} wrapMode="none" height={1}>
    <span style={{ fg: props.theme().textMuted }}>{padCells(props.label, 11)}</span>
    <span style={{ fg: props.warn ? props.theme().warning : props.accent ? props.theme().accent : props.theme().text }}>{props.fit(props.text, props.width() - 11)}</span>
  </text>
}
