/** @jsxImportSource @opentui/solid */
import { Index, Match, Show, Switch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { cellWidth, oneLine, truncateCells } from "./cells.js"
import { windowOf } from "./layout.js"
import { afterKey, viewKey } from "./key-bindings.js"
import { oneCell } from "./avatars.js"
import { Chip, KeyHints, DesignBox, Tabs, colorOf, plain, tintOf } from "./blocks.jsx"
import { KINDS, TABS, cycle, healthSegments, span, taskHistory, who, workflowHealth, workflowPipeline, workflowThreads, workflowTimeline } from "./workflow-model.js"

// The Workflow view: following the team's work on one full screen, drawn over the chat like
// Mission control and with its blocks. Three tabs, each a list beside (or above, on a narrow
// terminal) what its selection holds: the pipeline of tasks by stage with the selected task's
// history, the agents' conversations as threads with the selected thread in full, and the team
// log as a timeline. A health strip under the header shows the merge gate, slots, lanes and what
// the root flagged. It renders what it is handed (team view, log rows, council board, providers);
// keys are ignored while a dialog is open above it, and memory keeps its place for its return.
const WIDE = 110

export function Workflow(props) {
  const theme = () => props.rt.colors
  const glyphs = () => props.design().glyphs
  // The room it is given (a docked terminal beside it takes the rest), else the whole terminal.
  const dimensions = props.dimensions ?? useTerminalDimensions()
  const memory = props.memory ?? {}
  const [tab, setTab] = createSignal(memory.tab ?? 0)
  const [taskID, setTaskID] = createSignal(memory.task)
  const [threadID, setThreadID] = createSignal(memory.thread)
  const [eventID, setEventID] = createSignal(memory.event)
  const [filter, setFilter] = createSignal(memory.filter ?? {})
  // Following, the newest thread and the newest event stay selected as they arrive; moving the
  // selection stops it, l resumes it.
  const [follow, setFollow] = createSignal(memory.follow ?? true)
  // A thread read across the whole screen (Enter in Conversations).
  const [reading, setReading] = createSignal(false)
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 5000)
  onCleanup(() => clearInterval(timer))
  createEffect(() => Object.assign(memory, { tab: tab(), task: taskID(), thread: threadID(), event: eventID(), filter: filter(), follow: follow() }))
  // The session's view model changes with every streamed token; only what this view uses, when it
  // changes, recomputes the lists.
  const main = createMemo(() => props.main())
  const waiting = createMemo(() => props.waiting(), undefined, { equals: (a, b) => a?.agent === b?.agent && a?.what === b?.what })
  const slots = createMemo(() => props.providers().flatMap((item) => item.slots ?? []).map((slot) => slot.state), undefined, { equals: (a, b) => a.join() === b.join() })
  const tasks = () => props.team().tasks ?? []
  const pipeline = createMemo(() => workflowPipeline({ tasks: tasks(), rows: props.rows(), now: now() }))
  const ordered = createMemo(() => pipeline().flatMap((stage) => stage.tasks))
  const selectedTask = createMemo(() => ordered().find((task) => task.id === taskID()) ?? ordered()[0])
  const history = createMemo(() => taskHistory({ task: tasks().find((task) => task.id === selectedTask()?.id), tasks: tasks(), rows: props.rows(), main: main() }))
  const conversation = createMemo(() => workflowThreads({ rows: props.rows(), tasks: tasks(), main: main(), council: props.council(), filter: filter() }))
  const selectedThread = createMemo(() => (follow() ? undefined : conversation().threads.find((thread) => thread.id === threadID())) ?? conversation().threads[0])
  const timeline = createMemo(() => workflowTimeline({ rows: props.rows(), tasks: tasks(), main: main(), filter: filter() }))
  const selectedEvent = createMemo(() => (follow() ? undefined : timeline().find((event) => event.source === eventID())) ?? timeline()[0])
  const health = createMemo(() => workflowHealth({ tasks: tasks(), rows: props.rows(), providers: [{ slots: slots().map((state) => ({ state })) }], gate: props.team().gate, now: now() }))
  // What the filters cycle through: the agents taking part and this coordinator's tasks.
  const agentChoices = createMemo(() => [...new Set([...conversation().agents, ...tasks().flatMap((task) => [task.agent, task.review?.agent])].filter(Boolean))])
  const filtered = () => Boolean(filter().agent || filter().task || filter().kind)
  const titleOf = (id) => tasks().find((task) => task.id === id)?.title || id
  // Release expanded mailbox records when their conversation leaves the pane.
  createEffect(() => { void props.onRead(tab() === 1 ? selectedThread()?.messages : undefined) })
  const lookOf = (id) => id === "root" ? { icon: "◇", color: "secondary" } : id === "board" ? { icon: "❖", color: "secondary" } : props.look(id)
  const tint = (id) => tintOf(theme(), lookOf(id).color)
  const icon = (id) => oneCell(lookOf(id).icon, glyphs().tier ?? glyphs().ascii, glyphs().fit)
  const tone = (value) => colorOf(theme(), value)
  const text = (value) => plain(glyphs(), value)
  const fit = (runs, cells) => fitRuns(runs, cells, glyphs().ellipsis)
  // Layout: the header 3 rows, the health strip, the tabs, the waiting banner and the latest
  // action's note when shown, and the key hints; side by side from WIDE columns, else stacked.
  const wide = () => dimensions().width >= WIDE
  const bodyHeight = () => Math.max(6, dimensions().height - 3 - 1 - 1 - (waiting() ? 1 : 0) - (props.note() ? 1 : 0) - 1)
  // The timeline's one-line entries take more of the width than tasks and threads.
  const listWidth = () => wide() ? Math.floor(dimensions().width * (tab() === 2 ? 0.6 : 0.45)) : dimensions().width
  const listHeight = () => wide() ? bodyHeight() : Math.max(4, Math.floor(bodyHeight() * 0.45))
  // Inside a pane's border and padding.
  const listInner = () => Math.max(10, listWidth() - 4)
  const listRows = () => Math.max(1, listHeight() - 2)
  const detail = { box: undefined }
  const pickTab = (index) => { setTab(index); setReading(false) }
  const selectThread = (id) => { setFollow(false); setThreadID(id) }
  const selectEvent = (source) => { setFollow(false); setEventID(source) }
  const move = (delta, edge = false) => {
    const step = (list, current) => list[edge ? (delta < 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, Math.max(0, list.indexOf(current)) + delta))]
    if (tab() === 0) return ordered().length && setTaskID(step(ordered().map((task) => task.id), selectedTask()?.id))
    if (tab() === 1) return conversation().threads.length && selectThread(step(conversation().threads.map((thread) => thread.id), selectedThread()?.id))
    if (timeline().length) selectEvent(step(timeline().map((event) => event.source), selectedEvent()?.source))
  }
  // Enter: a task's details, a thread across the screen, an event's task or thread.
  const open = () => {
    if (tab() === 0) return selectedTask() && props.onTask({ id: selectedTask().id })
    if (tab() === 1) return selectedThread() && setReading((value) => !value)
    jump(selectedEvent()?.target)
  }
  const jump = (target) => {
    if (target?.tab === "pipeline") {
      setTaskID(target.task)
      return pickTab(0)
    }
    if (target?.tab !== "conversations") return
    setFollow(false)
    setThreadID(target.thread)
    // A thread the filters hide is shown with them cleared.
    if (!conversation().threads.some((thread) => thread.id === target.thread)) setFilter((value) => ({ kind: value.kind }))
    pickTab(1)
  }
  const setAgent = () => setFilter((value) => ({ ...value, agent: cycle(agentChoices(), value.agent) }))
  const setTask = () => setFilter((value) => ({ ...value, task: cycle(tasks().map((task) => task.id), value.task) }))
  const setKind = () => setFilter((value) => ({ ...value, kind: cycle(KINDS.slice(1), value.kind) }))
  const coder = () => selectedTask()?.coder
  const leader = { armed: false }
  const life = { gone: false }
  onCleanup(() => { life.gone = true })
  const later = afterKey(() => !life.gone && props.rt.dialog.depth() === 0 && (props.active?.() ?? true))
  onCleanup(props.rt.input.overlay((event) => {
    if (props.rt.dialog.depth() > 0) return
    // Drawn over the chat, which keeps its draft: every key stops here, and actions run after
    // this key is handled (afterKey), so a dialog opened by Enter can never pass the key to the
    // chat prompt. Esc acts at once: the keys after it in the same read are not this view's.
    event.preventDefault()
    event.stopPropagation()
    const key = viewKey(event, leader, props.rt.input.leader)
    if (key === undefined) return
    const page = Math.max(1, bodyHeight() - 4)
    const actions = {
      escape: () => reading() ? setReading(false) : props.onBack(), return: open,
      tab: () => pickTab((tab() + (event.shift ? TABS.length - 1 : 1)) % TABS.length),
      "[": () => pickTab((tab() + TABS.length - 1) % TABS.length), "]": () => pickTab((tab() + 1) % TABS.length),
      1: () => pickTab(0), 2: () => pickTab(1), 3: () => pickTab(2),
      up: () => move(-1), down: () => move(1), home: () => move(-1, true), end: () => move(1, true),
      pageup: () => detail.box?.scrollBy(-page), pagedown: () => detail.box?.scrollBy(page),
      o: () => tab() === 0 ? coder() && props.onAgent(coder()) : tab() === 1 && selectedThread()?.task && props.onTask({ id: selectedThread().task }),
      v: () => tab() === 0 && coder() && props.onWatch(coder()),
      i: () => tab() === 0 && selectedTask() && props.shots?.()[selectedTask().id] && props.onScreens(selectedTask().id),
      a: () => tab() > 0 && setAgent(), s: () => tab() > 0 && setTask(), k: () => tab() === 2 && setKind(), x: () => setFilter({}), l: () => setFollow((value) => !value),
      w: () => waiting() && props.onAnswer(), t: () => props.onTheme(), f: () => props.onFiles(), m: () => props.onManage(), "?": () => props.onHelp(),
    }
    if (key === "escape") return actions.escape()
    if (Object.hasOwn(actions, key)) later(actions[key])
  }, () => props.rt.dialog.depth() === 0 && (props.active?.() ?? true)))
  // A newly selected item shows from its top, a followed thread its newest message, also as
  // messages arrive in it. The lists are built again with new objects for the same items every
  // 5 s (the ages) and as the log grows, and `on` runs on any change of what it reads, so both
  // follow what is selected and its count by value: a rebuilt list never moves the pane in view.
  const scrollDetail = (end) => setTimeout(() => {
    if (detail.box && !detail.box.isDestroyed) detail.box.scrollTo(end ? detail.box.scrollHeight : 0)
  }, 0)
  const selection = createMemo(() => [tab(), selectedTask()?.id, selectedThread()?.id, selectedEvent()?.source], undefined, { equals: (a, b) => a.every((value, index) => value === b[index]) })
  createEffect(on(selection, () => scrollDetail(tab() === 1 && follow())))
  createEffect(on(createMemo(() => selectedThread()?.count), () => { if (tab() === 1 && follow()) scrollDetail(true) }, { defer: true }))
  const marker = (selected) => selected ? text("▸ ") : "  "
  const pipelineLines = () => {
    const team = props.team()
    const width = listInner()
    const notices = [team.loading ? ["Reading saved task state…", "textMuted"] : undefined, team.error ? [`Task state unavailable: ${team.error}`, "error"] : undefined,
      ...(team.issues ?? []).map((issue) => [`Unconfirmed: ${issue}`, "warning"]),
      team.unavailable > (team.issues?.length ?? 0) ? [`${team.unavailable - (team.issues?.length ?? 0)} more task records unavailable`, "warning"] : undefined,
      team.omitted ? [`${team.omitted} older tasks not shown`, "textMuted"] : undefined,
      team.held?.length ? [`${team.held.length} task${team.held.length === 1 ? "" : "s"} held by an earlier main session · /earlier`, "warning"] : undefined]
      .filter(Boolean).map(([value, color]) => ({ runs: fit([[text(value), tone(color)]], width) }))
    const empty = !ordered().length && !team.loading && !team.error ? [{ runs: fit([[text("No team tasks in this session yet."), theme().textMuted]], width) },
      { runs: fit([[text("Main hands coding work to coders; each task shows here by stage."), theme().textMuted]], width) }] : []
    return [...notices, ...empty, ...pipeline().filter((stage) => stage.tasks.length).flatMap((stage) => [
      { runs: [[text(stage.title), theme().primary], [` ${stage.tasks.length}`, theme().textMuted]] },
      ...stage.tasks.flatMap((task) => {
        const selected = task.id === selectedTask()?.id
        // The state and how long the task has been in it, on the right of its title.
        const state = text(task.state)
        const age = text(` ${task.age === undefined ? "—" : span(task.age)}`)
        const title = truncateCells(text(task.title), Math.max(4, width - 5 - cellWidth(state) - cellWidth(age)), glyphs().ellipsis)
        const gate = task.gate ? `gate ${task.gate.state}${task.gate.age !== undefined ? ` ${span(task.gate.age)}` : ""}` : ""
        const why = task.reason ? [text(`! ${oneLine(task.reason)}`), theme().warning] : task.note ? [text(oneLine(task.note)), theme().textMuted] : undefined
        return [
          { task: task.id, runs: [[marker(selected), theme().text], [text("● "), tone(task.tone)], [title, theme().text],
            [" ".repeat(Math.max(1, width - 4 - cellWidth(title) - cellWidth(state) - cellWidth(age))), theme().text], [state, tone(task.tone)], [age, theme().textMuted]] },
          { task: task.id, runs: fit([["    ", theme().text], [`${icon(task.coder)} `, tint(task.coder)], [text(who(task.coder)), theme().text],
            ...(task.reviewer ? [[text(" → "), theme().textMuted], [`${icon(task.reviewer)} `, tint(task.reviewer)], [text(who(task.reviewer)), theme().text]] : []),
            ...(task.tier ? [[text(` · ${task.tier}`), theme().textMuted]] : []),
            ...(gate ? [[text(" · "), theme().textMuted], [text(gate), tone(task.gate.tone)]] : []),
            // The screenshots taken for it (src/screenshots.js); i opens them in /screens.
            ...(props.shots?.()[task.id] ? [[text(` · ▣ screens ${props.shots()[task.id]}`), theme().accent]] : [])], width) },
          ...(why ? [{ task: task.id, runs: fit([["    ", theme().text], why], width) }] : []),
        ]
      }),
    ])]
  }
  const threadLines = () => {
    const width = listInner()
    if (!conversation().threads.length) return [{ runs: fit([[text(conversation().total ? "No thread matches the filters · x clears them" : "No messages between agents yet."), theme().textMuted]], width) },
      ...(conversation().total ? [] : [{ runs: fit([[text("Main, coders and reviewers message each other as they work; their threads show here."), theme().textMuted]], width) }])]
    return conversation().threads.flatMap((thread) => {
      const selected = thread.id === selectedThread()?.id
      const age = text(span(now() - thread.last))
      const head = thread.kind === "council" ? [[`${oneCell("❖", glyphs().tier ?? glyphs().ascii, glyphs().fit)} `, theme().secondary], [text("council board"), theme().text], [text(` · ${thread.count} post${thread.count === 1 ? "" : "s"}`), theme().textMuted]]
        : [[`${icon(thread.from)} `, tint(thread.from)], [text(who(thread.from)), theme().text], [text(" → "), theme().textMuted], [`${icon(thread.to)} `, tint(thread.to)], [text(who(thread.to)), theme().text],
          [text(" · "), theme().textMuted], [text(thread.kind === "review" ? "review" : thread.intent), tone(thread.tone)],
          ...(thread.urgent ? [[text(" · urgent"), theme().error]] : []), ...(thread.count > 1 ? [[text(` · ${thread.count}`), theme().textMuted]] : [])]
      const left = fit([[marker(selected), theme().text], ...head], width - cellWidth(age) - 1)
      return [
        { thread: thread.id, runs: [...left, [" ".repeat(Math.max(1, width - runsWidth(left) - cellWidth(age))), theme().text], [age, theme().textMuted]] },
        { thread: thread.id, runs: fit([["    ", theme().text], [text(thread.subject), selected ? theme().text : theme().textMuted],
          ...(thread.taskTitle && thread.kind !== "review" ? [[text(` · ${thread.taskTitle}`), theme().textMuted]] : [])], width) },
      ]
    })
  }
  const timelineLines = () => {
    const width = listInner()
    if (!timeline().length) return [{ runs: fit([[text(filtered() ? "No event matches the filters · x clears them" : "Nothing in the team log yet."), theme().textMuted]], width) }]
    return timeline().map((event) => ({ source: event.source, runs: fit([[marker(event.source === selectedEvent()?.source), theme().text], [`${event.time} `, theme().textMuted],
      [`${icon(event.agent)} `, tint(event.agent)], [text(`${who(event.agent)} `), theme().text], [text(event.kind), tone(event.tone)], [" ", theme().text],
      [text(event.text), event.warning ? theme().warning : theme().textMuted]], width) }))
  }
  const lines = createMemo(() => [pipelineLines, threadLines, timelineLines][tab()]())
  // The selected item's first line stays in view, near the middle of the list.
  const visible = createMemo(() => {
    const selected = Math.max(0, lines().findIndex((line) => (tab() === 0 && line.task && line.task === selectedTask()?.id)
      || (tab() === 1 && line.thread && line.thread === selectedThread()?.id) || (tab() === 2 && line.source && line.source === selectedEvent()?.source)))
    const shown = windowOf(lines().length, selected, listRows())
    return lines().slice(shown.start, shown.end)
  })
  // A click selects a row; a click on the selected row opens it, as Enter does.
  const pick = (line) => {
    const already = (tab() === 0 && line.task === selectedTask()?.id) || (tab() === 1 && !follow() && line.thread === selectedThread()?.id)
      || (tab() === 2 && !follow() && line.source === selectedEvent()?.source)
    if (already) return open()
    if (line.task) setTaskID(line.task)
    if (line.thread) selectThread(line.thread)
    if (line.source) selectEvent(line.source)
  }
  const wheel = (event) => {
    const step = { up: -1, down: 1 }[event.scroll?.direction]
    if (step) move(step)
  }
  const counts = () => {
    const active = ordered().filter((task) => !task.ended).length
    return `${ordered().length} task${ordered().length === 1 ? "" : "s"} · ${active} active · ${conversation().total} thread${conversation().total === 1 ? "" : "s"}`
  }
  const listTitle = () => [` PIPELINE · ${ordered().length} `, ` CONVERSATIONS · ${conversation().threads.length}${filtered() ? ` of ${conversation().total}` : ""} `, ` TIMELINE · ${timeline().length} `][tab()]
  const hints = () => {
    const common = [["tab", "view", () => pickTab((tab() + 1) % TABS.length)], ["t", "theme", () => props.onTheme()], ["?", "keys", () => props.onHelp()],
      ["esc", reading() ? "list" : "back", () => reading() ? setReading(false) : props.onBack()]]
    const filters = [["a", "agent", setAgent], ["s", "task", setTask], ["x", "clear", () => setFilter({})], ["l", follow() ? "pause" : "follow", () => setFollow((value) => !value)]]
    if (tab() === 0) return [[text("↑↓"), "select"], [text("⏎"), "task", open], ["o", "coder", () => coder() && props.onAgent(coder())], ["v", "watch", () => coder() && props.onWatch(coder())],
      ...(selectedTask() && props.shots?.()[selectedTask().id] ? [["i", `screens ${props.shots()[selectedTask().id]}`, () => props.onScreens(selectedTask().id)]] : []), ["pgup", "history"], ...common]
    if (tab() === 1) return [[text("↑↓"), "select"], [text("⏎"), reading() ? "list" : "read", open], ...filters, ["o", "task", () => selectedThread()?.task && props.onTask({ id: selectedThread().task })], ["pgup", "scroll"], ...common]
    return [[text("↑↓"), "select"], [text("⏎"), "open", open], ["k", "kind", setKind], ...filters, ...common]
  }
  const chip = (label, active, action, max = 28) => <Chip text={text(label)} color={active ? "primary" : "textMuted"} theme={theme()} design={props.design()} click={props.rt.input.click} onClick={action} max={max} />
  // A pane's title is drawn only when it fits its border, so it is cut to the pane's width.
  const paneWidth = () => reading() || !wide() ? dimensions().width : dimensions().width - listWidth() - 1
  const panes = { theme, glyphs, text, tone, tint, icon, detail, heading: (name, subject) => truncateCells(text(` ${name}${subject ? ` · ${oneLine(subject)}` : ""}`), paneWidth() - 5, glyphs().ellipsis) + " " }
  return <box width="100%" height="100%" flexDirection="column" backgroundColor={theme().background}>
    <DesignBox design={props.design()} theme={theme()} direction="row" gap={2} height={3} shrink={0} align="center">
      <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().primary}><b>{glyphs().logo} NURELCODE</b></text>
      <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>workflow</text>
      <text selectable={false} wrapMode="none" fg={theme().text}>{truncateCells(text(props.header().session ?? ""), Math.max(0, Math.min(60, dimensions().width - 70 - cellWidth(glyphs().logo))), glyphs().ellipsis)}</text>
      <box flexGrow={1} />
      <text selectable={false} wrapMode="none" flexShrink={0} fg={theme().textMuted}>{text(counts())}</text>
      <box flexShrink={0} onMouseUp={props.rt.input.click(() => props.onBack())}><text selectable={false} wrapMode="none" fg={theme().textMuted}>esc back</text></box>
    </DesignBox>
    <Show when={waiting()}>
      <box flexDirection="row" backgroundColor={theme().warning} paddingLeft={1} onMouseUp={props.rt.input.click(() => props.onAnswer())}>
        <text selectable={false} wrapMode="none" fg={theme().background}>{truncateCells(text(`${waiting().agent} is waiting for you: ${waiting().what} · press w to answer in the chat`), dimensions().width - 2, glyphs().ellipsis)}</text>
      </box>
    </Show>
    {/* The root's flag, when there is one, opens its full notice. */}
    <box flexDirection="row" paddingLeft={1} height={1} onMouseUp={health().stall ? props.rt.input.click(() => props.onGate()) : undefined}>
      <text selectable={false} wrapMode="none"><Index each={fit(healthSegments(health()).flatMap((segment, index) => [...(index ? [[text("  │  "), theme().border]] : []),
        [segment.label, segment.label === "!" ? theme().warning : theme().textMuted], [` ${text(segment.text)}`, tone(segment.tone)]]), dimensions().width - 2)}>{(run) => <span style={{ fg: run()[1] }}>{run()[0]}</span>}</Index></text>
    </box>
    <box flexDirection="row" height={1}>
      <Tabs theme={theme} names={[`pipeline ${ordered().length}`, `conversations ${conversation().total}`, `timeline ${timeline().length}`]} active={tab} onPick={pickTab} click={props.rt.input.click} hint={text(" [ ] 1-3")} />
      <box flexGrow={1} />
      <Show when={tab() > 0}>
        <box flexDirection="row" gap={1} paddingRight={1}>
          <Show when={tab() === 2}>{chip(`kind: ${filter().kind ?? "all"}`, filter().kind, setKind)}</Show>
          {chip(`agent: ${filter().agent ? who(filter().agent) : "all"}`, filter().agent, setAgent)}
          {chip(`task: ${filter().task ? titleOf(filter().task) : "all"}`, filter().task, setTask)}
          <Chip text={text(follow() ? "● live" : "○ paused")} color={follow() ? "success" : "textMuted"} theme={theme()} design={props.design()} click={props.rt.input.click} onClick={() => setFollow((value) => !value)} />
        </box>
      </Show>
    </box>
    <box flexGrow={1} flexDirection={wide() ? "row" : "column"} gap={wide() ? 1 : 0}>
      <Show when={!reading()}>
        {/* Both sizes always set: a size left unset keeps the one it had before a resize. */}
        <DesignBox design={props.design()} theme={theme()} title={text(listTitle())} width={listWidth()} height={listHeight()} shrink={0}>
          <box flexDirection="column" flexGrow={1} onMouseScroll={wheel}>
            <Index each={visible()}>{(line) => <box height={1} onMouseUp={line().task || line().thread || line().source ? props.rt.input.click(() => pick(line())) : undefined}>
              <text selectable={false} wrapMode="none"><Index each={line().runs}>{(run) => <span style={{ fg: run()[1] }}>{run()[0]}</span>}</Index></text>
            </box>}</Index>
          </box>
        </DesignBox>
      </Show>
      <Switch>
        <Match when={tab() === 0}><TaskPane {...props} {...panes} task={selectedTask} record={() => tasks().find((task) => task.id === selectedTask()?.id)} history={history} /></Match>
        <Match when={tab() === 1}><ThreadPane {...props} {...panes} thread={selectedThread} /></Match>
        <Match when={tab() === 2}><EventPane {...props} {...panes} event={selectedEvent} titleOf={titleOf} /></Match>
      </Switch>
    </box>
    {/* What the latest action did: toasts draw under this screen. */}
    <Show when={props.note()}>
      <box paddingLeft={1}><text selectable={false} wrapMode="none" fg={colorOf(theme(), props.note().variant)}>{truncateCells(text(props.note().text), dimensions().width - 2, glyphs().ellipsis)}</text></box>
    </Show>
    <box paddingLeft={1}>
      <KeyHints theme={theme()} click={props.rt.input.click} width={dimensions().width - 2} keep={2} keys={hints()} />
    </box>
  </box>
}

