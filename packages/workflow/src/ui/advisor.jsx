/** @jsxImportSource @opentui/solid */
import { createSignal, For, Show } from "solid-js"
import { visibleTopics } from "../voice/advisor-topics.js"
import { DockEdge } from "./dock.jsx"

const clock = time => new Date(time).toTimeString().slice(0, 8)

export function AdvisorPanel(props) {
  const [lit, setLit] = createSignal(false)
  const view = () => props.current()?.advice
  const [held, setHeld] = createSignal()
  const [selected, setSelected] = createSignal()
  const topics = () => view() ? visibleTopics(view()) : []
  const subject = () => topics().find(topic => topic.id === selected())
  const replies = () => (view()?.history ?? []).filter(item => view().mode === "auto" || item.scope === view().mode)
  const latest = () => held() ?? replies().at(-1)
  const theme = () => props.rt.colors
  const width = () => props.shape().width
  const compact = () => width() < 48
  const tab = props.tab
  const Action = button =>
    <box flexShrink={0} onMouseUp={props.rt.input.click(button.run)}>
      <text selectable={false} fg={button.selected ? theme().background : button.color ?? theme().textMuted} bg={button.selected ? theme().primary : theme().backgroundPanel}>
        <b> {button.label} </b>
      </text>
    </box>
  const heading = text => <text fg={theme().primary}><b>{text}</b></text>
  const evidence = item => <Show when={item?.source}>
    <text fg={theme().success}>{item.source}</text>
    <text fg={theme().textMuted}>{item.excerpt}</text>
  </Show>
  const research = item => {
    const entry = () => view()?.history.find(reply => reply.id === item.id) ?? item
    return <Show when={entry().search}>
      <Show when={entry().web} fallback={
        <box flexShrink={0}>
          <text fg={theme().warning}>{entry().failed ? "No supporting result · retry" : "Unverified · public search query"}</text>
          <text fg={theme().text}>{entry().search}</text>
          <Show when={!props.current()?.paused}>
            <Action label={view()?.searching === item.id ? "Searching…" : "Send query to Exa"} run={() => props.current()?.session?.lookup?.(item.id)} color={theme().primary} />
          </Show>
        </box>
      }>{web =>
        <box flexShrink={0}>
          <Show when={web().answer}><text fg={theme().text}><b>{web().answer}</b></text></Show>
          <text fg={theme().success}>{web().source.title}</text>
          <text fg={theme().textMuted}>{web().quote}</text>
          <text fg={theme().secondary}>{web().source.url}</text>
        </box>
      }</Show>
    </Show>
  }
  const status = () => props.current()?.paused ? "Paused · mic off" : view()?.warning || props.current()?.phase
  return <box width="100%" height="100%" backgroundColor={theme().backgroundPanel}>
    <box flexGrow={1} flexDirection="column" paddingLeft={1} paddingRight={1} border={props.shape().full ? [] : [props.shape().side === "right" ? "left" : "top"]}
      borderColor={lit() || props.drag.active() ? theme().primary : theme().border}>
      <box flexDirection="row" flexShrink={0}>
        <text fg={props.current()?.paused ? theme().warning : theme().success}><b>● ADVISOR</b></text>
        <box flexGrow={1} />
        <Action label={props.shape().full ? "Restore" : "Zoom"} run={props.zoom} />
        <Action label="Collapse" run={props.collapse} />
      </box>
      <text fg={view()?.missed || view()?.warning ? theme().warning : theme().textMuted} wrapMode="none" flexShrink={0}>{status()}</text>
      <box flexDirection="row" flexShrink={0} marginTop={props.shape().height > 17 ? 1 : 0}>
        <For each={["Now", "Brief", "Topics", "Transcript", "History"]}>{name =>
          <Action label={name === "Now" && props.unread() ? "Now •" : name === "Transcript" && compact() ? "Log" : name} run={() => { setSelected(undefined); setHeld(undefined); props.select(name) }} selected={tab() === name} />
        }</For>
      </box>
      <box flexDirection="row" flexShrink={0} marginBottom={1}>
        <For each={["auto", "conversation", "project"]}>{mode =>
          <Action label={mode[0].toUpperCase() + mode.slice(1)} run={() => { setHeld(undefined); setSelected(undefined); props.current()?.session?.changeMode?.(mode) }} selected={view()?.mode === mode} color={theme().secondary} />
        }</For>
      </box>
      <Show keyed when={tab()}>{page =>
        <scrollbox flexGrow={1} scrollY scrollX={false} stickyScroll={page === "Transcript" || page === "History"} stickyStart="bottom">
          <Show when={page === "Now"}>
            <box flexShrink={0} paddingBottom={1}>
              <Show when={!held() && view()?.latestNote && topics().includes(view()?.latestNote)}>
                <box flexShrink={0} paddingBottom={1}>
                  {heading("NOTE · " + view()?.latestNote?.title)}
                  <text fg={theme().text}>{view()?.latestNote?.brief}</text>
                </box>
              </Show>
              <Show keyed when={latest()} fallback={<Show when={!view()?.latestNote}><text fg={theme().textMuted}>Answers and findings appear here as people speak.</text></Show>}>{item =>
                <box flexShrink={0}>
                  <box flexDirection="row">
                    {heading(clock(item.at) + (held() ? " · HELD" : " · LAST ANSWER"))}
                    <box flexGrow={1} />
                    <Action label={held() ? "Live" + (view().serial > item.id ? " +" + (view().serial - item.id) : "") : "Hold"}
                      run={() => setHeld(held() ? undefined : item)} color={theme().primary} />
                  </box>
                  <text fg={theme().secondary}>{item.title}</text>
                  <Show when={!item.web && !item.search}><text fg={theme().text}><b>{item.say}</b></text></Show>
                  <text fg={theme().textMuted}>{item.scope === "project" ? item.source ? "Project · working file" : "Project context · no file cited" : item.web ? "Public source" : "Conversation only"}</text>
                  {evidence(item)}
                  {research(item)}
                </box>
              }</Show>
              <Show when={!held() && view()?.heard}>
                <box marginTop={1}>{heading("HEARD NOW")}<text fg={theme().textMuted}>{view()?.heard}</text></box>
              </Show>
              <Show when={!held()}>
                <For each={replies().slice(-3, -1).reverse()}>{entry =>
                  <box flexShrink={0} marginTop={1}>
                    {heading(clock(entry.at) + " · " + (entry.title ?? entry.scope))}
                    <text fg={theme().textMuted}>{entry.web?.answer || entry.say}</text>
                    {research(entry)}
                  </box>
                }</For>
              </Show>
            </box>
          </Show>
          <Show when={page === "Brief" || page === "Topics"}>
            <Show keyed when={subject()} fallback={
              <For each={topics()} fallback={<text fg={theme().textMuted}>Waiting for the first topic.</text>}>{topic =>
                <box flexShrink={0} paddingBottom={1}>
                  <Action label={topic.title} run={() => setSelected(topic.id)} color={theme().primary} />
                  <text fg={theme().textMuted}>{clock(topic.at)} · {topic.scope} · {topic.revisions.length + 1} {topic.revisions.length ? "notes" : "note"}</text>
                  <Show when={page === "Brief"}><text fg={theme().text}>{topic.brief}</text>
                    <Show when={topic.web}><text fg={theme().success}>{topic.web?.answer || topic.web?.quote}</text></Show>
                  </Show>
                </box>
              }</For>
            }>{topic =>
              <box flexShrink={0}>
                <Action label="‹ All topics" run={() => setSelected(undefined)} color={theme().primary} />
                {heading(topic.title)}
                <text fg={theme().text}><b>{topic.brief}</b></text>
                <Show when={topic.web}><text fg={theme().success}>{topic.web?.answer || topic.web?.quote}</text><text fg={theme().secondary}>{topic.web?.source.url}</text></Show>
                <Show when={topic.evidence?.length}>
                  {heading("FROM THE MEETING")}
                  <For each={topic.evidence}>{line => <text fg={theme().textMuted}>“{line}”</text>}</For>
                </Show>
                <For each={topic.revisions}>{revision =>
                  <box flexShrink={0} marginTop={1}>
                    {heading(clock(revision.at) + " · Earlier notes")}
                    <text fg={theme().textMuted}>{revision.brief}</text>
                  </box>
                }</For>
              </box>
            }</Show>
          </Show>
          <Show when={page === "Transcript" || page === "History"}>
            <For each={page === "Transcript" ? view()?.transcript : replies()} fallback={<text fg={theme().textMuted}>Nothing here yet.</text>}>{entry =>
              <box flexShrink={0} paddingBottom={1}>
                {heading(clock(entry.at) + (entry.scope ? " · " + (entry.title ?? entry.scope) : ""))}
                <text fg={theme().textMuted}>{entry.text ?? entry.heard}</text>
                <Show when={entry.say}><text fg={theme().text}><b>{entry.say}</b></text></Show>
                {evidence(entry)}
                {research(entry)}
              </box>
            }</For>
          </Show>
        </scrollbox>
      }</Show>
      <box flexDirection="row" flexShrink={0} marginTop={props.shape().height > 17 ? 1 : 0}>
        <Show when={topics().length > 0}><Action label={compact() ? "Add brief" : "Add brief to draft"} run={props.add} color={theme().success} /></Show>
        <box flexGrow={1} />
        <Action label={props.current()?.paused ? "Resume" : "Pause"} run={() => props.current()?.toggle?.()} color={theme().primary} />
        <Action label="Stop" run={props.stop} color={theme().error} />
      </box>
    </box>
    <DockEdge shape={props.shape} drag={props.drag} onLit={setLit} />
  </box>
}
