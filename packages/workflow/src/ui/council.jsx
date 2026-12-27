/** @jsxImportSource @opentui/solid */
import { For, Index, Show, Switch, Match, createMemo, createSignal, onCleanup } from "solid-js"
import { afterKey } from "./key-bindings.js"
import { useTerminalDimensions } from "@opentui/solid"
import { truncateCells, padCells, cellWidth } from "./cells.js"
import { mix, ground } from "./paint.js"
import { windowOf } from "./layout.js"
import { councilCards, councilBoard, councilSummary, councilLayout, currentConsultation, memberLook, COUNCIL_CARD_HEIGHT, COUNCIL_TABS } from "./council-model.js"
import { workLine } from "./mission-model.js"
import { DesignBox, Avatar, Sparkline, Gauge, Sweep, KeyHints, Tabs, colorOf, tintOf, plain } from "./blocks.jsx"

// The council screen: member cards on top, a consultation's board below them, the objections
// still listed and every consultation beside them (one panel at a time with tabs when narrow).
// It draws the records it is given and reports what the user picks; keys are ignored while a
// dialog is open above it.
const VERDICT_COLOR = { support: "success", concerns: "warning", object: "error" }
const SEVERITY_COLOR = { high: "error", medium: "warning", low: "textMuted" }

export function CouncilScreen(props) {
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  const dimensions = useTerminalDimensions()
  const layout = createMemo(() => councilLayout(dimensions().width, dimensions().height))
  const [focus, setFocus] = createSignal("members")
  const [memberName, setMemberName] = createSignal()
  const [postSeq, setPostSeq] = createSignal()
  const [objectionID, setObjectionID] = createSignal()
  // In the theme's cast, as Mission control draws the members.
  const cards = createMemo(() => councilCards({ rows: props.data().rows, consultations: props.data().consultations, turns: props.data().turns, cast: props.cast?.() }))
  const consultation = createMemo(() => currentConsultation(props.data().consultations, props.pick()))
  const loaded = () => Boolean(consultation()) && props.data().postsFor === consultation().id
  const sideWidth = () => layout().mode === "narrow" ? dimensions().width : layout().sideWidth
  // A board line: the panel's border and padding, then the seq, who and verdict columns.
  const textWidth = () => Math.max(10, layout().boardWidth - 4 - 4 - 17 - 11)
  const board = createMemo(() => councilBoard(consultation(), loaded() ? props.data().posts : [], textWidth()))
  const summary = createMemo(() => councilSummary(props.data().consultations, Date.now(), Math.max(10, sideWidth() - 6)))
  const objections = () => props.data().objections
  const at = (list, match, fallback = 0) => { const found = list.findIndex(match); return found < 0 ? fallback : found }
  const memberIndex = () => at(cards(), (card) => card.name === memberName())
  const postIndex = () => at(board(), (row) => row.seq === postSeq(), board().length - 1)
  const objectionIndex = () => at(objections(), (item) => item.id === objectionID())
  const pastIndex = () => at(summary(), (item) => item.id === consultation()?.id)
  const member = () => cards()[memberIndex()]
  const post = () => board()[postIndex()]
  const objection = () => objections()[objectionIndex()]
  const rawPost = (row) => props.data().posts.find((item) => item.seq === row?.seq)
  // Up and down move within the focused list; the board and the lists stop at their ends.
  const move = (delta) => {
    const clamp = (value, length) => Math.max(0, Math.min(length - 1, value))
    if (focus() === "members" && cards().length) return setMemberName(cards()[(memberIndex() + delta + cards().length) % cards().length].name)
    if (focus() === "board" && board().length) return setPostSeq(board()[clamp(postIndex() + delta, board().length)].seq)
    if (focus() === "objections" && objections().length) return setObjectionID(objections()[clamp(objectionIndex() + delta, objections().length)].id)
    if (focus() === "past" && summary().length) props.onPick(summary()[clamp(pastIndex() + delta, summary().length)].id)
  }
  const open = () => {
    if (focus() === "members" && member()) return props.onMember(member())
    if (focus() === "board" && post()) return props.onPost(rawPost(post()), consultation())
    if (focus() === "objections" && objection()) return props.onObjection(objection())
    if (focus() === "past" && consultation()) setFocus("board")
  }
  // The first k shows the list, so an objection is never acknowledged without being seen.
  const acknowledge = () => {
    if (focus() !== "objections") return setFocus("objections")
    if (objection()?.status === "overruled") props.onAcknowledge(objection())
  }
  // Narrow, the members show only on their tab: e, d and f first show it, so a member is never
  // edited, turned off or forked unseen.
  const onShown = (action) => {
    if (layout().mode === "narrow" && focus() !== "members") return setFocus("members")
    if (member()) action(member())
  }
  const life = { gone: false }
  onCleanup(() => { life.gone = true })
  const later = afterKey(() => !life.gone && props.rt.dialog.depth() === 0)
  onCleanup(props.rt.input.overlay((event) => {
    if (props.rt.dialog.depth() > 0) return
    // Drawn over the chat, which keeps its draft: every key stops here, and actions run after
    // this key is handled (afterKey), so a dialog opened by a key never receives the same key.
    // Esc and q go back at once: the keys after them in the same read are the chat's.
    event.preventDefault()
    event.stopPropagation()
    if (event.ctrl || event.meta || event.super) return
    if (event.name === "escape" || event.name === "q") return props.onBack()
    const turn = (delta) => setFocus(COUNCIL_TABS[(COUNCIL_TABS.indexOf(focus()) + delta + COUNCIL_TABS.length) % COUNCIL_TABS.length])
    const actions = {
      tab: () => turn(event.shift ? -1 : 1),
      up: () => move(-1), down: () => move(1), left: () => focus() === "members" && move(-1), right: () => focus() === "members" && move(1), return: open,
      a: () => props.onAdd(), e: () => onShown(props.onEdit), d: () => onShown(props.onToggle), f: () => onShown(props.onFork),
      n: () => props.onAsk(), u: () => props.onUrgency(), k: acknowledge, s: () => props.onSettings(),
    }
    if (actions[event.name]) later(actions[event.name])
  }, () => props.rt.dialog.depth() === 0))
  const cardRows = createMemo(() => {
    const perRow = layout().cardsPerRow
    return Array.from({ length: Math.ceil(cards().length / perRow) }, (_, row) => cards().slice(row * perRow, (row + 1) * perRow).map((card, k) => ({ card, index: row * perRow + k })))
  })
  // Rows below the header and above the key hints, less the error line when there is one.
  const room = () => dimensions().height - 3 - 1 - (props.data().error ? 1 : 0) - (props.note() ? 1 : 0)
  const shownCardRows = () => layout().mode === "narrow" ? Math.max(1, Math.floor((room() - 2) / COUNCIL_CARD_HEIGHT)) : layout().cardRows
  const membersHeight = () => cards().length ? 1 + Math.min(cardRows().length, shownCardRows()) * COUNCIL_CARD_HEIGHT : 2
  const panelRows = () => layout().mode === "narrow" ? room() - 1 : room() - membersHeight()
  const cardWidth = () => Math.floor((layout().boardWidth - (layout().cardsPerRow - 1) * 2) / layout().cardsPerRow)
  const openMember = (index) => { setFocus("members"); setMemberName(cards()[index].name); props.onMember(cards()[index]) }
  const sections = {
    members: () => <Members {...props} theme={theme} glyphs={glyphs} rows={cardRows} cards={cards} shown={shownCardRows} width={cardWidth} perRow={() => layout().cardsPerRow}
      selected={memberIndex} onOpen={openMember} />,
    board: () => <Board {...props} theme={theme} glyphs={glyphs} consultation={consultation} rows={board} loaded={loaded} height={panelRows} textWidth={textWidth}
      focused={() => focus() === "board"} selected={postIndex} onOpen={(index) => { setFocus("board"); setPostSeq(board()[index].seq); props.onPost(rawPost(board()[index]), consultation()) }} />,
    objections: (height) => <Objections {...props} theme={theme} glyphs={glyphs} items={objections} height={height} width={sideWidth}
      focused={() => focus() === "objections"} selected={objectionIndex} onOpen={(index) => { setFocus("objections"); setObjectionID(objections()[index].id); props.onObjection(objections()[index]) }} />,
    past: (height) => <Past {...props} theme={theme} glyphs={glyphs} items={summary} height={height} width={sideWidth}
      focused={() => focus() === "past"} selected={pastIndex} onOpen={(index) => { setFocus("past"); props.onPick(summary()[index].id) }} />,
  }
  const enabled = () => cards().filter((card) => card.enabled).length
  return <box width="100%" height="100%" flexDirection="column" backgroundColor={theme().background}>
    <DesignBox design={props.design()} theme={theme()} direction="row" height={3} gap={2} shrink={0}>
      <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().primary}><b>{`${glyphs().logo} NURELCODE`}</b></text>
      <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>council</text>
      <text selectable={false} wrapMode="none" fg={theme().text}>{truncateCells(plain(glyphs(), [`${enabled()} of ${cards().length} members on`,
        consultation() ? `${consultation().id} ${consultation().phase}` : "", objections().length ? `${objections().length} objection${objections().length === 1 ? "" : "s"} listed` : ""].filter(Boolean).join(" · ")),
      Math.max(0, dimensions().width - 40), glyphs().ellipsis)}</text>
      <box flexGrow={1} />
      <box flexShrink={0} onMouseUp={props.rt.input.click(() => props.onBack())}><text selectable={false} wrapMode="none" fg={theme().textMuted}>esc back</text></box>
    </DesignBox>
    <Show when={props.data().error}>
      <box paddingLeft={1}><text selectable={false} wrapMode="none" fg={theme().error}>{truncateCells(plain(glyphs(), props.data().error), dimensions().width - 2, glyphs().ellipsis)}</text></box>
    </Show>
    <Switch>
      <Match when={layout().mode === "narrow"}>
        <Tabs theme={theme} names={COUNCIL_TABS} active={() => COUNCIL_TABS.indexOf(focus())} onPick={(index) => setFocus(COUNCIL_TABS[index])} click={props.rt.input.click} hint=" tab switch" />
        <box flexGrow={1} flexDirection="column">{sections[focus()](room() - 1)}</box>
      </Match>
      <Match when={true}>
        <box flexGrow={1} flexDirection="row" gap={1}>
          <box width={layout().boardWidth} flexDirection="column">
            <box height={membersHeight()} flexShrink={0} flexDirection="column">{sections.members()}</box>
            <box flexGrow={1} flexDirection="column">{sections.board()}</box>
          </box>
          <box width={layout().sideWidth} flexDirection="column">
            <box height={Math.floor(room() / 2)} flexShrink={0} flexDirection="column">{sections.objections(Math.floor(room() / 2))}</box>
            <box flexGrow={1} flexDirection="column">{sections.past(room() - Math.floor(room() / 2))}</box>
          </box>
        </box>
      </Match>
    </Switch>
    <Show when={props.note()}>
      <box paddingLeft={1}><text selectable={false} wrapMode="none" fg={colorOf(theme(), props.note().variant)}>{truncateCells(plain(glyphs(), props.note().text), dimensions().width - 2, glyphs().ellipsis)}</text></box>
    </Show>
    <box paddingLeft={1}>
      <KeyHints theme={theme()} click={props.rt.input.click} width={dimensions().width - 2} keep={2} keys={[["n", "ask", () => props.onAsk()], ["u", `urgency ${props.urgency()}`, () => props.onUrgency()],
        ["a", "add", () => props.onAdd()], ["e", "edit", () => member() && props.onEdit(member())], ["d", member()?.enabled ? "disable" : "enable", () => member() && props.onToggle(member())],
        ["f", "fork", () => member() && props.onFork(member())], ["k", "acknowledge", acknowledge], ["s", "settings", () => props.onSettings()], ["tab", "focus", () => setFocus(COUNCIL_TABS[(COUNCIL_TABS.indexOf(focus()) + 1) % COUNCIL_TABS.length])],
        [plain(glyphs(), "⏎"), "open", open], ["esc", "back", () => props.onBack()]]} />
    </box>
  </box>
}

