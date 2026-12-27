/** @jsxImportSource @opentui/solid */
import { For, Index, Show, Switch, Match, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { truncateCells, cellWidth } from "./cells.js"
import { accountLine } from "../openrouter.js"
import { missionLayout, CARD_HEIGHT } from "./layout.js"
import { graphRows, sequenceRows } from "./comms-view.js"
import { oneCell } from "./avatars.js"
import { mix, ground } from "./paint.js"
import { afterKey, viewKey } from "./key-bindings.js"
import { PIPELINE, PROVIDER_KEY, missionGraph, shortTask, agentActions, missionCounts, laneLabel, workLine, modelLabel, providerLine } from "./mission-model.js"
import { DesignBox, Sparkline, Gauge, Sweep, Chip, Avatar, KeyHints, Tabs, colorOf, tintOf, slotGlyph, healthMark, plain } from "./blocks.jsx"

// Mission control: every agent, their messages, the providers carrying the work, tasks and
// events, on one full screen. It only renders the view model it is given; keys are ignored
// while a dialog is open above it. memory keeps the selection, tab, view and comms scroll for
// its return from another full-screen view, such as an agent's live view.
const TRAVEL = 18

export function Mission(props) {
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  // The room it is given (a docked terminal beside it takes the rest), else the whole terminal.
  const dimensions = props.dimensions ?? useTerminalDimensions()
  const layout = createMemo(() => missionLayout(dimensions().width, dimensions().height))
  const [selectedID, setSelectedID] = createSignal(props.memory?.selected)
  const [tabIndex, setTab] = createSignal(props.memory?.tab ?? 0)
  const tab = () => Math.min(tabIndex(), Math.max(0, layout().tabs.length - 1))
  const [view, setView] = createSignal(props.memory?.view ?? "graph")
  const [zoomed, setZoomed] = createSignal(props.memory?.zoomed ?? false)
  const [expanded, setExpanded] = createSignal(false)
  const toggleIdle = () => { setExpanded((value) => !value); setCommsScroll(0) }
  const urgent = () => props.events().findLast((event) => event.urgent && event.kind === "mail")
  const openUrgent = () => urgent() && props.onMessage(urgent())
  const [commsScroll, setCommsScroll] = createSignal(props.memory?.scroll ?? 0)
  // Pin the last visible event while reading history. New messages must not move it.
  const [history, setHistory] = createSignal(props.memory?.history)
  const toggleZoom = () => setZoomed((value) => !value)
  const back = () => zoomed() ? setZoomed(false) : props.onBack()
  const toggleView = () => {
    if (!zoomed() && layout().mode === "narrow" && tab() !== 1) return setTab(1)
    setView((value) => value === "graph" ? "sequence" : "graph")
  }
  const visible = () => zoomed() || layout().mode !== "narrow" || tab() === 1
  createEffect(() => { if (props.memory) Object.assign(props.memory, { selected: selectedID(), tab: tab(), view: view(), scroll: commsScroll(), zoomed: zoomed(), history: history() }) })
  const agents = () => props.agents()
  // The selection follows the agent, not its place: the list re-sorts as agents start and stop.
  const selected = () => Math.max(0, agents().findIndex((agent) => agent.id === selectedID()))
  const select = (index) => setSelectedID(agents()[index]?.id)
  const current = () => agents()[selected()]
  // The selected card's actions, as its chips offer them (agentActions): a key it does not offer does nothing.
  const act = (key) => current() && agentActions(current()).some(([action]) => action === key) && props.onAction(current(), key)
  // The newest message travels once, from the tick it arrived; one already there when the
  // view opens does not travel again.
  const [arrival, setArrival] = createSignal({ source: untrack(() => props.events().at(-1)?.source), tick: -TRAVEL * 4 })
  createEffect(() => {
    const latest = props.events().at(-1)
    if (latest && latest.source !== untrack(arrival).source) setArrival({ source: latest.source, tick: untrack(props.tick) })
  })
  const latestAge = () => props.animating() ? props.tick() - arrival().tick : TRAVEL * 4
  const palette = createMemo(() => ({
    background: ground(theme()), faint: mix(ground(theme()), theme().textMuted, 0.35), border: theme().border, borderActive: theme().borderActive ?? theme().primary,
    text: theme().text, muted: theme().textMuted,
    kinds: { task: theme().primary, review: theme().accent, test: theme().warning, findings: theme().warning, approved: theme().success, result: theme().secondary, mail: theme().info, merge: theme().primary, vision: theme().secondary },
  }))
  // Council members have their own group of cards; the comms graph shows the working team.
  const commsAgents = createMemo(() => agents().filter((agent) => agent.enabled && agent.group !== "council").map((agent) => ({ ...agent, color: tintOf(theme(), agent.color), stateColor: tintOf(theme(), agent.stateColor) })))
  const leader = { armed: false }
  const life = { gone: false }
  onCleanup(() => { life.gone = true })
  const later = afterKey(() => !life.gone && props.rt.dialog.depth() === 0 && (props.active?.() ?? true))
  onCleanup(props.rt.input.overlay((event) => {
    if (props.rt.dialog.depth() > 0) return
    // Mission control is drawn over the chat, which keeps its draft: every key stops here,
    // before any action, and actions run after this key is handled (afterKey), so a dialog opened
    // by Enter can never let the same key reach (and submit) the chat prompt.
    event.preventDefault()
    event.stopPropagation()
    const named = viewKey(event, leader, props.rt.input.leader)
    if (named === undefined) return
    const tabs = zoomed() ? [] : layout().tabs
    const move = (delta) => agents().length && select((selected() + delta + agents().length) % agents().length)
    const actions = {
      escape: back, z: () => toggleZoom(), return: () => current() && props.onOpen(current().id), v: () => act("v"), r: () => act("r"), e: () => act("e"), d: () => act("d"), i: () => act("i"),
      tab: () => move(event.shift ? -1 : 1), right: () => move(1), down: () => move(layout().cardsPerRow), left: () => move(-1), up: () => move(-layout().cardsPerRow),
      "[": () => tabs.length && setTab((tab() - 1 + tabs.length) % tabs.length), "]": () => tabs.length && setTab((tab() + 1) % tabs.length),
      a: () => visible() && view() === "graph" && toggleIdle(), u: () => openUrgent(),
      o: () => current()?.taskID && props.onTask({ id: current().taskID }),
      w: () => props.waiting() && props.onAnswer(), g: () => toggleView(),
      pageup: () => scrollComms(-comms().scroll.page), pagedown: () => scrollComms(comms().scroll.page),
      t: () => props.onTheme(), m: () => props.onManage(), f: () => props.onFiles(), s: () => props.onServices?.(), p: () => props.onProduction?.(), "?": () => props.onHelp(),
      // Set key, only while a provider reports its key missing (PROVIDERS says which).
      k: () => props.keys?.().length && props.onSetKey(),
      // Choose a goal or adjust its finish level.
      l: () => props.onFinish?.(),
    }
    const key = /^[1-9]$/.test(named) ? "digit" : named
    // Hidden cards must not accept actions (especially restart or disable).
    if (zoomed() && !["escape", "z", "g", "pageup", "pagedown", "?", "w", "a", "u", "o", "tab", "return"].includes(key)) return
    if (key === "digit" && Number(event.name) <= agents().length) select(Number(event.name) - 1)
    // Apply view changes before processing the next key in the same read.
    if (key === "escape" || key === "z" || key === "g") return actions[key]()
    if (key === "pageup" || key === "pagedown") return visible() && actions[key]()
    if (key !== "digit" && actions[key]) later(actions[key])
  }, () => props.rt.dialog.depth() === 0 && (props.active?.() ?? true)))
  const agentsHeight = () => 1 + Math.min(Math.ceil(agents().length / layout().cardsPerRow), layout().cardRows) * CARD_HEIGHT
  const commsSize = () => ({
    width: Math.max(1, (zoomed() ? dimensions().width : layout().leftWidth) - 4),
    // Header 3, waiting and pause banners, the latest action's note, key hints 1, the comms border 2 and its graph/sequence row 1.
    height: Math.max(1, dimensions().height - 3 - (props.waiting() ? 1 : 0) - (props.paused?.() ? 1 : 0) - (props.note() ? 1 : 0) - 1 - 2 - 1 - (zoomed() ? 0 : layout().mode === "narrow" ? 2 : agentsHeight())),
  })
  const comms = createMemo(() => {
    // Skip the canvas entirely while another tab covers it.
    if (!visible()) return { rows: [], regions: [], scroll: { page: 1, max: 0 } }
    const size = commsSize()
    const input = { width: size.width, height: size.height, agents: commsAgents(), links: props.links(), events: props.events(), latestAge: latestAge(), tick: props.tick(), glyphs: glyphs(), palette: palette(), now: Date.now(), scroll: commsScroll(), fit: zoomed(),
      tasks: props.tasks(), animating: props.animating() }
    if (view() === "graph") {
      const live = missionGraph(props.team(), input.agents, input.links, expanded(), input.now)
      return { ...graphRows({ ...input, agents: live.agents, links: live.links, scoped: true }), idle: live.idle, problem: live.problem }
    }
    const page = Math.max(1, Math.floor((size.height - 2) / 2))
    const max = Math.max(0, input.events.length - page)
    const anchor = history() ? input.events.findIndex((event) => event.source === history()) : -1
    const offset = anchor < 0 ? 0 : Math.min(input.events.length - 1 - anchor, max)
    return { rows: sequenceRows({ ...input, offset }), regions: [], scroll: { max, page, offset } }
  })
  // The offset stays within what the graph can use, so scrolling back responds at once after
  // the team or the size shrank.
  const scrollComms = (delta) => {
    const max = comms().scroll.max
    const update = (value) => Math.max(0, Math.min(max, Math.min(value, max) + (view() === "graph" ? delta : -delta)))
    if (view() === "graph") return setCommsScroll(update)
    const offset = update(comms().scroll.offset)
    setHistory(offset ? props.events().at(-1 - offset)?.source : undefined)
  }
  const sideWidth = () => layout().mode === "narrow" ? dimensions().width : layout().sideWidth
  const cardWidth = () => Math.floor(((layout().mode === "narrow" ? dimensions().width : layout().leftWidth) - (layout().cardsPerRow - 1) * 2) / layout().cardsPerRow)
  const sections = {
    agents: () => <AgentGrid {...props} theme={theme} glyphs={glyphs} cardWidth={cardWidth} perRow={() => layout().cardsPerRow} selected={selected} onSelect={select} />,
    comms: () => <Comms {...props} theme={theme} graph={comms} expanded={expanded} onIdle={toggleIdle} urgent={urgent} onUrgent={openUrgent} zoomed={zoomed} onZoom={toggleZoom} width={() => commsSize().width} view={view} onView={setView} onScroll={scrollComms} onAgent={(id) => { setSelectedID(id); props.onOpen(id) }} />,
    providers: () => <Providers {...props} theme={theme} glyphs={glyphs} width={sideWidth} />,
    tasks: () => <Tasks {...props} theme={theme} glyphs={glyphs} width={sideWidth} />,
    events: () => <Events {...props} theme={theme} glyphs={glyphs} width={sideWidth} />,
  }
  return <box width="100%" height="100%" flexDirection="column" backgroundColor={theme().background}>
    <Header {...props} onBack={back} zoomed={zoomed} theme={theme} glyphs={glyphs} width={() => dimensions().width} />
    <Show when={props.waiting()}>
      <box flexDirection="row" backgroundColor={theme().warning} paddingLeft={1} onMouseUp={props.rt.input.click(() => props.onAnswer())}>
        <text selectable={false} wrapMode="none" fg={theme().background}>{truncateCells(plain(glyphs(), `${props.waiting().agent} is waiting for you: ${props.waiting().what} · press w to answer in the chat`), dimensions().width - 2, glyphs().ellipsis)}</text>
      </box>
    </Show>
    {/* A team pause (src/team-pause.js): winding down, paused and how to resume, or resuming. */}
    <Show when={props.paused?.()}>
      <box flexDirection="row" backgroundColor={theme().warning} paddingLeft={1}>
        <text selectable={false} wrapMode="none" fg={theme().background}>{truncateCells(plain(glyphs(), props.paused()), dimensions().width - 2, glyphs().ellipsis)}</text>
      </box>
    </Show>
    <Switch>
      <Match when={zoomed()}>{sections.comms()}</Match>
      <Match when={layout().mode === "narrow"}>
        <Tabs theme={theme} names={layout().tabs} active={tab} onPick={setTab} click={props.rt.input.click} />
        <box flexGrow={1} flexDirection="column">{sections[layout().tabs[tab()]]?.()}</box>
      </Match>
      <Match when={true}>
        <box flexGrow={1} flexDirection="row" gap={1}>
          <box width={layout().leftWidth} flexDirection="column">
            <box height={agentsHeight()} flexShrink={0} flexDirection="column">{sections.agents()}</box>
            <box flexGrow={1} flexDirection="column">{sections.comms()}</box>
          </box>
          <box width={layout().sideWidth} flexDirection="column">
            <Show when={layout().side === "stack"} fallback={<>
              <Tabs theme={theme} names={layout().tabs} active={tab} onPick={setTab} click={props.rt.input.click} />
              <box flexGrow={1} flexDirection="column">{sections[layout().tabs[tab()]]?.()}</box>
            </>}>
              <box height={16} flexDirection="column">{sections.providers()}</box>
              <box height={11} flexDirection="column">{sections.tasks()}</box>
              <box flexGrow={1} flexDirection="column">{sections.events()}</box>
            </Show>
          </box>
        </box>
      </Match>
    </Switch>
    {/* What the latest action did: toasts draw under this screen. */}
    <Show when={props.note()}>
      <box paddingLeft={1}><text selectable={false} wrapMode="none" fg={colorOf(theme(), props.note().variant)}>{truncateCells(plain(glyphs(), props.note().text), dimensions().width - 2, glyphs().ellipsis)}</text></box>
    </Show>
    <box paddingLeft={1}>
      {/* The selected card's actions follow select and open; on a narrow screen the hints after those give way first. */}
      <KeyHints theme={theme()} click={props.rt.input.click} width={dimensions().width - 2} keep={2} keys={zoomed() ? [
        ["g", view() === "graph" ? "sequence" : "graph", toggleView], ["PgUp PgDn", "scroll"], ["Tab", "select"], ["Enter", current()?.title ?? "agent"], ["o", "open task"], ["?", "keys", () => props.onHelp()], ["esc", "unzoom", back],
      ] : [["tab", "select"], [plain(glyphs(), "⏎"), "open", () => current() && props.onOpen(current().id)],
        ...(current() ? agentActions(current(), { compact: true }).map(([key, label]) => [key, label, () => act(key)]) : []),
        ...(props.keys?.().length ? [["k", "set key", () => props.onSetKey()]] : []), ["1-9", "agent"], ["g", !visible() ? "comms" : view() === "graph" ? "sequence" : "graph", toggleView], ["z", "zoom comms", toggleZoom],
        ["t", "theme", () => props.onTheme()], ["m", "agents", () => props.onManage()], ["f", "files", () => props.onFiles()],
        ...props.onFinish ? [["l", "finish level", () => props.onFinish()]] : [],
        ...props.onServices ? [["s", props.services?.() ? `services ${props.services().count}` : "services", () => props.onServices()]] : [],
        ...props.onProduction ? [["p", props.production?.() ? `production ${props.production()}` : "production", () => props.onProduction()]] : [], ["?", "keys", () => props.onHelp()], ["esc", "back", () => props.onBack()]]} />
    </box>
  </box>
}

function Header(props) {
  const theme = props.theme
  const header = () => props.header()
  const requestCap = () => !header().goal?.id && header().requestCap && (header().requestCap.used > 0 || header().requestCap.exhausted)
    ? plain(props.glyphs(), header().requestCap.adaptive ? `build · ${header().requestCap.remaining} free` : `request ${header().requestCap.used}/${header().requestCap.limit} · ${header().requestCap.remaining} left`) : ""
  // The session title takes what the fixed parts leave: borders and padding, the logo, the
  // view name, the rate, esc back, the gaps between them and the goal (or request count) when there is one.
  // The finish level (src/finish.js), "Finish: Solid · C4 Polish", comes before the title: it takes
  // what is left past the fixed parts and 20 cells of title.
  // A goal paused for direction (src/goal-focus.js) names it after its counts.
  const fixed = () => 4 + (cellWidth(props.glyphs().logo) + 10) + 15 + 10 + (props.zoomed() ? 10 : 8) + 10
    + (header().goal?.id ? 32 + (header().goal.direction ? cellWidth(header().goal.direction) + 3 : 0) : 0)
    + (requestCap() ? cellWidth(requestCap()) + 2 : 0)
  const finishRoom = () => header().goal?.id && header().goal.finish ? Math.min(cellWidth(header().goal.finish) + 2, Math.max(0, props.width() - fixed() - 20)) : 0
  const titleRoom = () => Math.max(0, Math.min(80, props.width() - fixed() - finishRoom()))
  return <DesignBox design={props.design()} theme={theme()} direction="row" gap={2} height={3} shrink={0} align="center">
    <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().primary}><b>{props.glyphs().logo} NURELCODE</b></text>
    <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>mission control</text>
    <text selectable={false} wrapMode="none" fg={theme().text}>{truncateCells(plain(props.glyphs(), header().session ?? ""), titleRoom(), props.glyphs().ellipsis)}</text>
    <Show when={header().goal?.id}>
      <box flexDirection="row" gap={1}>
        <text selectable={false} wrapMode="none" fg={theme().textMuted}>goal</text>
        <Gauge theme={theme()} design={props.design()} width={10} fraction={header().goal.total ? header().goal.met / header().goal.total : 0} color="primary" />
        <text selectable={false} wrapMode="none" fg={header().goal.failing || header().goal.blocked?.length || header().goal.direction ? theme().warning : theme().text}>{plain(props.glyphs(), `${header().goal.met}/${header().goal.total}${header().goal.failing ? ` · ${header().goal.failing} failing` : ""}${header().goal.blocked?.length ? ` · ${header().goal.blocked.length} re-check blocked` : ""}${header().goal.direction ? ` · ${header().goal.direction}` : ""}${header().goal.done ? " · done" : ""}`)}</text>
        <Show when={finishRoom() > 2}>
          <box onMouseUp={props.rt.input.click(() => props.onFinish?.())}>
            <text selectable={false} wrapMode="none" fg={theme().textMuted}>{truncateCells(plain(props.glyphs(), header().goal.finish), finishRoom() - 2, props.glyphs().ellipsis)}</text>
          </box>
        </Show>
      </box>
    </Show>
    <Show when={requestCap()}>
      <text selectable={false} wrapMode="none" flexShrink={0} fg={header().requestCap.exhausted ? theme().warning : theme().textMuted}>
        {requestCap()}
      </text>
    </Show>
    <box flexGrow={1} />
    <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().text}>{header().rate === undefined ? plain(props.glyphs(), "— tok/s") : `${Math.round(header().rate)} tok/s`}</text>
    <box flexShrink={0} onMouseUp={props.rt.input.click(() => props.onBack())}><text selectable={false} wrapMode="none" fg={theme().textMuted}>{props.zoomed() ? "esc unzoom" : "esc back"}</text></box>
  </DesignBox>
}

