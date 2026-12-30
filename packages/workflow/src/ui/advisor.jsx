/** @jsxImportSource @opentui/solid */
import { createSignal, For, Show } from "solid-js"
import { DockEdge } from "./dock.jsx"

const clock = time => new Date(time).toTimeString().slice(0, 8)

export function AdvisorPanel(props) {
  const [lit, setLit] = createSignal(false)
  const view = () => props.current()?.advice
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
      <text fg={view()?.missed || view()?.warning ? theme().warning : theme().textMuted} wrapMode="none">{status()}</text>
      <box flexDirection="row" flexShrink={0} marginTop={props.shape().height > 17 ? 1 : 0}>
        <For each={["Now", "Brief", "Transcript", "History"]}>{name =>
          <Action label={name === "Now" && props.unread() ? "Now •" : name} run={() => props.select(name)} selected={tab() === name} />
        }</For>
      </box>
      <box flexDirection="row" flexShrink={0} marginBottom={1}>
        <For each={["auto", "conversation", "project"]}>{mode =>
          <Action label={mode[0].toUpperCase() + mode.slice(1)} run={() => props.current()?.session?.changeMode?.(mode)} selected={view()?.mode === mode} color={theme().secondary} />
        }</For>
      </box>
      <Show keyed when={tab()}>{page =>
        <scrollbox flexGrow={1} scrollY scrollX={false} stickyScroll={page === "Transcript" || page === "History"} stickyStart="bottom">
          <Show when={page === "Now"}>
            <box flexShrink={0} paddingBottom={1}>
              {heading(view()?.say ? "SUGGESTED REPLY" : props.current()?.paused ? "PAUSED" : view()?.thinking ? "CHECKING" : view()?.heard ? "NO REPLY NEEDED" : "READY")}
              <Show when={view()?.say} fallback={<text fg={theme().textMuted}>{props.current()?.paused ? "Resume to continue this meeting." : view()?.thinking ? "Reviewing the latest remark…" : view()?.heard ? "Listening for the next point." : "Suggestions appear here as people speak."}</text>}>
                <text fg={theme().text}><b>{view()?.say}</b></text>
              </Show>
              <Show when={!view()?.thinking && view()?.scope}>
                <text fg={theme().textMuted}>{view().scope === "project" ? view()?.source ? "Project · working file" : "Project context · no file cited" : "Conversation only"}</text>
              </Show>
              {evidence(view())}
              <Show when={view()?.heard}>
                <box marginTop={1}>{heading("HEARD")}<text fg={theme().textMuted}>{view()?.heard}</text></box>
              </Show>
            </box>
          </Show>
          <Show when={page === "Brief"}>
            <box flexShrink={0}>
              {heading("MEETING BRIEF")}
              <text fg={theme().text}>{view()?.brief || "Waiting for a decision or open question."}</text>
              <text fg={theme().textMuted}>Add brief appends these notes to your draft for review.</text>
            </box>
          </Show>
          <Show when={page === "Transcript" || page === "History"}>
            <For each={page === "Transcript" ? view()?.transcript : view()?.history} fallback={<text fg={theme().textMuted}>Nothing here yet.</text>}>{entry =>
              <box flexShrink={0} paddingBottom={1}>
                {heading(clock(entry.at) + (entry.scope ? " · " + entry.scope : ""))}
                <text fg={theme().textMuted}>{entry.text ?? entry.heard}</text>
                <Show when={entry.say}><text fg={theme().text}><b>{entry.say}</b></text></Show>
                {evidence(entry)}
              </box>
            }</For>
          </Show>
        </scrollbox>
      }</Show>
      <box flexDirection="row" flexShrink={0} marginTop={props.shape().height > 17 ? 1 : 0}>
        <Show when={view()?.brief}><Action label={compact() ? "Add brief" : "Add brief to draft"} run={props.add} color={theme().success} /></Show>
        <box flexGrow={1} />
        <Action label={props.current()?.paused ? "Resume" : "Pause"} run={() => props.current()?.toggle?.()} color={theme().primary} />
        <Action label="Stop" run={props.stop} color={theme().error} />
      </box>
    </box>
    <DockEdge shape={props.shape} drag={props.drag} onLit={setLit} />
  </box>
}