function Members(props) {
  const theme = props.theme
  const visible = () => {
    const span = windowOf(props.rows().length, Math.floor(props.selected() / props.perRow()), props.shown())
    return props.rows().slice(span.start, span.end)
  }
  return <box flexDirection="column" flexGrow={1}>
    <text selectable={false} wrapMode="none" fg={theme().primary}><b>MEMBERS</b><span style={{ fg: theme().textMuted }}>{plain(props.glyphs(), ` ${props.cards().filter((card) => card.status === "thinking").length} thinking · a add · e edit · f fork switch`)}</span></text>
    <Show when={props.cards().length} fallback={<text selectable={false} wrapMode="none" fg={theme().textMuted}>No council members yet. Press a to add one.</text>}>
      <Index each={visible()}>{(row) => <box flexDirection="row" gap={2}>
        <Index each={row()}>{(item) => <MemberCard {...props} card={item().card} width={props.width} selected={() => props.selected() === item().index} onClick={() => props.onOpen(item().index)} />}</Index>
      </box>}</Index>
    </Show>
  </box>
}

function MemberCard(props) {
  const theme = props.theme
  const card = () => props.card
  const look = () => memberLook(card(), props.avatars())
  const off = () => !card().enabled && !card().offAfter
  // Its Mission control card, when it shows there: what it does in the consultation and what the
  // board waits for (progress), what it reads or generates and the context its seat holds,
  // measured as an agent's are.
  const live = () => props.live?.().find((item) => item.id === `council:${card().name}`)
  const work = createMemo(() => live() ? workLine({ ...live(), note: "" }) : { text: "", tone: "textMuted" })
  const edge = () => props.selected() ? theme().primary : card().status === "thinking" ? tintOf(theme(), look().color) : off() ? mix(ground(theme()), theme().textMuted, 0.4) : theme().border
  const fit = (text, width) => truncateCells(plain(props.glyphs(), text), width, props.glyphs().ellipsis)
  // Beside the avatar (at most 7 wide and its gap): the border, the padding and the avatar.
  const beside = () => Math.max(6, props.width() - 4 - 8)
  const name = () => fit(card().name, beside())
  const state = () => [card().status, card().offAfter ? "off after this consultation" : ""].filter(Boolean).join(" · ")
  // Out of a running consultation, its seat's note (how it started, why it failed) says the most.
  const doing = () => live()?.progress?.detail ?? card().note
  const workText = () => fit(work().text, beside())
  const meter = () => work().meter ? beside() - cellWidth(workText()) - (workText() ? 1 : 0) : 0
  const start = () => card().start === "fork" ? "forks main" : card().forkContext ? "fork switch on · starts cold off main's model" : "starts cold"
  return <DesignBox design={props.design()} theme={theme()} color={edge()} width={props.width()} height={COUNCIL_CARD_HEIGHT} title={plain(props.glyphs(), ` ${card().label ? `${card().label} · ` : ""}COUNCIL `)}
    background={card().status === "thinking" ? theme().backgroundPanel : undefined} onMouseUp={props.rt.input.click(() => props.onClick())}>
    <box flexDirection="row" gap={1}>
      <Avatar pack={look().pack} activity={live()?.activity ?? card().activity} tick={props.tick} color={off() ? theme().textMuted : look().color} theme={theme()} design={props.design()} icon={look().icon} custom={look().custom} />
      <box flexDirection="column">
        <text selectable={false} wrapMode="none" fg={off() ? theme().textMuted : theme().text}><b>{name()}</b><span style={{ fg: colorOf(theme(), card().stateColor) }}>{` ${fit(state(), beside() - cellWidth(name()) - 1)}`}</span></text>
        <box flexDirection="row" gap={1} height={1}>
          <Show when={meter() >= 3}>
            <Show when={work().meter === "sweep"} fallback={<Sparkline values={live().series.slice(-meter())} design={props.design()} theme={theme()} color={look().color} />}>
              <Sweep tick={props.tick} width={Math.min(10, meter())} design={props.design()} theme={theme()} />
            </Show>
          </Show>
          <Show when={workText()}><text selectable={false} wrapMode="none" fg={colorOf(theme(), work().tone)}>{workText()}</text></Show>
        </box>
        <box flexDirection="row" gap={1} height={1}>
          <text selectable={false} wrapMode="none" fg={theme().textMuted}>ctx</text>
          <Show when={live()?.ctx} fallback={<text selectable={false} wrapMode="none" fg={theme().textMuted}>{plain(props.glyphs(), "—")}</text>}>
            <Gauge theme={theme()} design={props.design()} width={Math.max(3, Math.min(12, beside() - 5 - cellWidth(live().ctx.text)))} fraction={live().ctx.fraction} color={live().ctx.level} />
            <text selectable={false} wrapMode="none" fg={theme().textMuted}>{live().ctx.text}</text>
          </Show>
        </box>
      </box>
    </box>
    <text selectable={false} wrapMode="none" fg={live()?.progress ? theme().text : card().status === "failed" ? theme().error : theme().textMuted}>{fit(doing(), props.width() - 4)}</text>
    <text selectable={false} wrapMode="none" fg={theme().textMuted}>{fit([card().modelName, card().destination, `effort ${card().effort}`, start(), card().spendCap ? `cap $${card().spendCap}` : ""].filter(Boolean).join(" · "), props.width() - 4)}</text>
    <text selectable={false} wrapMode="none" fg={off() ? theme().textMuted : theme().text}>{fit(card().description, props.width() - 4)}</text>
  </DesignBox>
}