function AgentGrid(props) {
  const theme = props.theme
  const rows = createMemo(() => {
    const perRow = props.perRow()
    return Array.from({ length: Math.ceil(props.agents().length / perRow) }, (_, i) => props.agents().slice(i * perRow, (i + 1) * perRow).map((agent, k) => ({ agent, index: i * perRow + k })))
  })
  // Keys move the selection; the grid scrolls just enough to keep the selected card in view. Only
  // a new selection scrolls: a data refresh must not pull a grid the user scrolled back to it.
  let scroll
  const shown = { selected: undefined }
  createEffect(() => {
    const selected = props.selected()
    if (!scroll || selected === shown.selected) return
    shown.selected = selected
    const row = Math.floor(selected / untrack(props.perRow))
    const top = Math.round((scroll.scrollTop ?? 0) / CARD_HEIGHT)
    const visible = Math.max(1, Math.floor((scroll.viewport?.height ?? scroll.height ?? CARD_HEIGHT) / CARD_HEIGHT))
    if (row < top) scroll.scrollTo(row * CARD_HEIGHT)
    if (row >= top + visible) scroll.scrollTo((row - visible + 1) * CARD_HEIGHT)
  })
  return <box flexDirection="column" flexGrow={1}>
    <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().primary}><b>AGENTS</b><span style={{ fg: theme().textMuted }}>{plain(props.glyphs(), ` ${missionCounts({ agents: props.agents(), providers: props.providers() })}`)}</span></text>
    <scrollbox ref={(item) => { scroll = item }} flexGrow={1} scrollY scrollX={false}>
      <box flexDirection="column">
        <Index each={rows()}>{(row) => <box flexDirection="row" gap={2}>
          <Index each={row()}>{(item) => <Card {...props} agent={item().agent} selected={() => props.selected() === item().index} onClick={() => { props.onSelect(item().index); props.onOpen(item().agent.id) }} />}</Index>
        </box>}</Index>
      </box>
    </scrollbox>
  </box>
}