// The selected task: who works on it, where it stands and why it is stuck, then its history.
function TaskPane(props) {
  const theme = props.theme
  const task = () => props.task()
  const record = () => props.record()
  return <DesignBox design={props.design()} theme={theme()} title={props.heading("TASK", task()?.title)} grow={1}>
    <Show when={task()} fallback={<text fg={theme().textMuted}>{props.text("Select a task to see its history.")}</text>}>
      <scrollbox ref={(box) => { props.detail.box = box }} flexGrow={1} scrollY scrollX={false}>
        <box flexDirection="column">
          <text wrapMode="none"><span style={{ fg: props.tone(task().tone) }}>{props.text(`● ${task().state}`)}</span><span style={{ fg: theme().textMuted }}>{props.text(`${task().recorded !== task().state ? ` (${task().recorded})` : ""} · ${task().id}`)}</span></text>
          <text wrapMode="none"><span style={{ fg: theme().textMuted }}>coder </span><span style={{ fg: props.tint(task().coder) }}>{props.icon(task().coder)}</span>{props.text(` ${who(task().coder)}`)}
            <Show when={task().reviewer}><span style={{ fg: theme().textMuted }}>{props.text(" · reviewer ")}</span><span style={{ fg: props.tint(task().reviewer) }}>{props.icon(task().reviewer)}</span>{props.text(` ${who(task().reviewer)}${record()?.review?.round ? ` · attempt ${record().review.round}` : ""}`)}</Show>
            <Show when={task().tier}><span style={{ fg: theme().textMuted }}>{props.text(` · tier ${task().tier}`)}</span></Show></text>
          <text wrapMode="none" fg={theme().textMuted}>{props.text(`in this stage ${task().age === undefined ? "—" : span(task().age)}${task().gate ? ` · gate ${task().gate.state}${task().gate.age !== undefined ? ` for ${span(task().gate.age)}` : ""}` : ""}${record()?.branch ? ` · ${record().branch}` : ""}`)}</text>
          <Show when={record()?.counters && record()?.bounds}><text wrapMode="none" fg={theme().textMuted}>{props.text(`${record().counters.modelRequests}/${record().bounds.modelRequests} requests · ${record().counters.toolCalls}/${record().bounds.toolCalls} tools${record().candidate?.commit ? ` · candidate ${record().candidate.commit.slice(0, 12)}` : ""}`)}</text></Show>
          <Show when={task().reason}><text wrapMode="word" fg={theme().warning}>{props.text(`! ${task().reason}`)}</text></Show>
          <Show when={task().note}><text wrapMode="word" fg={theme().textMuted}>{props.text(task().note)}</text></Show>
          <box paddingTop={1}><text fg={theme().primary}><b>HISTORY</b></text></box>
          <Show when={props.history().length} fallback={<text fg={theme().textMuted}>{props.text("The team log has nothing on this task since yesterday.")}</text>}>
            <Index each={props.history()}>{(entry) => <box flexDirection="column">
              <text wrapMode="none"><span style={{ fg: theme().textMuted }}>{`${entry().time.padEnd(8)} `}</span><span style={{ fg: props.tone(entry().tone) }}>{props.text(entry().kind.padEnd(8))}</span>{props.text(` ${entry().title}`)}</text>
              <Show when={entry().text}><box paddingLeft={9}><text wrapMode="word" fg={theme().textMuted}>{props.text(entry().text)}</text></box></Show>
            </box>}</Index>
          </Show>
        </box>
      </scrollbox>
    </Show>
  </DesignBox>
}