function Board(props) {
  const theme = props.theme
  const fit = (text, width) => truncateCells(plain(props.glyphs(), text), width, props.glyphs().ellipsis)
  // The panel's border, the question line and the empty-state line take three rows.
  const size = () => Math.max(1, props.height() - 3)
  const span = () => windowOf(props.rows().length, props.selected(), size())
  const marker = (row) => row.request ? `requests: ${row.request} · ` : row.answers ? `${row.declined ? "declines" : "answers"} ${row.answers} · ` : row.ask ? `asks ${row.ask} · ` : ""
  const verdict = (row) => row.pass ? "pass" : row.changed ? `→${row.verdict}` : row.verdict ?? ""
  return <DesignBox design={props.design()} theme={theme()} grow={1} color={props.focused() ? theme().borderActive ?? theme().primary : theme().border}
    title={plain(props.glyphs(), props.consultation() ? ` BOARD · ${props.consultation().id} · ${props.consultation().phase} ` : " BOARD ")}>
    <Show when={props.consultation()} fallback={<text selectable={false} wrapMode="none" fg={theme().textMuted}>No consultation yet. Press n to ask the council a question.</text>}>
      <text selectable={false} wrapMode="none" fg={theme().text}>{fit(`Q: ${props.consultation().question ?? ""}`, props.textWidth() + 32)}</text>
      <Show when={props.rows().length} fallback={<text selectable={false} wrapMode="none" fg={theme().textMuted}>{props.loaded() ? "No posts yet; the members are answering." : "Reading the board…"}</text>}>
        <For each={props.rows().slice(span().start, span().end)}>{(row, index) => <box backgroundColor={props.focused() && span().start + index() === props.selected() ? theme().backgroundElement : undefined}
          onMouseUp={props.rt.input.click(() => props.onOpen(span().start + index()))}>
          <text selectable={false} wrapMode="none" fg={theme().text}>
            <span style={{ fg: theme().textMuted }}>{padCells(String(row.seq), 4)}</span>
            <span style={{ fg: row.member ? theme().text : theme().info }}>{padCells(plain(props.glyphs(), row.who), 17)}</span>
            <span style={{ fg: row.changed ? theme().warning : colorOf(theme(), VERDICT_COLOR[row.verdict] ?? "textMuted") }}>{padCells(plain(props.glyphs(), verdict(row)), 11)}</span>
            <span style={{ fg: theme().info }}>{fit(marker(row), props.textWidth())}</span>
            <span style={{ fg: row.pass ? theme().textMuted : theme().text }}>{fit(row.text, Math.max(0, props.textWidth() - cellWidth(fit(marker(row), props.textWidth()))))}</span>
          </text>
        </box>}</For>
      </Show>
    </Show>
  </DesignBox>
}