function Card(props) {
  const theme = props.theme
  const agent = () => props.agent
  const working = () => !["idle", "off"].includes(agent().activity)
  const off = () => !agent().enabled
  const color = () => tintOf(theme(), agent().color)
  const edge = () => props.selected() ? theme().text : working() ? color() : off() ? mix(ground(theme()), theme().textMuted, 0.4) : theme().border
  const width = () => props.cardWidth()
  // The three lines beside an avatar of up to 7 cells, inside the border and padding.
  const textWidth = () => Math.max(6, width() - 12)
  const ellipsis = () => props.glyphs().ellipsis
  const name = () => truncateCells(agent().title, textWidth(), ellipsis())
  // After the task label (workLine): why the agent stopped or is held up, else what it reads or
  // generates with a sweep or sparkline in the room before the numbers, else a council member's note.
  const work = createMemo(() => workLine(agent()))
  // The task label is a word or two that opens the task; it leaves the numbers their room.
  const label = () => agent().taskID ? shortTask(plain(props.glyphs(), agent().label || agent().taskID), Math.min(16, Math.max(6, textWidth() - 3 - (work().text ? Math.min(9, cellWidth(work().text)) + 1 : 0))), ellipsis()) : ""
  const rest = () => textWidth() - (label() ? cellWidth(label()) + 3 : 0)
  const workText = () => truncateCells(plain(props.glyphs(), work().text), rest(), ellipsis())
  const meter = () => work().meter ? rest() - cellWidth(workText()) - (workText() ? 1 : 0) : 0
  // The agent's actions (agentActions); turning an off agent on stands out. Chips the card's width
  // has no room for give way from the end: the selected card's keys still offer them.
  const chips = createMemo(() => agentActions(agent(), { compact: true }).map(([key, label]) => [label, label === "enable" ? "primary" : "secondary", () => props.onAction(agent(), key)])
    .filter((_, index, all) => all.slice(0, index + 1).reduce((sum, chip) => sum + cellWidth(chip[0]) + 3, -1) <= width() - 4))
  // The model it runs on is always named: beside the chips, else on the context line while that
  // has no gauge, as much of it as fits (modelLabel).
  const besideChips = () => modelLabel(plain(props.glyphs(), agent().model), width() - 4 - chips().reduce((sum, chip) => sum + cellWidth(chip[0]) + 3, 0), ellipsis())
  const besideContext = () => besideChips() || agent().ctx ? "" : modelLabel(plain(props.glyphs(), agent().model), textWidth() - 6, ellipsis())
  // The task label opens the task and each chip its action; the rest of the card opens the agent.
  return <DesignBox design={props.design()} theme={theme()} color={edge()} selected={props.selected()} title={` ${props.selected() ? `${props.glyphs().head} ` : ""}${agent().role}${agent().stars ? plain(props.glyphs(), ` ★${agent().stars}`) : ""} `} width={width()} height={CARD_HEIGHT} background={working() ? theme().backgroundPanel : undefined}
    tick={props.tick} onMouseUp={props.rt.input.click(() => props.onClick())}>
    <box flexDirection="row" gap={1}>
      <Avatar pack={agent().pack} activity={agent().activity} tick={props.tick} color={off() ? theme().textMuted : agent().color} theme={theme()} design={props.design()} icon={agent().icon} custom={agent().custom} />
      <box flexDirection="column">
        <text selectable={false} wrapMode="none" fg={off() || agent().connecting ? theme().textMuted : theme().text}><b>{name()}</b><span style={{ fg: colorOf(theme(), agent().stateColor) }}>{` ${truncateCells(plain(props.glyphs(), agent().statusText), textWidth() - cellWidth(name()) - 1, ellipsis())}`}</span></text>
        <box flexDirection="row" gap={1} height={1}>
          <Show when={label()}><Chip text={label()} color="text" theme={theme()} design={props.design()} click={props.rt.input.click} onClick={() => props.onTask({ id: agent().taskID })} /></Show>
          <Show when={meter() >= 3}>
            <Show when={work().meter === "sweep"} fallback={<Sparkline values={agent().series.slice(-meter())} design={props.design()} theme={theme()} color={off() ? theme().textMuted : agent().color} />}>
              <Sweep tick={props.tick} width={Math.min(10, meter())} design={props.design()} theme={theme()} />
            </Show>
          </Show>
          {/* A held task's notice opens the choice of switching to its session or taking it over. */}
          <Show when={workText()}><box onMouseUp={props.rt.input.click(() => agent().heldBy && !agent().problem ? props.onHeld?.(agent().heldBy) : props.onClick())}>
            <text selectable={false} wrapMode="none" fg={colorOf(theme(), work().tone)}>{workText()}</text>
          </box></Show>
        </box>
        <box flexDirection="row" gap={1} height={1}>
          <text selectable={false} wrapMode="none" fg={theme().textMuted}>ctx</text>
          <Show when={agent().ctx} fallback={<text selectable={false} wrapMode="none" fg={theme().textMuted}>{plain(props.glyphs(), "—")}</text>}>
            <Gauge theme={theme()} design={props.design()} width={Math.max(3, Math.min(12, textWidth() - 5 - cellWidth(agent().ctx.text)))} fraction={agent().ctx.fraction} color={agent().ctx.level} />
            <text selectable={false} wrapMode="none" fg={theme().textMuted}>{agent().ctx.text}</text>
          </Show>
          <Show when={besideContext()}><text selectable={false} wrapMode="none" fg={theme().textMuted}>{besideContext()}</text></Show>
        </box>
      </box>
    </box>
    <box flexDirection="row" gap={1} height={1}>
      <Index each={chips()}>{(chip) => <Chip text={chip()[0]} color={chip()[1]} theme={theme()} design={props.design()} click={props.rt.input.click} onClick={() => chip()[2]()} />}</Index>
      <Show when={besideChips()}><text selectable={false} wrapMode="none" fg={theme().textMuted}>{besideChips()}</text></Show>
    </box>
  </DesignBox>
}