// The selected thread in full: every message with its sender, recipient, intent and time.
function ThreadPane(props) {
  const theme = props.theme
  const thread = () => props.thread()
  const body = (item) => {
    const full = props.bodies()[item.id]
    return full ?? (item.truncated ? `${item.body}…\n(${full === null ? "full message unavailable" : "reading the full message…"})` : item.body)
  }
  return <DesignBox design={props.design()} theme={theme()} title={props.heading("THREAD", thread()?.subject)} grow={1}>
    <Show when={thread()} fallback={<text fg={theme().textMuted}>{props.text("Select a thread to read it.")}</text>}>
      <scrollbox ref={(box) => { props.detail.box = box }} flexGrow={1} scrollY scrollX={false}>
        <box flexDirection="column">
          <text wrapMode="word" fg={theme().textMuted}>{props.text([thread().kind === "council" ? "council board" : thread().kind === "review" ? "review verdicts" : "team mail",
            thread().participants.map(who).join(", "), thread().taskTitle ? `task ${thread().taskTitle}` : ""].filter(Boolean).join(" · "))}</text>
          <Show when={thread().continued}><text fg={theme().textMuted}>{props.text("Continues a message from before the log in view.")}</text></Show>
          <Index each={thread().messages}>{(item) => <box flexDirection="column" paddingTop={1}>
            <text wrapMode="none"><span style={{ fg: props.tint(item().from) }}>{props.icon(item().from)}</span><b>{props.text(` ${who(item().from)}`)}</b><span style={{ fg: theme().textMuted }}>{props.text(" → ")}</span>
              <span style={{ fg: props.tint(item().to) }}>{props.icon(item().to)}</span>{props.text(` ${who(item().to)}`)}<span style={{ fg: theme().textMuted }}>{props.text(" · ")}</span>
              <span style={{ fg: props.tone(item().tone) }}>{props.text(item().intent)}</span><Show when={item().urgent}><span style={{ fg: theme().error }}>{props.text(" · urgent")}</span></Show>
              <span style={{ fg: theme().textMuted }}>{props.text(` · ${clock(item().at)}`)}</span></text>
            <text wrapMode="word" fg={theme().text}>{props.text(body(item()))}</text>
          </box>}</Index>
        </box>
      </scrollbox>
    </Show>
  </DesignBox>
}