function Objections(props) {
  const theme = props.theme
  const fit = (text, width = props.width() - 4) => truncateCells(plain(props.glyphs(), text), width, props.glyphs().ellipsis)
  // Two lines each, inside the border.
  const span = () => windowOf(props.items().length, props.selected(), Math.max(1, Math.floor((props.height - 2) / 2)))
  return <DesignBox design={props.design()} theme={theme()} grow={1} color={props.focused() ? theme().borderActive ?? theme().primary : theme().border} title={` OBJECTIONS · ${props.items().length} `}>
    <Show when={props.items().length} fallback={<text selectable={false} wrapMode="none" fg={theme().textMuted}>No open objections.</text>}>
      <For each={props.items().slice(span().start, span().end)}>{(item, index) => <box flexDirection="column" backgroundColor={props.focused() && span().start + index() === props.selected() ? theme().backgroundElement : undefined}
        onMouseUp={props.rt.input.click(() => props.onOpen(span().start + index()))}>
        <text selectable={false} wrapMode="none" fg={theme().text}>
          <span style={{ fg: colorOf(theme(), SEVERITY_COLOR[item.severity]) }}>{item.severity}</span>{` ${item.member} `}
          <span style={{ fg: item.status === "overruled" ? theme().warning : theme().textMuted }}>{fit(item.status === "overruled" ? `overruled: ${item.response?.reason ?? ""} · k acknowledge` : `open · ${item.consultation}`, Math.max(4, props.width() - 6 - cellWidth(`${item.severity} ${item.member}`)))}</span>
        </text>
        <text selectable={false} wrapMode="none" fg={theme().textMuted}>{fit(`  ${item.text}`)}</text>
      </box>}</For>
    </Show>
  </DesignBox>
}