// A click on the graph opens what is under it: a link icon its team task (with its review) or
// its message, a node's task the task, the rest of a node its agent; anywhere else the newest
// message. The pointer on a link icon names it on the line above the graph. The wheel scrolls.
function Comms(props) {
  const theme = props.theme
  const newest = () => props.events().length && props.onMessage(props.events().at(-1))
  let canvas
  // The icon under the pointer, by what its link carried, so it keeps its name as the graph redraws.
  const [pointed, setPointed] = createSignal()
  const hovered = () => props.graph().regions.find((region) => region.kind === "message" && region.event.source === pointed())
  const zoomLabel = () => props.width() < 35 ? "z" : props.zoomed() ? "z unzoom" : "z zoom"
  const idleLabel = () => !props.graph().idle ? "" : props.expanded() ? "a group" : `a ${props.graph().idle} idle`
  const mailLabel = () => !props.urgent() ? "" : props.width() < 100 ? "u !" : "u urgent"
  const room = () => Math.max(0, props.width() - 22 - zoomLabel().length - [idleLabel(), mailLabel()].reduce((size, label) => size + (label ? label.length + 3 : 0), 0))
  const hint = () => {
    if (props.graph().problem) return props.graph().problem
    if (props.view() === "graph") {
      const full = "click for details · point at an icon to name it"
      return room() >= full.length ? full : "point at an icon to name it"
    }
    const offset = props.graph().scroll.offset
    return offset ? `${offset} newer · PgDn to return` : "recent · click for the newest"
  }
  const named = () => truncateCells(plain(props.design().glyphs, `${hovered().title}${hovered().more.length ? ` · +${hovered().more.length} more` : ""}`), Math.max(0, room() - 2), props.design().glyphs.ellipsis)
  const open = (region) => {
    if (region?.kind === "message") return region.taskID ? props.onTask({ id: region.taskID }) : props.onMessage(region.event)
    if (region?.kind === "task") return props.onTask({ id: region.taskID })
    if (region?.kind === "agent") return props.onAgent(region.agentID)
    newest()
  }
  // Mouse events carry screen cells; the canvas box knows where it is on screen.
  const at = (event) => {
    const x = event.x - (canvas?.x ?? 0)
    const y = event.y - (canvas?.y ?? 0)
    return props.graph().regions.find((region) => x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height)
  }
  const pick = (event) => {
    const region = at(event)
    props.rt.input.click(() => open(region))(event)
  }
  const point = (event) => setPointed(at(event)?.event?.source)
  const wheel = (event) => {
    const step = { up: -1, down: 1 }[event.scroll?.direction]
    if (step) props.onScroll(step)
  }
  return <DesignBox design={props.design()} theme={theme()} title={plain(props.design().glyphs, " COMMS · live ")} grow={1} onMouseUp={props.rt.input.click(newest)}>
    <box flexDirection="row" gap={1} height={1} flexShrink={0} overflow="hidden">
      <Show when={mailLabel()}><Chip text={mailLabel()} color="warning" theme={theme()} design={props.design()} click={props.rt.input.click} onClick={props.onUrgent} /></Show>
      <Chip text="graph" color={props.view() === "graph" ? "background" : "textMuted"} background={props.view() === "graph" ? theme().primary : undefined} theme={theme()} design={props.design()} click={props.rt.input.click} onClick={() => props.onView("graph")} />
      <Chip text="sequence" color={props.view() === "sequence" ? "background" : "textMuted"} background={props.view() === "sequence" ? theme().primary : undefined} theme={theme()} design={props.design()} click={props.rt.input.click} onClick={() => props.onView("sequence")} />
      <Chip text={zoomLabel()} color="text" theme={theme()} design={props.design()} click={props.rt.input.click} onClick={props.onZoom} />
      <Show when={idleLabel()}><Chip text={idleLabel()} color="text" theme={theme()} design={props.design()} click={props.rt.input.click} onClick={props.onIdle} /></Show>
      <Show when={hovered()} fallback={<text selectable={false} wrapMode="none" fg={theme().textMuted}>{truncateCells(plain(props.design().glyphs, hint()), room(), props.design().glyphs.ellipsis)}</text>}>
        <text selectable={false} wrapMode="none" fg={theme().text}><span style={{ fg: hovered().color }}>{hovered().glyph}</span>{` ${named()}`}</text>
      </Show>
    </box>
    <box ref={(item) => { canvas = item }} flexDirection="column" onMouseUp={pick} onMouseScroll={wheel} onMouseMove={point} onMouseOver={point} onMouseOut={() => setPointed(undefined)}>
      <Index each={props.graph().rows}>{(row) => <text selectable={false} wrapMode="none"><Index each={row()}>{(run) => <span style={{ fg: run().fg }}>{run().text}</span>}</Index></text>}</Index>
    </box>
  </DesignBox>
}