// The selected log entry in full, and where Enter takes it.
function EventPane(props) {
  const theme = props.theme
  const event = () => props.event()
  return <DesignBox design={props.design()} theme={theme()} title={props.heading("EVENT")} grow={1}>
    <Show when={event()} fallback={<text fg={theme().textMuted}>{props.text("Select an event.")}</text>}>
      <scrollbox ref={(box) => { props.detail.box = box }} flexGrow={1} scrollY scrollX={false}>
        <box flexDirection="column">
          <text wrapMode="none"><span style={{ fg: theme().textMuted }}>{`${event().time} `}</span><span style={{ fg: props.tint(event().agent) }}>{props.icon(event().agent)}</span>{props.text(` ${who(event().agent)} `)}<span style={{ fg: props.tone(event().tone) }}>{props.text(event().kind)}</span></text>
          <Show when={event().task}><text wrapMode="none" fg={theme().textMuted}>{props.text(`task ${props.titleOf(event().task)} · ${event().task}`)}</text></Show>
          <box paddingTop={1}><text wrapMode="word" fg={event().warning ? theme().warning : theme().text}>{props.text(event().text)}</text></box>
          <Show when={event().target}><box paddingTop={1}><text fg={theme().textMuted}>{props.text(event().target.tab === "pipeline" ? "⏎ shows the task in the pipeline" : "⏎ opens the thread")}</text></box></Show>
        </box>
      </scrollbox>
    </Show>
  </DesignBox>
}

// Runs of [text, color] cut to fit `cells`; the run that is cut ends with the ellipsis.
function fitRuns(runs, cells, ellipsis) {
  return runs.reduce((kept, [value, color]) => {
    const used = runsWidth(kept.runs)
    if (kept.cut || used >= cells) return kept
    const piece = truncateCells(value, cells - used, ellipsis)
    return { runs: [...kept.runs, [piece, color]], cut: piece !== value }
  }, { runs: [], cut: false }).runs
}

function runsWidth(runs) {
  return runs.reduce((sum, [value]) => sum + cellWidth(value), 0)
}

function clock(at) {
  const date = new Date(at)
  return Number.isFinite(date.getTime()) ? date.toTimeString().slice(0, 8) : ""
}