function Past(props) {
  const theme = props.theme
  const fit = (text, width = props.width() - 4) => truncateCells(plain(props.glyphs(), text), width, props.glyphs().ellipsis)
  const span = () => windowOf(props.items().length, props.selected(), Math.max(1, Math.floor((props.height - 2) / 2)))
  return <DesignBox design={props.design()} theme={theme()} grow={1} color={props.focused() ? theme().borderActive ?? theme().primary : theme().border} title={` CONSULTATIONS · ${props.items().length} `}>
    <Show when={props.items().length} fallback={<text selectable={false} wrapMode="none" fg={theme().textMuted}>None yet. Press n to ask, or ask main to consult the council.</text>}>
      <For each={props.items().slice(span().start, span().end)}>{(item, index) => <box flexDirection="column" backgroundColor={span().start + index() === props.selected() ? theme().backgroundElement : undefined}
        onMouseUp={props.rt.input.click(() => props.onOpen(span().start + index()))}>
        <text selectable={false} wrapMode="none" fg={theme().text}>
          <span style={{ fg: item.active ? theme().primary : item.phase === "reported" ? theme().success : theme().textMuted }}>{plain(props.glyphs(), item.active ? "●" : "○")}</span>
          {fit(` ${[item.id, item.phase, item.age, item.agreement, item.objections ? `${item.objections} objection${item.objections === 1 ? "" : "s"}` : "", item.unverified ? "unverified" : ""].filter(Boolean).join(" · ")}`, props.width() - 5)}
        </text>
        <text selectable={false} wrapMode="none" fg={theme().textMuted}>{fit(`  ${item.question}`)}</text>
      </box>}</For>
    </Show>
  </DesignBox>
}