const SLOT_TEXT = { free: "free", busy: "in use", reading: "in use", unknown: "unknown" }

function Providers(props) {
  const theme = props.theme
  const health = (item) => { const [mark, color] = healthMark(props.glyphs(), item.state ?? item.health); return [mark, theme()[color]] }
  // Measured numbers only; a provider with none of them shows no metrics line, and a local
  // provider hides a zero spend, which is configured pricing rather than a provider report.
  const metrics = (item) => [item.kind === "llama.cpp" || item.rate ? `rate ${item.rate ? `${Math.round(item.rate.value)} t/s` : "—"}` : "",
    item.kind === "llama.cpp" || item.cache ? `cache ${item.cache ? `${Math.round(item.cache.value * 100)}% last request` : "—"}` : "",
    item.spend && (item.spend.value > 0 || !["llama.cpp", "ollama"].includes(item.kind)) ? `$${item.spend.value.toFixed(2)} reported, visible turns` : "",
    item.account ? accountLine(item.account) : ""].filter(Boolean).map((text) => plain(props.glyphs(), text)).join(plain(props.glyphs(), " · "))
  // What the marks mean, under the list: as many as fit on each line.
  const legend = () => PROVIDER_KEY.map(([state, words]) => plain(props.glyphs(), `${healthMark(props.glyphs(), state)[0]} ${words}`))
    .reduce((lines, item) => lines.length && cellWidth(`${lines.at(-1)}  ${item}`) <= props.width() - 5 ? [...lines.slice(0, -1), `${lines.at(-1)}  ${item}`] : [...lines, item], [])
  return <DesignBox design={props.design()} theme={theme()} title=" PROVIDERS · /providers " grow={1}>
    <scrollbox flexGrow={1} scrollY scrollX={false}>
      <box flexDirection="column" gap={1}>
        <For each={props.providers()}>{(item) => <box flexDirection="column">
          <text onMouseUp={props.rt.input.click(() => props.onProviders(item.id))} selectable={false} wrapMode="none" fg={theme().text}><span style={{ fg: health(item)[1] }}>{health(item)[0]}</span> <b>{truncateCells(plain(props.glyphs(), laneLabel(item)), Math.max(12, props.width() - 8 - cellWidth(providerLine(item).word)), props.glyphs().ellipsis)}</b> <span style={{ fg: colorOf(theme(), providerLine(item).tone) }}>{plain(props.glyphs(), providerLine(item).word)}</span> <span style={{ fg: theme().textMuted }}>{laneLabel(item) === item.host ? "" : plain(props.glyphs(), item.host)}</span></text>
          {/* A provider whose key is missing: its line opens set key, as k does. */}
          <Show when={providerLine(item).detail}><box onMouseUp={item.missingKey ? props.rt.input.click(() => props.onSetKey(item.missingKey)) : undefined}>
            <text selectable={false} wrapMode="none" fg={colorOf(theme(), providerLine(item).tone === "success" ? "textMuted" : providerLine(item).tone)}>{truncateCells(plain(props.glyphs(), `  ${providerLine(item).detail}`), props.width() - 5, props.glyphs().ellipsis)}</text>
          </box></Show>
          <Show when={item.slots?.length}>
            <text selectable={false} wrapMode="none" fg={theme().textMuted}>{"  slots "}<For each={item.slots}>{(slot) => <span style={{ fg: slot.holderColor ? tintOf(theme(), slot.holderColor) : theme().textMuted }}>{`${slot.n}${slotGlyph(props.glyphs(), slot.state)} ${plain(props.glyphs(), slot.holder ?? SLOT_TEXT[slot.state])}  `}</span>}</For></text>
          </Show>
          <Show when={item.models?.length}>
            <text selectable={false} wrapMode="none" fg={theme().textMuted}>{"  "}<For each={item.models}>{(model) => <span style={{ fg: model.loaded ? theme().text : theme().textMuted }}>{`${slotGlyph(props.glyphs(), model.loaded === undefined ? "unknown" : model.loaded ? "busy" : "free")} ${plain(props.glyphs(), model.name)}  `}</span>}</For></text>
          </Show>
          <Show when={metrics(item)}><text selectable={false} wrapMode="none" fg={theme().textMuted}>{`  ${metrics(item)}`}</text></Show>
        </box>}</For>
      </box>
    </scrollbox>
    <For each={legend()}>{(line) => <text selectable={false} wrapMode="none" fg={theme().textMuted}>{line}</text>}</For>
  </DesignBox>
}

function Tasks(props) {
  const theme = props.theme
  const columns = createMemo(() => PIPELINE.map(([name]) => [name, props.tasks().filter((task) => task.column === name)]))
  // Five columns share the panel inside its border and padding, with a gap between each.
  const column = () => Math.max(9, Math.floor((props.width() - 4 - 4) / PIPELINE.length))
  return <DesignBox design={props.design()} theme={theme()} title=" TASKS " grow={1}>
    <box flexDirection="row" gap={1}>
      <For each={columns()}>{([name, tasks]) => <box flexDirection="column" width={column()}>
        <text selectable={false} wrapMode="none" fg={tasks.length ? theme().text : theme().textMuted}><b>{name}</b></text>
        <For each={tasks.slice(0, 6)}>{(task) => <Chip text={task.title || task.id} color={task.color ?? "text"} theme={theme()} design={props.design()} click={props.rt.input.click} onClick={() => props.onTask(task)} max={column() - 2} />}</For>
        <Show when={tasks.length > 6}><text selectable={false} wrapMode="none" fg={theme().textMuted}>{`+${tasks.length - 6}`}</text></Show>
      </box>}</For>
    </box>
  </DesignBox>
}

function Events(props) {
  const theme = props.theme
  return <DesignBox design={props.design()} theme={theme()} title=" EVENTS " grow={1}>
    <scrollbox flexGrow={1} scrollY scrollX={false} stickyScroll stickyStart="top">
      <box flexDirection="column">
        <For each={props.log()}>{(line, index) => <text selectable={false} wrapMode="none" fg={line.warning ? colorOf(theme(), line.color) : index() === 0 ? theme().text : theme().textMuted}>
          <span style={{ fg: theme().textMuted }}>{line.time}</span> <span style={{ fg: tintOf(theme(), line.color) }}>{oneCell(line.icon, props.glyphs().tier ?? props.glyphs().ascii, props.glyphs().fit)}</span> {truncateCells(plain(props.glyphs(), line.text), Math.max(20, props.width() - 15), props.glyphs().ellipsis)}
        </text>}</For>
        <Show when={!props.log().length}><text selectable={false} wrapMode="none" fg={theme().textMuted}>Nothing has happened in this session yet.</text></Show>
      </box>
    </scrollbox>
  </DesignBox>
}
